// @effect-diagnostics nodeBuiltinImport:off -- resolves native ffi-rs via createRequire for synchronous PID probes.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

const KERNEL32 = "che-process-alive-kernel32";
const TH32CS_SNAPPROCESS = 0x2;
const ERROR_NO_MORE_FILES = 18;
// PROCESSENTRY32W on 64-bit Windows: th32ProcessID at byte offset 8.
const PROCESS_ENTRY_SIZE = 568;

export interface FfiResolveOptions {
  readonly moduleUrl?: string;
  readonly execPath?: string;
  readonly realpathSync?: (filePath: string) => string;
  readonly createRequire?: (filename: string | URL) => NodeRequire;
}

const collectRequireBases = (
  moduleUrl: string | undefined,
  execPath: string | undefined,
  realpathSync: (filePath: string) => string,
): ReadonlyArray<string> => {
  const bases = new Set<string>();
  const addWithRealpath = (candidate: string | undefined) => {
    if (!candidate) return;
    bases.add(candidate);
    let filePath = candidate;
    if (candidate.startsWith("file:")) {
      try {
        filePath = NodeURL.fileURLToPath(candidate);
      } catch {
        return;
      }
    }
    try {
      const realPath = realpathSync(filePath);
      if (realPath !== filePath) bases.add(realPath);
    } catch {
      // Ignore missing or unresolvable paths and keep trying remaining candidates.
    }
  };
  addWithRealpath(moduleUrl);
  addWithRealpath(execPath);
  return [...bases];
};

/**
 * Loads a native addon (`ffi-rs`, `koffi`, etc.) across Windows Junctions, ASARs, and SEA binaries
 * by probing `moduleUrl`, `execPath`, and their `realpathSync` targets in order.
 */
export const resolveNativeModule = <T = unknown>(
  specifier: string,
  options?: FfiResolveOptions,
): T | null => {
  const createRequire = options?.createRequire ?? NodeModule.createRequire;
  const realpathSync = options?.realpathSync ?? NodeFS.realpathSync;
  const execPath = options?.execPath ?? process.execPath;
  const moduleUrl = options?.moduleUrl ?? import.meta.url;
  for (const base of collectRequireBases(moduleUrl, execPath, realpathSync)) {
    try {
      return createRequire(base)(specifier) as T;
    } catch {
      // Try next require base (e.g. realpath across a Windows Junction or SEA execPath).
    }
  }
  return null;
};

const resolveFfiBinding = (options?: FfiResolveOptions): typeof import("ffi-rs") | null => {
  const createRequire = options?.createRequire ?? NodeModule.createRequire;
  const realpathSync = options?.realpathSync ?? NodeFS.realpathSync;
  const execPath = options?.execPath ?? process.execPath;
  const moduleUrl = options?.moduleUrl ?? import.meta.url;
  for (const base of collectRequireBases(moduleUrl, execPath, realpathSync)) {
    try {
      const loaded = createRequire(base)("ffi-rs") as typeof import("ffi-rs");
      loaded.open({ library: KERNEL32, path: "kernel32.dll" });
      return loaded;
    } catch {
      // Try next require base (e.g. realpath across a Windows Junction or SEA execPath).
    }
  }
  return null;
};

let cachedBinding: typeof import("ffi-rs") | null | undefined;
const loadFfi = (): typeof import("ffi-rs") | null => {
  if (cachedBinding !== undefined) return cachedBinding;
  cachedBinding = resolveFfiBinding();
  return cachedBinding;
};

export interface ProcessAliveOptions {
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly binding?: typeof import("ffi-rs") | null;
  readonly resolveFfi?: FfiResolveOptions;
}

/**
 * Checks whether `pid` appears in a complete Toolhelp32 process snapshot.
 * Returns `null` if FFI is unavailable or the walk ends without `ERROR_NO_MORE_FILES`.
 */
export function hasWindowsProcessInSnapshot(
  pid: number,
  options?: Pick<ProcessAliveOptions, "arch" | "binding" | "resolveFfi">,
): boolean | null {
  // oxlint-disable-next-line checode/no-global-process-runtime -- synchronous PID liveness probe outside Effect.
  const arch = options?.arch ?? process.arch;
  // Snapshot handles cross FFI as 64-bit integers and PROCESSENTRY32W is 568 bytes on 64-bit Windows.
  if (arch !== "x64" && arch !== "arm64") return null;
  const binding =
    options?.binding !== undefined
      ? options.binding
      : options?.resolveFfi !== undefined
        ? resolveFfiBinding(options.resolveFfi)
        : loadFfi();
  if (binding === null) return null;
  const { DataType, load } = binding;
  try {
    const snapshot = load({
      library: KERNEL32,
      funcName: "CreateToolhelp32Snapshot",
      retType: DataType.BigInt,
      paramsType: [DataType.U32, DataType.U32],
      paramsValue: [TH32CS_SNAPPROCESS, 0],
    }) as bigint;
    if (snapshot === 0n || snapshot === -1n || snapshot === 0xffffffffffffffffn) return null;
    try {
      const entry = Buffer.alloc(PROCESS_ENTRY_SIZE);
      let seenAny = false;
      for (let funcName = "Process32FirstW"; ; funcName = "Process32NextW") {
        entry.writeUInt32LE(PROCESS_ENTRY_SIZE, 0);
        const { value, errnoCode } = load({
          library: KERNEL32,
          funcName,
          retType: DataType.I32,
          paramsType: [DataType.BigInt, DataType.U8Array],
          paramsValue: [snapshot, entry],
          errno: true,
        }) as { value: number; errnoCode: number };
        // Only ERROR_NO_MORE_FILES proves a complete walk; any other error cannot prove absence.
        if (value === 0) {
          if (errnoCode !== ERROR_NO_MORE_FILES) return null;
          break;
        }
        seenAny = true;
        if (entry.readUInt32LE(8) === pid) return true;
      }
      return seenAny ? false : null;
    } finally {
      load({
        library: KERNEL32,
        funcName: "CloseHandle",
        retType: DataType.I32,
        paramsType: [DataType.BigInt],
        paramsValue: [snapshot],
      });
    }
  } catch {
    return null;
  }
}

/**
 * Probes whether `pid` is alive. On Windows, `process.kill(pid, 0)` can throw `EPERM` even for
 * dead PIDs, so `EPERM` is verified against a complete Toolhelp32 snapshot (falling back to `true`).
 */
export function isProcessAlive(pid: number, options?: ProcessAliveOptions): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EPERM") return false;
    // oxlint-disable-next-line checode/no-global-process-runtime -- synchronous PID liveness probe outside Effect.
    const platform = options?.platform ?? process.platform;
    if (platform !== "win32") return true;
    return hasWindowsProcessInSnapshot(pid, options) ?? true;
  }
}
