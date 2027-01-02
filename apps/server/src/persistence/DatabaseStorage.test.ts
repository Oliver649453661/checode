import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DatabaseMaintenance from "./DatabaseMaintenance.ts";
import * as DatabaseStorage from "./DatabaseStorage.ts";
import * as Sqlite from "./Sqlite.ts";

const freePages = Effect.map(
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly freelist_count: number }>`PRAGMA freelist_count`,
  ),
  (rows) => rows[0]?.freelist_count ?? 0,
);

const storageLayer = <E>(
  config: Layer.Layer<ServerConfig.ServerConfig, E, FileSystem.FileSystem | Path.Path>,
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(config),
    Layer.provide(NodeServices.layer),
  );

const testConfig = ServerConfig.layerTest(process.cwd(), { prefix: "database-storage-" });

it.effect("a new database returns freed pages online without losing data", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const storage = yield* DatabaseStorage.DatabaseStorage;
    assert.deepEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
    yield* sql`CREATE TABLE retained (value TEXT)`;
    yield* sql`INSERT INTO retained VALUES ('keep')`;
    yield* sql`CREATE TABLE discarded (value BLOB)`;
    yield* sql`INSERT INTO discarded VALUES (zeroblob(6291456))`;
    yield* sql`DROP TABLE discarded`;
    const before = yield* freePages;
    assert.isAbove(before, 1024);
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const clock = yield* Clock.Clock;
    const reclaim = storage.reclaim.pipe(
      Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.yieldNow }),
    );
    yield* reclaim.pipe(Effect.withTracer(tracer), Effect.withTracerEnabled(true));
    assert.equal(before - (yield* freePages), 1024);
    assert.lengthOf(spans, 1);
    assert.deepEqual(
      spans.map((span) => span.name),
      ["DatabaseStorage.reclaim"],
    );
    assert.equal(spans[0]?.attributes.get("db.reclaimed_pages"), 1024);
    yield* reclaim;
    assert.equal(yield* freePages, 0);
    assert.deepEqual(yield* sql`SELECT value FROM retained`, [{ value: "keep" }]);
  }).pipe(Effect.provide(storageLayer(testConfig))),
);

it.effect("stops shrinking while the WAL is over its limit, then carries on", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let walBytes = Sqlite.WAL_SIZE_LIMIT_BYTES + 1;
    const pinned = FileSystem.FileSystem.of({
      ...fs,
      stat: (target) =>
        fs
          .stat(target)
          .pipe(
            Effect.map((info) =>
              target.endsWith("-wal") ? { ...info, size: ByteSize.bytes(walBytes) } : info,
            ),
          ),
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* sql`CREATE TABLE discarded (value BLOB)`;
      yield* sql`INSERT INTO discarded VALUES (zeroblob(1048576))`;
      yield* sql`DROP TABLE discarded`;
      const clock = yield* Clock.Clock;
      const reclaim = storage.reclaim.pipe(
        Effect.provideService(Clock.Clock, { ...clock, sleep: () => Effect.yieldNow }),
      );
      const before = yield* freePages;
      yield* reclaim;
      assert.equal(before - (yield* freePages), 64);
      walBytes = Sqlite.WAL_SIZE_LIMIT_BYTES;
      yield* reclaim;
      assert.equal(yield* freePages, 0);
    }).pipe(
      Effect.provide(
        DatabaseStorage.layer.pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, pinned)),
          Layer.provide(ProjectionMaintenance.layer),
          Layer.provide(ServerSettings.layerTest()),
          Layer.provideMerge(Sqlite.layerConfig),
          Layer.provideMerge(testConfig),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

// NONE is a database from before automatic shrinking, which the repair converts.
const reclaimLayer = (
  restart: Effect.Effect<void> | null,
  autoVacuum: "NONE" | "FULL" | "INCREMENTAL" = "NONE",
) =>
  DatabaseStorage.layer.pipe(
    Layer.provide(ProjectionMaintenance.layer),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(Layer.succeed(DatabaseStorage.ServerRestart, restart)),
    Layer.provide(
      Layer.effectDiscard(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql.unsafe(`PRAGMA auto_vacuum = ${autoVacuum}`);
          yield* sql`VACUUM`;
        }),
      ).pipe(Layer.provideMerge(Sqlite.layerConfig)),
    ),
  );

it.effect(
  "a reclaim from Settings saves its request, then restarts the server after replying",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const failure = DatabaseMaintenance.reclaimFailurePath(path, config.dbPath);
      const restarted = yield* Deferred.make<void>();
      const restart = Deferred.succeed(restarted, undefined).pipe(Effect.asVoid);
      const replied = yield* Deferred.make<void>();

      const server = Effect.gen(function* () {
        const request = Effect.flatMap(
          DatabaseStorage.DatabaseStorage,
          (storage) => storage.requestReclaim,
        );
        const unsupervised = yield* request.pipe(Effect.flip, Effect.provide(reclaimLayer(null)));
        assert.equal(unsupervised._tag, "DatabaseReclaimError");
        for (const autoVacuum of ["FULL", "INCREMENTAL"] as const) {
          const refused = yield* request.pipe(
            Effect.flip,
            Effect.provide(reclaimLayer(restart, autoVacuum)),
          );
          assert.include(refused.reason, "shrinks on its own");
        }
        yield* fs.writeFileString(failure, "an earlier failure");
        return yield* Effect.gen(function* () {
          const storage = yield* DatabaseStorage.DatabaseStorage;
          const status = yield* storage.status.pipe(
            Stream.filter((entry) => entry !== null),
            Stream.runHead,
            Effect.map((entry) => Option.getOrThrow(entry)),
          );
          assert.isTrue(status?.canReclaim);
          assert.isTrue(status?.canReclaimIncremental);
          assert.equal(status?.reclaimFailure, "an earlier failure");
          yield* storage.requestReclaim;
          const afterRequest = yield* storage.status.pipe(
            Stream.filter((entry) => entry !== null),
            Stream.runHead,
            Effect.map((entry) => Option.getOrThrow(entry)?.reclaimFailure),
          );
          assert.isUndefined(afterRequest);
          yield* Deferred.succeed(replied, undefined);
          return yield* Effect.never;
        }).pipe(Effect.provide(reclaimLayer(restart)));
      });
      const run = yield* DatabaseMaintenance.withReclaimOnExit(config, server).pipe(
        Effect.forkChild,
      );
      yield* Effect.raceFirst(Deferred.await(replied), Fiber.join(run));
      assert.isFalse(yield* fs.exists(failure));
      assert.isFalse(yield* Deferred.isDone(restarted), "the reply must go out before the restart");
      yield* TestClock.adjust(500);
      yield* Fiber.join(run);
      assert.isTrue(yield* Deferred.isDone(restarted));
      const maintenance = yield* DatabaseMaintenance.DatabaseMaintenance;
      assert.equal((yield* maintenance.inspect(config.dbPath)).autoVacuum, 2);
    }).pipe(
      Effect.provide(
        Layer.merge(testConfig, DatabaseMaintenance.layer).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);

it.effect("surfaces dual-WAL errors cleanly when requesting reclaim on a Windows symlink", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const targetDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-storage-dual-wal-" });
    const targetDb = path.join(targetDir, "statev2.sqlite");
    yield* fs.writeFileString(targetDb, "");

    let simulateDualWal = false;
    const targetStat = yield* fs.stat(targetDb);
    const simulatedFs = FileSystem.FileSystem.of({
      ...fs,
      realPath: (target) =>
        simulateDualWal && target === config.dbPath
          ? Effect.succeed(targetDb)
          : fs.realPath(target),
      lstat: (target) =>
        simulateDualWal && target === config.dbPath
          ? Effect.succeed({ ...targetStat, type: "SymbolicLink" as const })
          : fs.lstat(target),
    });
    const pending = yield* Deferred.make<never>();

    const failure = yield* Effect.gen(function* () {
      const storage = yield* DatabaseStorage.DatabaseStorage;
      yield* fs.writeFileString(`${config.dbPath}-wal`, "link wal");
      yield* fs.writeFileString(`${targetDb}-wal`, "target wal");
      simulateDualWal = true;
      return yield* Effect.flip(storage.requestReclaim);
    }).pipe(
      Effect.provide(
        reclaimLayer(Effect.void).pipe(
          Layer.provide(Layer.succeed(DatabaseMaintenance.ReclaimOnExit, pending as never)),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, simulatedFs)),
        ),
      ),
      Effect.provideService(HostProcess.Platform, "win32"),
    );
    assert.equal(failure._tag, "DatabaseReclaimError");
    assert.include(failure.reason, "Both database paths have a WAL");
  }).pipe(Effect.scoped, Effect.provide(testConfig.pipe(Layer.provideMerge(NodeServices.layer)))),
);
