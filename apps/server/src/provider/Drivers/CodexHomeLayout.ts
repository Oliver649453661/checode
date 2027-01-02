// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import { isShadowConfigFile, syncWindowsShadowConfig } from "./CodexWindowsShadowConfig.ts";
import { ProviderDriverKind, type CodexSettings, type ProviderInstanceId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as PlatformError from "effect/PlatformError";

import { expandHomePath } from "@cheche/provider-core/server/pathExpansion";
import { normalizeProviderEnvironmentKeys } from "@cheche/provider-core/server/instanceEnvironment";
import * as HostProcess from "@cheche/shared/HostProcess";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
}

const KNOWN_SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;

// auth.lock guards the shadow home's private auth.json.
const PRIVATE_ENTRY_NAMES = new Set(["auth.json", "auth.lock", "models_cache.json"]);
const ACCOUNT_MEMORY_DIRECTORIES = new Set(["memories", "memories_v2"]);
// Codex writes originator-partitioned catalogs as models_cache.<originator>.json.
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;
// Windows SQLite derives WAL paths from the opened filename, even through a file symlink.
const SQLITE_ENTRY_PATTERN = /\.sqlite(?:-wal|-shm|-journal)?$/iu;

function isPrivateEntryName(entryName: string): boolean {
  return (
    PRIVATE_ENTRY_NAMES.has(entryName) ||
    ACCOUNT_MEMORY_DIRECTORIES.has(entryName) ||
    PARTITIONED_MODELS_CACHE_PATTERN.test(entryName)
  );
}

// Finder maintains metadata separately for each directory, including shadow homes.
const SHADOW_LOCAL_ENTRY_NAMES = new Set(["log", "tmp", ".DS_Store"]);
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set([
  "mcp-oauth-locks",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
]);

function normalizePathForCompare(value: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return value;
  return value.replace(/^\\\\\?\\/u, "").toLowerCase();
}

function resolveHomePath(path: Path.Path, home: string, value: string | undefined): string {
  const expanded =
    value && value.trim().length > 0 ? expandHomePath(value, home) : path.join(home, ".codex");
  return path.resolve(expanded);
}

const CODEX_ENV_KEYS = new Set([
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "CHECODE_CODEX_LAUNCH_ARGS",
  "ACCESS_TOKEN",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
]);

export function normalizeCodexEnvironment(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
) {
  return normalizeProviderEnvironmentKeys(environment, platform, CODEX_ENV_KEYS);
}

// An inherited home selects shared data. Only an explicit instance home opts out of isolation.
type CodexHomeConfig = CodexSettings & { readonly inheritedHomePath?: string };

export function codexHomeConfig(
  config: CodexSettings,
  environment: NodeJS.ProcessEnv,
): CodexHomeConfig {
  const homePath = environment.CODEX_HOME;
  return config.setupMode !== "managed" && !config.homePath.trim() && homePath?.trim()
    ? { ...config, inheritedHomePath: homePath }
    : config;
}

export function withCodexSqliteHome(
  layout: CodexHomeLayout,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  if (layout.mode !== "authOverlay" || environment.CODEX_SQLITE_HOME?.trim()) return environment;
  return { ...environment, CODEX_SQLITE_HOME: layout.sharedHomePath };
}

// Once resolved, the raw override must not replace the overlay's file-credential launch arguments.
export function codexLaunchEnvironment(layout: CodexHomeLayout, environment: NodeJS.ProcessEnv) {
  const resolved = withCodexSqliteHome(layout, environment);
  if (layout.mode !== "authOverlay") return resolved;
  const { CHECODE_CODEX_LAUNCH_ARGS: _override, ...rest } = resolved;
  return { ...rest, CODEX_HOME: layout.effectiveHomePath };
}

export const resolveCodexHomeLayout = Effect.fn("resolveCodexHomeLayout")(function* (
  config: CodexHomeConfig,
): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const homePath = config.homePath.trim() ? config.homePath : config.inheritedHomePath;
  const sharedHomePath = resolveHomePath(path, home, homePath);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: homePath ? sharedHomePath : undefined,
      continuationKey: `codex:home:${sharedHomePath}`,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
    continuationKey: `codex:home:${sharedHomePath}`,
  };
});

export const resolveCodexInstanceHomeLayout = Effect.fn("resolveCodexInstanceHomeLayout")(
  function* (
    stateDir: string,
    instanceId: ProviderInstanceId,
    config: CodexHomeConfig,
  ): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
    const path = yield* Path.Path;
    const shadowHomePath =
      instanceId !== "codex" &&
      config.homePath.trim().length === 0 &&
      config.shadowHomePath.trim().length === 0
        ? path.join(stateDir, "providers", "codex", instanceId, "shadow")
        : config.shadowHomePath;
    return yield* resolveCodexHomeLayout({
      ...config,
      shadowHomePath,
    });
  },
);

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", "bundled-marketplaces", BUNDLED_MARKETPLACE);
  const setting = `marketplaces.${BUNDLED_MARKETPLACE}.source=${JSON.stringify(source)}`;
  const overrides = [`-c ${quoteCliArg(setting)}`];
  // Keep shadow account credentials in the shadow directory's auth.json instead of a shared OS keyring.
  if (!/\bcli_auth_credentials_store\b/u.test(launchArgs)) {
    overrides.push(`-c ${quoteCliArg('cli_auth_credentials_store="file"')}`);
  }
  const prefix = overrides.join(" ");
  // User launch args come last so an explicit source still wins.
  return launchArgs.length > 0 ? `${prefix} ${launchArgs}` : prefix;
}

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals([
      "readLink",
      "makeDirectory",
      "readDirectory",
      "remove",
      "symlink",
      "stat",
    ]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Codex shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class CodexShadowHomePathConflictError extends Schema.TaggedError<CodexShadowHomePathConflictError>()(
  "CodexShadowHomePathConflictError",
  CodexShadowHomeContext,
) {
  override get message(): string {
    return `Codex shadow home path '${this.effectiveHomePath}' must be different from the shared home path '${this.sharedHomePath}'.`;
  }
}

export class CodexShadowHomeEntryConflictError extends Schema.TaggedError<CodexShadowHomeEntryConflictError>()(
  "CodexShadowHomeEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
  }
}

export class CodexShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<CodexShadowHomePrivateEntrySymlinkError>()(
  "CodexShadowHomePrivateEntrySymlinkError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export class CodexShadowHomeWalConflictError extends Schema.TaggedError<CodexShadowHomeWalConflictError>()(
  "CodexShadowHomeWalConflictError",
  { ...CodexShadowHomeContext, path: Schema.String },
) {
  override get message(): string {
    return `Cannot switch Codex databases while '${this.path}' contains uncheckpointed data. Close the SQLite writers and checkpoint the shadow database before retrying.`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeWalConflictError,
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePrivateEntrySymlinkError,
]);
export type CodexShadowHomeError = typeof CodexShadowHomeError.Type;

type LinkState =
  | {
      readonly _tag: "Missing";
    }
  | {
      readonly _tag: "NotSymlink";
    }
  | {
      readonly _tag: "Symlink";
      readonly target: string;
    };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const readLinkState = Effect.fn("CodexHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, CodexShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

const obsoleteShadowLink = Effect.fn("CodexHomeLayout.obsoleteShadowLink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<boolean, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const privatePath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: privatePath,
  });
  if (state._tag !== "Symlink") return false;
  if (
    !ACCOUNT_MEMORY_DIRECTORIES.has(input.entryName) &&
    !SQLITE_ENTRY_PATTERN.test(input.entryName)
  ) {
    return true;
  }
  const platform = yield* HostProcess.Platform;
  const pointsToShared = (target: string, name: string) =>
    normalizePathForCompare(path.resolve(input.effectiveHomePath, target), platform) ===
    normalizePathForCompare(path.join(input.sharedHomePath, name), platform);
  if (!pointsToShared(state.target, input.entryName)) return false;
  if (/\.sqlite$/iu.test(input.entryName)) {
    const wal = privatePath + "-wal";
    const info = yield* input.fileSystem.stat(wal).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
      Effect.mapError(
        (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            entryName: input.entryName,
            operation: "stat",
            path: wal,
            cause,
          }),
      ),
    );
    if (info && info.size > 0) {
      const entryName = input.entryName + "-wal";
      const link = yield* readLinkState({ ...input, entryName, linkPath: wal });
      if (link._tag !== "Symlink" || !pointsToShared(link.target, entryName)) {
        return yield* new CodexShadowHomeWalConflictError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          path: wal,
        });
      }
    }
  }
  return true;
});

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const createLink =
    platform === "win32"
      ? Effect.tryPromise({
          try: async () => {
            const st = await NodeFS.promises.stat(target).catch(() => undefined);
            if (st?.isDirectory()) {
              await NodeFS.promises.symlink(target, link, "junction");
            } else if (isShadowConfigFile(input.entryName)) {
              await syncWindowsShadowConfig(
                input.sharedHomePath,
                input.effectiveHomePath,
                input.entryName,
              );
            } else if (st?.isFile()) {
              const linkExists = await NodeFS.promises
                .stat(link)
                .then(() => true)
                .catch(() => false);
              if (!linkExists) {
                await NodeFS.promises.copyFile(target, link).catch(() => undefined);
              }
            }
          },
          catch: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "symlink",
              path: link,
              targetPath: target,
              entryName: input.entryName,
              cause,
            }),
        })
      : input.fileSystem.symlink(target, link).pipe(
          Effect.catchTags({
            PlatformError: (cause) =>
              new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "symlink",
                path: link,
                targetPath: target,
                entryName: input.entryName,
                cause,
              }),
          }),
        );

  if (state._tag === "NotSymlink") {
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(input.entryName)) {
      if (platform === "win32") {
        const isRegularShadowFile = yield* Effect.promise(async () => {
          const st = await NodeFS.promises.lstat(link).catch(() => undefined);
          return Boolean(st?.isFile());
        });
        if (isRegularShadowFile) {
          return yield* createLink;
        }
      }
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName: input.entryName,
        linkPath: link,
        targetPath: target,
      });
    }

    if (input.entryName === "thread-writer-locks") {
      const lockNames = yield* input.fileSystem.readDirectory(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readDirectory",
              path: link,
              entryName: input.entryName,
              cause,
            }),
        }),
      );
      // Codex deletes a thread lock on release, so one that is left may still guard a live
      // writer. Keep the local directory until a later setup finds none.
      if (lockNames.some((name) => name.endsWith(".lock") && name !== ".coordination.lock")) {
        return yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
      }
    }

    yield* input.fileSystem.remove(link, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    return yield* createLink;
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  if (
    normalizePathForCompare(resolvedExisting, platform) !==
    normalizePathForCompare(target, platform)
  ) {
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    yield* createLink;
  }
});

const ensureShadowAuthIsPrivate = Effect.fn("CodexHomeLayout.ensureShadowAuthIsPrivate")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "auth.json";
    const authPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: authPath,
    });
    if (state._tag === "Symlink") {
      return yield* new CodexShadowHomePrivateEntrySymlinkError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        path: authPath,
      });
    }
  },
);

export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  const platform = yield* HostProcess.Platform;
  if (
    normalizePathForCompare(layout.sharedHomePath, platform) ===
    normalizePathForCompare(effectiveHomePath, platform)
  ) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const makeDirectory = (directoryPath: string) =>
    fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "makeDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  yield* Effect.all(
    [
      makeDirectory(layout.sharedHomePath),
      makeDirectory(effectiveHomePath),
      ...KNOWN_SHARED_DIRECTORIES.map((directory) =>
        makeDirectory(path.join(layout.sharedHomePath, directory)),
      ),
    ],
    { concurrency: "unbounded" },
  );

  const readDirectoryEntries = (directoryPath: string) =>
    fileSystem.readDirectory(directoryPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            operation: "readDirectory",
            path: directoryPath,
            cause,
          }),
      }),
    );

  const [sharedEntryNames, shadowEntryNames] = yield* Effect.all(
    [readDirectoryEntries(layout.sharedHomePath), readDirectoryEntries(effectiveHomePath)],
    { concurrency: "unbounded" },
  );
  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  for (const entryName of sharedEntryNames) {
    if (
      !isPrivateEntryName(entryName) &&
      !SHADOW_LOCAL_ENTRY_NAMES.has(entryName) &&
      !SQLITE_ENTRY_PATTERN.test(entryName)
    ) {
      entries.add(entryName);
    }
  }

  // Check the whole set before unlinking any database or sidecar.
  const candidates = shadowEntryNames.filter(
    (name) => (name !== "auth.json" && isPrivateEntryName(name)) || SQLITE_ENTRY_PATTERN.test(name),
  );
  const homes = { sharedHomePath: layout.sharedHomePath, effectiveHomePath };
  const obsolete = yield* Effect.filter(candidates, (entryName) =>
    obsoleteShadowLink({ fileSystem, ...homes, entryName }),
  );
  yield* Effect.forEach(
    obsolete,
    (entryName) => {
      const link = path.join(effectiveHomePath, entryName);
      return fileSystem.remove(link).pipe(
        Effect.mapError(
          (cause) =>
            new CodexShadowHomeFileSystemError({
              ...homes,
              operation: "remove",
              path: link,
              entryName,
              cause,
            }),
        ),
      );
    },
    { discard: true },
  );

  yield* Effect.forEach(
    entries,
    (entryName) => {
      if (isPrivateEntryName(entryName)) {
        return Effect.void;
      }
      return ensureSymlink({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        entryName,
      });
    },
    { discard: true, concurrency: 8 },
  );

  yield* ensureShadowAuthIsPrivate({
    fileSystem,
    sharedHomePath: layout.sharedHomePath,
    effectiveHomePath,
  });
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
