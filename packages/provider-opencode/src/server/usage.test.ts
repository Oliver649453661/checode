import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, ProviderInstanceId } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import {
  openCodeForkContinuationSessionId,
  openCodeForkMessages,
  openCodeForkSchema,
  openCodeForkSessions,
  openCodeForkSourceAssistantId,
  openCodeForkSourceSessionId,
} from "./usage.fixture.ts";
import {
  awaitOpenCodeUsageCachePersisted,
  openCodeRateModel,
  openCodeUsageReader,
  readOpenCodeUsage,
} from "./usage.ts";

const openDatabase = (filename: string) =>
  Layer.build(NodeSqliteClient.layer({ filename })).pipe(
    Effect.map(Context.get(SqlClient.SqlClient)),
  );

const createMessageDb = (
  dbPath: string,
  rows: ReadonlyArray<readonly [string, string, number, object]>,
) => {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)",
    );
    for (const [id, sessionId, createdMs, payload] of rows) {
      insert.run(id, sessionId, createdMs, createdMs, JSON.stringify(payload));
    }
  } finally {
    db.close();
  }
};

const scanReader = (reader = openCodeUsageReader) => {
  if (reader.kind !== "scan") throw new Error("Expected an OpenCode scan reader");
  return reader;
};

const scanInstances = (
  instances: ReadonlyArray<{
    readonly id: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly configured: boolean;
  }>,
  homeDirectory: string,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly stateDir?: string;
    readonly windowStartMs?: number;
    readonly maxStaleMs?: number;
    readonly fromMemory?: boolean;
    readonly reader?: typeof openCodeUsageReader;
  },
) => {
  const base = scanReader(options?.reader)
    .scan({
      instances: instances.map(({ id, environment, configured }) => ({
        instanceId: ProviderInstanceId.make(id),
        config: undefined,
        environment,
        configured,
      })),
      settings: DEFAULT_SERVER_SETTINGS,
      windowStartMs: options?.windowStartMs ?? 0,
      retentionCutoffMs: 0,
      awaitRefresh: true,
      ...(options?.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      ...(options?.maxStaleMs === undefined ? {} : { maxStaleMs: options.maxStaleMs }),
      ...(options?.fromMemory === undefined ? {} : { fromMemory: options.fromMemory }),
    })
    .pipe(
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
    );
  return options?.platform === undefined
    ? base
    : base.pipe(Effect.provideService(HostProcess.Platform, options.platform));
};

const recordsOf = (
  sources: ReadonlyArray<{
    readonly files?: ReadonlyArray<{
      readonly records: ReadonlyArray<{ readonly dedupeKey: string | null }>;
    }> | null;
  }>,
) => sources.flatMap((source) => source.files ?? []).flatMap((file) => file.records);

const recordedForkDatabase = Effect.fn(function* (
  sessions: ReadonlyArray<{
    readonly id: string;
    readonly project_id: string;
    readonly fork_session_id: string | null;
    readonly fork_boundary: string | null;
    readonly slug: string;
    readonly directory: string;
    readonly version: string;
    readonly time_created: number;
    readonly time_updated: number;
  }>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-fork-test-" });
  const db = yield* openDatabase(path.join(dir, "opencode.db"));
  for (const statement of openCodeForkSchema) yield* db.unsafe(statement);
  for (const session of sessions) {
    yield* db.unsafe(
      "INSERT INTO session_v2 (id, project_id, fork_session_id, fork_boundary, slug, directory, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        session.id,
        session.project_id,
        session.fork_session_id,
        session.fork_boundary,
        session.slug,
        session.directory,
        session.version,
        session.time_created,
        session.time_updated,
      ],
    );
  }
  for (const message of openCodeForkMessages) {
    yield* db.unsafe(
      "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [
        message.id,
        message.session_id,
        message.type,
        message.seq,
        message.time_created,
        message.time_updated,
        message.data,
      ],
    );
  }
  return { dir, db };
});

const spyWorkerBodyReads = () => {
  let count = 0;
  let paramCount = 0;
  const originalPostMessage = NodeWorkerThreads.Worker.prototype.postMessage;
  const spy = vi
    .spyOn(NodeWorkerThreads.Worker.prototype, "postMessage")
    .mockImplementation(function (this: NodeWorkerThreads.Worker, value: unknown, ...rest) {
      if (
        typeof value === "object" &&
        value !== null &&
        "sql" in value &&
        typeof value.sql === "string" &&
        value.sql.includes("data ->")
      ) {
        count += 1;
        if ("params" in value && Array.isArray(value.params)) {
          paramCount += value.params.length;
        }
      }
      return originalPostMessage.apply(this, [value, ...rest]);
    });
  return {
    spy,
    get queries() {
      return count;
    },
    get params() {
      return paramCount;
    },
  };
};

describe("readOpenCodeUsage", () => {
  it.effect("counts migrated OpenCode messages once and sees subsequent WAL writes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* db.unsafe("PRAGMA wal_autocheckpoint = 0");
      yield* db.unsafe("CREATE TABLE message (id TEXT, session_id TEXT, data TEXT)");
      const message = {
        id: "msg-1",
        sessionID: "session-1",
        role: "assistant",
        modelID: "claude-sonnet-4-5",
        time: { created: 1780000000000 },
        cost: 0.25,
        tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 } },
      };
      const insert = (id: string, sessionId: string, data: string) =>
        db.unsafe("INSERT INTO message VALUES (?, ?, ?)", [id, sessionId, data]);
      yield* insert(message.id, message.sessionID, JSON.stringify(message));
      const legacy = path.join(dir, "storage", "message", message.sessionID);
      yield* fileSystem.makeDirectory(legacy, { recursive: true });
      yield* fileSystem.writeFileString(path.join(legacy, "msg-1.json"), JSON.stringify(message));

      const workerReads = yield* Effect.acquireRelease(Effect.sync(spyWorkerBodyReads), (handle) =>
        Effect.sync(() => handle.spy.mockRestore()),
      );
      let mainThreadBodyReads = 0;
      const originalAll = NodeSqlite.StatementSync.prototype.all;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
            this: NodeSqlite.StatementSync,
            ...params
          ) {
            if (this.sourceSQL.includes("data ->")) mainThreadBodyReads++;
            return originalAll.apply(this, params);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const first = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(first.error);
      const records = first.files.flatMap((file) => file.records);
      assert.strictEqual(records.length, 1);
      assert.deepStrictEqual(records[0]?.totals, {
        uncachedInputTokens: 100,
        cachedInputTokens: 30,
        cacheCreationTokens: 10,
        outputTokens: 25,
        reasoningTokens: 5,
      });
      assert.strictEqual(records[0]?.reportedCostUsd, 0.25);
      yield* insert(
        "msg-2",
        message.sessionID,
        JSON.stringify({ ...message, id: "msg-2", time: { created: 1780000001000 } }),
      );
      const next = yield* readOpenCodeUsage(dir, 1780000001000);
      assert.isFalse(next.error);
      assert.deepStrictEqual(
        next.files.flatMap((file) => file.records).map((record) => record.dedupeKey),
        ["opencode:msg-2"],
      );
      assert.isAbove(Number((yield* fileSystem.stat(path.join(dir, "opencode.db-wal"))).size), 0);
      // A large database must not be read on the server's event loop.
      assert.isAbove(workerReads.queries, 0);
      assert.strictEqual(mainThreadBodyReads, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "trusts zero cost from OpenCode gateway models that are free without a -free suffix",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "usage-reader-free-test-",
        });
        const models = [
          ["msg-pickle", "opencode", "big-pickle"],
          ["msg-beam", "opencode-go", "beam-contributor"],
          ["msg-paid", "opencode-go", "deepseek-v4.1-flash"],
        ] as const;
        createMessageDb(
          path.join(dir, "opencode.db"),
          models.map(([id, providerID, modelID]) => [
            id,
            "session-1",
            1780000000000,
            {
              id,
              sessionID: "session-1",
              role: "assistant",
              providerID,
              modelID,
              time: { created: 1780000000000 },
              cost: 0,
              tokens: { input: 5007, output: 12, reasoning: 15, cache: { read: 4096, write: 0 } },
            },
          ]),
        );
        const result = yield* readOpenCodeUsage(dir, 0);
        assert.isFalse(result.error);
        const costs = Object.fromEntries(
          result.files
            .flatMap((file) => file.records)
            .map((record) => [record.model, record.reportedCostUsd]),
        );
        assert.deepStrictEqual(costs, {
          "big-pickle": 0,
          "beam-contributor": 0,
          "deepseek-v4.1-flash": null,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts an OpenCode reply once across the sessions forked from it", () =>
    Effect.gen(function* () {
      const { dir, db } = yield* recordedForkDatabase(openCodeForkSessions);
      // A reply sent after the second fork is a new provider request.
      yield* db.unsafe(
        "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          "msg_continuationassistant00001",
          openCodeForkContinuationSessionId,
          "assistant",
          8,
          1792620090000,
          1792620090500,
          JSON.stringify({
            time: { created: 1792620090000, completed: 1792620090500 },
            agent: "build",
            model: { id: "claude-sonnet-4-5", providerID: "anthropic" },
            content: [{ type: "text", text: "continued" }],
            finish: "stop",
            cost: 0.02,
            tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 1500, write: 0 } },
          }),
        ],
      );

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => [record.dedupeKey, record.sessionId]),
        [
          [`opencode:${openCodeForkSourceAssistantId}`, openCodeForkSourceSessionId],
          ["opencode:msg_continuationassistant00001", openCodeForkContinuationSessionId],
        ],
      );
      assert.deepStrictEqual(records[0]?.totals, {
        uncachedInputTokens: 1000,
        cachedInputTokens: 300,
        cacheCreationTokens: 0,
        outputTokens: 200,
        reasoningTokens: 0,
      });
      assert.strictEqual(records[0]?.reportedCostUsd, 0.01);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("counts OpenCode 2 compaction requests alongside assistant replies", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
      );
      const created = 1780000000000;
      const model = { id: "big-pickle", providerID: "opencode" };
      const insert = (seq: number, id: string, type: string, data: object) =>
        db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
          id,
          "session-1",
          type,
          seq,
          created + seq,
          JSON.stringify({ time: { created: created + seq }, ...data }),
        ]);
      yield* insert(1, "user-1", "user", { text: "hello" });
      yield* insert(2, "assistant-1", "assistant", {
        agent: "build",
        model,
        content: [],
        cost: 0.02,
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      yield* insert(3, "compaction-1", "compaction", {
        status: "completed",
        reason: "auto",
        model,
        summary: "Summary",
        recent: "",
        cost: 0.5,
        tokens: { input: 40_000, output: 1_500, reasoning: 0, cache: { read: 0, write: 0 } },
      });
      yield* insert(4, "compaction-2", "compaction", {
        status: "running",
        reason: "manual",
        summary: "",
        recent: "",
      });

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => [record.dedupeKey, record.model, record.reportedCostUsd]),
        [
          ["opencode:assistant-1", "big-pickle", 0.02],
          ["opencode:compaction-1", "big-pickle", 0.5],
        ],
      );
      assert.deepStrictEqual(records[1]?.totals, {
        uncachedInputTokens: 40_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1_500,
        reasoningTokens: 0,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("gives NVIDIA-provider models a rate model LiteLLM prices", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT)",
      );
      const created = 1780000000000;
      const models = [
        "z-ai/glm-5.3-flash",
        "minimaxai/minimax-m3.1-flash",
        "moonshotai/kimi-k3.1-pro",
      ];
      for (const [seq, id] of models.entries()) {
        yield* db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
          `assistant-${seq}`,
          "session-1",
          "assistant",
          seq,
          created + seq,
          JSON.stringify({
            time: { created: created + seq },
            agent: "build",
            model: { id, providerID: "nvidia", variant: "default" },
            content: [],
            finish: "stop",
            cost: 0,
            tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        ]);
      }

      const result = yield* readOpenCodeUsage(dir, 0);
      // LiteLLM's nvidia_nim entries carry no prices and bare names are ambiguous across resellers.
      assert.deepStrictEqual(
        result.files.flatMap((file) => file.records).map((record) => record.rateModel),
        ["zai/glm-5.3-flash", "minimax/minimax-m3.1-flash", "moonshot/kimi-k3.1-pro"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rereads only new OpenCode 2 messages after a WAL checkpoint", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-test-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe("PRAGMA journal_mode = WAL");
      yield* db.unsafe("PRAGMA wal_autocheckpoint = 0");
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)",
      );
      const created = 1780000000000;
      const insert = (seq: number) =>
        db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)", [
          `assistant-${seq}`,
          "session-1",
          "assistant",
          seq,
          created + seq,
          created + seq,
          JSON.stringify({
            time: { created: created + seq },
            model: { id: "big-pickle", providerID: "opencode" },
            content: [],
            cost: 0.01,
            tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          }),
        ]);
      for (let seq = 1; seq <= 5; seq++) yield* insert(seq);
      assert.strictEqual((yield* readOpenCodeUsage(dir, 0)).files[0]?.records.length, 5);

      yield* insert(6);
      yield* db.unsafe("PRAGMA wal_checkpoint(TRUNCATE)");
      const workerReads = yield* Effect.acquireRelease(Effect.sync(spyWorkerBodyReads), (handle) =>
        Effect.sync(() => handle.spy.mockRestore()),
      );
      assert.strictEqual((yield* readOpenCodeUsage(dir, 0)).files[0]?.records.length, 6);
      assert.strictEqual(workerReads.params, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("openCodeUsageReader", () => {
  it.effect("scans canonical instance roots once, including XDG and home defaults", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-instances-test-" });
      const home = yield* fileSystem.realPath(temp);
      const defaultRoot = path.join(home, ".local", "share", "opencode");
      const instanceRoot = path.join(home, "instance");
      const dataHome = path.join(home, "xdg");
      const xdgRoot = path.join(dataHome, "opencode");
      const alias = path.join(home, "default-alias");
      for (const root of [defaultRoot, instanceRoot, xdgRoot]) {
        yield* fileSystem.makeDirectory(root, { recursive: true });
      }
      yield* fileSystem.symlink(defaultRoot, alias);
      const sources = yield* scanInstances(
        [
          { id: "opencode", environment: {}, configured: false },
          {
            id: "opencode-list",
            environment: { OPENCODE_DATA_DIR: ` ${instanceRoot}, ${alias}, ${defaultRoot}, , ` },
            configured: true,
          },
          {
            id: "opencode-xdg",
            environment: { Xdg_Data_Home: dataHome },
            configured: true,
          },
        ],
        home,
        { platform: "win32" },
      );
      assert.deepStrictEqual(
        sources.map((source) => source.dir).sort(),
        [defaultRoot, instanceRoot, xdgRoot].sort(),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("scans isolated instance HOME and Windows USERPROFILE directories", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const temp = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-homes-test-" });
      const root = yield* fileSystem.realPath(temp);
      const hostHome = path.join(root, "host");
      const posixHome = path.join(root, "account-posix");
      const winHome = path.join(root, "account-win");
      const posixData = path.join(posixHome, ".local", "share", "opencode");
      const winData = path.join(winHome, ".local", "share", "opencode");
      for (const dir of [posixData, winData]) {
        yield* fileSystem.makeDirectory(dir, { recursive: true });
      }
      const posixSources = yield* scanInstances(
        [{ id: "opencode-posix", environment: { HOME: posixHome }, configured: true }],
        hostHome,
        { platform: "linux" },
      );
      assert.deepStrictEqual(
        posixSources.map((source) => source.dir),
        [posixData],
      );

      const winSources = yield* scanInstances(
        [
          {
            id: "opencode-win",
            environment: { HOME: hostHome, UserProfile: winHome },
            configured: true,
          },
        ],
        hostHome,
        { platform: "win32" },
      );
      assert.deepStrictEqual(
        winSources.map((source) => source.dir),
        [winData],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("persists OpenCode snapshots to stateDir and skips reopening unchanged databases", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-cache-root-" });
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "opencode-cache-state-",
      });
      createMessageDb(path.join(dir, "opencode.db"), [
        [
          "msg-cache-1",
          "ses-cache-1",
          1780000000000,
          {
            id: "msg-cache-1",
            sessionID: "ses-cache-1",
            role: "assistant",
            modelID: "claude-sonnet-4-5",
            providerID: "anthropic",
            cost: 0.12,
            time: { created: 1780000000000 },
            tokens: { input: 200, output: 40, reasoning: 0, cache: { read: 10, write: 0 } },
          },
        ],
      ]);
      const instances = [
        { id: "opencode", environment: { OPENCODE_DATA_DIR: dir }, configured: true },
      ];
      const first = yield* scanInstances(instances, dir, { stateDir });
      assert.strictEqual(first[0]?.files?.[0]?.records.length, 1);

      // Untouched DB short-circuits via snapshot cache without executing SQL queries.
      let sqlStatements = 0;
      const originalPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(NodeSqlite.DatabaseSync.prototype, "prepare").mockImplementation(function (
            this: NodeSqlite.DatabaseSync,
            sql: string,
          ) {
            sqlStatements += 1;
            return originalPrepare.call(this, sql);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const second = yield* scanInstances(instances, dir, { stateDir, maxStaleMs: 60_000 });
      assert.strictEqual(second[0]?.files?.[0]?.records.length, 1);
      assert.strictEqual(sqlStatements, 0);

      const provisional = yield* scanInstances(instances, dir, { stateDir, fromMemory: true });
      assert.strictEqual(provisional[0]?.refreshing, true);
      assert.strictEqual(provisional[0]?.files?.[0]?.records.length, 1);

      // Disk cache file is written into stateDir so a cold restart can reuse it.
      yield* awaitOpenCodeUsageCachePersisted(stateDir);
      const cachePath = path.join(stateDir, "usage-opencode-cache-v1.json");
      const persisted = yield* fileSystem.readFileString(cachePath);
      assert.include(persisted, "msg-cache-1");

      // Cold module loads the streamed snapshot cache; 0-in-window fromMemory must not fall through to SQL.
      vi.resetModules();
      const fresh = yield* Effect.promise(() => import("./usage.ts"));
      const workerReads = yield* Effect.acquireRelease(Effect.sync(spyWorkerBodyReads), (handle) =>
        Effect.sync(() => handle.spy.mockRestore()),
      );
      assert.strictEqual(
        recordsOf(
          yield* scanInstances(instances, dir, {
            stateDir,
            fromMemory: true,
            reader: fresh.openCodeUsageReader,
          }),
        ).length,
        1,
      );
      const emptyWindow = yield* scanInstances(instances, dir, {
        stateDir,
        windowStartMs: 1780000010000,
        fromMemory: true,
        reader: fresh.openCodeUsageReader,
      });
      assert.strictEqual(emptyWindow[0]?.refreshing, true);
      assert.strictEqual(recordsOf(emptyWindow).length, 0);
      assert.strictEqual(workerReads.queries, 0);

      // Deleting the DB prunes dbSnapshotCache and rowCache entries and persists the removal.
      const dbPath = path.join(dir, "opencode.db");
      yield* fileSystem.remove(dbPath);
      const afterDelete = yield* readOpenCodeUsage(dir, 0, 0, { stateDir });
      assert.isFalse(afterDelete.error);
      assert.strictEqual(afterDelete.files.length, 0);
      yield* awaitOpenCodeUsageCachePersisted(stateDir);
      const afterPersisted = JSON.parse(yield* fileSystem.readFileString(cachePath)) as {
        readonly databases: Record<string, unknown>;
      };
      assert.isFalse(Object.hasOwn(afterPersisted.databases, dbPath));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reparses free gateway models that an older cache saved as unpriced", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-v1-root-" });
      const stateDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-v1-state-" });
      createMessageDb(path.join(dir, "opencode.db"), [
        [
          "msg-pickle",
          "ses-pickle",
          1780000000000,
          {
            id: "msg-pickle",
            sessionID: "ses-pickle",
            role: "assistant",
            modelID: "big-pickle",
            providerID: "opencode",
            cost: 0,
            time: { created: 1780000000000 },
            tokens: { input: 5007, output: 12, reasoning: 15, cache: { read: 4096, write: 0 } },
          },
        ],
      ]);
      const scanWithFreshModule = Effect.fn(function* (maxStaleMs?: number) {
        vi.resetModules();
        const usage = yield* Effect.promise(() => import("./usage.ts"));
        if (usage.openCodeUsageReader.kind !== "scan") throw new Error("Expected a scan reader");
        const sources = yield* usage.openCodeUsageReader
          .scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("opencode"),
                config: undefined,
                environment: { OPENCODE_DATA_DIR: dir },
                configured: true,
              },
            ],
            settings: DEFAULT_SERVER_SETTINGS,
            windowStartMs: 0,
            retentionCutoffMs: 0,
            awaitRefresh: true,
            stateDir,
            ...(maxStaleMs === undefined ? {} : { maxStaleMs }),
          })
          .pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provideService(HostProcess.HomeDirectory, dir),
          );
        yield* usage.awaitOpenCodeUsageCachePersisted(stateDir);
        return sources[0]?.files?.[0]?.records ?? [];
      });

      yield* scanWithFreshModule();
      // Rewrite the saved snapshot the way a server before the fix stored it: version 2, no cost.
      const [cacheName] = yield* fileSystem.readDirectory(stateDir);
      const cachePath = path.join(stateDir, cacheName!);
      const cache = JSON.parse(yield* fileSystem.readFileString(cachePath)) as {
        version: number;
        databases: Record<string, { r: unknown[][] }>;
      };
      cache.version = 2;
      for (const snapshot of Object.values(cache.databases)) {
        for (const row of snapshot.r) row[9] = null;
      }
      yield* fileSystem.remove(cachePath);
      yield* fileSystem.writeFileString(
        path.join(stateDir, "usage-opencode-cache-v1.json"),
        JSON.stringify(cache),
      );

      const records = yield* scanWithFreshModule(60_000);
      assert.deepStrictEqual(
        records.map((record) => [record.model, record.reportedCostUsd]),
        [["big-pickle", 0]],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not answer from a cached root after a scan of it fails", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-failed-root-" });
      const dbPath = path.join(dir, "opencode.db");
      createMessageDb(dbPath, [
        ["msg-1", "ses-1", 1780000000000, { modelID: "m", tokens: { input: 30, output: 10 } }],
      ]);
      const instances = [
        { id: "opencode", environment: { OPENCODE_DATA_DIR: dir }, configured: true },
      ];
      assert.strictEqual((yield* scanInstances(instances, dir))[0]?.status, "ok");

      yield* fileSystem.writeFileString(dbPath, "not a database".repeat(1000));
      assert.strictEqual((yield* scanInstances(instances, dir))[0]?.status, "partial");
      assert.strictEqual(
        (yield* scanInstances(instances, dir, { maxStaleMs: 60_000 }))[0]?.status,
        "partial",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "excludes nested subdirectory databases from fromMemory reads and drops deleted databases on narrower windows",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "opencode-nested-root-",
        });
        const nestedDir = path.join(parentDir, "private");
        yield* fileSystem.makeDirectory(nestedDir, { recursive: true });
        const createDb = (dbPath: string, messageId: string, createdMs: number) =>
          createMessageDb(dbPath, [
            [
              messageId,
              `ses-${messageId}`,
              createdMs,
              {
                id: messageId,
                sessionID: `ses-${messageId}`,
                role: "assistant",
                modelID: "claude-sonnet-4-5",
                providerID: "anthropic",
                time: { created: createdMs },
                tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
              },
            ],
          ]);

        const primaryDb = path.join(parentDir, "opencode.db");
        const secondaryDb = path.join(parentDir, "opencode-extra.db");
        const nestedDb = path.join(nestedDir, "opencode.db");
        createDb(nestedDb, "msg-nested-private", 1780000200000);

        const runScan = (dir: string, options?: { windowStartMs?: number; fromMemory?: boolean }) =>
          scanInstances(
            [{ id: "opencode", environment: { OPENCODE_DATA_DIR: dir }, configured: true }],
            parentDir,
            options,
          );

        // Populate dbSnapshotCache with the nested database while parentDir has no DBs yet.
        assert.deepStrictEqual(
          recordsOf(yield* runScan(nestedDir)).map((r) => r.dedupeKey),
          ["opencode:msg-nested-private"],
        );

        // A fromMemory read for parentDir must NOT pick up the nested subdirectory's cached DB.
        assert.deepStrictEqual(
          recordsOf(yield* runScan(parentDir, { fromMemory: true })).map((r) => r.dedupeKey),
          [],
        );

        // Now add direct DBs under parentDir and run a full scan to populate rootScanCache.
        createDb(primaryDb, "msg-primary", 1780000000000);
        createDb(secondaryDb, "msg-secondary", 1780000100000);
        assert.deepStrictEqual(
          recordsOf(yield* runScan(parentDir, { windowStartMs: 0 })).map((r) => r.dedupeKey),
          ["opencode:msg-primary", "opencode:msg-secondary"],
        );

        // Delete opencode-extra.db, then scan with a NARROWER window: rootScanCache must drop
        // the deleted DB instead of keeping previousRoot.files under keepWider.
        yield* fileSystem.remove(secondaryDb);
        assert.deepStrictEqual(
          recordsOf(yield* runScan(parentDir, { windowStartMs: 1779999999000 })).map(
            (r) => r.dedupeKey,
          ),
          ["opencode:msg-primary"],
        );
        // Subsequent fromMemory read must also see only opencode.db.
        assert.deepStrictEqual(
          recordsOf(
            yield* runScan(parentDir, { windowStartMs: 1779999999000, fromMemory: true }),
          ).map((r) => r.dedupeKey),
          ["opencode:msg-primary"],
        );

        // Deleting the last DB and scanning leaves an authoritative empty root; fromMemory must
        // stay empty and never resurrect deleted usage from stale dbSnapshotCache entries.
        yield* fileSystem.remove(primaryDb);
        assert.deepStrictEqual(
          recordsOf(yield* runScan(parentDir, { windowStartMs: 0 })).map((r) => r.dedupeKey),
          [],
        );
        const fromMemoryAfterAllDeleted = yield* runScan(parentDir, {
          windowStartMs: 0,
          fromMemory: true,
        });
        assert.strictEqual(fromMemoryAfterAllDeleted[0]?.refreshing, true);
        assert.deepStrictEqual(
          recordsOf(fromMemoryAfterAllDeleted).map((r) => r.dedupeKey),
          [],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("appends OpenCode thinking variant to model while pricing at the base rateModel", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "usage-reader-variant-" });
      const db = yield* openDatabase(path.join(dir, "opencode.db"));
      yield* db.unsafe(
        "CREATE TABLE session_message (id TEXT, session_id TEXT, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
      );
      yield* db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
        "msg-variant-nested",
        "session-1",
        "assistant",
        1780000000000,
        1780000000000,
        JSON.stringify({
          model: { id: "gemini-4-neon", providerID: "google-ai-plan", variant: "xhigh" },
          tokens: { input: 100, output: 20, reasoning: 10, cache: { read: 0, write: 0 } },
          cost: 0,
        }),
      ]);
      yield* db.unsafe("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?)", [
        "msg-variant-gateway",
        "session-1",
        "assistant",
        1780000001000,
        1780000001000,
        JSON.stringify({
          modelID: "gemini-4-argon",
          providerID: "opencode-go",
          variant: "high",
          tokens: { input: 50, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0,
        }),
      ]);

      const result = yield* readOpenCodeUsage(dir, 0);
      assert.isFalse(result.error);
      const records = result.files.flatMap((file) => file.records);
      assert.deepStrictEqual(
        records.map((record) => [record.model, record.rateModel]),
        [
          ["gemini-4-neon-xhigh", "gemini-4-neon"],
          ["gemini-4-argon-high", "opencode_go/gemini-4-argon"],
        ],
      );
      assert.strictEqual(openCodeRateModel("gemini-4-neon-xhigh"), "gemini-4-neon");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
