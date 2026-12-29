// @effect-diagnostics nodeBuiltinImport:off -- Optional fallback stat/hash for status probes without FileSystem in context.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@cheche/shared/HostProcess";
import { resolveCommandPath, SpawnExecutableResolution } from "@cheche/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const SemverVersion = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u));
const PersistedLocalProbe = Schema.fromJsonString(
  Schema.Struct({
    executablePath: Schema.String,
    fingerprint: Schema.String,
    version: SemverVersion,
  }),
);
const decodePersistedLocalProbe = Schema.decodeEffect(PersistedLocalProbe);
const encodePersistedLocalProbe = Schema.encodeEffect(PersistedLocalProbe);

export interface PersistedLocalBinaryProbe {
  readonly executablePath: string;
  readonly fingerprint: string;
  readonly version: string;
}

export const readPersistedLocalBinaryProbe = Effect.fn(
  "localBinaryProbe.readPersistedLocalBinaryProbe",
)(function* (probePath: string, fs: FileSystem.FileSystem) {
  return yield* fs.readFileString(probePath).pipe(
    Effect.flatMap(decodePersistedLocalProbe),
    Effect.orElseSucceed((): PersistedLocalBinaryProbe | null => null),
  );
});

export const writePersistedLocalBinaryProbe = Effect.fn(
  "localBinaryProbe.writePersistedLocalBinaryProbe",
)(function* (
  probePath: string,
  record: PersistedLocalBinaryProbe,
  fs: FileSystem.FileSystem,
  path: Path.Path,
) {
  yield* fs.makeDirectory(path.dirname(probePath), { recursive: true }).pipe(
    Effect.andThen(encodePersistedLocalProbe(record)),
    Effect.flatMap((encoded) => fs.writeFileString(probePath, encoded)),
    Effect.ignore,
  );
});

export const isLauncherExecutable = Effect.fn("localBinaryProbe.isLauncherExecutable")(
  function* (input: {
    readonly realExecutablePath: string;
    readonly platform: NodeJS.Platform;
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    const { realExecutablePath, platform, fs, path } = input;
    const baseName =
      platform === "win32"
        ? NodePath.win32.basename(realExecutablePath)
        : path.basename(realExecutablePath);
    if (/^(?:volta-shim|mise|aqua-proxy)(?:\.exe)?$/iu.test(baseName)) {
      return true;
    }
    if (platform === "win32") {
      if (NodePath.win32.extname(realExecutablePath).toLowerCase() !== ".exe") return true;
      for (const extension of [".bunx", ".shim"]) {
        const marker = yield* fs
          .stat(realExecutablePath.slice(0, -4) + extension)
          .pipe(Effect.option);
        if (
          Option.isSome(marker) &&
          marker.value.type === "File" &&
          Number(marker.value.size) > 0
        ) {
          return true;
        }
      }
      return false;
    }
    const header = yield* fs.open(realExecutablePath, { flag: "r" }).pipe(
      Effect.flatMap((file) => file.readAlloc(2)),
      Effect.orElseSucceed(() => Option.none()),
    );
    return Option.isSome(header) && header.value[0] === 0x23 && header.value[1] === 0x21;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => false),
);

async function isLauncherExecutableNode(
  realExecutablePath: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const baseName =
    platform === "win32"
      ? NodePath.win32.basename(realExecutablePath)
      : NodePath.basename(realExecutablePath);
  if (/^(?:volta-shim|mise|aqua-proxy)(?:\.exe)?$/iu.test(baseName)) {
    return true;
  }
  if (platform === "win32") {
    if (NodePath.win32.extname(realExecutablePath).toLowerCase() !== ".exe") return true;
    for (const extension of [".bunx", ".shim"]) {
      try {
        const marker = await NodeFSP.stat(realExecutablePath.slice(0, -4) + extension);
        if (marker.isFile() && marker.size > 0) return true;
      } catch {}
    }
    return false;
  }
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(realExecutablePath, "r");
    const buf = Buffer.alloc(2);
    const { bytesRead } = await handle.read(buf, 0, 2, 0);
    return bytesRead === 2 && buf[0] === 0x23 && buf[1] === 0x21;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function localBinaryFingerprint(input: {
  readonly realExecutablePath: string;
  readonly info: Pick<FileSystem.File.Info, "size" | "mtime" | "ino">;
  readonly extra?: string | null;
}) {
  return `${input.realExecutablePath}:${input.info.size}:${Option.getOrUndefined(input.info.mtime)?.getTime()}:${Option.getOrUndefined(input.info.ino)}:${input.extra ?? ""}`;
}

export interface LocalBinaryProbeCache<T = string> {
  readonly probe: (input: {
    readonly executablePath: string;
    readonly cacheKey?: string;
    readonly fingerprint: string;
    readonly persists: boolean;
    readonly run: Effect.Effect<T | null>;
  }) => Effect.Effect<T | null>;
  readonly clear: () => void;
}

const DEFAULT_RETRY_AFTER_MS = 60_000;
const DEFAULT_LAUNCHER_TTL_MS = 5 * 60_000;
const MAX_CLI_VERSION_CACHE_ENTRIES = 256;

export function makeLocalBinaryProbeCache<T = string>(input: {
  readonly probePath?: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly toPersisted?: (value: T) => string | null;
  readonly fromPersisted?: (version: string) => T;
  readonly shouldRetry?: (value: T | null) => boolean;
  readonly retryAfterMs?: number;
  readonly launcherTtlMs?: number;
}): LocalBinaryProbeCache<T> {
  const { probePath, fs, path, shouldRetry } = input;
  const retryAfterMs = input.retryAfterMs ?? DEFAULT_RETRY_AFTER_MS;
  const launcherTtlMs = input.launcherTtlMs ?? DEFAULT_LAUNCHER_TTL_MS;
  const toPersisted =
    input.toPersisted ?? ((value: T) => (typeof value === "string" ? value : null));
  const fromPersisted = input.fromPersisted ?? ((version: string) => version as unknown as T);
  const cache = new Map<
    string,
    { readonly fingerprint: string; readonly value: T | null; readonly expiresAt: number | null }
  >();
  let generation = 0;

  const inFlight = new Map<string, Deferred.Deferred<T | null>>();

  const readPersisted = (executablePath: string, fingerprint: string) =>
    probePath === undefined
      ? Effect.succeed<T | null>(null)
      : readPersistedLocalBinaryProbe(probePath, fs).pipe(
          Effect.map((record) =>
            record !== null &&
            record.executablePath === executablePath &&
            record.fingerprint === fingerprint
              ? fromPersisted(record.version)
              : null,
          ),
        );

  return {
    probe: Effect.fn("localBinaryProbe.probe")(function* ({
      executablePath,
      cacheKey = executablePath,
      fingerprint,
      persists,
      run,
    }) {
      const startGeneration = generation;
      const now = yield* Clock.currentTimeMillis;
      const cached = cache.get(cacheKey);
      if (
        cached?.fingerprint === fingerprint &&
        (cached.expiresAt === null || now < cached.expiresAt)
      ) {
        return cached.value;
      }
      const inFlightKey = `${startGeneration}\0${cacheKey}\0${fingerprint}`;
      const execute = Effect.gen(function* () {
        const persisted = persists ? yield* readPersisted(executablePath, fingerprint) : null;
        if (persisted !== null) {
          if (generation === startGeneration) {
            cache.set(cacheKey, { fingerprint, value: persisted, expiresAt: null });
          }
          return persisted;
        }
        const value = yield* run;
        if (generation !== startGeneration) {
          return value;
        }
        const persistedVersion = value !== null && persists ? toPersisted(value) : null;
        // Only successful probes persist, so a slow or failed one is retried on the next start.
        if (probePath !== undefined && persistedVersion !== null) {
          yield* writePersistedLocalBinaryProbe(
            probePath,
            { executablePath, fingerprint, version: persistedVersion },
            fs,
            path,
          );
        }
        if (generation === startGeneration) {
          const ttlMs = shouldRetry?.(value) ? retryAfterMs : persists ? null : launcherTtlMs;
          const expiresAt = ttlMs === null ? null : (yield* Clock.currentTimeMillis) + ttlMs;
          cache.set(cacheKey, { fingerprint, value, expiresAt });
        }
        return value;
      });
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => {
          const existing = inFlight.get(inFlightKey);
          if (existing !== undefined) return { deferred: existing, owner: false } as const;
          const deferred = Deferred.makeUnsafe<T | null>();
          inFlight.set(inFlightKey, deferred);
          return { deferred, owner: true } as const;
        }),
        (claim) =>
          claim.owner
            ? execute.pipe(
                Effect.onExit((exit) =>
                  Deferred.succeed(claim.deferred, Exit.isSuccess(exit) ? exit.value : null).pipe(
                    Effect.asVoid,
                  ),
                ),
              )
            : Deferred.await(claim.deferred),
        (claim) =>
          claim.owner
            ? Effect.sync(() => {
                if (inFlight.get(inFlightKey) === claim.deferred) {
                  inFlight.delete(inFlightKey);
                }
              })
            : Effect.void,
      );
    }),
    clear: () => {
      generation += 1;
      cache.clear();
      inFlight.clear();
    },
  };
}

interface CliVersionCacheEntry {
  readonly fingerprint: string;
  readonly value: unknown;
  readonly expiresAt: number | null;
}

interface SpawnerCliVersionCache {
  readonly entries: Map<string, CliVersionCacheEntry>;
  readonly inFlight: Map<string, Deferred.Deferred<Exit.Exit<unknown, unknown>>>;
}

// Scoped to ChildProcessSpawner so production shares one cache while isolated test spawners never collide.
const cliVersionCachesBySpawner = new WeakMap<
  ChildProcessSpawner.ChildProcessSpawner["Service"],
  SpawnerCliVersionCache
>();

function getSpawnerCliVersionCache(
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
): SpawnerCliVersionCache {
  let cache = cliVersionCachesBySpawner.get(spawner);
  if (cache === undefined) {
    cache = { entries: new Map(), inFlight: new Map() };
    cliVersionCachesBySpawner.set(spawner, cache);
  }
  return cache;
}

function hashLauncherEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const normalized = new Map<string, string>();
  const isWindows = platform === "win32";
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    normalized.set(isWindows ? key.toUpperCase() : key, value);
  }
  const sorted = Array.from(normalized.entries()).toSorted(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
  return NodeCrypto.createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

const resolveBinaryTarget = Effect.fn("localBinaryProbe.resolveBinaryTarget")(function* (input: {
  readonly command: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
}) {
  const { command, environment, platform } = input;
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  if (Option.isSome(fsOpt) && Option.isSome(pathOpt)) {
    const fs = fsOpt.value;
    const path = pathOpt.value;
    const resolved = yield* resolveCommandPath(command, { env: environment }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.orElseSucceed(() => null),
    );
    if (resolved === null) return null;
    const infoOpt = yield* fs.stat(resolved).pipe(Effect.option);
    if (Option.isNone(infoOpt) || infoOpt.value.type !== "File") return null;
    const realExecutablePath = yield* fs
      .realPath(resolved)
      .pipe(Effect.orElseSucceed(() => resolved));
    const launcher = yield* isLauncherExecutable({
      realExecutablePath,
      platform,
      fs,
      path,
    });
    return {
      executablePath: resolved,
      realExecutablePath,
      info: infoOpt.value,
      launcher,
    };
  }
  const resolver = yield* SpawnExecutableResolution;
  const resolved = yield* Effect.promise(() =>
    Promise.resolve(resolver(command, platform, environment)),
  ).pipe(Effect.orElseSucceed(() => undefined));
  if (resolved === undefined) return null;
  const nodeTarget = yield* Effect.promise(async () => {
    try {
      const stat = await NodeFSP.stat(resolved);
      if (!stat.isFile()) return null;
      const realExecutablePath = await NodeFSP.realpath(resolved).catch(() => resolved);
      const launcher = await isLauncherExecutableNode(realExecutablePath, platform);
      return {
        executablePath: resolved,
        realExecutablePath,
        info: {
          size: BigInt(stat.size) as FileSystem.File.Info["size"],
          mtime: Option.some(stat.mtime),
          ino: Option.some(BigInt(stat.ino)),
        },
        launcher,
      };
    } catch {
      return null;
    }
  });
  return nodeTarget;
});

/**
 * Stat-fingerprinted cache for deterministic `--version` / `--help` CLI probes.
 * Never caches failures or unresolved synthetic commands; coalesces concurrent identical probes.
 */
export const probeCachedCliVersion = Effect.fn("localBinaryProbe.probeCachedCliVersion")(function* <
  A,
  E,
  R,
>(input: {
  readonly command: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cacheNamespace: string;
  readonly shouldCache: (value: A) => boolean;
  readonly run: Effect.Effect<A, E, R>;
  readonly launcherTtlMs?: number;
}): Effect.fn.Return<A, E, R | ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const target = yield* resolveBinaryTarget({
    command: input.command,
    environment: input.environment,
    platform,
  });
  if (target === null) {
    return yield* input.run;
  }
  const envHash = target.launcher ? hashLauncherEnvironment(input.environment, platform) : null;
  const fingerprint = localBinaryFingerprint({
    realExecutablePath: target.realExecutablePath,
    info: target.info,
    extra: envHash,
  });
  const cacheKey = `${input.cacheNamespace}\0${target.executablePath}\0${envHash ?? ""}`;
  const cache = getSpawnerCliVersionCache(spawner);
  const now = yield* Clock.currentTimeMillis;
  const existing = cache.entries.get(cacheKey);
  if (
    existing !== undefined &&
    existing.fingerprint === fingerprint &&
    (existing.expiresAt === null || now < existing.expiresAt)
  ) {
    cache.entries.delete(cacheKey);
    cache.entries.set(cacheKey, existing);
    return existing.value as A;
  }

  const inFlightKey = `${cacheKey}\0${fingerprint}`;
  const exit = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const running = cache.inFlight.get(inFlightKey);
      if (running !== undefined) return { deferred: running, owner: false } as const;
      const deferred = Deferred.makeUnsafe<Exit.Exit<unknown, unknown>>();
      cache.inFlight.set(inFlightKey, deferred);
      return { deferred, owner: true } as const;
    }),
    (claim) =>
      claim.owner
        ? Effect.exit(input.run).pipe(
            Effect.tap((runExit) =>
              Effect.gen(function* () {
                if (Exit.isSuccess(runExit) && input.shouldCache(runExit.value)) {
                  const ttlMs = target.launcher
                    ? (input.launcherTtlMs ?? DEFAULT_LAUNCHER_TTL_MS)
                    : null;
                  const expiresAt =
                    ttlMs === null ? null : (yield* Clock.currentTimeMillis) + ttlMs;
                  cache.entries.delete(cacheKey);
                  cache.entries.set(cacheKey, {
                    fingerprint,
                    value: runExit.value,
                    expiresAt,
                  });
                  if (cache.entries.size > MAX_CLI_VERSION_CACHE_ENTRIES) {
                    const oldest = cache.entries.keys().next().value;
                    if (oldest !== undefined) cache.entries.delete(oldest);
                  }
                }
                yield* Deferred.succeed(claim.deferred, runExit as Exit.Exit<unknown, unknown>);
              }),
            ),
          )
        : Deferred.await(claim.deferred),
    (claim) =>
      claim.owner
        ? Effect.sync(() => {
            if (cache.inFlight.get(inFlightKey) === claim.deferred) {
              cache.inFlight.delete(inFlightKey);
            }
          })
        : Effect.void,
  );
  if (Exit.isSuccess(exit)) {
    return exit.value as A;
  }
  return yield* Effect.failCause(exit.cause as Cause.Cause<E>);
});
