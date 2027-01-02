import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as Ref from "effect/Ref";
import * as Logger from "effect/Logger";
import * as Console from "effect/Console";
import * as NodeUtil from "node:util";
import type { DatabaseMigrationProgress as Progress } from "@cheche/contracts";
import {
  databaseMigrationProgress,
  DATABASE_MIGRATION_PROGRESS_MESSAGE,
} from "@cheche/shared/databaseMigrationLog";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";

import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";

const v2Migrations = migrationManifest.filter(([id]) => id >= 55);
const newerMigrationId = BUILD_MIGRATION_HEAD + 1;
const betaTail = [
  [112, "CleanupAndIndexes"],
  [113, "TaskFolderAndReceiptIndexes"],
  [114, "GuestShareImages"],
] as const;

const seedDesktopBeta = Effect.fnUntraced(function* (head: number) {
  yield* runMigrations({ toMigrationInclusive: 111 });
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE orchestration_v2_events`;
  yield* sql`INSERT INTO orchestration_v2_command_receipts
    (command_id,thread_id,command_type,accepted_at,result_sequence,status)
    VALUES ('kept','thread','test','2026-01-01',1,'accepted')`;
  for (const [id, name] of betaTail) {
    if (id <= head)
      yield* sql`INSERT INTO effect_sql_migrations (migration_id,name) VALUES (${id},${name})`;
  }
});

const history = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const v2TableCount = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'orchestration_v2_%'
  `;
  return rows.length;
});

describe("runMigrations", () => {
  it.effect.each([112, 113, 114])("replays the released desktop Beta tail through %i", (head) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedDesktopBeta(head);
      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 112),
      );
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.deepStrictEqual(
        yield* sql`SELECT driver, provider_instance_id FROM orchestration_v2_events`,
        [],
      );
      assert.deepStrictEqual(yield* sql`SELECT command_id FROM orchestration_v2_command_receipts`, [
        { command_id: "kept" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT project_id FROM layout_command_approvals`, []);
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name IN ('workflow_runs_skipped','workflow_runs_listed') ORDER BY name`,
        [{ name: "workflow_runs_listed" }, { name: "workflow_runs_skipped" }],
      );
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "rolls back the Beta reconciliation with its ledger and resumes at a requested boundary",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedDesktopBeta(114);
        const before = yield* history;
        yield* sql`CREATE INDEX layout_command_approvals ON workflow_runs(started_at)`;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
        assert.deepStrictEqual(yield* history, before);
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE name = 'orchestration_v2_events'`,
          [],
        );
        yield* sql`DROP INDEX layout_command_approvals`;
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 111 }), []);
        assert.deepStrictEqual(yield* history, before);
        assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 112 }), [
          [112, "LayoutCommandApprovals"],
        ]);
        assert.deepStrictEqual(
          yield* history,
          migrationManifest.filter(([id]) => id <= 112),
        );
        assert.deepStrictEqual(
          yield* runMigrations(),
          migrationManifest.filter(([id]) => id > 112),
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each(["gap", "mixed", "later", "earlier"] as const)(
    "rejects a %s in a desktop Beta history before writing",
    (fault) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedDesktopBeta(114);
        if (fault === "gap") yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 113`;
        if (fault === "mixed")
          yield* sql`UPDATE effect_sql_migrations SET name = 'WorkflowSkippedRuns' WHERE migration_id = 113`;
        if (fault === "later")
          yield* sql`INSERT INTO effect_sql_migrations (migration_id,name) VALUES (115,'OtherBetaMigration')`;
        if (fault === "earlier")
          yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 109`;
        const before = yield* history;
        assert.isTrue(Exit.isFailure(yield* Effect.exit(runMigrations())));
        assert.deepStrictEqual(yield* history, before);
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM sqlite_master WHERE name = 'orchestration_v2_events'`,
          [],
        );
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses to start when another migration took a V2 id", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'FutureMainMigration')
      `;
      const before = yield* history;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      const exit = yield* Effect.exit(runMigrations());

      assert.isTrue(Exit.isFailure(exit));
      assert.include(String(exit), "55_OrchestrationV2 (recorded: FutureMainMigration)");
      assert.deepStrictEqual(yield* history, before);
      assert.strictEqual(yield* v2TableCount, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("upgrades a database at exactly 54, then rechecks it without a write lock", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 54 });
      const current = yield* Ref.make<Progress | null>(null);
      const steps: Array<Progress | null> = [];
      const loggedSteps: Array<Progress | null> = [];
      let output = "";
      const pretty = Logger.consolePretty({ mode: "tty", colors: false });
      const logger = Logger.make((options) => {
        pretty.log(options);
        if (String(options.message).startsWith(DATABASE_MIGRATION_PROGRESS_MESSAGE)) {
          steps.push(Ref.getUnsafe(current));
          loggedSteps.push(databaseMigrationProgress(output.slice(-4_000)));
        }
      });
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args) => {
              output += `${NodeUtil.format(...args)}\n`;
            },
          }),
        ),
        v2Migrations,
      );
      assert.deepStrictEqual(
        steps,
        v2Migrations.map((_, index) => ({ current: index + 1, total: v2Migrations.length })),
      );
      assert.deepStrictEqual(loggedSteps, steps);
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
        [],
      );
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(yield* history, migrationManifest);
      assert.isAbove(yield* v2TableCount, 0);

      // query_only rejects BEGIN IMMEDIATE, which CLI startup would otherwise take on the live database.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* history, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("keeps the migrations that finished before a later one failed", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 81 });
      yield* sql`CREATE TABLE orchestration_v2_projection_turn_item_counts (thread_id TEXT)`;

      const current = yield* Ref.make<Progress | null>(null);
      const exit = yield* Effect.exit(
        runMigrations().pipe(
          Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
        ),
      );

      assert.isTrue(Exit.isFailure(exit));
      assert.isNull(yield* Ref.get(current));
      assert.deepStrictEqual(
        yield* history,
        migrationManifest.filter(([id]) => id <= 84),
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rejects unknown migrations but permits a lower partial target", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 55 }), []);
      yield* sql`
        INSERT INTO effect_sql_migrations (migration_id, name)
        VALUES (${newerMigrationId}, 'NewerV2Migration')
      `;

      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag, "MigrationError");
      assert.include(failure.message, `${newerMigrationId}_NewerV2Migration`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("seeks the provider thread that owns a native id, past malformed payloads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 141 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver, provider_instance_id)
        VALUES
          ('owned', 'thread-a', 'codex', 'idle', '2026-01-01', '{"nativeThreadRef":{"nativeId":"n1"}}', 'codex', 'codex'),
          ('broken', 'thread-b', 'codex', 'idle', '2026-01-01', 'not json', 'codex', 'codex')
      `;
      yield* runMigrations({ toMigrationInclusive: 146 });
      const rows = yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT 1 FROM orchestration_v2_projection_provider_threads
        WHERE driver = 'codex'
          AND provider_instance_id = 'codex'
          AND thread_id IS NOT 'thread-c'
          AND (
            CASE
              WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId')
            END
          ) = 'n1'
        LIMIT 1
      `;
      const details = rows.map((row) => row.detail).join("\n");
      assert.include(details, "orchestration_v2_projection_provider_threads_native_id_idx");
      assert.include(details, "<expr>=?");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("strips image bytes stored before #49136 from tool rows with a viewedImagePath", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 131 });
      const data = "iVBORw0KGgo".padEnd(4096, "A");
      const payload = {
        id: "item-read",
        threadId: "thread-1",
        type: "dynamic_tool",
        status: "completed",
        toolName: "Read",
        viewedImagePath: "/repo/shot.png",
        input: { file_path: "/repo/shot.png" },
        output: {
          content: [{ type: "image", source: { type: "base64", data, media_type: "image/png" } }],
          structuredContent: { type: "image", file: { type: "image/png", sizeBytes: 3072 } },
        },
      };
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
        )
        VALUES (
          'item-read', 'thread-1', 1, 'dynamic_tool', 'completed',
          '2026-12-01T00:00:00.000Z', ${JSON.stringify(payload)}
        )
      `;
      yield* sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json,
          application_event_version
        )
        VALUES (
          'event-read', 'thread', 'thread-1', 0, 'turn-item.updated', '2026-12-01T00:00:00.000Z',
          NULL, NULL, NULL, 'provider', ${JSON.stringify(payload)}, '{}', 2
        )
      `;

      yield* runMigrations();

      const [row] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = 'item-read'
      `;
      const source = JSON.parse(row!.payload_json).output.content[0].source;
      assert.isUndefined(source.data);
      assert.strictEqual(source.sizeBytes, 3072);
      const [event] = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events WHERE event_id = 'event-read'
      `;
      assert.deepStrictEqual(JSON.parse(event!.payload_json), JSON.parse(row!.payload_json));
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("indexes live run forks and remote app-owned subagents past malformed JSON", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 146 });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
          interaction_mode, created_at, updated_at, payload_json
        ) VALUES
          ('thread:live-fork', 'project:1', 'fork', 'codex', 'codex', 'full-access', 'default',
            '2026-01-01', '2026-01-01', '{"forkedFrom":{"type":"run","threadId":"thread:src"}}'),
          ('thread:broken', 'project:1', 'broken', 'codex', 'codex', 'full-access', 'default',
            '2026-01-01', '2026-01-01', '{')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents (
          subagent_id, thread_id, parent_node_id, provider, origin, driver, provider_instance_id,
          status, updated_at, payload_json
        ) VALUES
          ('sub:remote', 'thread:live-fork', 'node:1', 'codex', 'app_owned', 'codex', 'codex',
            'running', '2026-01-01', '{"remoteChild":{"environmentId":"env:1"}}'),
          ('sub:broken', 'thread:live-fork', 'node:1', 'codex', 'app_owned', 'codex', 'codex',
            'running', '2026-01-01', '{')
      `;
      yield* runMigrations({ toMigrationInclusive: 147 });
      const forkPlan = (yield* sql<{ readonly detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.forkedFrom.threadId') END
        FROM orchestration_v2_projection_threads
        WHERE deleted_at IS NULL
          AND (CASE WHEN json_valid(payload_json)
            THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
      `)
        .map((row) => row.detail)
        .join("\n");
      assert.include(forkPlan, "USING INDEX orchestration_v2_projection_threads_run_fork_idx");
      const remote = yield* sql`
        SELECT subagent.thread_id FROM orchestration_v2_projection_subagents AS subagent
          INDEXED BY orchestration_v2_projection_subagents_remote_idx
        WHERE subagent.origin = 'app_owned'
          AND subagent.child_thread_id IS NULL
          AND (CASE WHEN json_valid(subagent.payload_json)
            THEN json_type(subagent.payload_json, '$.remoteChild') = 'object'
            ELSE 0 END)
      `;
      assert.deepEqual(remote, [{ thread_id: "thread:live-fork" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "indexes pending and settled outbox rows, compactions, pending merge-backs, and project active threads",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 147 });
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
            interaction_mode, created_at, updated_at, payload_json
          ) VALUES
            ('thread:ok', 'project:1', 'ok', 'codex', 'codex', 'full-access', 'default',
              '2026-01-01', '2026-01-02', '{"lineage":{}}'),
            ('thread:side', 'project:1', 'side', 'codex', 'codex', 'full-access', 'default',
              '2026-01-01', '2026-01-03', '{"lineage":{"sideChat":true}}'),
            ('thread:bad-json', 'project:1', 'bad', 'codex', 'codex', 'full-access', 'default',
              '2026-01-01', '2026-01-01', '{')
        `;
        yield* runMigrations({ toMigrationInclusive: 148 });
        yield* sql`
          SELECT candidate.effect_id
          FROM orchestration_v2_effect_outbox AS candidate
            INDEXED BY orchestration_v2_effect_outbox_pending_type_idx
          WHERE candidate.status = 'pending'
            AND candidate.effect_type IN ('provider-turn.start')
            AND candidate.available_at <= '2026-01-01'
          ORDER BY candidate.available_at ASC, candidate.created_at ASC, candidate.effect_id ASC
          LIMIT 1
        `;
        yield* sql`
          SELECT rowid FROM orchestration_v2_effect_outbox
            INDEXED BY orchestration_v2_effect_outbox_settled_completed_idx
          WHERE status IN ('succeeded', 'cancelled')
            AND completed_at < '2026-01-01'
          LIMIT 500
        `;
        yield* sql`
          SELECT 1 FROM orchestration_v2_projection_turn_items AS compaction
            INDEXED BY orchestration_v2_projection_turn_items_compaction_idx
          WHERE compaction.thread_id = 'thread:ok'
            AND compaction.type = 'compaction'
            AND compaction.status = 'completed'
            AND compaction.provider_thread_id IS NULL
            AND compaction.ordinal > 1
        `;

        const mergePlan = yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          SELECT transfer.source_thread_id
          FROM orchestration_v2_projection_context_transfers AS transfer
          JOIN orchestration_v2_projection_threads AS target
            ON target.thread_id = transfer.target_thread_id
          WHERE transfer.type = 'merge_back'
            AND transfer.status = 'pending'
            AND target.deleted_at IS NULL
        `;
        assert.include(
          mergePlan.map((row) => row.detail).join("\n"),
          "orchestration_v2_projection_context_transfers_pending_merge_idx",
        );

        const active = yield* sql`
          SELECT t.thread_id
          FROM orchestration_v2_projection_threads AS t
            INDEXED BY orchestration_v2_projection_threads_project_active_shell_idx
          WHERE t.deleted_at IS NULL
            AND t.archived_at IS NULL
            AND CASE WHEN json_valid(t.payload_json)
              THEN json_extract(t.payload_json, '$.lineage.sideChat') END IS NOT 1
            AND t.project_id = 'project:1'
          ORDER BY t.updated_at DESC
          LIMIT 20
        `;
        assert.deepEqual(active, [{ thread_id: "thread:ok" }, { thread_id: "thread:bad-json" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});

// The npm launcher reads the highest migration id from these file names.
it.effect("registers every migration file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = path.join(import.meta.dirname, "Migrations");
    const files = (yield* fs.readDirectory(dir)).flatMap((name) => {
      const match = /^(\d+)_(\w+)\.ts$/.exec(name);
      return match ? [[Number(match[1]), match[2]] as const] : [];
    });
    assert.deepStrictEqual(
      files.toSorted(([a], [b]) => a - b),
      migrationManifest,
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
