// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import type { ServerProviderCompatibilityAdvisory } from "@cheche/contracts";
import { expandHomePath } from "@cheche/provider-core/server/pathExpansion";
import * as HostProcess from "@cheche/shared/HostProcess";
import { compareSemverVersions } from "@cheche/shared/semver";
import {
  CommandResolutionCache,
  resolveCommandPath,
  resolveSpawnCommand,
} from "@cheche/shared/shell";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const CODEX_CLI_VERSION_OUTPUT = /^codex-cli v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u;
const WINDOWS_CODEX_MSIX_PACKAGE = /^OpenAI\.Codex_(\d+(?:\.\d+)*)_/iu;
const WINDOWS_CODEX_APPX_NAME = "OpenAI.Codex";
const WINDOWS_APPX_CACHE_TTL_MS = 60_000;

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const LocalProbeRecord = Schema.fromJsonString(
  Schema.Struct({ executablePath: Schema.String, fingerprint: Schema.String, version: Version }),
);
const decodeLocalProbeRecord = Schema.decodeEffect(LocalProbeRecord);
const encodeLocalProbeRecord = Schema.encodeEffect(LocalProbeRecord);
const decodeNpmCodexPackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ name: Schema.Literal("@openai/codex"), version: Schema.String }),
  ),
);

export interface DiscoveredLocalCodexExecutable {
  readonly executablePath: string;
  readonly version: string;
  readonly fingerprint: string;
  readonly persists: boolean;
}

export interface LocalCodexProbeCacheEntry {
  readonly fingerprint: string;
  readonly executable: DiscoveredLocalCodexExecutable;
}

export interface WindowsAppxLocationsCacheEntry {
  readonly locations: ReadonlyArray<string>;
  readonly expiresAtMs: number;
}

export type WindowsAppxInstallLocationsLookup = (
  packageName: string,
  environment: NodeJS.ProcessEnv,
) => Effect.Effect<
  ReadonlyArray<string>,
  never,
  ChildProcessSpawner.ChildProcessSpawner | Path.Path
>;

function readWindowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const target = name.toUpperCase();
  const value = Object.entries(env)
    .findLast(([key]) => key.toUpperCase() === target)?.[1]
    ?.trim();
  return value && value.length > 0 ? value : undefined;
}

const appxInFlightByCache = new WeakMap<
  Map<string, WindowsAppxLocationsCacheEntry>,
  Map<string, Deferred.Deferred<ReadonlyArray<string>>>
>();

const coalesceAppxLookup = Effect.fn("CodexExecutable.coalesceAppxLookup")(function* <R>(
  appxCache: Map<string, WindowsAppxLocationsCacheEntry> | undefined,
  packageName: string,
  lookup: () => Effect.Effect<ReadonlyArray<string>, never, R>,
) {
  if (appxCache === undefined) return yield* lookup();
  let inFlight = appxInFlightByCache.get(appxCache);
  if (inFlight === undefined) {
    inFlight = new Map();
    appxInFlightByCache.set(appxCache, inFlight);
  }
  const map = inFlight;
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const existing = map.get(packageName);
      if (existing !== undefined) return { deferred: existing, owner: false } as const;
      const deferred = Deferred.makeUnsafe<ReadonlyArray<string>>();
      map.set(packageName, deferred);
      return { deferred, owner: true } as const;
    }),
    (claim) =>
      claim.owner
        ? lookup().pipe(
            Effect.onExit((exit) =>
              Deferred.succeed(claim.deferred, Exit.isSuccess(exit) ? exit.value : []).pipe(
                Effect.asVoid,
              ),
            ),
          )
        : Deferred.await(claim.deferred),
    (claim) =>
      claim.owner
        ? Effect.sync(() => {
            if (map.get(packageName) === claim.deferred) map.delete(packageName);
          })
        : Effect.void,
  );
});

const queryWindowsAppxInstallLocations: WindowsAppxInstallLocationsLookup = (
  packageName,
  environment,
) => {
  if (!/^[A-Za-z0-9._-]+$/u.test(packageName)) {
    return Effect.succeed([]);
  }
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const systemRoot = readWindowsEnv(environment, "SystemRoot");
    const powershell = systemRoot
      ? NodePath.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
      : "powershell.exe";
    const command = `[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); Get-AppxPackage -Name '${packageName}' | Sort-Object { [version]$_.Version } -Descending | Select-Object -ExpandProperty InstallLocation`;
    const child = yield* spawner.spawn(
      ChildProcess.make(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], {
        env: environment,
        extendEnv: false,
        shell: false,
      }),
    );
    const [stdout, , exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) return [];
    return stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }).pipe(
    Effect.scoped,
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
};

export const WindowsAppxInstallLocations = Context.Reference<WindowsAppxInstallLocationsLookup>(
  "server/provider/CodexExecutable/WindowsAppxInstallLocations",
  {
    defaultValue: () => queryWindowsAppxInstallLocations,
  },
);

export function isDefaultCodexBinaryPath(binaryPath: string): boolean {
  const normalized = binaryPath.trim().toLowerCase();
  return normalized === "" || normalized === "codex" || normalized === "codex.exe";
}

export function parseCodexCliVersion(output: string): string | null {
  return CODEX_CLI_VERSION_OUTPUT.exec(output.trim())?.[1] ?? null;
}

function stripTomlLineComment(line: string): string {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      if (character === "'") quote = null;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (character === "#") {
      return line.slice(0, index);
    }
  }
  return line;
}

function decodeTomlBasicString(raw: string): string {
  try {
    return JSON.parse(`"${raw}"`) as string;
  } catch {
    return raw.replaceAll("\\\\", "\\").replaceAll('\\"', '"');
  }
}

export function extractCodexCliPathsFromConfigToml(content: string): ReadonlyArray<string> {
  const results: Array<string> = [];
  const seen = new Set<string>();
  const pattern = /(?:^|[,\s{])CODEX_CLI_PATH\s*=\s*(?:'([^'\r\n]+)'|"((?:[^"\\\r\n]|\\.)+)")/gu;

  for (const rawLine of content.split(/\r?\n/u)) {
    const line = stripTomlLineComment(rawLine);
    pattern.lastIndex = 0;
    for (let match = pattern.exec(line); match !== null; match = pattern.exec(line)) {
      const value = (match[1] ?? decodeTomlBasicString(match[2] ?? "")).trim();
      if (value.length === 0) continue;
      const key = value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      results.push(value);
    }
  }
  return results;
}

export function parseWindowsCodexMsixPackageVersion(
  directoryName: string,
): ReadonlyArray<number> | null {
  const match = WINDOWS_CODEX_MSIX_PACKAGE.exec(directoryName);
  if (!match) return null;
  const parts = match[1]!.split(".").map((segment) => Number.parseInt(segment, 10));
  return parts.every(Number.isInteger) ? parts : null;
}

function compareNumericVersionTuples(
  left: ReadonlyArray<number>,
  right: ReadonlyArray<number>,
): number {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index] ?? 0;
    const rightPart = right[index] ?? 0;
    if (leftPart !== rightPart) return leftPart - rightPart;
  }
  return 0;
}

const joinPathForPlatform = (
  platform: NodeJS.Platform,
  pathService: Path.Path,
  ...segments: ReadonlyArray<string>
) => (platform === "win32" ? NodePath.win32.join(...segments) : pathService.join(...segments));

const detectLocalCodexKind = Effect.fn("CodexExecutable.detectLocalKind")(
  function* (realExecutablePath: string, platform: NodeJS.Platform) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseName =
      platform === "win32"
        ? NodePath.win32.basename(realExecutablePath)
        : path.basename(realExecutablePath);
    if (/^(?:volta-shim|mise|aqua-proxy)(?:\.exe)?$/iu.test(baseName)) {
      return "launcher" as const;
    }
    if (platform === "win32") {
      if (NodePath.win32.extname(realExecutablePath).toLowerCase() !== ".exe") {
        return "launcher" as const;
      }
      for (const extension of [".bunx", ".shim"]) {
        const marker = yield* fs
          .stat(realExecutablePath.slice(0, -4) + extension)
          .pipe(Effect.option);
        if (
          Option.isSome(marker) &&
          marker.value.type === "File" &&
          Number(marker.value.size) > 0
        ) {
          return "launcher" as const;
        }
      }
      const info = yield* fs.stat(realExecutablePath);
      return info.type === "File" && Number(info.size) > 0 ? ("native" as const) : null;
    }
    const header = yield* fs.open(realExecutablePath, { flag: "r" }).pipe(
      Effect.flatMap((file) => file.readAlloc(2)),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isSome(header) && header.value[0] === 0x23 && header.value[1] === 0x21) {
      return "launcher" as const;
    }
    const info = yield* fs.stat(
      path.join(path.dirname(realExecutablePath), "codex-code-mode-host"),
    );
    return info.type === "File" && Number(info.size) > 0 && (info.mode & 0o111) !== 0
      ? ("native" as const)
      : null;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => null),
);

// npm's shim (Windows) or bin symlink (POSIX) stays the same across upgrades; its package does not.
const readNpmCodexVersion = Effect.fn("CodexExecutable.readNpmCodexVersion")(function* (
  executablePath: string,
  realExecutablePath: string,
  platform: NodeJS.Platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dirname = (value: string) =>
    platform === "win32" ? NodePath.win32.dirname(value) : path.dirname(value);
  for (const manifest of [
    joinPathForPlatform(
      platform,
      path,
      dirname(executablePath),
      "node_modules",
      "@openai",
      "codex",
      "package.json",
    ),
    joinPathForPlatform(platform, path, dirname(realExecutablePath), "..", "package.json"),
  ]) {
    const pkg = yield* fs
      .readFileString(manifest)
      .pipe(Effect.flatMap(decodeNpmCodexPackage), Effect.option);
    if (Option.isSome(pkg)) return pkg.value.version;
  }
  return null;
});

const runCodexProbeCommand = Effect.fn("CodexExecutable.runProbeCommand")(function* (
  command: string,
  args: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  environment: NodeJS.ProcessEnv,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const resolved = yield* resolveSpawnCommand(command, args, { env: environment }).pipe(
    Effect.provideService(HostProcess.Platform, platform),
  );
  const child = yield* spawner.spawn(
    ChildProcess.make(resolved.command, resolved.args, {
      env: environment,
      extendEnv: false,
      shell: resolved.shell,
    }),
  );
  const [output, , exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.runDrain),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return exitCode === 0 ? output : null;
}, Effect.scoped);

export interface ResolveLocalCodexOptions {
  readonly platform: NodeJS.Platform;
  readonly environment: NodeJS.ProcessEnv;
  readonly homePath?: string;
  readonly managedDirectory?: string;
  readonly localProbePath?: string;
  readonly cache?: Map<string, LocalCodexProbeCacheEntry>;
  readonly appxCache?: Map<string, WindowsAppxLocationsCacheEntry>;
  readonly compatibility: (
    version: string,
  ) => Effect.Effect<ServerProviderCompatibilityAdvisory | undefined>;
}

export const resolveLocalCodexExecutable = Effect.fn("CodexExecutable.resolveLocal")(
  function* (options: ResolveLocalCodexOptions) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const lookupAppxLocations = yield* WindowsAppxInstallLocations;
    const { platform, environment } = options;

    const realManaged = options.managedDirectory
      ? yield* fs.realPath(options.managedDirectory).pipe(Effect.option)
      : Option.none();
    const managedRoot =
      options.managedDirectory === undefined
        ? null
        : Option.getOrElse(realManaged, () => options.managedDirectory!);
    const managedPrefix =
      managedRoot === null
        ? null
        : `${platform === "win32" ? managedRoot.toLowerCase() : managedRoot}${platform === "win32" ? "\\" : path.sep}`;

    const isInsideManaged = (realExecutablePath: string) => {
      if (managedPrefix === null) return false;
      const comparable =
        platform === "win32" ? realExecutablePath.toLowerCase() : realExecutablePath;
      return comparable.startsWith(managedPrefix);
    };

    const persistedRecord =
      options.localProbePath === undefined
        ? null
        : yield* fs.readFileString(options.localProbePath).pipe(
            Effect.flatMap(decodeLocalProbeRecord),
            Effect.orElseSucceed(() => null),
          );

    const probeCandidate = Effect.fn("CodexExecutable.probeCandidate")(
      function* (executablePath: string) {
        const infoOption = yield* fs.stat(executablePath).pipe(Effect.option);
        if (Option.isNone(infoOption)) {
          options.cache?.delete(executablePath);
          return null;
        }
        const info = infoOption.value;
        if (info.type !== "File" || Number(info.size) === 0) {
          options.cache?.delete(executablePath);
          return null;
        }
        // Keep launcher symlinks intact: version-manager shims dispatch by their invoked name.
        const realExecutablePath = yield* fs
          .realPath(executablePath)
          .pipe(Effect.orElseSucceed(() => executablePath));
        if (isInsideManaged(realExecutablePath)) return null;

        const kind = yield* detectLocalCodexKind(realExecutablePath, platform);
        if (kind === null) return null;

        // A launcher's own file cannot show a Codex switch, so only a native binary or npm's package persists.
        const npmVersion =
          kind === "launcher"
            ? yield* readNpmCodexVersion(executablePath, realExecutablePath, platform)
            : null;
        const persists = kind === "native" || npmVersion !== null;
        const fingerprint = `${realExecutablePath}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}:${Option.getOrUndefined(info.ino)}:${npmVersion ?? ""}`;

        const cached = options.cache?.get(executablePath);
        let candidate: DiscoveredLocalCodexExecutable | null;
        if (cached?.fingerprint === fingerprint) {
          candidate = cached.executable;
        } else if (
          persistedRecord !== null &&
          persistedRecord.executablePath === executablePath &&
          persistedRecord.fingerprint === fingerprint
        ) {
          candidate = {
            executablePath,
            version: persistedRecord.version,
            fingerprint,
            persists,
          };
        } else {
          candidate = yield* Effect.gen(function* () {
            const output = yield* runCodexProbeCommand(
              executablePath,
              ["--version"],
              platform,
              environment,
            );
            if (output === null) return null;
            const version = parseCodexCliVersion(output);
            if (version === null) return null;
            const help = yield* runCodexProbeCommand(
              executablePath,
              ["app-server", "--help"],
              platform,
              environment,
            );
            if (help === null) return null;
            return {
              executablePath,
              version,
              fingerprint,
              persists,
            } satisfies DiscoveredLocalCodexExecutable;
          }).pipe(
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => null),
          );
        }

        if (candidate === null) {
          options.cache?.delete(executablePath);
          return null;
        }
        options.cache?.set(executablePath, { fingerprint, executable: candidate });
        const advisory = yield* options.compatibility(candidate.version);
        return advisory?.status === "supported" ? candidate : null;
      },
      Effect.orElseSucceed(() => null),
    );

    const seen = new Set<string>();
    const normalizeCandidateKey = (candidate: string) =>
      platform === "win32" ? candidate.toLowerCase() : candidate;

    const evaluateTier = Effect.fn("CodexExecutable.evaluateTier")(function* (
      candidates: ReadonlyArray<string>,
    ) {
      const supported: Array<{
        readonly executable: DiscoveredLocalCodexExecutable;
        readonly order: number;
      }> = [];
      for (const [order, rawCandidate] of candidates.entries()) {
        const candidate = rawCandidate.trim();
        if (candidate.length === 0) continue;
        const key = normalizeCandidateKey(candidate);
        if (seen.has(key)) continue;
        seen.add(key);
        const result = yield* probeCandidate(candidate);
        if (result !== null) {
          supported.push({ executable: result, order });
        }
      }
      if (supported.length === 0) return null;
      supported.sort(
        (left, right) =>
          compareSemverVersions(right.executable.version, left.executable.version) ||
          left.order - right.order,
      );
      const winner = supported[0]!.executable;
      if (
        options.localProbePath !== undefined &&
        winner.persists &&
        (persistedRecord === null ||
          persistedRecord.executablePath !== winner.executablePath ||
          persistedRecord.fingerprint !== winner.fingerprint ||
          persistedRecord.version !== winner.version)
      ) {
        yield* fs.makeDirectory(path.dirname(options.localProbePath), { recursive: true }).pipe(
          Effect.andThen(
            encodeLocalProbeRecord({
              executablePath: winner.executablePath,
              fingerprint: winner.fingerprint,
              version: winner.version,
            }),
          ),
          Effect.flatMap((record) => fs.writeFileString(options.localProbePath!, record)),
          Effect.ignore,
        );
      }
      return winner;
    });

    // Tier 1: PATH (`codex`).
    const resolveFromPath = resolveCommandPath("codex", { env: environment }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    const pathExecutable = yield* resolveFromPath;
    if (pathExecutable !== null) {
      const fromPath = yield* evaluateTier([pathExecutable]);
      if (fromPath !== null) return fromPath;
      if (!(yield* fs.exists(pathExecutable))) {
        const refreshedPathExecutable = yield* resolveFromPath.pipe(
          Effect.provideService(CommandResolutionCache, new Map()),
        );
        if (refreshedPathExecutable !== null && refreshedPathExecutable !== pathExecutable) {
          const fromRefreshedPath = yield* evaluateTier([refreshedPathExecutable]);
          if (fromRefreshedPath !== null) return fromRefreshedPath;
        }
      }
    }

    if (platform !== "win32") {
      return null;
    }

    const userHome =
      readWindowsEnv(environment, "USERPROFILE") ?? readWindowsEnv(environment, "HOME");

    // Tier 2: CODEX_CLI_PATH from env or config.toml.
    const configCandidates: Array<string> = [];
    const envCliPath = readWindowsEnv(environment, "CODEX_CLI_PATH");
    if (envCliPath) {
      configCandidates.push(userHome ? expandHomePath(envCliPath, userHome) : envCliPath);
    }
    const configuredHome = options.homePath?.trim() || readWindowsEnv(environment, "CODEX_HOME");
    const codexHome = configuredHome
      ? userHome
        ? expandHomePath(configuredHome, userHome)
        : configuredHome
      : userHome
        ? NodePath.win32.join(userHome, ".codex")
        : undefined;
    if (codexHome) {
      const configToml = yield* fs
        .readFileString(NodePath.win32.join(codexHome, "config.toml"))
        .pipe(Effect.orElseSucceed(() => null));
      if (configToml !== null) {
        for (const extracted of extractCodexCliPathsFromConfigToml(configToml)) {
          configCandidates.push(userHome ? expandHomePath(extracted, userHome) : extracted);
        }
      }
    }
    if (configCandidates.length > 0) {
      const fromConfig = yield* evaluateTier(configCandidates);
      if (fromConfig !== null) return fromConfig;
    }

    // Tier 3: Microsoft Store MSIX package (WindowsApps directory scan, then Get-AppxPackage fallback).
    const programFiles = readWindowsEnv(environment, "PROGRAMFILES");
    const localAppData =
      readWindowsEnv(environment, "LOCALAPPDATA") ??
      (userHome ? NodePath.win32.join(userHome, "AppData", "Local") : undefined);
    const msixCandidates: Array<string> = [];
    if (programFiles) {
      const windowsApps = NodePath.win32.join(programFiles, "WindowsApps");
      const entries = yield* fs
        .readDirectory(windowsApps)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const packages = entries
        .flatMap((entry) => {
          const version = parseWindowsCodexMsixPackageVersion(entry);
          return version === null ? [] : [{ entry, version }];
        })
        .toSorted(
          (left, right) =>
            compareNumericVersionTuples(right.version, left.version) ||
            left.entry.localeCompare(right.entry),
        );
      for (const pkg of packages) {
        msixCandidates.push(
          NodePath.win32.join(windowsApps, pkg.entry, "app", "resources", "codex.exe"),
        );
      }
    }
    const fromDirectory = yield* evaluateTier(msixCandidates);
    if (fromDirectory !== null) return fromDirectory;
    // A readable WindowsApps can contain only a retired package while the registered app lives on another drive.
    if (programFiles || userHome || localAppData) {
      const nowMs = yield* Clock.currentTimeMillis;
      const cachedAppx = options.appxCache?.get(WINDOWS_CODEX_APPX_NAME);
      let shouldQueryAppx = true;
      if (cachedAppx !== undefined && cachedAppx.expiresAtMs > nowMs) {
        if (cachedAppx.locations.length === 0) {
          shouldQueryAppx = false;
        } else {
          const fromCachedMsix = yield* evaluateTier(
            cachedAppx.locations.map((location) =>
              NodePath.win32.join(location, "app", "resources", "codex.exe"),
            ),
          );
          if (fromCachedMsix !== null) return fromCachedMsix;
          const vanished = yield* Effect.forEach(
            cachedAppx.locations,
            (location) => fs.exists(location).pipe(Effect.orElseSucceed(() => false)),
            { concurrency: "unbounded" },
          ).pipe(Effect.map((exists) => exists.some((present) => !present)));
          if (vanished) {
            options.appxCache?.delete(WINDOWS_CODEX_APPX_NAME);
          } else {
            shouldQueryAppx = false;
          }
        }
      }
      if (shouldQueryAppx) {
        const locations = yield* coalesceAppxLookup(
          options.appxCache,
          WINDOWS_CODEX_APPX_NAME,
          () => lookupAppxLocations(WINDOWS_CODEX_APPX_NAME, environment),
        );
        options.appxCache?.set(WINDOWS_CODEX_APPX_NAME, {
          locations,
          expiresAtMs: nowMs + WINDOWS_APPX_CACHE_TTL_MS,
        });
        const fromMsix = yield* evaluateTier(
          locations.map((location) =>
            NodePath.win32.join(location, "app", "resources", "codex.exe"),
          ),
        );
        if (fromMsix !== null) return fromMsix;
      }
    }

    // Tier 4: %LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe and bin\codex.exe (highest compatible semver).
    if (localAppData) {
      const binRoot = NodePath.win32.join(localAppData, "OpenAI", "Codex", "bin");
      const entries = yield* fs
        .readDirectory(binRoot)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const appDataCandidates: Array<string> = [];
      for (const entry of entries.toSorted()) {
        if (entry.toLowerCase() === "codex.exe") {
          appDataCandidates.push(NodePath.win32.join(binRoot, entry));
        } else {
          appDataCandidates.push(NodePath.win32.join(binRoot, entry, "codex.exe"));
        }
      }
      if (appDataCandidates.length > 0) {
        const fromAppData = yield* evaluateTier(appDataCandidates);
        if (fromAppData !== null) return fromAppData;
      }
    }

    return null;
  },
  Effect.orElseSucceed(() => null),
);
