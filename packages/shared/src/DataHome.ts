// @effect-diagnostics nodeBuiltinImport:off -- Low-level data-drive & managed-provider path resolution runs before Effect layers initialize.
// @effect-diagnostics extendsNativeError:off -- DataHomeError is thrown in synchronous bootstrap code outside Effect generators.
// @effect-diagnostics globalDate:off -- Writes ISO timestamp in sticky location.json during early synchronous bootstrap.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { pathForRoot as pathModuleFor } from "./NodePath.ts";
import {
  PORTABLE_LAYOUT_RECEIPT,
  readWindowsPortableLayout,
  savedPortableLayoutRoot,
} from "./WindowsPortableLayout.ts";
import { windowsPowerShellPath } from "./windowsSystem.ts";

export type DataHomeResolvedBy =
  | "env"
  | "locator"
  | "sticky"
  | "portable"
  | "exe-drive"
  | "auto-drive";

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

/** Carry a launcher-selected data root into a child without inheriting a conflicting alias. */
export function withCheDataHomeEnv(
  inherited: Readonly<NodeJS.ProcessEnv>,
  root: string | undefined,
): NodeJS.ProcessEnv {
  const env = { ...inherited };
  for (const key of Object.keys(env)) {
    const name = NodePath.sep === "\\" ? key.toUpperCase() : key;
    if (CHE_DATA_HOME_ENV_KEYS.some((alias) => alias === name)) delete env[key];
  }
  if (root !== undefined) env.CHECODE_HOME = root;
  return env;
}

function readEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  caseInsensitive: boolean,
): string | undefined {
  if (!caseInsensitive) return env[name];
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && env[key] !== undefined) {
      return env[key];
    }
  }
  return undefined;
}

const ENSURED_DIR_TTL_MS = 60_000;
const ensuredDirectories = new Map<string, number>();

function ensureDirectoryCached(dir: string): void {
  const now = Date.now();
  const cachedAt = ensuredDirectories.get(dir);
  if (cachedAt !== undefined && now - cachedAt < ENSURED_DIR_TTL_MS) return;
  try {
    NodeFS.mkdirSync(dir, { recursive: true });
    if (ensuredDirectories.size >= 128) ensuredDirectories.clear();
    ensuredDirectories.set(dir, now);
  } catch {}
}

/** Unified environment resolver (`CHECODE_DATA_HOME` > `CHECODE_HOME` > `CHE_HOME`). */
export function resolveConfiguredCheDataHomeEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const caseInsensitive = NodePath.sep === "\\";
  for (const key of CHE_DATA_HOME_ENV_KEYS) {
    const raw = readEnvCaseInsensitive(env, key, caseInsensitive)?.trim();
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
  if (rawPath.length >= 2 && rawPath.charCodeAt(1) === 58 /* : */) {
    const c0 = rawPath.charCodeAt(0);
    if ((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122)) {
      if (rawPath.length === 2 || rawPath.charCodeAt(2) === 92 || rawPath.charCodeAt(2) === 47) {
        return c0 >= 97 ? String.fromCharCode(c0 - 32) : rawPath[0];
      }
    }
  }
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

const DATA_HOME_CACHE_SYMBOL = Symbol.for("checode.dataHomeCache");

interface DataHomeProcessCache {
  fixedDriveLetters: readonly string[] | undefined;
  windowsAutoBaseDir: { readonly key: string; readonly selection: DiscoveredDataHome } | undefined;
}

// Shared across separate bundles in one process (e.g. Electron compileCache.cjs and main.cjs).
function getDataHomeCache(): DataHomeProcessCache {
  const holder = globalThis as Record<PropertyKey, unknown>;
  let cache = holder[DATA_HOME_CACHE_SYMBOL] as DataHomeProcessCache | undefined;
  if (cache === undefined) {
    cache = { fixedDriveLetters: undefined, windowsAutoBaseDir: undefined };
    holder[DATA_HOME_CACHE_SYMBOL] = cache;
  }
  return cache;
}

function queryFixedDriveLetters(platform: NodeJS.Platform): readonly string[] {
  if (platform !== "win32") return [];
  const cache = getDataHomeCache();
  if (cache.fixedDriveLetters !== undefined) return cache.fixedDriveLetters;
  try {
    const output = NodeChildProcess.execFileSync(
      windowsPowerShellPath(process.env),
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[IO.DriveInfo]::GetDrives() | Where-Object DriveType -eq Fixed | ForEach-Object { $_.Name[0] }",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 4_000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const letters = output
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/:$/, "").toUpperCase())
      .filter((letter) => /^[D-Z]$/.test(letter));
    cache.fixedDriveLetters = letters;
    return letters;
  } catch {
    return DATA_DRIVE_LETTERS;
  }
}

function listDataDrives(letters: readonly string[]): DriveCandidate[] {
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

function checkSavedDataRoot(root: string): void {
  if (!NodeFS.statSync(root, { throwIfNoEntry: false })?.isDirectory()) {
    throw new DataHomeError(
      `The saved CheCode data directory ${root} is missing. Restore it or set CHECODE_DATA_HOME to its new location.`,
    );
  }
  if (pathModuleFor(root) !== NodePath.win32) return;
  const installRoot = savedPortableLayoutRoot(root);
  const portable = installRoot === undefined ? undefined : readWindowsPortableLayout(installRoot);
  if (portable && "error" in portable) throw new DataHomeError(portable.error);
  if (portable && NodePath.win32.relative(root, portable.dataRoot) !== "")
    throw new DataHomeError(
      `The saved CheCode data directory ${root} does not match this installation's Windows account.`,
    );
}

function writeDataHomeLocatorBestEffort(locatorFile: string, root: string): void {
  try {
    const p = pathModuleFor(locatorFile);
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
    if (NodeFS.existsSync(markerPath)) return;
    if (resolvedBy !== "locator" && resolvedBy !== "portable")
      NodeFS.mkdirSync(root, { recursive: true });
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
  if (resolvedBy === "locator") checkSavedDataRoot(root);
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

function windowsInstallRoot(exeDir: string | undefined): string | undefined {
  if (!exeDir) return undefined;
  const dir = NodePath.win32.resolve(exeDir);
  return NodePath.win32.basename(dir).toLowerCase() === "app"
    ? NodePath.win32.dirname(dir)
    : undefined;
}

/** The install root is the parent of app/. Older scope receipts identify the profile within that root. */
export function deriveExeDataRoot(
  exeDir: string,
  fixedLetters?: ReadonlySet<string>,
): string | undefined {
  const letter = extractWindowsDriveLetter(exeDir);
  if (letter === undefined || FORBIDDEN_LETTERS.has(letter)) return undefined;
  if (fixedLetters !== undefined && !fixedLetters.has(letter)) {
    return undefined;
  }
  return windowsInstallRoot(exeDir) ?? `${letter}:\\${APP_DIR_NAME}`;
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
  letters: readonly string[],
  readMarker: (letter: string) => LocationMarkerMetadata | undefined = readWindowsLocationMarker,
): string | undefined {
  const stickyEntries: Array<{ readonly letter: string; readonly createdAtMs: number }> = [];
  for (const letter of letters) {
    const marker = readMarker(letter);
    if (marker !== undefined) {
      stickyEntries.push({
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
  return stickyEntries[0]!.letter;
}

interface DriveDiscoveryOptions {
  readonly exeDir?: string | undefined;
  readonly probeDrives?: (() => DriveCandidate[]) | undefined;
  readonly locatorFile?: string | undefined;
  readonly readLocationMarker?:
    | ((letter: string) => LocationMarkerMetadata | undefined)
    | undefined;
  readonly readPortableLayout?: typeof readWindowsPortableLayout | undefined;
}

const usesHostDrives = (options?: DriveDiscoveryOptions) =>
  !options?.probeDrives && !options?.readLocationMarker && !options?.readPortableLayout;

function dataHomeLocator(
  options: DriveDiscoveryOptions | undefined,
  platform: NodeJS.Platform,
  homeDirectory: string,
  join: (first: string, ...parts: string[]) => string = NodePath.win32.join,
): string | undefined {
  if (options?.locatorFile !== undefined) return options.locatorFile;
  if (platform !== "win32" || defaultPlatform() !== "win32" || !usesHostDrives(options))
    return undefined;
  return join(homeDirectory, ".che", LOCATOR_FILENAME);
}

type DiscoveredDataHome = Pick<DataHomeLayout, "root" | "resolvedBy">;

function discoverDataHome(
  platform: NodeJS.Platform,
  options: DriveDiscoveryOptions,
): DiscoveredDataHome {
  const probed = options.probeDrives?.();
  const letters = (
    probed?.map((drive) => drive.letter.toUpperCase()) ?? queryFixedDriveLetters(platform)
  ).filter((letter) => /^[D-Z]$/.test(letter));
  const standardRoot = (letter: string) => `${letter}:\\${APP_DIR_NAME}`;
  const sticky = selectStickyDataDrive(letters, options.readLocationMarker);
  if (sticky) return { root: standardRoot(sticky), resolvedBy: "sticky" };

  const exeDir =
    options.exeDir ?? (platform === "win32" ? NodePath.win32.dirname(process.execPath) : undefined);
  const exeRoot = exeDir === undefined ? undefined : deriveExeDataRoot(exeDir, new Set(letters));
  const installed = exeRoot === undefined ? undefined : windowsInstallRoot(exeDir);
  const readLayout = options.readPortableLayout ?? readWindowsPortableLayout;
  const reserved = new Map<string, string>();
  const roots = [...letters]
    .sort()
    .map(standardRoot)
    .filter((root) => root.toLowerCase() !== installed?.toLowerCase());
  if (installed !== undefined) roots.unshift(installed);
  for (const root of roots) {
    const layout = readLayout(root);
    if (!layout) continue;
    if ("dataRoot" in layout) return { root: layout.dataRoot, resolvedBy: "portable" };
    if (root === installed) throw new DataHomeError(layout.error);
    reserved.set(root.toLowerCase(), layout.error);
  }
  if (exeRoot !== undefined && !reserved.has(exeRoot.toLowerCase()))
    return { root: exeRoot, resolvedBy: "exe-drive" };
  // Only first-time placement needs free-space statistics.
  const eligible = letters.filter((letter) => !reserved.has(standardRoot(letter).toLowerCase()));
  const best = (
    probed?.filter((drive) => eligible.includes(drive.letter.toUpperCase())) ??
    listDataDrives(eligible)
  ).sort((a, b) => b.freeBytes - a.freeBytes)[0];
  if (best) return { root: `${best.letter}:\\${APP_DIR_NAME}`, resolvedBy: "auto-drive" };
  const unavailable = reserved.values().next().value;
  if (unavailable) throw new DataHomeError(unavailable);
  throw new DataHomeError(
    "No fixed non-system data drive is available. Reconnect the data drive or set CHECODE_DATA_HOME.",
  );
}

/** Resolves the strict non-C CheCode data home layout and creates its directory tree. */
export function resolveDataHome(
  options?: DriveDiscoveryOptions & {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly isDriveMounted?: ((letter: string) => boolean) | undefined;
  },
): DataHomeLayout {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? defaultPlatform();
  const isDriveMounted = defaultIsDriveMounted(platform, options?.isDriveMounted);

  const fromEnv = resolveConfiguredCheDataHomeEnv(env);
  if (fromEnv !== undefined) {
    return materialize(fromEnv, "env", platform, isDriveMounted, options?.locatorFile);
  }

  const locatorFile = dataHomeLocator(options, platform, NodeOS.homedir());
  if (locatorFile !== undefined) {
    const locator = readDataHomeLocatorBestEffort(locatorFile);
    if (locator !== undefined) {
      return materialize(locator.root, "locator", platform, isDriveMounted, locatorFile);
    }
  }

  const chosen = discoverDataHome(platform, options ?? {});
  return materialize(chosen.root, chosen.resolvedBy, platform, isDriveMounted, locatorFile);
}

/**
 * Priority: `CHECODE_DATA_HOME` > `CHECODE_HOME` > `CHE_HOME` > `locator.json` > sticky `location.json` > initial fixed drive.
 */
export function resolveDefaultCheBaseDir(
  options: DriveDiscoveryOptions & {
    readonly homeDirectory: string;
    readonly joinPath?: ((first: string, ...segments: string[]) => string) | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly isDriveMounted?: ((letter: string) => boolean) | undefined;
    readonly persistMarker?: boolean | undefined;
  },
): string {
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

  const useHostDrives = usesHostDrives(options);
  // Early startup may read the saved location even when it must not create or update markers.
  const effectiveLocatorFile = dataHomeLocator(options, platform, options.homeDirectory, joiner);

  if (effectiveLocatorFile !== undefined) {
    const locator = readDataHomeLocatorBestEffort(effectiveLocatorFile);
    if (locator !== undefined) {
      const validatedRoot = assertValidDataRoot(locator.root, {
        platform: "win32",
        isDriveMounted,
      });
      checkSavedDataRoot(validatedRoot);
      if (options.persistMarker !== false) {
        writeLocationMarkerBestEffort(validatedRoot, "locator", platform);
      }
      return validatedRoot;
    }
  }

  const exeDir =
    options.exeDir ?? (process.execPath ? NodePath.win32.dirname(process.execPath) : undefined);
  if (useHostDrives && extractWindowsDriveLetter(options.homeDirectory) !== "C") {
    const installRoot = windowsInstallRoot(exeDir);
    if (
      !installRoot ||
      !NodeFS.existsSync(NodePath.win32.join(installRoot, PORTABLE_LAYOUT_RECEIPT))
    ) {
      return joiner(options.homeDirectory, ".che");
    }
  }
  const cache = getDataHomeCache();
  const cacheKey = `${options.homeDirectory}|${exeDir ?? ""}`;
  const cacheable = useHostDrives && options.locatorFile === undefined;
  const cached =
    cacheable && cache.windowsAutoBaseDir?.key === cacheKey
      ? cache.windowsAutoBaseDir.selection
      : undefined;
  const cachedLetter = cached && extractWindowsDriveLetter(cached.root);
  // Keep a cached sticky root even when offline so assertValidDataRoot throws instead of falling back.
  const chosen =
    cached &&
    (cached.resolvedBy === "sticky" || (cachedLetter !== undefined && isDriveMounted(cachedLetter)))
      ? cached
      : discoverDataHome(platform, { ...options, exeDir });
  const root = assertValidDataRoot(chosen.root, { platform, isDriveMounted });
  if (options.persistMarker !== false) {
    writeLocationMarkerBestEffort(root, chosen.resolvedBy, platform);
    if (effectiveLocatorFile !== undefined)
      writeDataHomeLocatorBestEffort(effectiveLocatorFile, root);
  }
  if (
    cacheable &&
    chosen.resolvedBy !== "portable" &&
    (options.persistMarker !== false || chosen.resolvedBy !== "auto-drive")
  ) {
    cache.windowsAutoBaseDir = { key: cacheKey, selection: chosen };
  }
  return root;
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

/** Shared by early CLI startup and the server after command-line parsing. */
export function resolveCliDataRoot(
  explicit: string | undefined,
  options: {
    readonly homeDirectory: string;
    readonly platform: NodeJS.Platform;
    readonly env: NodeJS.ProcessEnv;
    readonly persistMarker?: boolean | undefined;
  },
): string {
  const value = explicit?.trim() || resolveConfiguredCheDataHomeEnv(options.env);
  if (!value) return resolveDefaultCheBaseDir(options);
  const path = options.platform === "win32" ? NodePath.win32 : NodePath.posix;
  const expanded = expandCheHomePath(value, options.homeDirectory, options);
  const root = path.resolve(expanded);
  return options.platform === "win32" ? assertValidDataRoot(root, { platform: "win32" }) : root;
}

const DATA_HOME_TEMP_KEYS = ["TMP", "TEMP", "TMPDIR"] as const;
const DATA_HOME_TEMP_ENV_KEYS = new Set<string>([...DATA_HOME_TEMP_KEYS, "NPM_CONFIG_CACHE"]);

function applyWindowsDataHomeEnv(
  baseDir: string,
  baseEnv: NodeJS.ProcessEnv,
  prependShims: boolean,
): NodeJS.ProcessEnv {
  const redirectTemp = isNonSystemWindowsDrivePath(baseDir);
  const isWinPath = /^[A-Za-z]:[\\/]/.test(baseDir) || baseDir.startsWith("\\\\");
  if (!redirectTemp && !prependShims) return baseEnv;

  const next: NodeJS.ProcessEnv = {};
  const existingTemp: Partial<Record<string, string>> = {};
  let existingPath: string | undefined;
  let canonicalPath: string | undefined;

  // Single pass over baseEnv: copy unaffected keys while deduplicating temp/cache and PATH casings.
  for (const key in baseEnv) {
    const value = baseEnv[key];
    if (value === undefined) continue;
    const len = key.length;
    if (len === 3 || len === 4 || len === 6 || len === 16) {
      const upper = isWinPath ? key.toUpperCase() : key;
      if (redirectTemp && DATA_HOME_TEMP_ENV_KEYS.has(upper)) {
        if (key === upper || existingTemp[upper] === undefined) {
          existingTemp[upper] = value;
        }
        continue;
      }
      if (prependShims && upper === "PATH") {
        if (key === "PATH") canonicalPath = value;
        else if (key === "Path" || existingPath === undefined) existingPath = value;
        continue;
      }
    }
    next[key] = value;
  }

  if (redirectTemp) {
    const tmpDir = NodePath.win32.join(baseDir, "tmp");
    let ensuredTmp = false;
    for (const key of DATA_HOME_TEMP_KEYS) {
      const current = existingTemp[key];
      if (current !== undefined && isNonSystemWindowsDrivePath(current)) {
        next[key] = current;
      } else {
        if (!ensuredTmp) {
          ensureDirectoryCached(tmpDir);
          ensuredTmp = true;
        }
        next[key] = tmpDir;
      }
    }
    const currentNpmCache = existingTemp.NPM_CONFIG_CACHE;
    if (currentNpmCache !== undefined && isNonSystemWindowsDrivePath(currentNpmCache)) {
      next.NPM_CONFIG_CACHE = currentNpmCache;
    } else {
      const npmCacheDir = NodePath.win32.join(baseDir, "cache", "npm");
      ensureDirectoryCached(npmCacheDir);
      next.NPM_CONFIG_CACHE = npmCacheDir;
    }
  }

  if (prependShims) {
    const shimsDir = managedProviderShimsDir(baseDir);
    ensureDirectoryCached(shimsDir);
    next.PATH = prependShimsToPath(shimsDir, canonicalPath ?? existingPath ?? "", isWinPath);
  }

  return next;
}

/** Redirects missing or system-drive temp & npm cache vars onto `<baseDir>` while preserving existing non-C paths. */
export function applyDataHomeTempEnvironment(
  baseDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return applyWindowsDataHomeEnv(baseDir, baseEnv, false);
}

export function managedProvidersRoot(baseDir: string): string {
  return pathModuleFor(baseDir).join(baseDir, "providers");
}

function managedProviderShimsDir(baseDir: string): string {
  return pathModuleFor(baseDir).join(baseDir, "providers", "shims");
}

function normalizeWindowsPathEntry(entry: string): string {
  let start = 0;
  let end = entry.length;
  while (start < end && entry.charCodeAt(start) <= 32) start += 1;
  while (end > start && entry.charCodeAt(end - 1) <= 32) end -= 1;
  if (end - start >= 2 && entry.charCodeAt(start) === 34 && entry.charCodeAt(end - 1) === 34) {
    start += 1;
    end -= 1;
  }
  while (end > start) {
    const c = entry.charCodeAt(end - 1);
    if (c === 92 || c === 47) end -= 1;
    else break;
  }
  return entry.slice(start, end).toLowerCase();
}

const shimsPathCache = new Map<string, string>();

function prependShimsToPath(shimsDir: string, existing: string, isWinPath: boolean): string {
  const cacheKey = `${isWinPath ? "w" : "p"}\0${shimsDir}\0${existing}`;
  const cached = shimsPathCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const sep = isWinPath ? ";" : ":";
  const parts = existing.split(sep).filter((entry) => entry.length > 0);
  const normalizedShimsDir = isWinPath ? normalizeWindowsPathEntry(shimsDir) : shimsDir;
  const alreadyPresent = isWinPath
    ? parts.some((entry) => normalizeWindowsPathEntry(entry) === normalizedShimsDir)
    : parts.includes(shimsDir);
  const resolved = alreadyPresent ? existing : [shimsDir, ...parts].join(sep);
  if (shimsPathCache.size >= 64) shimsPathCache.clear();
  shimsPathCache.set(cacheKey, resolved);
  return resolved;
}

/** Prepends `<baseDir>/providers/shims` to `PATH` and redirects system-drive temp/npm cache off C:. */
export function withInAppProviderEnvironment(
  baseDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (!baseDir.trim()) return baseEnv;
  return applyWindowsDataHomeEnv(baseDir, baseEnv, true);
}

const MANAGED_BINARY_CANDIDATES = {
  claude: ["package/claude.exe", "package/claude", "package/cli.js", "claude.exe", "claude"],
  codex: ["package/vendor/codex.exe", "package/vendor/codex", "codex.exe", "codex"],
  grok: ["package/bin/grok.exe", "package/bin/grok", "grok.exe", "grok"],
  kiro: ["kirocli/bin/kiro-cli.exe", "kirocli/bin/kiro-cli", "kiro-cli.exe", "kiro-cli"],
  muse: ["muse.exe", "muse"],
  opencode: ["package/bin/opencode.exe", "package/bin/opencode", "opencode.exe", "opencode"],
  gemini: ["package/bundle/gemini.js", "gemini.js"],
  pi: ["pi.exe", "pi/pi"],
  fx: ["fx"],
} as const;

type LocalCli = keyof typeof MANAGED_BINARY_CANDIDATES;

export function isLocalProviderCli(id: string): id is LocalCli {
  return Object.hasOwn(MANAGED_BINARY_CANDIDATES, id);
}

function isRegularFile(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  if (!isRegularFile(filePath)) return false;
  if (platform === "win32") return true;
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

interface SetupRecordsCacheEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly versions: ReadonlyMap<string, string>;
  readonly resolvedBinaries: Map<LocalCli, string | undefined>;
}

const setupRecordsCache = new Map<string, SetupRecordsCacheEntry>();

function readSetupRecordsEntry(recordsPath: string): SetupRecordsCacheEntry | undefined {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(recordsPath);
  } catch {
    setupRecordsCache.delete(recordsPath);
    return undefined;
  }
  const cached = setupRecordsCache.get(recordsPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }
  try {
    const parsed = JSON.parse(NodeFS.readFileSync(recordsPath, "utf8")) as Record<
      string,
      { readonly version?: unknown }
    >;
    const versions = new Map<string, string>();
    for (const [id, record] of Object.entries(parsed)) {
      const rawVer = record?.version;
      if (typeof rawVer === "string" && SAFE_ID_PATTERN.test(rawVer) && !rawVer.includes("..")) {
        versions.set(id, rawVer);
      }
    }
    if (setupRecordsCache.size >= 32) setupRecordsCache.clear();
    const entry: SetupRecordsCacheEntry = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      versions,
      resolvedBinaries: new Map(),
    };
    setupRecordsCache.set(recordsPath, entry);
    return entry;
  } catch {
    setupRecordsCache.delete(recordsPath);
    return undefined;
  }
}

/** Resolves an Agent CLI binary installed in-app under `<baseDir>/providers/bin/<cliId>/versions/<ver>/`. */
export function resolveManagedProviderExecutable(
  baseDir: string,
  cliId: LocalCli,
): string | undefined {
  const p = pathModuleFor(baseDir);
  const providersRoot = p.join(baseDir, "providers");
  const recordsPath = p.join(providersRoot, "setup.json");
  const entry = readSetupRecordsEntry(recordsPath);
  if (!entry) return undefined;
  if (entry.resolvedBinaries.has(cliId)) {
    const cached = entry.resolvedBinaries.get(cliId);
    if (cached === undefined || isRegularFile(cached)) return cached;
  }
  const version = entry.versions.get(cliId);
  if (!version) {
    entry.resolvedBinaries.set(cliId, undefined);
    return undefined;
  }
  const verRoot = p.join(providersRoot, "bin", cliId, "versions", version);
  const candidates: readonly string[] = MANAGED_BINARY_CANDIDATES[cliId];
  for (const rel of candidates) {
    const direct = p.join(verRoot, ...rel.split("/"));
    if (isRegularFile(direct)) {
      entry.resolvedBinaries.set(cliId, direct);
      return direct;
    }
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
    for (const child of entries) {
      const full = p.join(current.dir, child);
      if (isRegularFile(full)) {
        if (targetNames.has(child.toLowerCase())) {
          entry.resolvedBinaries.set(cliId, full);
          return full;
        }
      } else {
        queue.push({ dir: full, depth: current.depth + 1 });
      }
    }
  }
  entry.resolvedBinaries.set(cliId, undefined);
  return undefined;
}

interface PathDirCacheEntry {
  readonly mtimeMs: number;
  readonly names: ReadonlySet<string>;
  readonly lowerToActual: ReadonlyMap<string, string>;
}

const pathDirListingCache = new Map<string, PathDirCacheEntry>();

function readPathDirListing(dir: string): PathDirCacheEntry | undefined {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(dir);
  } catch {
    pathDirListingCache.delete(dir);
    return undefined;
  }
  if (!stat.isDirectory()) return undefined;
  const cached = pathDirListingCache.get(dir);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached;
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(dir);
  } catch {
    pathDirListingCache.delete(dir);
    return undefined;
  }
  const names = new Set<string>();
  const lowerToActual = new Map<string, string>();
  for (const name of entries) {
    names.add(name);
    const lower = name.toLowerCase();
    if (!lowerToActual.has(lower)) lowerToActual.set(lower, name);
  }
  if (pathDirListingCache.size >= 256) pathDirListingCache.clear();
  const next: PathDirCacheEntry = { mtimeMs: stat.mtimeMs, names, lowerToActual };
  pathDirListingCache.set(dir, next);
  return next;
}

function windowsPathExtensions(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = readEnvCaseInsensitive(env, "PATHEXT", true)?.trim();
  if (!raw) return [".exe", ".cmd", ".bat", ".com"];
  const exts = raw
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.startsWith(".") && entry.length > 1);
  return exts.length > 0 ? exts : [".exe", ".cmd", ".bat", ".com"];
}

function isCommandOnPath(
  commandName: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  const isWin = platform === "win32";
  const rawPath = readEnvCaseInsensitive(env, "PATH", isWin) ?? "";
  if (!rawPath) return undefined;
  const sep = isWin ? ";" : ":";
  const exts = isWin ? windowsPathExtensions(env) : [""];
  const joiner = isWin ? NodePath.win32.join : NodePath.join;
  const lowerCommand = commandName.toLowerCase();
  for (const rawDir of rawPath.split(sep)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    const listing = readPathDirListing(dir);
    if (!listing) continue;
    for (const ext of exts) {
      const targetName = isWin
        ? listing.lowerToActual.get(`${lowerCommand}${ext}`)
        : listing.names.has(`${commandName}${ext}`)
          ? `${commandName}${ext}`
          : undefined;
      if (targetName === undefined) continue;
      const candidate = joiner(dir, targetName);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return undefined;
}

interface LocalCliOptions {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly homeDirectory?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}

export function discoverLocalProviderExecutable(
  cliId: LocalCli,
  options?: LocalCliOptions,
): string | undefined {
  const command = cliId === "kiro" ? "kiro-cli" : cliId;
  return (
    isCommandOnPath(command, options?.env ?? process.env, options?.platform ?? defaultPlatform()) ??
    findOffPathProviderExecutable(cliId, options)
  );
}

export function findOffPathProviderExecutable(
  cliId: LocalCli,
  options?: LocalCliOptions,
  isFile = isRegularFile,
): string | undefined {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? defaultPlatform();
  const isWin = platform === "win32";
  const home =
    options?.homeDirectory ??
    readEnvCaseInsensitive(env, "USERPROFILE", isWin) ??
    readEnvCaseInsensitive(env, "HOME", isWin) ??
    NodeOS.homedir();

  const localAppData = readEnvCaseInsensitive(env, "LOCALAPPDATA", isWin)?.trim();
  const appData = readEnvCaseInsensitive(env, "APPDATA", isWin)?.trim();
  const programFiles = readEnvCaseInsensitive(env, "ProgramFiles", isWin)?.trim();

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
    } else if (cliId === "pi") {
      const agentDir =
        readEnvCaseInsensitive(env, "PI_CODING_AGENT_DIR", true) ||
        NodePath.win32.join(home, ".pi", "agent");
      fallbacks.push(NodePath.win32.join(agentDir, "bin", "pi.cmd"));
      if (appData) fallbacks.push(NodePath.win32.join(appData, "npm", "pi.cmd"));
    } else if (cliId === "grok") {
      const grokHome =
        readEnvCaseInsensitive(env, "GROK_HOME", true)?.trim() ||
        (home ? NodePath.win32.join(home, ".grok") : "");
      if (grokHome) fallbacks.push(NodePath.win32.join(grokHome, "bin", "grok.exe"));
      if (home) fallbacks.push(NodePath.win32.join(home, ".local", "bin", "grok.exe"));
      if (appData) fallbacks.push(NodePath.win32.join(appData, "npm", "grok.cmd"));
    } else if (cliId === "muse") {
      if (home) fallbacks.push(NodePath.win32.join(home, ".local", "bin", "muse.exe"));
      if (localAppData)
        fallbacks.push(NodePath.win32.join(localAppData, "muse", "bin", "muse.exe"));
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
    } else if (cliId === "pi") {
      const agentDir = env["PI_CODING_AGENT_DIR"] || NodePath.posix.join(home, ".pi", "agent");
      fallbacks.push(
        NodePath.posix.join(agentDir, "bin", "pi"),
        NodePath.posix.join(home, ".local", "bin", "pi"),
      );
    } else if (cliId === "grok") {
      const grokHome = env["GROK_HOME"]?.trim() || (home ? NodePath.posix.join(home, ".grok") : "");
      if (grokHome) fallbacks.push(NodePath.posix.join(grokHome, "bin", "grok"));
      if (home) fallbacks.push(NodePath.posix.join(home, ".local", "bin", "grok"));
      fallbacks.push("/opt/homebrew/bin/grok", "/usr/local/bin/grok");
    } else if (cliId === "muse") {
      if (home) fallbacks.push(NodePath.posix.join(home, ".local", "bin", "muse"));
      fallbacks.push("/opt/homebrew/bin/muse", "/usr/local/bin/muse");
    } else if (cliId === "fx") {
      if (home) fallbacks.push(NodePath.posix.join(home, ".local", "bin", "fx"));
      fallbacks.push("/opt/homebrew/bin/fx", "/usr/local/bin/fx");
    }
  }

  return fallbacks.find(isFile);
}

/** Resolves custom `configuredPath` -> in-app `<baseDir>/providers/bin/...` -> local `PATH` / installer binary. */
export function resolveEffectiveProviderBinary(input: {
  readonly configuredPath: string;
  readonly defaultCommand: string;
  readonly cliId: LocalCli;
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
  const offPathLocal = findOffPathProviderExecutable(input.cliId, {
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
      p.relative(root, p.dirname(activeResolved)) === ""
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
    const cutoff = now - maxAge;
    for (const entry of NodeFS.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^v\d/.test(entry.name)) continue;
      const full = p.join(root, entry.name);
      if (activeResolved !== undefined && p.relative(full, activeResolved) === "") continue;
      try {
        if (NodeFS.statSync(full).mtimeMs >= cutoff) continue;
        const hasRecentWrites = NodeFS.readdirSync(full).some(
          (child) => NodeFS.statSync(p.join(full, child)).mtimeMs >= cutoff,
        );
        if (!hasRecentWrites) {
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
