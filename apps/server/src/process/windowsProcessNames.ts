import * as HostProcess from "@cheche/shared/HostProcess";
import { routineSpan } from "@cheche/shared/observability";
import { resolveNativeModule } from "@cheche/shared/windowsProcessAlive";
import { windowsSystem32Path } from "@cheche/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as ProcessRunner from "../processRunner.ts";
import { ResourceMonitorBinary } from "../resourceTelemetry/ResourceMonitorBinary.ts";
import { readWindowsProcessTableNative } from "./windowsProcessTable.ts";

const KERNEL32 = "che-process-name-kernel32";
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const IMAGE_NAME_MAX_CHARS = 32_768;
let sharedImageBuf: Buffer | undefined;
let sharedSizeBuf: Buffer | undefined;

/** Lazily loads `ffi-rs` and opens kernel32 on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "che/process/windowsProcessNames/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = resolveNativeModule<typeof import("ffi-rs")>("ffi-rs", {
          moduleUrl: import.meta.url,
        });
        if (loaded === null) return null;
        loaded.open({ library: KERNEL32, path: "kernel32.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

const readNativeWindowsProcessNames = (
  loaded: typeof import("ffi-rs"),
  pids: ReadonlyArray<number>,
): ReadonlyMap<number, string> => {
  const names = new Map<number, string>();
  try {
    const { DataType, load } = loaded;
    const imageBuf = (sharedImageBuf ??= Buffer.allocUnsafe(IMAGE_NAME_MAX_CHARS * 2));
    const sizeBuf = (sharedSizeBuf ??= Buffer.allocUnsafe(4));
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 0 || pid > 0xffff_ffff) continue;
      const handle = load({
        library: KERNEL32,
        funcName: "OpenProcess",
        retType: DataType.BigInt,
        paramsType: [DataType.U32, DataType.I32, DataType.U32],
        paramsValue: [PROCESS_QUERY_LIMITED_INFORMATION, 0, pid],
      }) as bigint;
      if (handle === 0n || handle === -1n || handle === 0xffffffffffffffffn) continue;
      try {
        sizeBuf.writeUInt32LE(IMAGE_NAME_MAX_CHARS, 0);
        const ok = load({
          library: KERNEL32,
          funcName: "QueryFullProcessImageNameW",
          retType: DataType.I32,
          paramsType: [DataType.BigInt, DataType.U32, DataType.U8Array, DataType.U8Array],
          paramsValue: [handle, 0, imageBuf, sizeBuf],
        }) as number;
        const length = sizeBuf.readUInt32LE(0);
        if (ok === 0 || length === 0 || length > IMAGE_NAME_MAX_CHARS) continue;
        const name = imageBuf
          .toString("utf16le", 0, length * 2)
          .replace(/^.*[\\/]/, "")
          .replace(/\.exe$/i, "");
        if (name.length > 0) names.set(pid, name);
      } finally {
        load({
          library: KERNEL32,
          funcName: "CloseHandle",
          retType: DataType.I32,
          paramsType: [DataType.BigInt],
          paramsValue: [handle],
        });
      }
    }
  } catch {
    // Names resolved before the failure are kept; the rest fall back to helper/tasklist.
  }
  return names;
};

/**
 * Resolves Windows process image names (without `.exe`) in-process via `QueryFullProcessImageNameW`.
 * PIDs that cannot be opened (elevated/protected, exited, or non-Windows) are omitted so callers
 * can fall back to the monitor helper or `tasklist.exe`.
 */
export const readWindowsProcessNamesNative = Effect.fn("process.readWindowsProcessNamesNative")(
  function* (pids: ReadonlyArray<number>): Effect.fn.Return<ReadonlyMap<number, string>> {
    if (pids.length === 0) return new Map();
    if ((yield* HostProcess.Platform) !== "win32") return new Map();
    // Handles cross the FFI boundary as 64-bit integers.
    const arch = yield* HostProcess.Architecture;
    if (arch !== "x64" && arch !== "arm64") return new Map();
    const binding = yield* NativeBinding;
    if (binding === null) return new Map();
    return yield* Effect.sync(() => readNativeWindowsProcessNames(binding, pids));
  },
);

const encodePids = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Number)));
const decodeNative = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(Schema.Tuple([Schema.Number, Schema.String, Schema.NullOr(Schema.Number)])),
  ),
);
type Image = { readonly name: string; readonly startedAt: number | null };

export const makeWindowsProcessNameReader = Effect.fn("WindowsProcessNames.make")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  config?: { readonly cacheTtlMs?: number },
) {
  const cacheTtlMs = config?.cacheTtlMs ?? 1_000;
  const binary = yield* Effect.serviceOption(ResourceMonitorBinary);
  const nativePath = yield* Effect.cached(
    Option.isSome(binary)
      ? Effect.option(binary.value.resolve)
      : Effect.succeed(Option.none<string>()),
  );
  const tasklist = windowsSystem32Path(yield* HostProcess.Environment, "tasklist.exe");
  let cached = new Map<number, Image>();
  let expiresAt = 0;
  let nativeUnsupported = false;
  let retryNativeAt = 0;
  let checkedPids: ReadonlySet<number> = new Set();
  return Effect.fn("WindowsProcessNames.read", { attributes: routineSpan })(function* (
    pids: ReadonlySet<number>,
  ) {
    if (pids.size === 0) return new Map<number, Image>();
    const now = yield* Clock.currentTimeMillis;
    if (expiresAt > now && [...pids].every((pid) => checkedPids.has(pid))) return cached;
    const next = new Map<number, Image>();
    const remember = () => {
      checkedPids = new Set(pids);
      cached = next;
      expiresAt = now + cacheTtlMs;
      return next;
    };

    const ffiNames = yield* readWindowsProcessNamesNative([...pids]);
    for (const [pid, name] of ffiNames) {
      next.set(pid, { name, startedAt: null });
    }
    const remaining = new Set([...pids].filter((pid) => !next.has(pid)));
    if (remaining.size === 0) return remember();

    const options = { timeout: Duration.seconds(2), maxOutputBytes: 4 * 1024 * 1024 };
    const native =
      nativeUnsupported || now < retryNativeAt ? Option.none<string>() : yield* nativePath;
    if (Option.isSome(native)) {
      const result = yield* runner
        .run({
          ...options,
          command: native.value,
          args: ["--process-names"],
          stdin: encodePids([...remaining]),
        })
        .pipe(Effect.option);
      if (
        Option.isNone(result) ||
        result.value.timedOut ||
        result.value.stdoutTruncated ||
        (result.value.code !== null && result.value.code !== 0)
      ) {
        retryNativeAt = now + 60_000;
      } else {
        const rows = decodeNative(result.value.stdout);
        if (Option.isSome(rows)) {
          for (const [pid, name, startedAt] of rows.value) {
            if (!remaining.has(pid)) continue;
            const previous = cached.get(pid);
            next.set(
              pid,
              startedAt !== null && previous?.startedAt === startedAt
                ? previous
                : { name: name.replace(/\.exe$/i, ""), startedAt },
            );
          }
          return remember();
        }
        // Older helpers speak only the telemetry protocol.
        nativeUnsupported = true;
      }
    }
    if ((yield* NativeBinding) !== null) {
      const table = yield* readWindowsProcessTableNative();
      if (table !== null) {
        for (const entry of table) {
          if (!remaining.has(entry.pid)) continue;
          const name = entry.name.replace(/\.exe$/i, "");
          if (name.length > 0) next.set(entry.pid, { name, startedAt: null });
        }
        return remember();
      }
    }
    const result = yield* runner
      .run({ ...options, command: tasklist, args: ["/FO", "CSV", "/NH"] })
      .pipe(Effect.option);
    if (
      Option.isNone(result) ||
      result.value.timedOut ||
      (result.value.code !== null && result.value.code !== 0)
    )
      return remember();
    for (const line of result.value.stdout.split(/\r?\n/)) {
      const match = /^"((?:[^"]|"")+)","(\d+)"/.exec(line.trim());
      if (match && !match[1]!.includes("\uFFFD") && remaining.has(Number(match[2]))) {
        next.set(Number(match[2]), {
          name: match[1]!.replace(/""/g, '"').replace(/\.exe$/i, ""),
          startedAt: null,
        });
      }
    }
    return remember();
  });
});
