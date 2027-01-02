// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off -- Writes ISO timestamp in setup.json records and transaction journals.
// @effect-diagnostics globalTimers:off -- Bounded lock retry sleep in plain Promise setup helpers.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import { pathForRoot as pathFor } from "@cheche/shared/NodePath";
import { isWindowsAbsolutePath as isWindowsStylePath } from "@cheche/shared/path";
import { isProcessAlive } from "@cheche/shared/windowsProcessAlive";
import { MAX_ARCHIVE_ENTRIES, validateArchiveEntryPath } from "./Archive.ts";
import type { CliRecipe } from "./Recipes.ts";
import { resolveLatest } from "./Releases.ts";
import {
  LifecycleError,
  type InstallRecord,
  type LifecycleRuntime,
  type ReleaseAsset,
} from "./Types.ts";

const SAFE_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;
const LOCK_TIMEOUT_MS = 120_000;
const LOCK_UNKNOWN_PID_STALE_MS = 30 * 60_000;
const LOCK_CORRUPT_GRACE_MS = 2_000;
const LOCK_POLL_MS = 25;
const EXTRACTION_SIZE_MULTIPLIER = 8;

// oxlint-disable-next-line checode/no-global-process-runtime -- Default host platform when caller omits explicit platform.
const hostPlatform = (): NodeJS.Platform => NodeOS.platform();

export interface SetupDirs {
  /** In-app providers root: `<baseDir>/providers` (e.g. `D:\Checode\providers`). */
  readonly providersRoot: string;
}

interface ProviderInstallTransaction {
  readonly schemaVersion: 1;
  readonly cliId: string;
  readonly commandName: string;
  readonly binaryCandidates: readonly string[];
  readonly targetVersion: string;
  readonly targetSha256: string;
  readonly installedAt: string;
  readonly targetDir: string;
  readonly stagingDir: string;
  readonly rollbackDir: string | null;
  readonly previousRecord: InstallRecord | null;
  readonly stage: "prepared" | "target-swapped" | "records-committed";
  readonly pid: number;
  readonly updatedAtMs: number;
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

function locksDir(dirs: SetupDirs): string {
  return pathFor(dirs.providersRoot).join(dirs.providersRoot, "locks");
}

function providerLockPath(dirs: SetupDirs, cliId: string): string {
  return pathFor(dirs.providersRoot).join(
    locksDir(dirs),
    `${assertSafeSegment(cliId, "cliId")}.lock`,
  );
}

function recordsLockPath(dirs: SetupDirs): string {
  return pathFor(dirs.providersRoot).join(locksDir(dirs), "setup-json.lock");
}

function transactionJournalPath(dirs: SetupDirs, cliId: string): string {
  return pathFor(dirs.providersRoot).join(
    locksDir(dirs),
    `${assertSafeSegment(cliId, "cliId")}.txn.json`,
  );
}

export function versionDir(dirs: SetupDirs, cliId: string, version: string): string {
  const p = pathFor(dirs.providersRoot);
  return p.join(binDir(dirs, cliId), "versions", assertSafeSegment(version, "version"));
}

function recordsPath(dirs: SetupDirs): string {
  return pathFor(dirs.providersRoot).join(dirs.providersRoot, "setup.json");
}

function directoryExists(runtime: LifecycleRuntime, targetPath: string): boolean {
  if (runtime.fs.exists) return runtime.fs.exists(targetPath);
  return runtime.fs.readDir(targetPath).length > 0;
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

function normalizeLockKey(lockFilePath: string): string {
  const normalized = pathFor(lockFilePath).normalize(lockFilePath);
  return isWindowsStylePath(normalized) || hostPlatform() === "win32"
    ? normalized.toLowerCase()
    : normalized;
}

/**
 * Removes a stale lockfile only while holding a sidecar `.reap` lock and verifying the target
 * contents have not changed since inspection, preventing two waiters from deleting a newly
 * acquired live lockfile.
 */
function tryReapStaleLock(
  runtime: LifecycleRuntime,
  lockFilePath: string,
  expectedText: string,
): boolean {
  if (!runtime.fs.exclusiveCreateFile) return false;
  const reapPath = `${lockFilePath}.reap`;
  if (!runtime.fs.exclusiveCreateFile(reapPath, String(process.pid))) {
    return false;
  }
  try {
    if (runtime.fs.readTextFile(lockFilePath) === expectedText) {
      runtime.fs.remove(lockFilePath);
      return true;
    }
    return false;
  } finally {
    try {
      runtime.fs.remove(reapPath);
    } catch {}
  }
}

/**
 * Acquires both an in-process queue and a cross-process atomic lockfile (`flag: "wx"`).
 * Never evicts a lock owned by a live PID regardless of age, and waits past a grace window
 * before reaping corrupt/unparseable lockfiles so concurrent writers cannot be raced.
 */
async function withProviderLock<T>(
  runtime: LifecycleRuntime,
  lockFilePath: string,
  fn: () => Promise<T>,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly isPidAlive?: ((pid: number) => boolean) | undefined;
    readonly now?: (() => number) | undefined;
    readonly onBusy?: () => T;
  },
): Promise<T> {
  const signal = options?.signal;
  const checkAlive = options?.isPidAlive ?? isProcessAlive;
  const nowFn = options?.now ?? Date.now;
  const p = pathFor(lockFilePath);
  const lockKey = normalizeLockKey(lockFilePath);
  const previous = inProcessLocks.get(lockKey);
  if (previous && options?.onBusy) return options.onBusy();
  let releaseInProcess!: () => void;
  const currentGate = new Promise<void>((resolve) => {
    releaseInProcess = resolve;
  });
  const chained = previous ? previous.then(() => currentGate) : currentGate;
  inProcessLocks.set(lockKey, chained);

  await previous;
  let holdsDiskLock = false;
  const nonce = NodeCrypto.randomUUID();
  try {
    assertNotAborted(signal);
    if (runtime.fs.exclusiveCreateFile) {
      runtime.fs.mkdir(p.dirname(lockFilePath));
      const deadline = nowFn() + LOCK_TIMEOUT_MS;
      let corruptSinceMs: number | undefined;
      while (true) {
        assertNotAborted(signal);
        const payload = JSON.stringify({
          pid: process.pid,
          nonce,
          createdAtMs: nowFn(),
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
            corruptSinceMs = undefined;
            const ownerPid =
              typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) ? parsed.pid : -1;
            const ageMs = typeof parsed.createdAtMs === "number" ? nowFn() - parsed.createdAtMs : 0;
            if (ownerPid > 0) {
              if (!checkAlive(ownerPid) && tryReapStaleLock(runtime, lockFilePath, existingText)) {
                continue;
              }
            } else if (
              ageMs > LOCK_UNKNOWN_PID_STALE_MS &&
              tryReapStaleLock(runtime, lockFilePath, existingText)
            ) {
              continue;
            }
          } catch {
            corruptSinceMs ??= nowFn();
            if (
              nowFn() - corruptSinceMs >= LOCK_CORRUPT_GRACE_MS &&
              tryReapStaleLock(runtime, lockFilePath, existingText)
            ) {
              corruptSinceMs = undefined;
              continue;
            }
          }
        }
        if (options?.onBusy) return options.onBusy();
        if (nowFn() >= deadline) {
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
    if (inProcessLocks.get(lockKey) === chained) {
      inProcessLocks.delete(lockKey);
    }
  }
}

const TRANSIENT_RENAME_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function isTransientWindowsRenameError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && TRANSIENT_RENAME_ERROR_CODES.has(code);
}

async function renameWithWindowsRetry(
  runtime: LifecycleRuntime,
  fromPath: string,
  toPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const rename = runtime.fs.rename;
  if (!rename) return;
  const delaysMs = isWindowsStylePath(toPath) ? [25, 75, 150, 300, 500] : [];
  let attempt = 0;
  while (true) {
    try {
      rename(fromPath, toPath);
      return;
    } catch (error) {
      const delay = delaysMs[attempt];
      if (delay === undefined || !isTransientWindowsRenameError(error)) {
        throw error;
      }
      assertNotAborted(signal);
      await new Promise((resolve) => setTimeout(resolve, delay));
      attempt += 1;
    }
  }
}

function writeJsonAtomically(runtime: LifecycleRuntime, targetPath: string, value: unknown): void {
  const p = pathFor(targetPath);
  const dir = p.dirname(targetPath);
  runtime.fs.mkdir(dir);
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  if (runtime.fs.rename) {
    const temp = p.join(
      dir,
      `.${p.basename(targetPath)}.${process.pid}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`,
    );
    try {
      runtime.fs.writeFile(temp, serialized);
      try {
        runtime.fs.rename(temp, targetPath);
      } catch (error) {
        if (!isWindowsStylePath(targetPath) || !isTransientWindowsRenameError(error)) {
          throw error;
        }
        // Fallback direct write when a concurrent reader transiently locks rename on Windows.
        runtime.fs.writeFile(targetPath, serialized);
      }
      return;
    } finally {
      runtime.fs.remove(temp);
    }
  }
  runtime.fs.writeFile(targetPath, serialized);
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
  writeJsonAtomically(runtime, recordsPath(dirs), records);
}

/**
 * Serializes `setup.json` updates across fibers and OS processes via `<providersRoot>/locks/setup-json.lock`:
 * re-reads latest records, merges via `mutator`, and writes atomically.
 */
export async function mutateInstallRecords(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  mutator: (records: Record<string, InstallRecord>) => void,
  signal?: AbortSignal,
): Promise<Record<string, InstallRecord>> {
  return withProviderLock(
    runtime,
    recordsLockPath(dirs),
    async () => {
      const latest = readInstallRecords(runtime, dirs);
      mutator(latest);
      writeInstallRecordsAtomically(runtime, dirs, latest);
      return latest;
    },
    { signal },
  );
}

function writeInAppShimByName(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  commandName: string,
  executablePath: string,
): void {
  const p = pathFor(dirs.providersRoot);
  const dir = shimsDir(dirs);
  runtime.fs.mkdir(dir);
  const isJs = /\.(?:m|c)?js$/i.test(executablePath);
  if (isWindowsStylePath(dirs.providersRoot)) {
    const shimPath = p.join(dir, `${commandName}.cmd`);
    const escapedExe = executablePath.replace(/"/g, '""');
    const body = isJs
      ? `@echo off\r\nsetlocal\r\nif defined CHECODE_NODE_EXE (\r\n  "%CHECODE_NODE_EXE%" "${escapedExe}" %*\r\n) else (\r\n  node "${escapedExe}" %*\r\n)\r\n`
      : `@echo off\r\n"${escapedExe}" %*\r\n`;
    runtime.fs.writeFile(shimPath, body);
  } else {
    const shimPath = p.join(dir, commandName);
    const sq = `'${executablePath.replace(/'/g, `'\\''`)}'`;
    const body = isJs
      ? `#!/bin/sh\nexec "\${CHECODE_NODE_EXE:-node}" ${sq} "$@"\n`
      : `#!/bin/sh\nexec ${sq} "$@"\n`;
    runtime.fs.writeFile(shimPath, body);
    runtime.fs.chmod?.(shimPath, 0o755);
  }
}

function removeInAppShimByName(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  commandName: string,
): void {
  const p = pathFor(dirs.providersRoot);
  const sDir = shimsDir(dirs);
  runtime.fs.remove(p.join(sDir, commandName));
  runtime.fs.remove(p.join(sDir, `${commandName}.cmd`));
}

function writeInAppShim(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  recipe: CliRecipe,
  executablePath: string,
): void {
  writeInAppShimByName(runtime, dirs, recipe.commandName, executablePath);
}

function findFirstBinaryCandidate(
  rootDir: string,
  candidates: readonly string[],
  runtime: LifecycleRuntime,
): string | undefined {
  for (const rel of candidates) {
    const found = findInstalledBinary(rootDir, rel, runtime);
    if (found !== undefined) return found;
  }
  return undefined;
}

function writeTransactionJournal(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  txn: ProviderInstallTransaction,
): void {
  writeJsonAtomically(runtime, transactionJournalPath(dirs, txn.cliId), txn);
}

function readTransactionJournal(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  cliId: string,
): ProviderInstallTransaction | undefined {
  const raw = runtime.fs.readTextFile(transactionJournalPath(dirs, cliId));
  if (raw === undefined) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ProviderInstallTransaction>;
    if (
      parsed.schemaVersion === 1 &&
      typeof parsed.cliId === "string" &&
      typeof parsed.targetVersion === "string" &&
      typeof parsed.targetDir === "string" &&
      typeof parsed.stagingDir === "string" &&
      typeof parsed.commandName === "string" &&
      Array.isArray(parsed.binaryCandidates) &&
      (parsed.stage === "prepared" ||
        parsed.stage === "target-swapped" ||
        parsed.stage === "records-committed")
    ) {
      return parsed as ProviderInstallTransaction;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reconciles any interrupted transaction journal left by a crashed process:
 * - `records-committed` with valid binary -> rolls forward (ensures shim, removes `.rollback` & `.staging`).
 * - `prepared` / `target-swapped` (or missing binary) -> rolls back (restores `.rollback -> targetDir` and `setup.json`).
 */
async function recoverProviderTransaction(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  cliId: string,
  options?: { readonly isPidAlive?: ((pid: number) => boolean) | undefined },
): Promise<boolean> {
  const journalFile = transactionJournalPath(dirs, cliId);
  const txn = readTransactionJournal(runtime, dirs, cliId);
  if (txn === undefined) {
    return false;
  }
  const checkAlive = options?.isPidAlive ?? isProcessAlive;
  if (txn.pid === process.pid || (txn.pid > 0 && checkAlive(txn.pid))) {
    return false;
  }

  if (txn.stage === "records-committed") {
    const committedExe = findFirstBinaryCandidate(txn.targetDir, txn.binaryCandidates, runtime);
    if (committedExe !== undefined) {
      if (!isWindowsStylePath(dirs.providersRoot)) {
        runtime.fs.chmod?.(committedExe, 0o755);
      }
      writeInAppShimByName(runtime, dirs, txn.commandName, committedExe);
      if (txn.rollbackDir !== null) runtime.fs.remove(txn.rollbackDir);
      runtime.fs.remove(txn.stagingDir);
      runtime.fs.remove(journalFile);
      return true;
    }
  }

  // Roll back incomplete transaction
  if (txn.rollbackDir !== null && directoryExists(runtime, txn.rollbackDir)) {
    runtime.fs.remove(txn.targetDir);
    if (runtime.fs.rename) {
      runtime.fs.rename(txn.rollbackDir, txn.targetDir);
    } else {
      copyTreeFallback(txn.rollbackDir, txn.targetDir, runtime);
      runtime.fs.remove(txn.rollbackDir);
    }
  } else if (txn.previousRecord === null || txn.previousRecord.version !== txn.targetVersion) {
    runtime.fs.remove(txn.targetDir);
  }

  if (txn.previousRecord === null) {
    removeInAppShimByName(runtime, dirs, txn.commandName);
  } else {
    const restoredRoot = versionDir(dirs, cliId, txn.previousRecord.version);
    const restoredExe = findFirstBinaryCandidate(restoredRoot, txn.binaryCandidates, runtime);
    if (restoredExe !== undefined) {
      writeInAppShimByName(runtime, dirs, txn.commandName, restoredExe);
    }
  }
  await mutateInstallRecords(runtime, dirs, (records) => {
    if (txn.previousRecord === null) delete records[cliId];
    else records[cliId] = txn.previousRecord;
  });
  runtime.fs.remove(txn.stagingDir);
  runtime.fs.remove(journalFile);
  return true;
}

interface StaleInstallFile {
  readonly path: string;
  readonly restoreTo?: string;
}

function abandonedInstallFiles(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  cliId: string,
  isAlive: (pid: number) => boolean,
): StaleInstallFile[] {
  const p = pathFor(dirs.providersRoot);
  const root = binDir(dirs, cliId);
  const stale: StaleInstallFile[] = [];
  const abandoned = (pid: string) => Number(pid) !== process.pid && !isAlive(Number(pid));
  for (const dir of [root, p.join(root, "versions")]) {
    for (const name of runtime.fs.readDir(dir)) {
      const stagingPid = /^\.staging-.+?-(\d+)(?:-[a-zA-Z0-9]+)?$/.exec(name)?.[1];
      if (stagingPid && abandoned(stagingPid)) stale.push({ path: p.join(dir, name) });
      const rollback = /^(.+)\.rollback-(\d+)(?:-[a-zA-Z0-9]+)?$/.exec(name);
      if (rollback?.[1] && rollback[2] && abandoned(rollback[2])) {
        stale.push({ path: p.join(dir, name), restoreTo: p.join(dir, rollback[1]) });
      }
    }
  }
  const tmp = p.join(dirs.providersRoot, "tmp");
  for (const name of runtime.fs.readDir(tmp)) {
    if (!name.startsWith(cliId + "-")) continue;
    const pid = /-(\d+)-[a-f0-9]{8}\.(?:tar\.gz|zip|msi|bin|exe)$/i.exec(name)?.[1];
    if (pid && abandoned(pid)) {
      const file = p.join(tmp, name);
      if (runtime.fs.isFile(file)) stale.push({ path: file });
    }
  }
  return stale;
}

async function sweepUnderProviderLock(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  cliId: string,
  isAlive = isProcessAlive,
): Promise<number> {
  const recovered = await recoverProviderTransaction(runtime, dirs, cliId, { isPidAlive: isAlive });
  const stale = abandonedInstallFiles(runtime, dirs, cliId, isAlive);
  for (const file of stale) {
    if (file.restoreTo && !directoryExists(runtime, file.restoreTo)) {
      if (runtime.fs.rename) runtime.fs.rename(file.path, file.restoreTo);
      else {
        copyTreeFallback(file.path, file.restoreTo, runtime);
        runtime.fs.remove(file.path);
      }
    } else {
      runtime.fs.remove(file.path);
    }
  }
  return Number(recovered) + stale.length;
}

/** A status read only takes the provider lock if an earlier process left work to recover. */
export async function sweepStaleProviderStaging(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  cliId: string,
  options?: { readonly isPidAlive?: ((pid: number) => boolean) | undefined },
): Promise<number> {
  const isAlive = options?.isPidAlive ?? isProcessAlive;
  const txn = readTransactionJournal(runtime, dirs, cliId);
  const abandonedTxn = txn && txn.pid !== process.pid && !isAlive(txn.pid);
  if (!abandonedTxn && abandonedInstallFiles(runtime, dirs, cliId, isAlive).length === 0) return 0;
  return withProviderLock(
    runtime,
    providerLockPath(dirs, cliId),
    () => sweepUnderProviderLock(runtime, dirs, cliId, isAlive),
    { isPidAlive: isAlive, onBusy: () => 0 },
  );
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
    ...new Set([
      effectiveBinaryPath(recipe, platform),
      recipe.binaryPath,
      ...(recipe.binaryCandidates ?? []),
    ]),
  ];
  return findFirstBinaryCandidate(root, candidates, runtime);
}

function normalizeComparablePath(target: string): string {
  const win = isWindowsStylePath(target);
  const resolved = pathFor(target).resolve(target);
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
  await withProviderLock(
    runtime,
    providerLockPath(dirs, recipe.id),
    async () => {
      assertNotProtectedManagedBinary(dirs, recipe, options?.protectedBinaryPaths);
      await sweepUnderProviderLock(runtime, dirs, recipe.id);
      await mutateInstallRecords(runtime, dirs, (records) => {
        delete records[recipe.id];
      });
      removeInAppShimByName(runtime, dirs, recipe.commandName);
      runtime.fs.remove(binDir(dirs, recipe.id));
    },
    { signal: options?.signal },
  );
}

const DOWNLOAD_INACTIVITY_TIMEOUT_MS = 60_000;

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
  const inactivityController = new AbortController();
  let inactivityTimedOut = false;
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  const resetInactivityTimer = () => {
    if (inactivityTimer !== undefined) clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => {
      inactivityTimedOut = true;
      inactivityController.abort();
    }, DOWNLOAD_INACTIVITY_TIMEOUT_MS);
  };
  const clearInactivityTimer = () => {
    if (inactivityTimer !== undefined) {
      clearTimeout(inactivityTimer);
      inactivityTimer = undefined;
    }
  };
  const requestSignal = signal
    ? AbortSignal.any([signal, inactivityController.signal])
    : inactivityController.signal;

  let response: Awaited<ReturnType<LifecycleRuntime["fetch"]>>;
  resetInactivityTimer();
  try {
    response = await runtime.fetch(url, {
      redirect: "follow",
      signal: requestSignal,
    });
  } catch (err) {
    clearInactivityTimer();
    if (signal?.aborted) {
      throw new LifecycleError("cancelled", "Download cancelled.");
    }
    if (inactivityTimedOut) {
      throw new LifecycleError("fetch", "Timed out connecting to release server.");
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new LifecycleError("cancelled", "Download cancelled.");
    }
    throw new LifecycleError("fetch", "Failed to connect to release server.");
  }
  if (!response.ok || response.body === null) {
    clearInactivityTimer();
    void response.body?.cancel?.().catch(() => undefined);
    throw new LifecycleError("fetch", `Download failed (HTTP ${response.status}).`);
  }
  const rawLen = response.headers.get("content-length");
  const declared = rawLen ? Number(rawLen) : 0;
  if (declared > maxBytes) {
    clearInactivityTimer();
    void response.body.cancel?.().catch(() => undefined);
    throw new LifecycleError("verify", `Asset exceeds size cap (${maxBytes} bytes).`);
  }
  const totalBytes = declared > 0 && Number.isFinite(declared) ? declared : null;
  runtime.fs.remove(targetPath);
  runtime.fs.mkdir(p.dirname(targetPath));
  const writer = runtime.fs.writeStream(targetPath);
  let received = 0;
  try {
    for await (const chunk of response.body) {
      resetInactivityTimer();
      assertNotAborted(signal);
      received += chunk.byteLength;
      if (received > maxBytes) {
        void response.body.cancel?.().catch(() => undefined);
        throw new LifecycleError("verify", "Download exceeded size cap; aborted.");
      }
      onProgress(received, totalBytes);
      await writer.write(chunk);
    }
  } catch (err) {
    clearInactivityTimer();
    void response.body.cancel?.().catch(() => undefined);
    await writer.end().catch(() => undefined);
    if (signal?.aborted) {
      throw new LifecycleError("cancelled", "Download cancelled.");
    }
    if (inactivityTimedOut) {
      throw new LifecycleError("fetch", "Download stalled before completing.");
    }
    if (err instanceof LifecycleError) {
      throw err;
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new LifecycleError("cancelled", "Download cancelled.");
    }
    throw new LifecycleError(
      "fetch",
      err instanceof Error && err.message
        ? `Download interrupted: ${err.message}`
        : "Download interrupted before completing.",
    );
  }
  clearInactivityTimer();
  await writer.end();
}

function inspectZipCentralDirectory(
  cdBuf: Buffer,
  totalEntries: number,
  maxExtractedBytes: number,
): void {
  let cursor = 0;
  let totalUncompressed = 0;
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > cdBuf.length || cdBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new LifecycleError("verify", "Corrupt zip central directory header.");
    }
    const versionMadeBy = cdBuf.readUInt16LE(cursor + 4);
    const uncompressedSize = cdBuf.readUInt32LE(cursor + 24);
    const fileNameLen = cdBuf.readUInt16LE(cursor + 28);
    const extraLen = cdBuf.readUInt16LE(cursor + 30);
    const commentLen = cdBuf.readUInt16LE(cursor + 32);
    const externalAttrs = cdBuf.readUInt32LE(cursor + 38);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd + extraLen + commentLen > cdBuf.length) {
      throw new LifecycleError("verify", "Truncated zip central directory entry.");
    }
    const entryName = cdBuf.subarray(nameStart, nameEnd).toString("utf8");
    validateArchiveEntryPath(entryName);

    const creatorOs = versionMadeBy >> 8;
    if (creatorOs === 3) {
      const unixMode = (externalAttrs >>> 16) & 0o170000;
      if (unixMode === 0o120000) {
        throw new LifecycleError("verify", `Refusing symbolic link in zip archive: ${entryName}`);
      }
    }

    if (uncompressedSize === 0xffffffff) {
      throw new LifecycleError("verify", `Zip64 oversized entry exceeds cap: ${entryName}`);
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > maxExtractedBytes) {
      throw new LifecycleError(
        "verify",
        `Zip declared uncompressed size (${totalUncompressed} bytes) exceeds cap (${maxExtractedBytes} bytes).`,
      );
    }
    cursor = nameEnd + extraLen + commentLen;
  }
}

function parseZipEocd(tail: Buffer, totalLength: number) {
  if (totalLength < 22 || tail.length < 22) {
    throw new LifecycleError("verify", "Malformed zip archive (too short).");
  }
  let eocdOffset = -1;
  for (let i = tail.length - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new LifecycleError("verify", "Malformed zip archive (missing central directory).");
  }
  const totalEntries = tail.readUInt16LE(eocdOffset + 10);
  if (totalEntries > MAX_ARCHIVE_ENTRIES) {
    throw new LifecycleError(
      "verify",
      `Zip entry count (${totalEntries}) exceeds safety limit (${MAX_ARCHIVE_ENTRIES}).`,
    );
  }
  const cdSize = tail.readUInt32LE(eocdOffset + 12);
  const cdOffset = tail.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > totalLength) {
    throw new LifecycleError("verify", "Malformed zip central directory bounds.");
  }
  return { totalEntries, cdSize, cdOffset };
}

function inspectZipBytes(zipBytes: Uint8Array, maxExtractedBytes: number): void {
  const buf = Buffer.from(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const tailStart = Math.max(0, buf.length - 65_557);
  const { totalEntries, cdSize, cdOffset } = parseZipEocd(buf.subarray(tailStart), buf.length);
  inspectZipCentralDirectory(
    buf.subarray(cdOffset, cdOffset + cdSize),
    totalEntries,
    maxExtractedBytes,
  );
}

async function inspectZipArchive(
  runtime: LifecycleRuntime,
  archivePath: string,
  maxExtractedBytes: number,
): Promise<void> {
  const totalLength = runtime.fs.fileSize(archivePath);
  if (runtime.fs.readRange !== undefined && totalLength !== undefined) {
    const tailOffset = Math.max(0, totalLength - 65_557);
    const tailRaw = await runtime.fs.readRange(archivePath, tailOffset, totalLength - tailOffset);
    if (!tailRaw) throw new LifecycleError("verify", "Could not read the ZIP archive.");
    const tail = Buffer.from(tailRaw.buffer, tailRaw.byteOffset, tailRaw.byteLength);
    const { totalEntries, cdSize, cdOffset } = parseZipEocd(tail, totalLength);
    const cdRaw =
      cdOffset >= tailOffset && cdOffset + cdSize <= totalLength
        ? tail.subarray(cdOffset - tailOffset, cdOffset - tailOffset + cdSize)
        : await runtime.fs.readRange(archivePath, cdOffset, cdSize);
    if (!cdRaw || cdRaw.length < cdSize) {
      throw new LifecycleError("verify", "Could not read the ZIP central directory.");
    }
    const cdBuf = Buffer.from(cdRaw.buffer, cdRaw.byteOffset, cdRaw.byteLength);
    inspectZipCentralDirectory(cdBuf, totalEntries, maxExtractedBytes);
    return;
  }
  const bytes = await runtime.fs.readBytes?.(archivePath);
  if (!bytes) throw new LifecycleError("verify", "Could not read the ZIP archive.");
  inspectZipBytes(bytes, maxExtractedBytes);
}

async function extract(
  archive: CliRecipe["archive"],
  archivePath: string,
  targetDir: string,
  tmpDir: string,
  runtime: LifecycleRuntime,
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
  maxExtractedBytes: number,
  plainBinaryRelPath: string,
  signal?: AbortSignal,
): Promise<void> {
  assertNotAborted(signal);
  runtime.fs.mkdir(targetDir);
  if (archive === "plain") {
    const p = pathFor(targetDir);
    validateArchiveEntryPath(plainBinaryRelPath);
    const destPath = p.join(targetDir, ...plainBinaryRelPath.split(/[\\/]+/));
    runtime.fs.mkdir(p.dirname(destPath));
    if (runtime.fs.rename) {
      try {
        await renameWithWindowsRetry(runtime, archivePath, destPath, signal);
      } catch {
        if (runtime.fs.copyFile) {
          runtime.fs.copyFile(archivePath, destPath);
        } else {
          const bytes = await runtime.fs.readBytes?.(archivePath);
          if (!bytes) throw new LifecycleError("extract", "Could not stage downloaded binary.");
          runtime.fs.writeFile(destPath, bytes);
        }
      }
    } else if (runtime.fs.copyFile) {
      runtime.fs.copyFile(archivePath, destPath);
    } else {
      const bytes = await runtime.fs.readBytes?.(archivePath);
      if (!bytes) throw new LifecycleError("extract", "Could not stage downloaded binary.");
      runtime.fs.writeFile(destPath, bytes);
    }
    return;
  }
  if (archive === "tar-gz") {
    await runtime.extractTarGz(archivePath, targetDir, maxExtractedBytes, signal);
    return;
  }
  runtime.fs.mkdir(tmpDir);
  const isolatedEnv: NodeJS.ProcessEnv = { ...baseEnv };
  if (platform === "win32") {
    const replaced = new Set(["TMP", "TEMP", "TMPDIR", "CHECODE_ARCHIVE_PATH", "CHECODE_DEST_DIR"]);
    for (const key of Object.keys(isolatedEnv)) {
      if (replaced.has(key.toUpperCase())) delete isolatedEnv[key];
    }
  }
  isolatedEnv.TMP = tmpDir;
  isolatedEnv.TEMP = tmpDir;
  isolatedEnv.TMPDIR = tmpDir;
  isolatedEnv.CHECODE_ARCHIVE_PATH = archivePath;
  isolatedEnv.CHECODE_DEST_DIR = targetDir;
  const result =
    archive === "zip"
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
 * Layer-2 post-extraction staging inspection for path traversal, escaping symlinks, and
 * uncompressed byte caps before committing into `versions/<ver>`.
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
      if (runtime.fs.copyFile) {
        runtime.fs.copyFile(src, dst);
      } else {
        const content = runtime.fs.readTextFile(src) ?? "";
        runtime.fs.writeFile(dst, content);
      }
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

/** Transactional recipe installer with unified provider lock, pre-extract check, WAL journal, and rollback. */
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
    asset?: ReleaseAsset | undefined;
    onProgress?: ((receivedBytes: number, totalBytes: number | null) => void) | undefined;
    onPhaseChange?: ((phase: "downloading" | "verifying" | "extracting") => void) | undefined;
  },
): Promise<InstallRecord> {
  assertNotAborted(options?.signal);
  const platform =
    options?.platform ?? (isWindowsStylePath(dirs.providersRoot) ? "win32" : hostPlatform());
  const baseEnv = options?.env ?? process.env;
  const p = pathFor(dirs.providersRoot);

  const asset =
    options?.asset ??
    (await resolveLatest(recipe, runtime, {
      baseUrlOverride: options?.baseUrlOverride,
      platform,
      arch: options?.arch,
      signal: options?.signal,
    }));
  assertSafeSegment(asset.version, "version");
  const binRel = effectiveBinaryPath(recipe, platform);
  const archiveKind = effectiveArchiveKind(recipe, platform);

  return withProviderLock(
    runtime,
    providerLockPath(dirs, recipe.id),
    async () => {
      assertNotAborted(options?.signal);
      await sweepUnderProviderLock(runtime, dirs, recipe.id);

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
      const ext =
        archiveKind === "msi"
          ? ".msi"
          : archiveKind === "zip"
            ? ".zip"
            : archiveKind === "plain"
              ? platform === "win32"
                ? ".exe"
                : ".bin"
              : ".tar.gz";
      const archivePath = p.join(
        tmpDir,
        `${recipe.id}-${asset.version}-${process.pid}-${nonce}${ext}`,
      );
      const maxExtractedBytes = recipe.maxDownloadBytes * EXTRACTION_SIZE_MULTIPLIER;
      const candidates = [
        ...new Set([binRel, recipe.binaryPath, ...(recipe.binaryCandidates ?? [])]),
      ];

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
        if (archiveKind === "zip") {
          await inspectZipArchive(runtime, archivePath, maxExtractedBytes);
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
          maxExtractedBytes,
          binRel,
          options?.signal,
        );
        assertNotAborted(options?.signal);

        if (
          findFirstBinaryCandidate(stagingDir, candidates, runtime) === undefined &&
          runtime.decompressBrotliFile !== undefined
        ) {
          const brotliCandidates = candidates.map((candidate) => `${candidate}.br`);
          const brotliExe = findFirstBinaryCandidate(stagingDir, brotliCandidates, runtime);
          if (brotliExe !== undefined && brotliExe.toLowerCase().endsWith(".br")) {
            const expandedExe = brotliExe.slice(0, -3);
            await runtime.decompressBrotliFile(
              brotliExe,
              expandedExe,
              maxExtractedBytes,
              options?.signal,
            );
            runtime.fs.remove(brotliExe);
          }
        }
        assertNotAborted(options?.signal);

        validateExtractedStagingTree(stagingDir, runtime, maxExtractedBytes);

        const stagedExe = findFirstBinaryCandidate(stagingDir, candidates, runtime);
        if (stagedExe === undefined) {
          throw new LifecycleError("extract", `Extracted archive did not contain ${binRel}.`);
        }
        assertNotAborted(options?.signal);

        const previousRecord = readInstallRecords(runtime, dirs)[recipe.id] ?? null;
        const hadExistingTarget = directoryExists(runtime, targetDir);
        const installedAt = new Date().toISOString();
        const baseTxn: Omit<ProviderInstallTransaction, "stage" | "updatedAtMs"> = {
          schemaVersion: 1,
          cliId: recipe.id,
          commandName: recipe.commandName,
          binaryCandidates: candidates,
          targetVersion: asset.version,
          targetSha256: asset.digest.value,
          installedAt,
          targetDir,
          stagingDir,
          rollbackDir: hadExistingTarget ? rollbackDir : null,
          previousRecord,
          pid: process.pid,
        };

        writeTransactionJournal(runtime, dirs, {
          ...baseTxn,
          stage: "prepared",
          updatedAtMs: Date.now(),
        });

        let movedTargetToRollback = false;
        let committedTarget = false;
        let recordsUpdated = false;
        try {
          if (hadExistingTarget) {
            runtime.fs.remove(rollbackDir);
            if (runtime.fs.rename) {
              await renameWithWindowsRetry(runtime, targetDir, rollbackDir, options?.signal);
              movedTargetToRollback = true;
            } else {
              runtime.fs.remove(targetDir);
            }
          }
          writeTransactionJournal(runtime, dirs, {
            ...baseTxn,
            stage: "target-swapped",
            updatedAtMs: Date.now(),
          });

          runtime.fs.mkdir(p.dirname(targetDir));
          if (runtime.fs.rename) {
            await renameWithWindowsRetry(runtime, stagingDir, targetDir, options?.signal);
          } else {
            copyTreeFallback(stagingDir, targetDir, runtime);
          }
          committedTarget = true;

          const finalExe = findFirstBinaryCandidate(targetDir, candidates, runtime);
          if (finalExe === undefined) {
            throw new LifecycleError("extract", `Installed directory did not contain ${binRel}.`);
          }
          if (!isWindowsStylePath(dirs.providersRoot)) {
            runtime.fs.chmod?.(finalExe, 0o755);
          }

          const record: InstallRecord = {
            version: asset.version,
            sha256: asset.digest.value,
            installedAt,
          };
          await mutateInstallRecords(runtime, dirs, (records) => {
            records[recipe.id] = record;
          });
          recordsUpdated = true;

          writeTransactionJournal(runtime, dirs, {
            ...baseTxn,
            stage: "records-committed",
            updatedAtMs: Date.now(),
          });

          writeInAppShim(runtime, dirs, recipe, finalExe);
          if (movedTargetToRollback) {
            runtime.fs.remove(rollbackDir);
          }
          runtime.fs.remove(transactionJournalPath(dirs, recipe.id));
          return record;
        } catch (commitError) {
          if (recordsUpdated) {
            try {
              await mutateInstallRecords(runtime, dirs, (records) => {
                if (previousRecord === null) {
                  delete records[recipe.id];
                } else {
                  records[recipe.id] = previousRecord;
                }
              });
            } catch {}
          }
          try {
            if (committedTarget || !hadExistingTarget) {
              runtime.fs.remove(targetDir);
            }
            if (movedTargetToRollback) {
              if (runtime.fs.rename) {
                await renameWithWindowsRetry(runtime, rollbackDir, targetDir);
              } else {
                copyTreeFallback(rollbackDir, targetDir, runtime);
                runtime.fs.remove(rollbackDir);
              }
            }
            if (previousRecord === null) {
              removeInAppShimByName(runtime, dirs, recipe.commandName);
            } else {
              const prevExe = findFirstBinaryCandidate(
                versionDir(dirs, recipe.id, previousRecord.version),
                candidates,
                runtime,
              );
              if (prevExe !== undefined) {
                writeInAppShim(runtime, dirs, recipe, prevExe);
              }
            }
            runtime.fs.remove(transactionJournalPath(dirs, recipe.id));
          } catch {}
          throw commitError;
        }
      } finally {
        runtime.fs.remove(archivePath);
        runtime.fs.remove(stagingDir);
      }
    },
    { signal: options?.signal },
  );
}
