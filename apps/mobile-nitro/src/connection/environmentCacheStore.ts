import {
  ORCHESTRATION_CACHE_SCHEMA_VERSION,
  Persistence,
  decodeOrDiscardOrchestrationCache,
  decodeStoredThreadSnapshot,
  makeStoredShellSnapshotEncoder,
  makeStoredThreadSnapshotEncoder,
  makeThreadCacheWriteOrder,
  yieldToHostTimer,
} from "@cheche/client-runtime/platform";
import { decodeStoredShellSnapshot } from "@cheche/client-runtime/state/shell";
import { EnvironmentId, ServerConfig, ServerProviders } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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

function makeStoredServerConfigEncoder(yieldToHost: Effect.Effect<void>) {
  const encodedProviders = new WeakMap<ServerProviders[number], EncodedProviders>();
  return Effect.fnUntraced(function* (stored: typeof StoredServerConfig.Type) {
    const providers: Array<EncodedProviders[number]> = [];
    // Config projections preserve unchanged provider references. Yield before encoding each miss.
    for (const provider of stored.config.providers) {
      let encoded = encodedProviders.get(provider);
      if (encoded === undefined) {
        yield* yieldToHost;
        encoded = yield* encodeProvider([provider]);
        encodedProviders.set(provider, encoded);
      }
      providers.push(...encoded);
    }
    yield* yieldToHost;
    return yield* encodeServerConfigEnvelope({
      ...stored,
      config: { ...stored.config, providers },
    });
  });
}

/** Files under the app's cache directory, one folder per environment. */
export const nitroCachePaths = {
  environment: (environmentId: EnvironmentId) => encodeURIComponent(environmentId),
  shell: (environmentId: EnvironmentId) =>
    `${nitroCachePaths.environment(environmentId)}/shell.json`,
  serverConfig: (environmentId: EnvironmentId) =>
    `${nitroCachePaths.environment(environmentId)}/server-config.json`,
  thread: (environmentId: EnvironmentId, threadId: string) =>
    `${nitroCachePaths.environment(environmentId)}/threads/${encodeURIComponent(threadId)}.json`,
};

export interface NitroCacheStoreBackend {
  readonly readCacheFile: (path: string) => Promise<string | undefined>;
  readonly writeCacheFile: (path: string, contents: string) => Promise<void>;
  readonly removeCacheFiles: (path: string) => Promise<void>;
  readonly waitUntilIdle?: Effect.Effect<void>;
  readonly yieldToHost?: Effect.Effect<void>;
  readonly clearAuxiliary?: (environmentId: EnvironmentId) => Effect.Effect<void>;
}

export function createNitroEnvironmentCacheStore(backend: NitroCacheStoreBackend) {
  const waitUntilIdle = backend.waitUntilIdle ?? Effect.void;
  const yieldToHost = backend.yieldToHost ?? yieldToHostTimer.pipe(Effect.andThen(waitUntilIdle));
  const readFile = (path: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => backend.readCacheFile(path),
      catch: persistenceError(operation),
    });
  const writeFile = (path: string, contents: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => backend.writeCacheFile(path, contents),
      catch: persistenceError(operation),
    });
  const removeFile = (path: string, operation: Operation) =>
    Effect.tryPromise({
      try: () => backend.removeCacheFiles(path),
      catch: persistenceError(operation),
    });
  const loadRecord = <A, B, E>(input: {
    readonly path: string;
    readonly operation: Operation;
    readonly decode: (raw: string) => Effect.Effect<A, E>;
    readonly select: (value: A) => Option.Option<B>;
  }) =>
    readFile(input.path, input.operation).pipe(
      Effect.flatMap((raw) =>
        raw === undefined
          ? Effect.succeedNone
          : decodeOrDiscardOrchestrationCache(
              input.decode(raw).pipe(Effect.map(input.select)),
              removeFile(input.path, input.operation),
            ),
      ),
    );
  const encodeShell = makeStoredShellSnapshotEncoder({
    rowsPerChunk: 8,
    yieldToHost,
  });
  const encodeStoredServerConfig = makeStoredServerConfigEncoder(yieldToHost);
  const encodeThread = makeStoredThreadSnapshotEncoder({ format: "compact" });
  const threadWriteOrder = makeThreadCacheWriteOrder();
  const shellWriteOrder = makeThreadCacheWriteOrder();
  const serverConfigWriteOrder = makeThreadCacheWriteOrder();
  return Persistence.EnvironmentCacheStore.of({
    loadShell: Effect.fn("NitroCache.loadShell")((environmentId) =>
      loadRecord({
        path: nitroCachePaths.shell(environmentId),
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
      const isLatest = shellWriteOrder.beginSave(environmentId, "snapshot");
      yield* waitUntilIdle;
      if (!isLatest()) return;
      const encoded = yield* encodeShell({
        schemaVersion: ORCHESTRATION_CACHE_SCHEMA_VERSION,
        environmentId,
        snapshot,
        ...(origin === undefined ? {} : { origin }),
      }).pipe(Effect.mapError(persistenceError("save-shell")));
      if (!isLatest()) return;
      yield* writeFile(nitroCachePaths.shell(environmentId), encoded, "save-shell");
    }),
    loadThread: Effect.fn("NitroCache.loadThread")((environmentId, threadId) =>
      loadRecord({
        path: nitroCachePaths.thread(environmentId, threadId),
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
      yield* waitUntilIdle;
      if (!isLatest()) return;
      const encoded = yield* encodeThread({ environmentId, threadId, snapshot }).pipe(
        Effect.mapError(persistenceError("save-thread")),
      );
      if (!isLatest()) return;
      const path = nitroCachePaths.thread(environmentId, threadId);
      // A thread now too large to keep must not reopen from an older copy.
      yield* Option.match(encoded, {
        onNone: () => removeFile(path, "save-thread"),
        onSome: (payload) => writeFile(path, payload, "save-thread"),
      });
    }),
    removeThread: Effect.fn("NitroCache.removeThread")((environmentId, threadId) => {
      threadWriteOrder.removeThread(environmentId, threadId);
      return removeFile(nitroCachePaths.thread(environmentId, threadId), "remove-thread");
    }),
    loadServerConfig: Effect.fn("NitroCache.loadServerConfig")((environmentId) =>
      loadRecord({
        path: nitroCachePaths.serverConfig(environmentId),
        operation: "load-server-config",
        decode: decodeStoredServerConfig,
        select: (stored) =>
          stored.environmentId === environmentId ? Option.some(stored.config) : Option.none(),
      }),
    ),
    saveServerConfig: Effect.fn("NitroCache.saveServerConfig")(function* (environmentId, config) {
      const isLatest = serverConfigWriteOrder.beginSave(environmentId, "config");
      yield* waitUntilIdle;
      if (!isLatest()) return;
      const encoded = yield* encodeStoredServerConfig({
        schemaVersion: 1,
        environmentId,
        config,
      }).pipe(Effect.mapError(persistenceError("save-server-config")));
      if (!isLatest()) return;
      yield* writeFile(nitroCachePaths.serverConfig(environmentId), encoded, "save-server-config");
    }),
    // The trial has no git UI, so refs are never cached.
    loadVcsRefs: Effect.fn("NitroCache.loadVcsRefs")(() => Effect.succeedNone),
    saveVcsRefs: Effect.fn("NitroCache.saveVcsRefs")(() => Effect.void),
    removeVcsRefs: Effect.fn("NitroCache.removeVcsRefs")(() => Effect.void),
    clearVcsRefs: Effect.fn("NitroCache.clearVcsRefs")(() => Effect.void),
    clear: Effect.fn("NitroCache.clear")(function* (environmentId) {
      threadWriteOrder.clearEnvironment(environmentId);
      shellWriteOrder.clearEnvironment(environmentId);
      serverConfigWriteOrder.clearEnvironment(environmentId);
      if (backend.clearAuxiliary !== undefined) {
        yield* backend.clearAuxiliary(environmentId);
      }
      yield* removeFile(nitroCachePaths.environment(environmentId), "clear-environment");
    }),
  });
}
