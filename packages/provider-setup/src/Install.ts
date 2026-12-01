// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off -- Writes ISO timestamp in setup.json records.
// @effect-diagnostics globalTimers:off -- Bounded lock retry sleep in plain Promise setup helpers.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { CliRecipe } from "./Recipes.ts";
import { resolveLatest } from "./Releases.ts";
import { LifecycleError, type InstallRecord, type LifecycleRuntime } from "./Types.ts";

const SAFE_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const LOCK_TIMEOUT_MS = 120_000;
const LOCK_STALE_MS = 30 * 60_000;
const LOCK_POLL_MS = 25;
const EXTRACTION_SIZE_MULTIPLIER = 8;

// oxlint-disable-next-line checode/no-global-process-runtime -- Default host platform when caller omits explicit platform.
const hostPlatform = (): NodeJS.Platform => NodeOS.platform();

const isWindowsStylePath = (target: string): boolean =>
  /^[A-Za-z]:[\\/]/.test(target) || target.startsWith("\\\\");

const pathFor = (target: string): typeof NodePath.posix =>
  isWindowsStylePath(target) ? NodePath.win32 : NodePath;

export interface SetupDirs {
  /** In-app providers root: `<baseDir>/providers` (e.g. `D:\Checode\providers`). */
  readonly providersRoot: string;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new LifecycleError("cancelled", "Installation cancelled.");
  }
}

function assertSafeSegment(segment: string, label: string): string {
  if (!SAFE_ID_PATTERN.test(segment) || segment.includes("..")) {
    throw new LifecycleError("verify", `Invalid ${label}: ${segment}`);
  }
  return segment;
}

export function binDir(dirs: SetupDirs, cliId: string): string {
  return pathFor(dirs.providersRoot).join(
    dirs.providersRoot,
    "bin",
    assertSafeSegment(cliId, "cliId"),
  );
}

export function shimsDir(dirs: SetupDirs): string {
  return pathFor(dirs.providersRoot).join(dirs.providersRoot, "shims");
}

export function versionDir(dirs: SetupDirs, cliId: string, version: string): string {
  const p = pathFor(dirs.providersRoot);
  return p.join(binDir(dirs, cliId), "versions", assertSafeSegment(version, "version"));
}

function recordsPath(dirs: SetupDirs): string {
  return pathFor(dirs.providersRoot).join(dirs.providersRoot, "setup.json");
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new LifecycleError("cancelled", "Installation cancelled."));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new LifecycleError("cancelled", "Installation cancelled."));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const inProcessLocks = new Map<string, Promise<void>>();

/**
 * Acquires both an in-process queue and a cross-process atomic lockfile (`flag: "wx"`),
 * automatically reaping lockfiles left behind by dead processes.
 */
async function withProviderLock<T>(
  runtime: LifecycleRuntime,
  lockFilePath: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const p = pathFor(lockFilePath);
  const previous = inProcessLocks.get(lockFilePath) ?? Promise.resolve();
  let releaseInProcess!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = previous.then(() => currentGate);
  inProcessLocks.set(lockFilePath, chained);

  await previous;
  let holdsDiskLock = false;
  const nonce = NodeCrypto.randomUUID();
  try {
    assertNotAborted(signal);
    if (runtime.fs.exclusiveCreateFile) {
      runtime.fs.mkdir(p.dirname(lockFilePath));
      const deadline = Date.now() + LOCK_TIMEOUT_MS;
      while (true) {
        assertNotAborted(signal);
        const payload = JSON.stringify({
          pid: process.pid,
          nonce,
          createdAtMs: Date.now(),
        });
        if (runtime.fs.exclusiveCreateFile(lockFilePath, payload)) {
          holdsDiskLock = true;
          break;
        }
        const existingText = runtime.fs.readTextFile(lockFilePath);
        if (existingText !== undefined) {
          try {
            const parsed = JSON.parse(existingText) as {
              readonly pid?: unknown;
              readonly createdAtMs?: unknown;
            };
            const ownerPid = typeof parsed.pid === "number" ? parsed.pid : -1;
            const ageMs =
              typeof parsed.createdAtMs === "number" ? Date.now() - parsed.createdAtMs : 0;
            if ((ownerPid > 0 && !isProcessAlive(ownerPid)) || ageMs > LOCK_STALE_MS) {
              runtime.fs.remove(lockFilePath);
              continue;
            }
          } catch {
            runtime.fs.remove(lockFilePath);
            continue;
          }
        }
        if (Date.now() >= deadline) {
          throw new LifecycleError(
            "verify",
            `Timed out waiting for provider setup lock: ${lockFilePath}`,
          );
        }
        await sleep(LOCK_POLL_MS, signal);
      }
    }
    return await fn();
  } finally {
    if (holdsDiskLock) {
      try {
        const currentText = runtime.fs.readTextFile(lockFilePath);
        if (currentText === undefined || currentText.includes(nonce)) {
          runtime.fs.remove(lockFilePath);
        }
      } catch {}
    }
    releaseInProcess();
    if (inProcessLocks.get(lockFilePath) === chained) {
      inProcessLocks.delete(lockFilePath);
    }
  }
}

export function readInstallRecords(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
): Record<string, InstallRecord> {
  const text = runtime.fs.readTextFile(recordsPath(dirs));
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null
      ? { ...(parsed as Record<string, InstallRecord>) }
      : {};
  } catch {
    return {};
  }
}

function writeInstallRecordsAtomically(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  records: Record<string, InstallRecord>,
): void {
  const p = pathFor(dirs.providersRoot);
  runtime.fs.mkdir(dirs.providersRoot);
  const target = recordsPath(dirs);
  const serialized = `${JSON.stringify(records, null, 2)}\n`;
  if (runtime.fs.rename) {
    const temp = p.join(
      dirs.providersRoot,
      `.setup.json.${process.pid}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`,
    );
    try {
      runtime.fs.writeFile(temp, serialized);
      runtime.fs.rename(temp, target);
      return;
    } finally {
      runtime.fs.remove(temp);
    }
  }
  runtime.fs.writeFile(target, serialized);
}

/**
 * Serializes `setup.json` updates across fibers and OS processes:
 * locks `setup.json.lock`, re-reads latest records, merges via `mutator`, and writes atomically.
 */
export async function mutateInstallRecords(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  mutator: (records: Record<string, InstallRecord>) => void,
  signal?: AbortSignal,
): Promise<Record<string, InstallRecord>> {
  const lockPath = `${recordsPath(dirs)}.lock`;
  return withProviderLock(
    runtime,
    lockPath,
    async () => {
      const latest = readInstallRecords(runtime, dirs);
      mutator(latest);
      writeInstallRecordsAtomically(runtime, dirs, latest);
      return latest;
    },
    signal,
  );
}

/**
 * Sweeps abandoned `.staging-<ver>-<pid>-*` and `.rollback-<pid>-*` directories left by crashed processes.
 */
export function sweepStaleProviderStaging(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  cliId: string,
): number {
  const p = pathFor(dirs.providersRoot);
  const providerRoot = binDir(dirs, cliId);
  let swept = 0;
  for (const dirToScan of [providerRoot, p.join(providerRoot, "versions")]) {
    for (const entry of runtime.fs.readDir(dirToScan)) {
      const stagingMatch = /^\.staging-.+-(\d+)(?:-[a-zA-Z0-9]+)?$/.exec(entry);
      const rollbackMatch = /^.+\.rollback-(\d+)(?:-[a-zA-Z0-9]+)?$/.exec(entry);
      const pidText = stagingMatch?.[1] ?? rollbackMatch?.[1];
      if (pidText === undefined) continue;
      const ownerPid = Number(pidText);
      if (ownerPid === process.pid || isProcessAlive(ownerPid)) continue;
      runtime.fs.remove(p.join(dirToScan, entry));
      swept += 1;
    }
  }
  return swept;
}

function effectiveBinaryPath(recipe: CliRecipe, platform: NodeJS.Platform): string {
  return recipe.binaryPathFor ? recipe.binaryPathFor(platform) : recipe.binaryPath;
}

function effectiveArchiveKind(recipe: CliRecipe, platform: NodeJS.Platform): CliRecipe["archive"] {
  return recipe.archiveFor ? recipe.archiveFor(platform) : recipe.archive;
}

export function installedExecutable(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  recipe: CliRecipe,
  platform: NodeJS.Platform = isWindowsStylePath(dirs.providersRoot) ? "win32" : hostPlatform(),
): string | undefined {
  const record = readInstallRecords(runtime, dirs)[recipe.id];
  if (record === undefined) return undefined;
  const root = versionDir(dirs, recipe.id, record.version);
  const candidates = [
    effectiveBinaryPath(recipe, platform),
    recipe.binaryPath,
    ...(recipe.binaryCandidates ?? []),
  ];
  for (const rel of candidates) {
    const found = findInstalledBinary(root, rel, runtime);
    if (found !== undefined) return found;
  }
  return undefined;
}

function writeInAppShim(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  recipe: CliRecipe,
  executablePath: string,
): void {
  const p = pathFor(dirs.providersRoot);
  const dir = shimsDir(dirs);
  runtime.fs.mkdir(dir);
  const isJs = /\.(?:m|c)?js$/i.test(executablePath);
  if (isWindowsStylePath(dirs.providersRoot)) {
    const shimPath = p.join(dir, `${recipe.commandName}.cmd`);
    const escapedExe = executablePath.replace(/"/g, '""');
    const body = isJs
      ? `@echo off\r\nsetlocal\r\nif defined CHECODE_NODE_EXE (\r\n  "%CHECODE_NODE_EXE%" "${escapedExe}" %*\r\n) else (\r\n  node "${escapedExe}" %*\r\n)\r\n`
      : `@echo off\r\n"${escapedExe}" %*\r\n`;
    runtime.fs.writeFile(shimPath, body);
  } else {
    const shimPath = p.join(dir, recipe.commandName);
    const sq = `'${executablePath.replace(/'/g, `'\\''`)}'`;
    const body = isJs
      ? `#!/bin/sh\nexec "\${CHECODE_NODE_EXE:-node}" ${sq} "$@"\n`
      : `#!/bin/sh\nexec ${sq} "$@"\n`;
    runtime.fs.writeFile(shimPath, body);
    runtime.fs.chmod?.(shimPath, 0o755);
  }
}

function normalizeComparablePath(target: string): string {
  const win = isWindowsStylePath(target);
  const resolved = (win ? NodePath.win32 : NodePath).resolve(target);
  return win ? resolved.toLowerCase() : resolved;
}

export function assertNotProtectedManagedBinary(
  dirs: SetupDirs,
  recipe: CliRecipe,
  protectedBinaryPaths?: ReadonlyArray<string>,
): void {
  if (!protectedBinaryPaths || protectedBinaryPaths.length === 0) return;
  const win = isWindowsStylePath(dirs.providersRoot);
  const sep = win ? "\\" : "/";
  const managedPrefix = `${normalizeComparablePath(binDir(dirs, recipe.id))}${sep}`;
  const normalizedRoot = normalizeComparablePath(binDir(dirs, recipe.id));
  for (const rawProtected of protectedBinaryPaths) {
    const trimmed = rawProtected.trim();
    if (!trimmed) continue;
    const candidate = normalizeComparablePath(trimmed);
    if (candidate === normalizedRoot || candidate.startsWith(managedPrefix)) {
      throw new LifecycleError(
        "verify",
        `Cannot remove ${recipe.displayName} while an active session is using ${trimmed}.`,
      );
    }
  }
}

export async function removeRecipeInstallation(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  recipe: CliRecipe,
  options?: {
    readonly protectedBinaryPaths?: ReadonlyArray<string> | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<void> {
  assertNotProtectedManagedBinary(dirs, recipe, options?.protectedBinaryPaths);
  const p = pathFor(dirs.providersRoot);
  runtime.fs.remove(binDir(dirs, recipe.id));
  const sDir = shimsDir(dirs);
  runtime.fs.remove(p.join(sDir, recipe.commandName));
  runtime.fs.remove(p.join(sDir, `${recipe.commandName}.cmd`));
  await mutateInstallRecords(
    runtime,
    dirs,
    (records) => {
      delete records[recipe.id];
    },
    options?.signal,
  );
}

async function downloadCapped(
  url: string,
  runtime: LifecycleRuntime,
  maxBytes: number,
  targetPath: string,
  onProgress: (received: number, total: number | null) => void,
  signal?: AbortSignal,
): Promise<void> {
  assertNotAborted(signal);
  const p = pathFor(targetPath);
  let response: Awaited<ReturnType<LifecycleRuntime["fetch"]>>;
  try {
    response = await runtime.fetch(url, {
      redirect: "follow",
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new LifecycleError("cancelled", "Download cancelled.");
    }
    throw new LifecycleError("fetch", "Failed to connect to release server.");
  }
  if (!response.ok || response.body === null) {
    throw new LifecycleError("fetch", `Download failed (HTTP ${response.status}).`);
  }
  const rawLen = response.headers.get("content-length");
  const declared = rawLen ? Number(rawLen) : 0;
  if (declared > maxBytes) {
    throw new LifecycleError("verify", `Asset exceeds size cap (${maxBytes} bytes).`);
  }
  const totalBytes = declared > 0 && Number.isFinite(declared) ? declared : null;
  runtime.fs.remove(targetPath);
  runtime.fs.mkdir(p.dirname(targetPath));
  const writer = runtime.fs.writeStream(targetPath);
  let received = 0;
  try {
    for await (const chunk of response.body) {
      assertNotAborted(signal);
      received += chunk.byteLength;
      if (received > maxBytes) {
        throw new LifecycleError("verify", "Download exceeded size cap; aborted.");
      }
      onProgress(received, totalBytes);
      await writer.write(chunk);
    }
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
      throw new LifecycleError("cancelled", "Download cancelled.");
    }
    throw err;
  } finally {
    await writer.end().catch(() => undefined);
  }
}

async function extract(
  archive: CliRecipe["archive"],
  archivePath: string,
  targetDir: string,
  tmpDir: string,
  runtime: LifecycleRuntime,
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<void> {
  assertNotAborted(signal);
  runtime.fs.mkdir(targetDir);
  runtime.fs.mkdir(tmpDir);
  const isolatedEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    TMP: tmpDir,
    TEMP: tmpDir,
    TMPDIR: tmpDir,
    CHECODE_ARCHIVE_PATH: archivePath,
    CHECODE_DEST_DIR: targetDir,
  };
  const result =
    archive === "tar-gz"
      ? await runtime.spawn({
          command: "tar",
          args: ["-xzf", archivePath, "-C", targetDir],
          env: isolatedEnv,
          signal,
          timeoutMs: 600_000,
        })
      : archive === "zip"
        ? platform === "win32"
          ? await runtime.spawn({
              command: "powershell.exe",
              args: [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "Expand-Archive -LiteralPath $env:CHECODE_ARCHIVE_PATH -DestinationPath $env:CHECODE_DEST_DIR -Force",
              ],
              env: isolatedEnv,
              signal,
              timeoutMs: 600_000,
            })
          : await runtime.spawn({
              command: "unzip",
              args: ["-oq", archivePath, "-d", targetDir],
              env: isolatedEnv,
              signal,
              timeoutMs: 600_000,
            })
        : await runtime.spawn({
            command: "msiexec.exe",
            args: ["/a", archivePath, "/qn", `TARGETDIR=${targetDir}`],
            env: isolatedEnv,
            signal,
            timeoutMs: 600_000,
          });
  if (signal?.aborted || result.aborted) {
    throw new LifecycleError("cancelled", "Extraction cancelled.");
  }
  if (result.timedOut || result.exitCode !== 0) {
    throw new LifecycleError(
      "extract",
      `Archive extraction failed (${archive}, exit=${result.exitCode ?? "signal"}).`,
    );
  }
}

/**
 * Inspects an extracted staging directory for path traversal, escaping symlinks, and
 * decompression-bomb size blowups before committing into `versions/<ver>`.
 */
function validateExtractedStagingTree(
  stagingDir: string,
  runtime: LifecycleRuntime,
  maxExtractedBytes: number,
): void {
  const p = pathFor(stagingDir);
  const win = isWindowsStylePath(stagingDir);
  const sep = win ? "\\" : "/";
  const rootResolved = normalizeComparablePath(stagingDir);
  const rootPrefix = `${rootResolved}${sep}`;
  let totalBytes = 0;
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: stagingDir, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth > 32) {
      throw new LifecycleError(
        "verify",
        "Extracted archive directory nesting exceeds safety limit.",
      );
    }
    for (const entry of runtime.fs.readDir(current.dir)) {
      if (entry === "." || entry === ".." || entry.includes("/") || entry.includes("\\")) {
        throw new LifecycleError("verify", `Unsafe archive entry name: ${entry}`);
      }
      const full = p.join(current.dir, entry);
      const normalizedFull = normalizeComparablePath(full);
      if (normalizedFull !== rootResolved && !normalizedFull.startsWith(rootPrefix)) {
        throw new LifecycleError("verify", `Archive entry escaped staging root: ${entry}`);
      }
      if (runtime.fs.isSymbolicLink?.(full)) {
        const linkTarget = runtime.fs.readLink?.(full);
        if (linkTarget === undefined || p.isAbsolute(linkTarget)) {
          throw new LifecycleError(
            "verify",
            `Refusing absolute symbolic link in archive: ${entry}`,
          );
        }
        const resolvedLink = normalizeComparablePath(p.resolve(current.dir, linkTarget));
        if (resolvedLink !== rootResolved && !resolvedLink.startsWith(rootPrefix)) {
          throw new LifecycleError(
            "verify",
            `Refusing symbolic link escaping archive root: ${entry} -> ${linkTarget}`,
          );
        }
        continue;
      }
      if (runtime.fs.isFile(full)) {
        totalBytes += runtime.fs.fileSize(full) ?? 0;
        if (totalBytes > maxExtractedBytes) {
          throw new LifecycleError(
            "verify",
            `Extracted archive exceeds uncompressed size cap (${maxExtractedBytes} bytes).`,
          );
        }
      } else {
        queue.push({ dir: full, depth: current.depth + 1 });
      }
    }
  }
}

function copyTreeFallback(sourceDir: string, targetDir: string, runtime: LifecycleRuntime): void {
  const p = pathFor(sourceDir);
  runtime.fs.mkdir(targetDir);
  for (const entry of runtime.fs.readDir(sourceDir)) {
    const src = p.join(sourceDir, entry);
    const dst = p.join(targetDir, entry);
    if (runtime.fs.isFile(src)) {
      const content = runtime.fs.readTextFile(src) ?? "";
      runtime.fs.writeFile(dst, content);
    } else {
      copyTreeFallback(src, dst, runtime);
    }
  }
}

/** True breadth-first search bounded by directory tree depth (`maxDepth = 6`). */
export function findInstalledBinary(
  root: string,
  relativePath: string,
  runtime: LifecycleRuntime,
): string | undefined {
  const p = pathFor(root);
  const normalizedRel = relativePath.split(/[\\/]+/);
  const direct = p.join(root, ...normalizedRel);
  if (runtime.fs.isFile(direct)) return direct;
  const targetName = p.basename(direct).toLowerCase();
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (item.depth >= 6) continue;
    for (const entry of runtime.fs.readDir(item.dir)) {
      const full = p.join(item.dir, entry);
      if (runtime.fs.isFile(full)) {
        if (entry.toLowerCase() === targetName) return full;
      } else {
        queue.push({ dir: full, depth: item.depth + 1 });
      }
    }
  }
  return undefined;
}

/** Transactional recipe installer with cross-process locking, single staging extract, and rollback. */
export async function installRecipe(
  recipe: CliRecipe,
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  options?: {
    baseUrlOverride?: string | undefined;
    platform?: NodeJS.Platform | undefined;
    arch?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    signal?: AbortSignal | undefined;
    onProgress?: ((receivedBytes: number, totalBytes: number | null) => void) | undefined;
    onPhaseChange?: ((phase: "downloading" | "verifying" | "extracting") => void) | undefined;
  },
): Promise<InstallRecord> {
  assertNotAborted(options?.signal);
  const platform =
    options?.platform ?? (isWindowsStylePath(dirs.providersRoot) ? "win32" : hostPlatform());
  const baseEnv = options?.env ?? process.env;
  const p = pathFor(dirs.providersRoot);

  sweepStaleProviderStaging(runtime, dirs, recipe.id);

  const asset = await resolveLatest(recipe, runtime, {
    baseUrlOverride: options?.baseUrlOverride,
    platform,
    arch: options?.arch,
    signal: options?.signal,
  });
  assertSafeSegment(asset.version, "version");
  const binRel = effectiveBinaryPath(recipe, platform);
  const archiveKind = effectiveArchiveKind(recipe, platform);
  if (archiveKind === "plain") {
    throw new LifecycleError("unsupported", `${recipe.displayName} has no installable archive.`);
  }

  const versionLockPath = p.join(binDir(dirs, recipe.id), `.install-${asset.version}.lock`);
  return withProviderLock(
    runtime,
    versionLockPath,
    async () => {
      assertNotAborted(options?.signal);
      const existing = readInstallRecords(runtime, dirs)[recipe.id];
      if (existing !== undefined && existing.version === asset.version) {
        const executable = installedExecutable(runtime, dirs, recipe, platform);
        if (executable !== undefined) {
          writeInAppShim(runtime, dirs, recipe, executable);
          return existing;
        }
      }

      const nonce = NodeCrypto.randomUUID().slice(0, 8);
      const tmpDir = p.join(dirs.providersRoot, "tmp");
      const targetDir = versionDir(dirs, recipe.id, asset.version);
      const stagingDir = p.join(
        binDir(dirs, recipe.id),
        `.staging-${asset.version}-${process.pid}-${nonce}`,
      );
      const rollbackDir = `${targetDir}.rollback-${process.pid}-${nonce}`;
      const ext = archiveKind === "msi" ? ".msi" : archiveKind === "zip" ? ".zip" : ".tar.gz";
      const archivePath = p.join(
        tmpDir,
        `${recipe.id}-${asset.version}-${process.pid}-${nonce}${ext}`,
      );

      try {
        options?.onPhaseChange?.("downloading");
        await downloadCapped(
          asset.url,
          runtime,
          recipe.maxDownloadBytes,
          archivePath,
          options?.onProgress ?? (() => {}),
          options?.signal,
        );
        assertNotAborted(options?.signal);

        options?.onPhaseChange?.("verifying");
        const actualDigest = await runtime.hashFile(archivePath, asset.digest.algorithm);
        if (actualDigest.toLowerCase() !== asset.digest.value.toLowerCase()) {
          throw new LifecycleError("verify", "Checksum mismatch on downloaded CLI archive.");
        }
        assertNotAborted(options?.signal);

        options?.onPhaseChange?.("extracting");
        runtime.fs.remove(stagingDir);
        await extract(
          archiveKind,
          archivePath,
          stagingDir,
          tmpDir,
          runtime,
          platform,
          baseEnv,
          options?.signal,
        );
        assertNotAborted(options?.signal);

        validateExtractedStagingTree(
          stagingDir,
          runtime,
          recipe.maxDownloadBytes * EXTRACTION_SIZE_MULTIPLIER,
        );

        const candidates = [binRel, recipe.binaryPath, ...(recipe.binaryCandidates ?? [])];
        let stagedExe: string | undefined;
        for (const rel of candidates) {
          stagedExe = findInstalledBinary(stagingDir, rel, runtime);
          if (stagedExe !== undefined) break;
        }
        if (stagedExe === undefined) {
          throw new LifecycleError("extract", `Extracted archive did not contain ${binRel}.`);
        }
        assertNotAborted(options?.signal);

        const hadExistingTarget =
          runtime.fs.exists?.(targetDir) ?? runtime.fs.readDir(targetDir).length > 0;
        let movedTargetToRollback = false;
        let committedTarget = false;
        try {
          if (hadExistingTarget) {
            runtime.fs.remove(rollbackDir);
            if (runtime.fs.rename) {
              runtime.fs.rename(targetDir, rollbackDir);
              movedTargetToRollback = true;
            } else {
              runtime.fs.remove(targetDir);
            }
          }
          runtime.fs.mkdir(p.dirname(targetDir));
          if (runtime.fs.rename) {
            runtime.fs.rename(stagingDir, targetDir);
          } else {
            copyTreeFallback(stagingDir, targetDir, runtime);
          }
          committedTarget = true;

          let finalExe: string | undefined;
          for (const rel of candidates) {
            finalExe = findInstalledBinary(targetDir, rel, runtime);
            if (finalExe !== undefined) break;
          }
          if (finalExe === undefined) {
            throw new LifecycleError("extract", `Installed directory did not contain ${binRel}.`);
          }
          if (!isWindowsStylePath(dirs.providersRoot)) {
            runtime.fs.chmod?.(finalExe, 0o755);
          }

          const record: InstallRecord = {
            version: asset.version,
            sha256: asset.digest.value,
            installedAt: new Date().toISOString(),
          };
          await mutateInstallRecords(
            runtime,
            dirs,
            (records) => {
              records[recipe.id] = record;
            },
            options?.signal,
          );
          writeInAppShim(runtime, dirs, recipe, finalExe);
          if (movedTargetToRollback) {
            runtime.fs.remove(rollbackDir);
          }
          return record;
        } catch (commitError) {
          if (movedTargetToRollback) {
            try {
              if (committedTarget) runtime.fs.remove(targetDir);
              runtime.fs.rename?.(rollbackDir, targetDir);
            } catch {}
          }
          throw commitError;
        }
      } finally {
        runtime.fs.remove(archivePath);
        runtime.fs.remove(stagingDir);
      }
    },
    options?.signal,
  );
}
