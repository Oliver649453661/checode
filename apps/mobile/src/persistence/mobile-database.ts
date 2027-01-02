import type { EnvironmentId } from "@cheche/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { SQLiteDatabase } from "expo-sqlite";

import { decompressText } from "../native/textCompression";

const DATABASE_NAME = "checode-client.db";
const DATABASE_SCHEMA_VERSION = 1;

export const ClientCacheKind = Schema.Literals([
  "shell",
  "thread",
  "server-config",
  "vcs-refs",
  "project-favicon",
  "pull-request",
]);
export type ClientCacheKind = typeof ClientCacheKind.Type;

export interface ClientCacheSummaryRow {
  readonly environmentId: EnvironmentId;
  readonly kind: ClientCacheKind;
  readonly recordCount: number;
  readonly payloadBytes: number;
}

export interface StoredPreferencesJson {
  readonly payload: string;
  readonly updatedAt: number;
}

const ClientCacheSummaryRows = Schema.Array(
  Schema.Struct({
    environmentId: Schema.String,
    kind: ClientCacheKind,
    recordCount: Schema.Number,
    payloadBytes: Schema.Number,
  }),
);
const decodeClientCacheSummaryRows = Schema.decodeUnknownEffect(ClientCacheSummaryRows);

const MobileDatabaseOperation = Schema.Literals([
  "open",
  "close",
  "migrate",
  "load-cache",
  "list-cache",
  "save-cache",
  "remove-cache",
  "clear-cache-kind",
  "clear-environment-cache",
  "clear-all-caches",
  "inspect-caches",
  "load-preferences",
  "save-preferences",
]);

export class MobileDatabaseError extends Schema.TaggedError<MobileDatabaseError>()(
  "MobileDatabaseError",
  {
    operation: MobileDatabaseOperation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile database operation failed: ${this.operation}.`;
  }
}

function databaseError(operation: typeof MobileDatabaseOperation.Type) {
  return (cause: unknown) => new MobileDatabaseError({ operation, cause });
}

export class MobileDatabase extends Context.Service<
  MobileDatabase,
  {
    readonly loadCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => Effect.Effect<Option.Option<string>, MobileDatabaseError>;
    readonly listCache: (
      kind: ClientCacheKind,
    ) => Effect.Effect<ReadonlyArray<string>, MobileDatabaseError>;
    readonly saveCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
      schemaVersion: number,
      payload: string | Uint8Array,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly removeCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearCacheKind: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearEnvironmentCache: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearAllCaches: Effect.Effect<void, MobileDatabaseError>;
    readonly inspectCaches: Effect.Effect<
      ReadonlyArray<ClientCacheSummaryRow>,
      MobileDatabaseError
    >;
    readonly loadPreferencesJson: Effect.Effect<
      Option.Option<StoredPreferencesJson>,
      MobileDatabaseError
    >;
    readonly savePreferencesJson: (
      payload: string,
      updatedAt: number,
    ) => Effect.Effect<void, MobileDatabaseError>;
  }
>()("@cheche/mobile/persistence/mobile-database/MobileDatabase") {}

const DATABASE_CORRUPTION_PATTERN =
  /SQLITE_CORRUPT|SQLITE_NOTADB|file is not a database|malformed/i;

const CACHE_EVICTION_POLICIES: Readonly<
  Partial<
    Record<
      ClientCacheKind,
      {
        readonly maxRows: number;
        readonly maxBytes: number;
        readonly maxAgeMs: number;
        readonly maxSinglePayloadBytes?: number;
      }
    >
  >
> = {
  "pull-request": {
    maxRows: 256,
    maxBytes: 33_554_432,
    maxAgeMs: 30 * 24 * 60 * 60_000,
    maxSinglePayloadBytes: 4 * 1024 * 1024,
  },
  thread: {
    maxRows: 128,
    maxBytes: 25_165_824,
    maxAgeMs: 30 * 24 * 60 * 60_000,
  },
  "vcs-refs": {
    maxRows: 64,
    maxBytes: 8_388_608,
    maxAgeMs: 14 * 24 * 60 * 60_000,
  },
  "project-favicon": {
    maxRows: 256,
    maxBytes: 4_194_304,
    maxAgeMs: 60 * 24 * 60 * 60_000,
  },
};

function isDatabaseCorruptionError(cause: unknown): boolean {
  const message = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
  return DATABASE_CORRUPTION_PATTERN.test(message);
}

async function initDatabaseSchema(database: SQLiteDatabase): Promise<void> {
  await database.execAsync(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  const schema = await database.getFirstAsync<{ readonly user_version: number }>(
    "PRAGMA user_version",
  );
  const existingSchema = await database.getFirstAsync<{ readonly count: number }>(
    `SELECT COUNT(*) AS count FROM sqlite_master
     WHERE (type = 'table' AND name = 'client_preferences')
        OR (type = 'index' AND name = 'client_cache_env_kind_updated')`,
  );
  if ((schema?.user_version ?? 0) >= DATABASE_SCHEMA_VERSION && existingSchema?.count === 2) {
    return;
  }
  await database.withExclusiveTransactionAsync(async (transaction) => {
    await transaction.execAsync(`
          CREATE TABLE IF NOT EXISTS client_cache (
            environment_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            cache_key TEXT NOT NULL,
            schema_version INTEGER NOT NULL,
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (environment_id, kind, cache_key)
          ) WITHOUT ROWID;

          CREATE INDEX IF NOT EXISTS client_cache_environment_updated
            ON client_cache (environment_id, updated_at DESC);

          CREATE INDEX IF NOT EXISTS client_cache_env_kind_updated
            ON client_cache (environment_id, kind, updated_at DESC);

          CREATE TABLE IF NOT EXISTS client_preferences (
            singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
            payload TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
        `);
  });
  if ((schema?.user_version ?? 0) < DATABASE_SCHEMA_VERSION) {
    await database.execAsync(`PRAGMA user_version = ${DATABASE_SCHEMA_VERSION};`);
  }
}

// Synchronous in Metro/Hermes so native SQLite open starts before App's UI module graph evaluates;
// kept lazy inside a function so Node tests importing this module never load expo-sqlite.
function tryRequireSqlite(): typeof import("expo-sqlite") | null {
  try {
    return require("expo-sqlite") as typeof import("expo-sqlite");
  } catch {
    return null;
  }
}

function openSqliteDatabase(isClosed: () => boolean): Promise<SQLiteDatabase> {
  const openAndInit = async (
    sqlite: typeof import("expo-sqlite"),
    initialOpen?: Promise<SQLiteDatabase>,
  ): Promise<SQLiteDatabase> => {
    const openOnce = async (existingOpen?: Promise<SQLiteDatabase>) => {
      const db = await (existingOpen ?? sqlite.openDatabaseAsync(DATABASE_NAME));
      if (isClosed()) {
        await db.closeAsync().catch(() => undefined);
        throw new Error("Database closed.");
      }
      try {
        await initDatabaseSchema(db);
        return db;
      } catch (cause) {
        await db.closeAsync().catch(() => undefined);
        throw cause;
      }
    };
    try {
      return await openOnce(initialOpen);
    } catch (cause) {
      if (
        isClosed() ||
        !isDatabaseCorruptionError(cause) ||
        typeof sqlite.deleteDatabaseAsync !== "function"
      ) {
        throw cause;
      }
      await sqlite.deleteDatabaseAsync(DATABASE_NAME).catch(() => undefined);
      if (isClosed()) {
        throw new Error("Database closed.", { cause });
      }
      return await openOnce();
    }
  };
  const sqlite = tryRequireSqlite();
  if (sqlite !== null) {
    return openAndInit(sqlite, sqlite.openDatabaseAsync(DATABASE_NAME));
  }
  return import("expo-sqlite").then((loaded) => openAndInit(loaded));
}

type DatabaseReady =
  | { readonly _tag: "Success"; readonly database: SQLiteDatabase }
  | { readonly _tag: "Failure"; readonly error: MobileDatabaseError };

const makeLazy = Effect.gen(function* () {
  let closed = false;
  let openedDatabase: SQLiteDatabase | null = null;

  const readyPromise: Promise<DatabaseReady> = (async (): Promise<DatabaseReady> => {
    try {
      const database = await openSqliteDatabase(() => closed);
      if (closed) {
        await database.closeAsync().catch(() => undefined);
        return { _tag: "Failure", error: databaseError("close")(new Error("Database closed.")) };
      }
      openedDatabase = database;
      return { _tag: "Success", database };
    } catch (cause) {
      return {
        _tag: "Failure",
        error: closed
          ? databaseError("close")(new Error("Database closed."))
          : databaseError("open")(cause),
      };
    }
  })();

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      const ready = await readyPromise;
      const handle = openedDatabase ?? (ready._tag === "Success" ? ready.database : null);
      if (handle !== null) {
        await handle.closeAsync().catch(() => undefined);
      }
    }),
  );

  const writeLock = yield* Semaphore.make(1);

  const withDatabase = <A>(
    operation: typeof MobileDatabaseOperation.Type,
    run: (database: SQLiteDatabase) => Promise<A>,
  ): Effect.Effect<A, MobileDatabaseError> =>
    Effect.promise(() => readyPromise).pipe(
      Effect.flatMap((ready) =>
        ready._tag === "Failure"
          ? Effect.fail(ready.error)
          : Effect.tryPromise({
              try: () => run(ready.database),
              catch: databaseError(operation),
            }),
      ),
    );

  const withWriteDatabase = <A>(
    operation: typeof MobileDatabaseOperation.Type,
    run: (database: SQLiteDatabase) => Promise<A>,
  ): Effect.Effect<A, MobileDatabaseError> => writeLock.withPermit(withDatabase(operation, run));

  return {
    readyPromise,
    service: MobileDatabase.of({
      loadCache: Effect.fn("MobileDatabase.loadCache")(function* (environmentId, kind, cacheKey) {
        const now = yield* Clock.currentTimeMillis;
        const payload = yield* withDatabase("load-cache", async (database) => {
          const row = await database.getFirstAsync<{ readonly payload: string | Uint8Array }>(
            `SELECT payload
                     FROM client_cache
                     WHERE environment_id = ? AND kind = ? AND cache_key = ?
                       AND (kind != 'pull-request' OR updated_at >= ?)`,
            environmentId,
            kind,
            cacheKey,
            now - 30 * 24 * 60 * 60_000,
          );
          return row?.payload instanceof Uint8Array ? decompressText(row.payload) : row?.payload;
        });
        return Option.fromNullishOr(payload);
      }),
      listCache: Effect.fn("MobileDatabase.listCache")((kind) =>
        withDatabase("list-cache", async (database) => {
          const rows = await database.getAllAsync<{ readonly payload: string | Uint8Array }>(
            "SELECT payload FROM client_cache WHERE kind = ? ORDER BY updated_at",
            kind,
          );
          const decoded = await Promise.all(
            rows.map((row) =>
              row.payload instanceof Uint8Array ? decompressText(row.payload) : row.payload,
            ),
          );
          return decoded.filter((payload): payload is string => payload !== null);
        }),
      ),
      saveCache: Effect.fn("MobileDatabase.saveCache")(
        (environmentId, kind, cacheKey, schemaVersion, payload) =>
          withWriteDatabase("save-cache", async (database) => {
            const policy = CACHE_EVICTION_POLICIES[kind];
            if (policy?.maxSinglePayloadBytes !== undefined) {
              const exceedsLimit =
                typeof payload === "string"
                  ? payload.length * 3 > policy.maxSinglePayloadBytes &&
                    new TextEncoder().encode(payload).length > policy.maxSinglePayloadBytes
                  : payload.byteLength > policy.maxSinglePayloadBytes;
              if (exceedsLimit) return;
            }
            const save = async () => {
              const now = Date.now();
              await database.runAsync(
                `INSERT INTO client_cache
                  (environment_id, kind, cache_key, schema_version, payload, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT (environment_id, kind, cache_key) DO UPDATE SET
                   schema_version = excluded.schema_version,
                   payload = excluded.payload,
                   updated_at = excluded.updated_at`,
                environmentId,
                kind,
                cacheKey,
                schemaVersion,
                payload,
                now,
              );
              if (policy !== undefined) {
                await database.runAsync(
                  `DELETE FROM client_cache WHERE environment_id = ? AND kind = ?
                   AND cache_key IN (
                     SELECT cache_key FROM (
                       SELECT cache_key, updated_at,
                         ROW_NUMBER() OVER (ORDER BY updated_at DESC, cache_key) AS position,
                         -- octet_length counts UTF-8 bytes without copying each diff like CAST(payload AS BLOB).
                         SUM(octet_length(payload)) OVER (
                           ORDER BY updated_at DESC, cache_key
                         ) AS total_bytes
                       FROM client_cache WHERE environment_id = ? AND kind = ?
                     ) WHERE position > ? OR total_bytes > ? OR updated_at < ?
                   )`,
                  environmentId,
                  kind,
                  environmentId,
                  kind,
                  policy.maxRows,
                  policy.maxBytes,
                  now - policy.maxAgeMs,
                );
              }
            };
            if (policy !== undefined) {
              await database.withTransactionAsync(save);
            } else {
              await save();
            }
          }).pipe(Effect.asVoid),
      ),
      removeCache: Effect.fn("MobileDatabase.removeCache")((environmentId, kind, cacheKey) =>
        withWriteDatabase("remove-cache", (database) =>
          database.runAsync(
            `DELETE FROM client_cache
                     WHERE environment_id = ? AND kind = ? AND cache_key = ?`,
            environmentId,
            kind,
            cacheKey,
          ),
        ).pipe(Effect.asVoid),
      ),
      clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")((environmentId, kind) =>
        withWriteDatabase("clear-cache-kind", (database) =>
          database.runAsync(
            "DELETE FROM client_cache WHERE environment_id = ? AND kind = ?",
            environmentId,
            kind,
          ),
        ).pipe(Effect.asVoid),
      ),
      clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")((environmentId) =>
        withWriteDatabase("clear-environment-cache", (database) =>
          database.runAsync("DELETE FROM client_cache WHERE environment_id = ?", environmentId),
        ).pipe(Effect.asVoid),
      ),
      clearAllCaches: withWriteDatabase("clear-all-caches", (database) =>
        database.runAsync("DELETE FROM client_cache"),
      ).pipe(Effect.asVoid),
      inspectCaches: withDatabase("inspect-caches", (database) =>
        database.getAllAsync<unknown>(`
                SELECT
                  environment_id AS environmentId,
                  kind,
                  COUNT(*) AS recordCount,
                  COALESCE(SUM(octet_length(payload)), 0) AS payloadBytes
                FROM client_cache
                GROUP BY environment_id, kind
                ORDER BY environment_id, kind
              `),
      ).pipe(
        Effect.flatMap((rows) =>
          decodeClientCacheSummaryRows(rows).pipe(Effect.mapError(databaseError("inspect-caches"))),
        ),
        Effect.map((rows): ReadonlyArray<ClientCacheSummaryRow> =>
          rows.map((row) => ({
            environmentId: row.environmentId as EnvironmentId,
            kind: row.kind,
            recordCount: row.recordCount,
            payloadBytes: row.payloadBytes,
          })),
        ),
      ),
      loadPreferencesJson: withDatabase("load-preferences", (database) =>
        database.getFirstAsync<StoredPreferencesJson>(
          `SELECT payload, updated_at AS updatedAt
                 FROM client_preferences
                 WHERE singleton = 1`,
        ),
      ).pipe(Effect.map(Option.fromNullishOr)),
      savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")((payload, updatedAt) =>
        withWriteDatabase("save-preferences", (database) =>
          database.runAsync(
            `INSERT INTO client_preferences (singleton, payload, updated_at)
                   VALUES (1, ?, ?)
                   ON CONFLICT (singleton) DO UPDATE SET
                     payload = excluded.payload,
                     updated_at = excluded.updated_at`,
            payload,
            updatedAt,
          ),
        ).pipe(Effect.asVoid),
      ),
    }),
  };
});

export const make = makeLazy.pipe(
  Effect.flatMap(({ readyPromise, service }) =>
    Effect.promise(() => readyPromise).pipe(Effect.as(service)),
  ),
);

export const layer = Layer.effect(
  MobileDatabase,
  makeLazy.pipe(Effect.map(({ service }) => service)),
);
