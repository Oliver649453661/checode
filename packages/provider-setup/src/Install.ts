// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalDate:off -- Writes ISO timestamp in setup.json records.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type { CliRecipe } from "./Recipes.ts";
import { resolveLatest } from "./Releases.ts";
import { LifecycleError, type InstallRecord, type LifecycleRuntime } from "./Types.ts";

const SAFE_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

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

export function readInstallRecords(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
): Record<string, InstallRecord> {
  const text = runtime.fs.readTextFile(recordsPath(dirs));
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, InstallRecord>)
      : {};
  } catch {
    return {};
  }
}

function writeInstallRecords(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  records: Record<string, InstallRecord>,
): void {
  runtime.fs.mkdir(dirs.providersRoot);
  runtime.fs.writeFile(recordsPath(dirs), `${JSON.stringify(records, null, 2)}\n`);
}

function effectiveBinaryPath(recipe: CliRecipe, platform: NodeJS.Platform): string {
  return recipe.binaryPathFor ? recipe.binaryPathFor(platform) : recipe.binaryPath;
}

function effectiveArchiveKind(
  recipe: CliRecipe,
  platform: NodeJS.Platform,
): CliRecipe["archive"] {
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

export function removeRecipeInstallation(
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  recipe: CliRecipe,
): void {
  const p = pathFor(dirs.providersRoot);
  runtime.fs.remove(binDir(dirs, recipe.id));
  const sDir = shimsDir(dirs);
  runtime.fs.remove(p.join(sDir, recipe.commandName));
  runtime.fs.remove(p.join(sDir, `${recipe.commandName}.cmd`));
  const records = readInstallRecords(runtime, dirs);
  if (recipe.id in records) {
    delete records[recipe.id];
    writeInstallRecords(runtime, dirs, records);
  }
}

async function downloadCapped(
  url: string,
  runtime: LifecycleRuntime,
  maxBytes: number,
  targetPath: string,
  onProgress: (received: number, total: number | null) => void,
  signal?: AbortSignal,
): Promise<void> {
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
      if (signal?.aborted) {
        throw new LifecycleError("cancelled", "Download cancelled.");
      }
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
): Promise<void> {
  runtime.fs.mkdir(targetDir);
  runtime.fs.mkdir(tmpDir);
  const isolatedEnv: NodeJS.ProcessEnv = {
    ...process.env,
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
              timeoutMs: 600_000,
            })
          : await runtime.spawn({
              command: "unzip",
              args: ["-oq", archivePath, "-d", targetDir],
              env: isolatedEnv,
              timeoutMs: 600_000,
            })
        : await runtime.spawn({
            command: "msiexec.exe",
            args: ["/a", archivePath, "/qn", `TARGETDIR=${targetDir}`],
            env: isolatedEnv,
            timeoutMs: 600_000,
          });
  if (result.timedOut || result.exitCode !== 0) {
    throw new LifecycleError(
      "extract",
      `Archive extraction failed (${archive}, exit=${result.exitCode ?? "signal"}).`,
    );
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

/**
 * Installs or updates a recipe into `<providersRoot>/bin/<id>/versions/<version>` without
 * touching any existing version or user profile/account data until verification succeeds.
 */
export async function installRecipe(
  recipe: CliRecipe,
  runtime: LifecycleRuntime,
  dirs: SetupDirs,
  options?: {
    baseUrlOverride?: string | undefined;
    platform?: NodeJS.Platform | undefined;
    arch?: string | undefined;
    signal?: AbortSignal | undefined;
    onProgress?: ((receivedBytes: number, totalBytes: number | null) => void) | undefined;
    onPhaseChange?: ((phase: "downloading" | "verifying" | "extracting") => void) | undefined;
  },
): Promise<InstallRecord> {
  const platform =
    options?.platform ?? (isWindowsStylePath(dirs.providersRoot) ? "win32" : hostPlatform());
  const p = pathFor(dirs.providersRoot);
  const asset = await resolveLatest(recipe, runtime, {
    baseUrlOverride: options?.baseUrlOverride,
    platform,
    arch: options?.arch,
    signal: options?.signal,
  });
  assertSafeSegment(asset.version, "version");
  const binRel = effectiveBinaryPath(recipe, platform);
  const archiveKind = effectiveArchiveKind(recipe, platform);

  const records = readInstallRecords(runtime, dirs);
  const existing = records[recipe.id];
  if (existing !== undefined && existing.version === asset.version) {
    const executable = installedExecutable(runtime, dirs, recipe, platform);
    if (executable !== undefined) {
      writeInAppShim(runtime, dirs, recipe, executable);
      return existing;
    }
  }
  if (archiveKind === "plain") {
    throw new LifecycleError("unsupported", `${recipe.displayName} has no installable archive.`);
  }

  const tmpDir = p.join(dirs.providersRoot, "tmp");
  const targetDir = versionDir(dirs, recipe.id, asset.version);
  const stagingDir = p.join(binDir(dirs, recipe.id), `.staging-${asset.version}-${process.pid}`);
  const ext = archiveKind === "msi" ? ".msi" : archiveKind === "zip" ? ".zip" : ".tar.gz";
  const archivePath = p.join(tmpDir, `${recipe.id}-${asset.version}${ext}`);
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
    if (options?.signal?.aborted) {
      throw new LifecycleError("cancelled", "Download cancelled.");
    }
    options?.onPhaseChange?.("verifying");
    const actualDigest = await runtime.hashFile(archivePath, asset.digest.algorithm);
    if (actualDigest !== asset.digest.value.toLowerCase()) {
      throw new LifecycleError("verify", "Checksum mismatch on downloaded CLI archive.");
    }
    options?.onPhaseChange?.("extracting");
    runtime.fs.remove(stagingDir);
    await extract(archiveKind, archivePath, stagingDir, tmpDir, runtime, platform);
    const candidates = [binRel, recipe.binaryPath, ...(recipe.binaryCandidates ?? [])];
    let stagedExe: string | undefined;
    for (const rel of candidates) {
      stagedExe = findInstalledBinary(stagingDir, rel, runtime);
      if (stagedExe !== undefined) break;
    }
    if (stagedExe === undefined) {
      throw new LifecycleError("extract", `Extracted archive did not contain ${binRel}.`);
    }
    runtime.fs.remove(targetDir);
    await extract(archiveKind, archivePath, targetDir, tmpDir, runtime, platform);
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
    records[recipe.id] = record;
    writeInstallRecords(runtime, dirs, records);
    writeInAppShim(runtime, dirs, recipe, finalExe);
    return record;
  } finally {
    runtime.fs.remove(archivePath);
    runtime.fs.remove(stagingDir);
  }
}
