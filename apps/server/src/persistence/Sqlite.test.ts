// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const ownCheHome = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerCheHome = ServerConfig.layerTest(process.cwd(), { prefix: "che-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("upgrades an existing WAL database through the full migration ledger", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL;`;
        yield* runMigrations({ toMigrationInclusive: 81 });
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
        assert.deepStrictEqual(
          rows.map((row) => [row.migration_id, row.name] as const),
          migrationManifest,
        );
      }).pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath)));
    }).pipe(Effect.provide(layerCheHome)),
  );

  it.effect("does not migrate a Che home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = BUILD_MIGRATION_HEAD - 1;
      yield* migrateTo(recorded);
      yield* ownCheHome();

      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.instanceOf(failure, SqlitePersistence.ServerOwnsDatabaseError);
    }).pipe(Effect.scoped, Effect.provide(layerCheHome)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureLayout");
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.provide(layerCheHome)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureInWal");
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.provide(layerCheHome)),
  );

  it.effect("refuses to create a new database when a non-empty WAL remains", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(NodePath.dirname(dbPath), { recursive: true });
      yield* fs.writeFileString(`${dbPath}-wal`, "uncheckpointed wal frames");

      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerFromPath(dbPath)),
        Effect.flip,
      );
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, "write-ahead log");
      assert.isFalse(yield* fs.exists(dbPath));
      assert.equal(yield* fs.readFileString(`${dbPath}-wal`), "uncheckpointed wal frames");
    }).pipe(Effect.provide(layerCheHome)),
  );

  it.effect(
    "refuses to import legacy V1 state over a missing V2 database when a non-empty V2 WAL exists",
    () =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const directory = NodePath.dirname(dbPath);
        const legacyPath = NodePath.join(directory, "state.sqlite");
        const walContents = "uncheckpointed v2 wal frames";
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* runMigrations({ toMigrationInclusive: 52 }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: legacyPath })),
        );
        yield* fs.writeFileString(`${dbPath}-wal`, walContents);

        const failure = yield* Effect.void.pipe(
          Effect.provide(SqlitePersistence.layerConfig),
          Effect.flip,
        );
        assert.equal(failure._tag, "MigrationError");
        assert.include(failure.message, "write-ahead log");
        assert.isFalse(yield* fs.exists(dbPath));
        assert.equal(yield* fs.readFileString(`${dbPath}-wal`), walContents);
      }).pipe(Effect.provide(layerCheHome)),
  );

  it.effect(
    "does not acquire a write lock in layerCliConfig when migrations are current and sqlite_stat1 is empty",
    () =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(dbPath)));
        // Create an empty sqlite_stat1 table as left behind by server startup's DELETE + ANALYZE sqlite_schema.
        const liveServerWriter = new NodeSqlite.DatabaseSync(dbPath);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              liveServerWriter.exec("ROLLBACK;");
            } catch {
              // Ignore cleanup rollback failures.
            }
            liveServerWriter.close();
          }),
        );
        liveServerWriter.exec(
          "PRAGMA journal_mode = WAL; ANALYZE; DELETE FROM sqlite_stat1; ANALYZE sqlite_schema; BEGIN IMMEDIATE;",
        );
        yield* ownCheHome();
        const count = yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM effect_sql_migrations
          `.pipe(NodeSqliteClient.readOnly);
          return rows[0]?.count ?? 0;
        }).pipe(Effect.provide(SqlitePersistence.layerCliConfig));
        assert.equal(count, migrationManifest.length);
      }).pipe(Effect.scoped, Effect.provide(layerCheHome)),
  );

  it.effect("follows a target-side WAL when opening a Windows symlinked database", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const linkDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-win-open-link-" });
      const targetDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-win-open-target-" });
      const targetDb = NodePath.join(targetDir, "statev2.sqlite");
      const linkDb = NodePath.join(linkDir, "statev2.sqlite");

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerFromPath(targetDb)));
      const baseMain = yield* fs.readFile(targetDb);
      const futureWal = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
            VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInTargetWal')`;
        return yield* fs.readFile(`${targetDb}-wal`);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: targetDb })));

      yield* fs.writeFile(linkDb, baseMain);
      yield* fs.writeFile(targetDb, baseMain);
      yield* fs.remove(`${targetDb}-shm`, { force: true });
      yield* fs.writeFile(`${targetDb}-wal`, futureWal);

      const targetStat = yield* fs.stat(targetDb);
      const simulatedLinkFs = FileSystem.FileSystem.of({
        ...fs,
        realPath: (target) => (target === linkDb ? Effect.succeed(targetDb) : fs.realPath(target)),
        lstat: (target) =>
          target === linkDb
            ? Effect.succeed({ ...targetStat, type: "SymbolicLink" as const })
            : fs.lstat(target),
      });

      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerFromPath(linkDb)),
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(FileSystem.FileSystem, simulatedLinkFs),
        Effect.flip,
      );
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, "FutureInTargetWal");
    }).pipe(Effect.scoped, Effect.provide(layerCheHome)),
  );

  it.effect.runIf(symlinksSupported)(
    "refuses to import legacy V1 state over a dangling V2 database symlink",
    () =>
      Effect.gen(function* () {
        const { dbPath } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const directory = NodePath.dirname(dbPath);
        const legacyPath = NodePath.join(directory, "state.sqlite");
        const missingTarget = NodePath.join(directory, "missing-target.sqlite");
        yield* fs.makeDirectory(directory, { recursive: true });
        yield* runMigrations({ toMigrationInclusive: 52 }).pipe(
          Effect.provide(NodeSqliteClient.layer({ filename: legacyPath })),
        );
        yield* fs.symlink(missingTarget, dbPath);

        const failure = yield* Effect.void.pipe(
          Effect.provide(SqlitePersistence.layerConfig),
          Effect.flip,
        );
        assert.equal(failure._tag, "MigrationError");
        assert.include(failure.message, "points to a missing file");
        assert.isFalse(yield* fs.exists(missingTarget));
        assert.equal((yield* fs.lstat(dbPath)).type, "SymbolicLink");
      }).pipe(Effect.provide(layerCheHome)),
  );
});
