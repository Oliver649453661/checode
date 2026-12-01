// @effect-diagnostics nodeBuiltinImport:off -- Low-level data-drive & managed-provider path resolution runs before Effect layers initialize.
// @effect-diagnostics extendsNativeError:off -- DataHomeError is thrown in synchronous bootstrap code outside Effect generators.
// @effect-diagnostics globalDate:off -- Writes ISO timestamp in sticky location.json during early synchronous bootstrap.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export type DataHomeResolvedBy = "env" | "locator" | "sticky" | "exe-drive" | "auto-drive";

export interface DataHomeLayout {
  readonly root: string;
  readonly userdata: string;
  readonly serverLogs: string;
  readonly desktopLogs: string;
  readonly crashes: string;
  readonly worktrees: string;
  readonly providers: string;
  readonly cache: string;
  readonly tmp: string;
  readonly resolvedBy: DataHomeResolvedBy;
}

export class DataHomeError extends Error {
  override readonly name = "DataHomeError";
}

export interface DriveCandidate {
  readonly letter: string;
  readonly freeBytes: number;
}

export interface LocationMarkerMetadata {
  readonly schemaVersion?: number | undefined;
  readonly resolvedBy?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly migratedFrom?: string | undefined;
}

export interface DataHomeLocatorMetadata {
  readonly schemaVersion: 1;
  readonly root: string;
  readonly updatedAt: string;
}

export const CHE_DATA_HOME_ENV_KEYS = ["CHECODE_DATA_HOME", "CHECODE_HOME", "CHE_HOME"] as const;

/** Unified environment resolver (`CHECODE_DATA_HOME` > `CHECODE_HOME` > `CHE_HOME`). */
export function resolveConfiguredCheDataHomeEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  for (const key of CHE_DATA_HOME_ENV_KEYS) {
    const raw = env[key]?.trim();
    if (raw && raw.length > 0) {
      return raw;
    }
  }
  return undefined;
}

const APP_DIR_NAME = "Checode";
const LOCATION_MARKER = "location.json";
const LOCATOR_FILENAME = "locator.json";
const LOCATION_SCHEMA_VERSION = 1;
const FORBIDDEN_LETTERS = new Set(["A", "B", "C"]);
const DATA_DRIVE_LETTERS = "DEFGHIJKLMNOPQRSTUVWXYZ".split("");
const SAFE_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

// oxlint-disable-next-line checode/no-global-process-runtime -- synchronous bootstrap helper before Effect layers mount.
const defaultPlatform = (): NodeJS.Platform => NodeOS.platform();

function defaultIsDriveMounted(
  platform: NodeJS.Platform,
  explicit?: ((letter: string) => boolean) | undefined,
): (letter: string) => boolean {
  if (explicit !== undefined) return explicit;
  return (letter: string) =>
    platform === "win32" && defaultPlatform() === "win32"
      ? NodeFS.existsSync(`${letter}:\\`)
      : true;
}

/** Extracts a Windows drive letter across standard, `\\?\`, and loopback `$` UNC paths. */
export function extractWindowsDriveLetter(rawPath: string): string | undefined {
  const trimmed = rawPath.trim().replace(/^"(.*)"$/, "$1");
  const deviceMatch = /^(?:\\\\[?.]\\)?([A-Za-z]):(?:[\\/]|$)/.exec(trimmed);
  if (deviceMatch?.[1] !== undefined) {
    return deviceMatch[1].toUpperCase();
  }
  const uncShareMatch = /^\\\\(?:localhost|127\.0\.0\.1)\\([A-Za-z])\$(?:[\\/]|$)/i.exec(trimmed);
  if (uncShareMatch?.[1] !== undefined) {
    return uncShareMatch[1].toUpperCase();
  }
  return undefined;
}

export function isNonSystemWindowsDrivePath(rawPath: string): boolean {
  const letter = extractWindowsDriveLetter(rawPath);
  return letter !== undefined && !FORBIDDEN_LETTERS.has(letter);
}

function nearestExistingAncestor(targetPath: string): string | undefined {
  let current = targetPath;
  for (let depth = 0; depth < 64; depth += 1) {
    if (NodeFS.existsSync(current)) return current;
    const parent = NodePath.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
  return undefined;
}

/** Validates that `rootDir` is absolute and never resolves onto Windows `A:`/`B:`/`C:` or an offline drive. */
export function assertValidDataRoot(
  rootDir: string,
  options?: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly realpath?: ((p: string) => string) | undefined;
    readonly isDriveMounted?: ((letter: string) => boolean) | undefined;
  },
): string {
  const platform = options?.platform ?? defaultPlatform();
  const realpathFn = options?.realpath ?? NodeFS.realpathSync.native;
  const isDriveMounted = defaultIsDriveMounted(platform, options?.isDriveMounted);
  const normalized = rootDir.trim().replace(/^"(.*)"$/, "$1");
  if (normalized.length === 0) {
    throw new DataHomeError("CHECODE_DATA_HOME must not be empty.");
  }
  if (platform === "win32") {
    if (/^[\\/](?![\\/])/.test(normalized)) {
      throw new DataHomeError(
        `Data root must include an explicit non-C drive letter on Windows, got: ${rootDir}`,
      );
    }
    if (!NodePath.win32.isAbsolute(normalized)) {
      throw new DataHomeError(`CHECODE_DATA_HOME must be an absolute path, got: ${rootDir}`);
    }
    const letter = extractWindowsDriveLetter(normalized);
    if (letter === undefined || FORBIDDEN_LETTERS.has(letter)) {
      throw new DataHomeError(
        `Checode strictly forbids writing to drive ${letter ?? "unknown"}: (${rootDir}). Choose a non-C data drive such as D:\\Checode.`,
      );
    }
    if (!isDriveMounted(letter)) {
      throw new DataHomeError(
        `Data drive ${letter}: for ${rootDir} is offline or disconnected. Reconnect ${letter}: or update CHECODE_DATA_HOME before starting CheCode (refusing to initialize an empty database elsewhere).`,
      );
    }
    const resolved = NodePath.win32.resolve(normalized);
    const ancestor = nearestExistingAncestor(resolved);
    if (ancestor !== undefined) {
      try {
        const physical = realpathFn(ancestor);
        const physicalLetter = extractWindowsDriveLetter(physical);
        if (physicalLetter !== undefined && FORBIDDEN_LETTERS.has(physicalLetter)) {
          throw new DataHomeError(
            `Data root ${rootDir} resolves through a link or subst onto forbidden drive ${physicalLetter}: (${physical}).`,
          );
        }
      } catch (error) {
        if (error instanceof DataHomeError) throw error;
      }
    }
    return resolved;
  }
  if (!NodePath.isAbsolute(normalized)) {
    throw new DataHomeError(`CHECODE_DATA_HOME must be an absolute path, got: ${rootDir}`);
  }
  return NodePath.resolve(normalized);
}

function queryFixedDriveLetters(platform: NodeJS.Platform): readonly string[] {
  if (platform !== "win32") return [];
  try {
    const output = NodeChildProcess.execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object -ExpandProperty DeviceID",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    return output
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/:$/, "").toUpperCase())
      .filter((letter) => /^[D-Z]$/.test(letter));
  } catch {
    return DATA_DRIVE_LETTERS;
  }
}

function listDataDrives(platform: NodeJS.Platform = defaultPlatform()): DriveCandidate[] {
  const letters = queryFixedDriveLetters(platform);
  const candidates: DriveCandidate[] = [];
  for (const letter of letters) {
    const driveRoot = `${letter}:\\`;
    try {
      const stats = NodeFS.statfsSync(driveRoot);
      candidates.push({
        letter,
        freeBytes: Number(stats.bavail) * Number(stats.bsize),
      });
    } catch {
      // Drive unavailable or unformatted.
    }
  }
  return candidates;
}

function readDataHomeLocatorBestEffort(locatorFile: string): DataHomeLocatorMetadata | undefined {
  try {
    if (!NodeFS.existsSync(locatorFile)) return undefined;
    const parsed = JSON.parse(
      NodeFS.readFileSync(locatorFile, "utf8"),
    ) as Partial<DataHomeLocatorMetadata>;
    if (typeof parsed.root === "string" && parsed.root.trim().length > 0) {
      return {
        schemaVersion: 1,
        root: parsed.root.trim(),
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
      };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function writeDataHomeLocatorBestEffort(locatorFile: string, root: string): void {
  try {
    const p = /^[A-Za-z]:[\\/]/.test(locatorFile) ? NodePath.win32 : NodePath;
    NodeFS.mkdirSync(p.dirname(locatorFile), { recursive: true });
    const existing = readDataHomeLocatorBestEffort(locatorFile);
    if (existing?.root === root) return;
    const tempPath = `${locatorFile}.${process.pid}.tmp`;
    const body = `${JSON.stringify(
      {
        schemaVersion: 1,
        root,
        updatedAt: new Date().toISOString(),
      } satisfies DataHomeLocatorMetadata,
      null,
      2,
    )}\n`;
    NodeFS.writeFileSync(tempPath, body, "utf8");
    try {
      NodeFS.renameSync(tempPath, locatorFile);
    } catch {
      try {
        NodeFS.unlinkSync(tempPath);
      } catch {}
    }
  } catch {}
}

function writeLocationMarkerBestEffort(
  root: string,
  resolvedBy: DataHomeResolvedBy,
  platform: NodeJS.Platform,
): void {
  const joiner = platform === "win32" ? NodePath.win32.join : NodePath.join;
  const markerPath = joiner(root, LOCATION_MARKER);
  try {
    NodeFS.mkdirSync(root, { recursive: true });
    if (NodeFS.existsSync(markerPath)) return;
    const tempMarker = `${markerPath}.${process.pid}.tmp`;
    NodeFS.writeFileSync(
      tempMarker,
      `${JSON.stringify(
        {
          schemaVersion: LOCATION_SCHEMA_VERSION,
          resolvedBy,
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    try {
      NodeFS.renameSync(tempMarker, markerPath);
    } catch {
      try {
        NodeFS.unlinkSync(tempMarker);
      } catch {}
    }
  } catch {}
}

function materialize(
  rootDir: string,
  resolvedBy: DataHomeResolvedBy,
  platform?: NodeJS.Platform,
  isDriveMounted?: ((letter: string) => boolean) | undefined,
  locatorFile?: string | undefined,
): DataHomeLayout {
  const effectivePlatform = platform ?? defaultPlatform();
  const root = assertValidDataRoot(rootDir, {
    platform: effectivePlatform,
    isDriveMounted,
  });
  const joiner = effectivePlatform === "win32" ? NodePath.win32.join : NodePath.join;
  const layout: DataHomeLayout = {
    root,
    userdata: joiner(root, "userdata"),
    serverLogs: joiner(root, "logs", "server"),
    desktopLogs: joiner(root, "logs", "desktop"),
    crashes: joiner(root, "logs", "crashes"),
    worktrees: joiner(root, "worktrees"),
    providers: joiner(root, "providers"),
    cache: joiner(root, "cache"),
    tmp: joiner(root, "tmp"),
    resolvedBy,
  };
  for (const dir of [
    root,
    layout.userdata,
    layout.serverLogs,
    layout.desktopLogs,
    layout.crashes,
    layout.worktrees,
    layout.providers,
    layout.cache,
    layout.tmp,
  ]) {
    NodeFS.mkdirSync(dir, { recursive: true });
  }
  writeLocationMarkerBestEffort(root, resolvedBy, effectivePlatform);
  if (locatorFile !== undefined) {
    writeDataHomeLocatorBestEffort(locatorFile, root);
  }
  return layout;
}

/** `<Drive>:\Checode\app` resolves to `<Drive>:\Checode` so app upgrades never touch `userdata\`. */
export function deriveExeDataRoot(
  exeDir: string,
  fixedLetters?: ReadonlySet<string>,
): string | undefined {
  const letter = extractWindowsDriveLetter(exeDir);
  if (letter === undefined || FORBIDDEN_LETTERS.has(letter)) return undefined;
  if (fixedLetters !== undefined && fixedLetters.size > 0 && !fixedLetters.has(letter)) {
    return undefined;
  }
  const resolvedExe = NodePath.win32.resolve(exeDir);
  const parent = NodePath.win32.dirname(resolvedExe);
  if (NodePath.win32.basename(resolvedExe).toLowerCase() === "app") {
    return parent;
  }
  return `${letter}:\\${APP_DIR_NAME}`;
}

function readWindowsLocationMarker(letter: string): LocationMarkerMetadata | undefined {
  const markerPath = `${letter.toUpperCase()}:\\${APP_DIR_NAME}\\${LOCATION_MARKER}`;
  try {
    if (!NodeFS.existsSync(markerPath)) return undefined;
    const raw = JSON.parse(NodeFS.readFileSync(markerPath, "utf8")) as unknown;
    return typeof raw === "object" && raw !== null ? (raw as LocationMarkerMetadata) : {};
  } catch {
    return NodeFS.existsSync(markerPath) ? {} : undefined;
  }
}

function parseCreatedAtEpochMs(marker: LocationMarkerMetadata): number {
  if (typeof marker.createdAt !== "string") return Number.MAX_SAFE_INTEGER;
  const parsed = Date.parse(marker.createdAt);
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER;
}

/**
 * Deterministically picks the active sticky DataHome drive across Desktop, Server, and CLI:
 * strictly sorts by `(createdAt ascending, drive letter ascending)` without consulting `freeBytes`
 * or `exeDir` so Desktop and standalone CLI never split onto different sticky databases.
 */
function selectStickyDataDrive(
  drives: readonly DriveCandidate[],
  options?: {
    readonly readLocationMarker?:
      | ((letter: string) => LocationMarkerMetadata | undefined)
      | undefined;
  },
): DriveCandidate | undefined {
  const readMarker = options?.readLocationMarker ?? readWindowsLocationMarker;
  const stickyEntries: Array<{
    readonly drive: DriveCandidate;
    readonly createdAtMs: number;
    readonly letter: string;
  }> = [];
  for (const drive of drives) {
    const letter = drive.letter.toUpperCase();
    const marker = readMarker(letter);
    if (marker !== undefined) {
      stickyEntries.push({
        drive: { ...drive, letter },
        createdAtMs: parseCreatedAtEpochMs(marker),
        letter,
      });
    }
  }
  if (stickyEntries.length === 0) return undefined;
  stickyEntries.sort((a, b) =>
    a.createdAtMs !== b.createdAtMs
      ? a.createdAtMs - b.createdAtMs
      : a.letter.localeCompare(b.letter, "en"),
  );
  return stickyEntries[0]!.drive;
}

/** Resolves the strict non-C CheCode data home layout and creates its directory tree. */
export function resolveDataHome(options?: {
  env?: NodeJS.ProcessEnv | undefined;
  exeDir?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  probeDrives?: (() => DriveCandidate[]) | undefined;
  readLocationMarker?: ((letter: string) => LocationMarkerMetadata | undefined) | undefined;
  isDriveMounted?: ((letter: string) => boolean) | undefined;
  locatorFile?: string | undefined;
}): DataHomeLayout {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? defaultPlatform();
  const probe = options?.probeDrives ?? (() => listDataDrives(platform));
  const isDriveMounted = defaultIsDriveMounted(platform, options?.isDriveMounted);

  const fromEnv = resolveConfiguredCheDataHomeEnv(env);
  if (fromEnv !== undefined) {
    return materialize(fromEnv, "env", platform, isDriveMounted, options?.locatorFile);
  }

  if (options?.locatorFile !== undefined) {
    const locator = readDataHomeLocatorBestEffort(options.locatorFile);
    if (locator !== undefined) {
      return materialize(locator.root, "locator", platform, isDriveMounted, options.locatorFile);
    }
  }

  const drives = [...probe()].filter((d) => !FORBIDDEN_LETTERS.has(d.letter.toUpperCase()));
  const fixedSet = new Set(drives.map((d) => d.letter.toUpperCase()));

  const sticky = selectStickyDataDrive(drives, {
    readLocationMarker: options?.readLocationMarker,
  });
  if (sticky !== undefined) {
    return materialize(
      `${sticky.letter}:\\${APP_DIR_NAME}`,
      "sticky",
      platform,
      isDriveMounted,
      options?.locatorFile,
    );
  }

  if (options?.exeDir !== undefined) {
    const exeRoot = deriveExeDataRoot(options.exeDir, fixedSet);
    if (exeRoot !== undefined) {
      return materialize(exeRoot, "exe-drive", platform, isDriveMounted, options?.locatorFile);
    }
  }

  const bestDrive = [...drives].sort((a, b) => b.freeBytes - a.freeBytes)[0];
  if (bestDrive !== undefined) {
    return materialize(
      `${bestDrive.letter}:\\${APP_DIR_NAME}`,
      "auto-drive",
      platform,
      isDriveMounted,
      options?.locatorFile,
    );
  }

  throw new DataHomeError(
    "Checode found no fixed non-C data drive to store data on (the C drive is never written to). " +
      "Set CHECODE_DATA_HOME to a directory on a fixed data drive, e.g. CHECODE_DATA_HOME=D:\\Checode.",
  );
}

let cachedWindowsAutoBaseDir: { readonly key: string; readonly value: string } | undefined;

/**
 * Priority: `CHECODE_DATA_HOME` > `CHECODE_HOME` > `CHE_HOME` > `locator.json` > sticky `location.json` > initial fixed drive.
 */
export function resolveDefaultCheBaseDir(options: {
  readonly homeDirectory: string;
  readonly joinPath?: ((first: string, ...segments: string[]) => string) | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly exeDir?: string | undefined;
  readonly probeDrives?: (() => DriveCandidate[]) | undefined;
  readonly readLocationMarker?:
    | ((letter: string) => LocationMarkerMetadata | undefined)
    | undefined;
  readonly isDriveMounted?: ((letter: string) => boolean) | undefined;
  readonly persistMarker?: boolean | undefined;
  readonly locatorFile?: string | undefined;
}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? defaultPlatform();
  const joiner = options.joinPath ?? (platform === "win32" ? NodePath.win32.join : NodePath.join);
  const isDriveMounted = defaultIsDriveMounted(platform, options.isDriveMounted);

  const configured = resolveConfiguredCheDataHomeEnv(env);
  if (configured !== undefined) {
    if (platform === "win32" || extractWindowsDriveLetter(configured) !== undefined) {
      return assertValidDataRoot(configured, {
        platform: "win32",
        isDriveMounted,
      });
    }
    return configured;
  }

  if (platform !== "win32") {
    return joiner(options.homeDirectory, ".che");
  }

  const effectiveLocatorFile =
    options.locatorFile ??
    (options.persistMarker !== false &&
    options.probeDrives === undefined &&
    options.readLocationMarker === undefined &&
    defaultPlatform() === "win32"
      ? joiner(options.homeDirectory, ".che", LOCATOR_FILENAME)
      : undefined);

  if (effectiveLocatorFile !== undefined) {
    const locator = readDataHomeLocatorBestEffort(effectiveLocatorFile);
    if (locator !== undefined) {
      const validatedRoot = assertValidDataRoot(locator.root, {
        platform: "win32",
        isDriveMounted,
      });
      if (options.persistMarker !== false) {
        writeLocationMarkerBestEffort(validatedRoot, "locator", platform);
      }
      return validatedRoot;
    }
  }

  const homeLetter = extractWindowsDriveLetter(options.homeDirectory);
  if (
    options.probeDrives === undefined &&
    options.readLocationMarker === undefined &&
    homeLetter !== "C"
  ) {
    return joiner(options.homeDirectory, ".che");
  }

  const exeDir =
    options.exeDir ?? (process.execPath ? NodePath.win32.dirname(process.execPath) : undefined);
  const cacheKey = `${options.homeDirectory}|${exeDir ?? ""}`;
  if (
    options.probeDrives === undefined &&
    options.readLocationMarker === undefined &&
    options.locatorFile === undefined &&
    cachedWindowsAutoBaseDir?.key === cacheKey
  ) {
    const cachedLetter = extractWindowsDriveLetter(cachedWindowsAutoBaseDir.value);
    if (cachedLetter === undefined || isDriveMounted(cachedLetter)) {
      return cachedWindowsAutoBaseDir.value;
    }
    cachedWindowsAutoBaseDir = undefined;
  }

  const probe = options.probeDrives ?? (() => listDataDrives(platform));
  const drives = [...probe()].filter((d) => !FORBIDDEN_LETTERS.has(d.letter.toUpperCase()));
  const fixedSet = new Set(drives.map((d) => d.letter.toUpperCase()));

  let selected: { readonly path: string; readonly reason: DataHomeResolvedBy } | undefined;
  const sticky = selectStickyDataDrive(drives, {
    readLocationMarker: options.readLocationMarker,
  });
  if (sticky !== undefined) {
    selected = { path: `${sticky.letter}:\\${APP_DIR_NAME}`, reason: "sticky" };
  } else if (exeDir !== undefined) {
    const exeRoot = deriveExeDataRoot(exeDir, fixedSet);
    if (exeRoot !== undefined) {
      selected = { path: exeRoot, reason: "exe-drive" };
    }
  }
  if (selected === undefined) {
    const best = [...drives].sort((a, b) => b.freeBytes - a.freeBytes)[0];
    if (best !== undefined) {
      selected = { path: `${best.letter}:\\${APP_DIR_NAME}`, reason: "auto-drive" };
    }
  }

  if (selected !== undefined) {
    if (options.persistMarker !== false) {
      writeLocationMarkerBestEffort(selected.path, selected.reason, platform);
      if (effectiveLocatorFile !== undefined) {
        writeDataHomeLocatorBestEffort(effectiveLocatorFile, selected.path);
      }
    }
    if (
      options.probeDrives === undefined &&
      options.readLocationMarker === undefined &&
      options.locatorFile === undefined
    ) {
      cachedWindowsAutoBaseDir = { key: cacheKey, value: selected.path };
    }
    return selected.path;
  }

  return joiner(options.homeDirectory, ".che");
}

/** Routes `~/.che/...` onto the active `baseDir` (e.g. `D:\Checode\accounts\...` on Windows). */
export function expandCheHomePath(
  value: string,
  homeDirectory: string,
  options?: {
    readonly baseDir?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly platform?: NodeJS.Platform | undefined;
  },
): string {
  if (!value) return value;
  const platform = options?.platform ?? defaultPlatform();
  const joiner =
    platform === "win32" && /^[A-Za-z]:[\\/]/.test(homeDirectory)
      ? NodePath.win32.join
      : NodePath.join;

  if (
    value === "~/.che" ||
    value === "~\\.che" ||
    value.startsWith("~/.che/") ||
    value.startsWith("~\\.che\\")
  ) {
    const effectiveBaseDir =
      options?.baseDir?.trim() ||
      resolveDefaultCheBaseDir({
        homeDirectory,
        joinPath: joiner,
        env: options?.env,
        platform,
        persistMarker: false,
      });
    const suffix = value.slice("~/.che".length).replace(/^[\\/]+/, "");
    return suffix.length === 0 ? effectiveBaseDir : joiner(effectiveBaseDir, suffix);
  }

  if (value === "~") return homeDirectory;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return joiner(homeDirectory, value.slice(2));
  }
  return value;
}

/** Redirects temp & npm cache variables onto `<baseDir>/tmp` & `<baseDir>/cache/npm` on non-C Windows drives. */
export function applyDataHomeTempEnvironment(
  baseDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (!isNonSystemWindowsDrivePath(baseDir)) {
    return baseEnv;
  }
  const tmpDir = NodePath.win32.join(baseDir, "tmp");
  const npmCacheDir = NodePath.win32.join(baseDir, "cache", "npm");
  try {
    NodeFS.mkdirSync(tmpDir, { recursive: true });
    NodeFS.mkdirSync(npmCacheDir, { recursive: true });
  } catch {}
  return {
    ...baseEnv,
    TMP: tmpDir,
    TEMP: tmpDir,
    TMPDIR: tmpDir,
    NPM_CONFIG_CACHE: npmCacheDir,
  };
}

const pathModuleFor = (root: string): typeof NodePath.posix =>
  /^[A-Za-z]:[\\/]/.test(root) || root.startsWith("\\\\") ? NodePath.win32 : NodePath;

export function managedProvidersRoot(baseDir: string): string {
  return pathModuleFor(baseDir).join(baseDir, "providers");
}

function managedProviderShimsDir(baseDir: string): string {
  return pathModuleFor(baseDir).join(baseDir, "providers", "shims");
}

/** Prepends `<baseDir>/providers/shims` to `PATH` (when present) and redirects Windows temp off C:. */
export function withInAppProviderEnvironment(
  baseDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (!baseDir.trim()) return baseEnv;
  const next = { ...applyDataHomeTempEnvironment(baseDir, baseEnv) };
  const shimsDir = managedProviderShimsDir(baseDir);
  try {
    NodeFS.mkdirSync(shimsDir, { recursive: true });
  } catch {}
  const isWinPath = /^[A-Za-z]:[\\/]/.test(baseDir) || baseDir.startsWith("\\\\");
  const sep = isWinPath ? ";" : ":";
  const pathKey = Object.keys(next).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const existing = next[pathKey] ?? "";
  const parts = existing.split(sep).filter((entry) => entry.length > 0);
  if (!parts.includes(shimsDir)) {
    next[pathKey] = [shimsDir, ...parts].join(sep);
  }
  return next;
}

const MANAGED_BINARY_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  claude: ["package/claude.exe", "package/claude", "package/cli.js", "claude.exe", "claude"],
  codex: ["package/vendor/codex.exe", "package/vendor/codex", "codex.exe", "codex"],
  kiro: ["kirocli/bin/kiro-cli.exe", "kirocli/bin/kiro-cli", "kiro-cli.exe", "kiro-cli"],
  opencode: ["package/bin/opencode.exe", "package/bin/opencode", "opencode.exe", "opencode"],
  gemini: ["package/bundle/gemini.js", "gemini.js"],
};

function isRegularFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Resolves an Agent CLI binary installed in-app under `<baseDir>/providers/bin/<cliId>/versions/<ver>/`. */
export function resolveManagedProviderExecutable(
  baseDir: string,
  cliId: "claude" | "codex" | "kiro" | "opencode" | "gemini",
): string | undefined {
  const p = pathModuleFor(baseDir);
  const providersRoot = p.join(baseDir, "providers");
  const recordsPath = p.join(providersRoot, "setup.json");
  let version: string | undefined;
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(recordsPath, "utf8")) as Record<
      string,
      { readonly version?: unknown }
    >;
    const rawVer = parsed[cliId]?.version;
    if (typeof rawVer === "string" && SAFE_ID_PATTERN.test(rawVer) && !rawVer.includes("..")) {
      version = rawVer;
    }
  } catch {
    return undefined;
  }
  if (!version) return undefined;
  const verRoot = p.join(providersRoot, "bin", cliId, "versions", version);
  const candidates = MANAGED_BINARY_CANDIDATES[cliId] ?? [];
  for (const rel of candidates) {
    const direct = p.join(verRoot, ...rel.split("/"));
    if (isRegularFile(direct)) return direct;
  }
  const targetNames = new Set(candidates.map((rel) => p.basename(rel).toLowerCase()));
  const queue: Array<{ readonly dir: string; readonly depth: number }> = [
    { dir: verRoot, depth: 0 },
  ];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= 6) continue;
    let entries: string[] = [];
    try {
      entries = NodeFS.readdirSync(current.dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = p.join(current.dir, entry);
      if (isRegularFile(full)) {
        if (targetNames.has(entry.toLowerCase())) return full;
      } else {
        queue.push({ dir: full, depth: current.depth + 1 });
      }
    }
  }
  return undefined;
}

function isCommandOnPath(
  commandName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const rawPath = env["PATH"] ?? env["Path"] ?? env["path"] ?? "";
  if (!rawPath) return undefined;
  const sep = platform === "win32" ? ";" : ":";
  const exts = platform === "win32" ? [".exe", ".cmd", ".bat", ".com", ""] : [""];
  const joiner = platform === "win32" ? NodePath.win32.join : NodePath.join;
  for (const rawDir of rawPath.split(sep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = joiner(dir, `${commandName}${ext}`);
      if (isRegularFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Discovers a locally installed CLI on PATH or well-known native installer directories. */
export function discoverLocalProviderExecutable(
  cliId: "claude" | "codex" | "kiro" | "opencode" | "gemini",
  options?: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly homeDirectory?: string | undefined;
    readonly platform?: NodeJS.Platform | undefined;
  },
): string | undefined {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? defaultPlatform();
  const home = options?.homeDirectory ?? env["USERPROFILE"] ?? env["HOME"] ?? NodeOS.homedir();
  const commandName = cliId === "kiro" ? "kiro-cli" : cliId;

  const onPath = isCommandOnPath(commandName, env, platform);
  if (onPath !== undefined) return onPath;

  const localAppData = env["LOCALAPPDATA"]?.trim();
  const appData = env["APPDATA"]?.trim();
  const programFiles = env["ProgramFiles"]?.trim();

  const fallbacks: string[] = [];
  if (platform === "win32") {
    if (cliId === "claude") {
      if (home) fallbacks.push(NodePath.win32.join(home, ".local", "bin", "claude.exe"));
      if (localAppData)
        fallbacks.push(NodePath.win32.join(localAppData, "Programs", "claude", "claude.exe"));
      if (appData) fallbacks.push(NodePath.win32.join(appData, "npm", "claude.cmd"));
    } else if (cliId === "codex") {
      if (localAppData)
        fallbacks.push(NodePath.win32.join(localAppData, "OpenAI", "Codex", "bin", "codex.exe"));
      if (appData) fallbacks.push(NodePath.win32.join(appData, "npm", "codex.cmd"));
    } else if (cliId === "kiro") {
      if (localAppData)
        fallbacks.push(
          NodePath.win32.join(localAppData, "Programs", "Kiro CLI", "bin", "kiro-cli.exe"),
        );
      if (programFiles)
        fallbacks.push(NodePath.win32.join(programFiles, "Kiro CLI", "bin", "kiro-cli.exe"));
      if (home) {
        fallbacks.push(NodePath.win32.join(home, ".kiro", "bin", "kiro-cli.exe"));
        fallbacks.push(NodePath.win32.join(home, ".local", "bin", "kiro-cli.exe"));
      }
    } else if (cliId === "opencode") {
      if (home) {
        fallbacks.push(NodePath.win32.join(home, ".opencode", "bin", "opencode.exe"));
        fallbacks.push(NodePath.win32.join(home, "scoop", "shims", "opencode.exe"));
      }
      if (localAppData)
        fallbacks.push(NodePath.win32.join(localAppData, "opencode", "bin", "opencode.exe"));
      if (appData) fallbacks.push(NodePath.win32.join(appData, "npm", "opencode.cmd"));
    } else if (cliId === "gemini") {
      if (appData) fallbacks.push(NodePath.win32.join(appData, "npm", "gemini.cmd"));
    }
  } else {
    if (cliId === "claude") {
      if (home) {
        fallbacks.push(NodePath.posix.join(home, ".local", "bin", "claude"));
        fallbacks.push(NodePath.posix.join(home, ".claude", "local", "claude"));
      }
      fallbacks.push("/opt/homebrew/bin/claude", "/usr/local/bin/claude");
    } else if (cliId === "codex") {
      if (home) fallbacks.push(NodePath.posix.join(home, ".local", "bin", "codex"));
      fallbacks.push("/opt/homebrew/bin/codex", "/usr/local/bin/codex");
    } else if (cliId === "kiro") {
      if (home) {
        fallbacks.push(NodePath.posix.join(home, ".local", "bin", "kiro-cli"));
        fallbacks.push(NodePath.posix.join(home, ".kiro", "bin", "kiro-cli"));
      }
      fallbacks.push("/opt/homebrew/bin/kiro-cli", "/usr/local/bin/kiro-cli");
    } else if (cliId === "opencode") {
      if (home) {
        fallbacks.push(NodePath.posix.join(home, ".opencode", "bin", "opencode"));
        fallbacks.push(NodePath.posix.join(home, ".local", "bin", "opencode"));
      }
      fallbacks.push("/opt/homebrew/bin/opencode", "/usr/local/bin/opencode");
    } else if (cliId === "gemini") {
      if (home) fallbacks.push(NodePath.posix.join(home, ".local", "bin", "gemini"));
      fallbacks.push("/opt/homebrew/bin/gemini", "/usr/local/bin/gemini");
    }
  }

  for (const candidate of fallbacks) {
    if (isRegularFile(candidate)) return candidate;
  }
  return undefined;
}

/** Resolves custom `configuredPath` -> in-app `<baseDir>/providers/bin/...` -> local `PATH` / installer binary. */
export function resolveEffectiveProviderBinary(input: {
  readonly configuredPath: string;
  readonly defaultCommand: string;
  readonly cliId: "claude" | "codex" | "kiro" | "opencode" | "gemini";
  readonly baseDir?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly homeDirectory: string;
  readonly platform?: NodeJS.Platform | undefined;
}): string {
  const expanded = expandCheHomePath(input.configuredPath.trim(), input.homeDirectory, {
    baseDir: input.baseDir,
    env: input.env,
    platform: input.platform,
  });
  if (expanded.length > 0 && expanded !== input.defaultCommand) {
    return expanded;
  }
  if (input.baseDir) {
    const managed = resolveManagedProviderExecutable(input.baseDir, input.cliId);
    if (managed !== undefined) {
      return managed;
    }
  }
  const env = input.env ?? process.env;
  const platform = input.platform ?? defaultPlatform();
  if (isCommandOnPath(input.defaultCommand, env, platform) !== undefined) {
    return input.defaultCommand;
  }
  const offPathLocal = discoverLocalProviderExecutable(input.cliId, {
    env,
    homeDirectory: input.homeDirectory,
    platform,
  });
  return offPathLocal ?? (expanded || input.defaultCommand);
}

const DEFAULT_COMPILE_CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1_000;
const COMPILE_CACHE_RUNTIME_MARKER = ".checode-runtime";

/**
 * Removes inactive V8 compile-cache subdirectories older than `maxAgeMs` (default 14 days).
 * Strictly best-effort: never throws on concurrent access or locked Windows handles.
 */
export function pruneCompileCacheDirectory(options: {
  readonly cacheRoot: string;
  readonly activeDir?: string | undefined;
  readonly runtimeKind?: "node" | "electron" | undefined;
  readonly nowMs?: number | undefined;
  readonly maxAgeMs?: number | undefined;
}): number {
  let removed = 0;
  try {
    const p = pathModuleFor(options.cacheRoot);
    const root = p.resolve(options.cacheRoot);
    if (!NodeFS.existsSync(root)) return 0;
    const activeResolved =
      options.activeDir !== undefined ? p.resolve(options.activeDir) : undefined;
    if (
      activeResolved !== undefined &&
      options.runtimeKind !== undefined &&
      activeResolved.startsWith(root) &&
      NodeFS.existsSync(activeResolved)
    ) {
      try {
        NodeFS.writeFileSync(
          p.join(activeResolved, COMPILE_CACHE_RUNTIME_MARKER),
          options.runtimeKind,
          "utf8",
        );
      } catch {}
    }
    const now = options.nowMs ?? Date.now();
    const maxAge = options.maxAgeMs ?? DEFAULT_COMPILE_CACHE_MAX_AGE_MS;
    for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = p.join(root, entry.name);
      if (activeResolved !== undefined && p.resolve(full) === activeResolved) continue;
      try {
        const stat = NodeFS.statSync(full);
        let newestMtime = stat.mtimeMs;
        for (const child of NodeFS.readdirSync(full)) {
          const childStat = NodeFS.statSync(p.join(full, child));
          if (childStat.mtimeMs > newestMtime) newestMtime = childStat.mtimeMs;
        }
        if (now - newestMtime > maxAge) {
          NodeFS.rmSync(full, { recursive: true, force: true });
          removed += 1;
        }
      } catch {}
    }
  } catch {}
  return removed;
}

/**
 * Resolves the Windows background service directory (`<baseDir>\service` when `baseDir` is known,
 * falling back to `<localAppData>\checode` only when no `baseDir` is configured).
 */
export function resolveWindowsServiceDir(options: {
  readonly baseDir?: string | undefined;
  readonly homeDir?: string | undefined;
  readonly localAppData?: string | undefined;
}): string {
  const configured = options.baseDir?.trim();
  if (configured && configured.length > 0) {
    return pathModuleFor(configured).join(configured, "service");
  }
  const localAppData = options.localAppData?.trim();
  if (localAppData && localAppData.length > 0) {
    return pathModuleFor(localAppData).join(localAppData, "checode");
  }
  const homeDir = options.homeDir?.trim();
  if (homeDir && homeDir.length > 0) {
    return pathModuleFor(homeDir).join(homeDir, "AppData", "Local", "checode");
  }
  return "checode";
}
