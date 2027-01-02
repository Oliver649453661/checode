import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  Persistence,
  decodeOrDiscardOrchestrationCache,
  decodeStoredThreadSnapshot,
  makeServerConfigReuse,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  yieldToHostTimer,
} from "@cheche/client-runtime/platform";
import { EnvironmentQueryStore } from "@cheche/client-runtime/state/query-persistence";
import { decodeStoredShellSnapshot } from "@cheche/client-runtime/state/shell";
import { EnvironmentId, ServerConfig, ServerProviders } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as Result from "effect/Result";
import { createImageStore } from "./imageStore.ts";
import { chePlatform, toArrayBuffer } from "../platform/native.ts";
import { isListScrolling, waitForScrollIdle } from "../ui/uikit.ts";
import { createEnvironmentQueryStore } from "./queryCache.ts";

const waitUntilScrollIdle = Effect.suspend(() =>
  isListScrolling()
    ? Effect.tryPromise({
        try: () => waitForScrollIdle(),
        catch: () => undefined,
      }).pipe(Effect.ignore)
    : Effect.void,
);

const yieldToScrollIdle = yieldToHostTimer.pipe(Effect.andThen(waitUntilScrollIdle));

type Operation = Persistence.ConnectionPersistenceError["operation"];

const persistenceError = (operation: Operation) => (cause: unknown) =>
  new Persistence.ConnectionPersistenceError({
    operation,
    message: `Could not ${operation.replaceAll("-", " ")}: ${String(cause)}`,
  });

const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  environmentId: EnvironmentId,
  config: ServerConfig,
});
const decodeStoredServerConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(StoredServerConfig),
);
const encodeProvider = Schema.encodeEffect(ServerProviders);
type EncodedProviders = typeof ServerProviders.Encoded;
const encodeServerConfigEnvelope = Schema.encodeEffect(
  Schema.fromJsonString(
    StoredServerConfig.mapFields((fields) => ({
      ...fields,
      config: fields.config.mapFields((config) => ({
        ...config,
        providers: Schema.Array(Schema.Unknown),
      })),
    })),
  ),
);

function makeStoredServerConfigEncoder() {
  const encodedProviders = new WeakMap<ServerProviders[number], EncodedProviders>();
  return Effect.fnUntraced(function* (stored: typeof StoredServerConfig.Type) {
    const providers: Array<EncodedProviders[number]> = [];
    // Config projections preserve unchanged provider references. Yield before encoding each miss.
    for (const provider of stored.config.providers) {
      let encoded = encodedProviders.get(provider);
      if (encoded === undefined) {
        yield* yieldToScrollIdle;
        encoded = yield* encodeProvider([provider]);
        encodedProviders.set(provider, encoded);
      }
      providers.push(...encoded);
    }
    yield* yieldToScrollIdle;
    return yield* encodeServerConfigEnvelope({
      ...stored,
      config: { ...stored.config, providers },
    });
  });
}

/** Files under the app's cache directory, one folder per environment. */
const paths = {
  environment: (environmentId: EnvironmentId) => encodeURIComponent(environmentId),
  shell: (environmentId: EnvironmentId) => `${paths.environment(environmentId)}/shell.json`,
  serverConfig: (environmentId: EnvironmentId) =>
    `${paths.environment(environmentId)}/server-config.json`,
  thread: (environmentId: EnvironmentId, threadId: string) =>
    `${paths.environment(environmentId)}/threads/${encodeURIComponent(threadId)}.json`,
};

const sharedQueryStore = createEnvironmentQueryStore({
  readFile: (path) => chePlatform().readCacheFile(path),
  writeFile: (path, contents) => chePlatform().writeCacheFile(path, contents),
  waitUntilIdle: waitUntilScrollIdle,
});

export const queryStoreLayer = Layer.succeed(EnvironmentQueryStore, sharedQueryStore.store);

export const imageStore = createImageStore({
  readFile: async (path) =>
    toArrayBuffer(
      Result.getOrThrow(Base64.decode((await chePlatform().readCacheFile(path)) ?? "")),
    ),
  writeFile: (path, bytes) =>
    chePlatform().writeCacheFile(path, Base64.encode(new Uint8Array(bytes))),
  storedSize: (bytes) => 4 * Math.ceil(bytes / 3),
  removeFiles: (path) => chePlatform().removeCacheFiles(path),
  filesSize: (path) => chePlatform().cacheFilesSize(path),
  fileName: (key) =>
    Hex.encode(
      new Uint8Array(chePlatform().digest("SHA-256", toArrayBuffer(new TextEncoder().encode(key)))),
    ),
});

/** Bytes the environment's cached files take on disk; 0 when it has none or the read fails. */
export const environmentCacheSize = (environmentId: EnvironmentId): Promise<number> =>
  chePlatform()
    .cacheFilesSize(paths.environment(environmentId))
    .catch(() => 0);

const read = (path: string, operation: Operation) =>
  Effect.tryPromise({
    try: () => chePlatform().readCacheFile(path),
    catch: persistenceError(operation),
  });
const write = (path: string, contents: string, operation: Operation) =>
  Effect.tryPromise({
    try: () => chePlatform().writeCacheFile(path, contents),
    catch: persistenceError(operation),
  });
const remove = (path: string, operation: Operation) =>
  Effect.tryPromise({
    try: () => chePlatform().removeCacheFiles(path),
    catch: persistenceError(operation),
  });

/** Decodes a cached record, dropping the file when it no longer decodes (an older schema). */
const loadRecord = <A, B, E>(input: {
  readonly path: string;
  readonly operation: Operation;
  readonly decode: (raw: string) => Effect.Effect<A, E>;
  readonly select: (value: A) => Option.Option<B>;
}) =>
  read(input.path, input.operation).pipe(
    Effect.flatMap((raw) =>
      raw === undefined
        ? Effect.succeedNone
        : decodeOrDiscardOrchestrationCache(
            input.decode(raw).pipe(Effect.map(input.select)),
            remove(input.path, input.operation),
          ),
    ),
  );

/**
 * The shell, each thread's snapshot and the server config, as files. A thread opens from its
 * cached snapshot while the subscription catches up; the RN app keeps the same records in SQLite.
 */
export const layer = Layer.sync(Persistence.EnvironmentCacheStore, () => {
  const encodeShell = makeStoredShellSnapshotEncoder({
    rowsPerChunk: 8,
    yieldToHost: yieldToScrollIdle,
  });
  const serverConfigReuse = makeServerConfigReuse();
  const encodeStoredServerConfig = makeStoredServerConfigEncoder();
  const encodeThread = makeStoredThreadSnapshotEncoder({ format: "compact" });
  const threadWriteOrder = makeThreadCacheWriteOrder();
  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("NitroCache.loadShell")((environmentId) =>
      loadRecord({
        path: paths.shell(environmentId),
        operation: "load-shell",
        decode: decodeStoredShellSnapshot,
        select: (stored) =>
          stored.environmentId === environmentId
            ? Option.some(
                stored.origin === undefined
                  ? stored.snapshot
                  : { ...stored.snapshot, origin: stored.origin },
              )
            : Option.none(),
      }),
    ),
    saveShell: Effect.fn("NitroCache.saveShell")(function* (environmentId, snapshot, origin) {
      yield* waitUntilScrollIdle;
      const encoded = yield* encodeShell({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId,
        snapshot,
        ...(origin === undefined ? {} : { origin }),
      }).pipe(Effect.mapError(persistenceError("save-shell")));
      yield* write(paths.shell(environmentId), encoded, "save-shell");
    }),
    loadThread: Effect.fn("NitroCache.loadThread")((environmentId, threadId) =>
      loadRecord({
        path: paths.thread(environmentId, threadId),
        operation: "load-thread",
        decode: decodeStoredThreadSnapshot,
        select: (stored) =>
          stored.environmentId === environmentId && stored.threadId === threadId
            ? Option.some(stored.snapshot)
            : Option.none(),
      }),
    ),
    saveThread: Effect.fn("NitroCache.saveThread")(function* (environmentId, snapshot) {
      const threadId = snapshot.projection.thread.id;
      const isLatest = threadWriteOrder.beginSave(environmentId, threadId);
      yield* waitUntilScrollIdle;
      if (!isLatest()) return;
      const encoded = yield* encodeThread({ environmentId, threadId, snapshot }).pipe(
        Effect.mapError(persistenceError("save-thread")),
      );
      if (!isLatest()) return;
      const path = paths.thread(environmentId, threadId);
      // A thread now too large to keep must not reopen from an older copy.
      yield* Option.match(encoded, {
        onNone: () => remove(path, "save-thread"),
        onSome: (payload) =>
          Effect.tryPromise({
            try: () => chePlatform().writeCompressedCacheFile(path, payload),
            catch: persistenceError("save-thread"),
          }),
      });
    }),
    removeThread: Effect.fn("NitroCache.removeThread")((environmentId, threadId) => {
      threadWriteOrder.removeThread(environmentId, threadId);
      return remove(paths.thread(environmentId, threadId), "remove-thread");
    }),
    loadServerConfig: Effect.fn("NitroCache.loadServerConfig")(function* (environmentId) {
      const path = paths.serverConfig(environmentId);
      const raw = yield* read(path, "load-server-config");
      if (raw === undefined) return Option.none();
      return yield* decodeOrDiscardOrchestrationCache(
        serverConfigReuse.load(environmentId, raw, (text) =>
          decodeStoredServerConfig(text).pipe(
            Effect.map((stored) =>
              stored.environmentId === environmentId ? Option.some(stored.config) : Option.none(),
            ),
          ),
        ),
        remove(path, "load-server-config"),
      );
    }),
    saveServerConfig: Effect.fn("NitroCache.saveServerConfig")(function* (environmentId, config) {
      yield* waitUntilScrollIdle;
      const encoded = yield* encodeStoredServerConfig({
        schemaVersion: 1,
        environmentId,
        config,
      }).pipe(Effect.mapError(persistenceError("save-server-config")));
      serverConfigReuse.forget(environmentId);
      yield* write(paths.serverConfig(environmentId), encoded, "save-server-config");
    }),
    // The trial has no git UI, so refs are never cached.
    loadVcsRefs: Effect.fn("NitroCache.loadVcsRefs")(() => Effect.succeedNone),
    saveVcsRefs: Effect.fn("NitroCache.saveVcsRefs")(() => Effect.void),
    removeVcsRefs: Effect.fn("NitroCache.removeVcsRefs")(() => Effect.void),
    clearVcsRefs: Effect.fn("NitroCache.clearVcsRefs")(() => Effect.void),
    clear: Effect.fn("NitroCache.clear")(function* (environmentId) {
      threadWriteOrder.clearEnvironment(environmentId);
      serverConfigReuse.forget(environmentId);
      sharedQueryStore.clearEnvironment(environmentId);
      yield* Effect.promise(() => imageStore.clearEnvironment(environmentId));
      yield* remove(paths.environment(environmentId), "clear-environment");
    }),
  });
});
