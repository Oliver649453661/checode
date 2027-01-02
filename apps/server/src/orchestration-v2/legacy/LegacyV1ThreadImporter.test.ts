import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  ComposerContextId,
  EventId,
  type OrchestrationMessageContext,
  ThreadId,
} from "@cheche/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import { layerReaderDatabase } from "../../persistence/testkit/SqliteRouting.ts";
import { listLinkedPullRequestThreads } from "../../pullRequest/linkedThreads.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProjectionReplay from "../testkit/ProjectionReplay.ts";
import * as LegacyV1ThreadImporter from "./LegacyV1ThreadImporter.ts";

const db = layerReaderDatabase;
const stores = Layer.mergeAll(
  db,
  EventStore.layer.pipe(Layer.provideMerge(db)),
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provideMerge(db)),
);
const sink = EventSink.layer.pipe(Layer.provide(stores));
const layerTest = Layer.mergeAll(
  stores,
  sink,
  LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(stores, sink))),
  ProjectionReplay.layer.pipe(Layer.provide(stores)),
);
const MODEL = '{"instanceId":"codex","model":"gpt-5.4"}';
const prJson = (projectId: string, num: number) =>
  `{"projectId":"${projectId}","repository":"Oliver649453661/checode","number":${num},"url":"https://github.com/Oliver649453661/checode/pull/${num}"}`;

const seedProject = (id: string, defaultModel: string | null = null) =>
  Effect.service(SqlClient.SqlClient).pipe(
    Effect.flatMap(
      (sql) =>
        sql`INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at) VALUES (${id}, 'Legacy project', ${`/tmp/${id}`}, ${defaultModel}, '[]', '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z')`,
    ),
  );

const seedMsg = (
  id: string,
  tid: string,
  role: "user" | "assistant",
  text: string,
  createdAt: string,
  updatedAt = createdAt,
  streaming = 0,
) =>
  Effect.service(SqlClient.SqlClient).pipe(
    Effect.flatMap(
      (sql) =>
        sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, created_at, updated_at) VALUES (${id}, ${tid}, NULL, ${role}, ${text}, '[]', ${streaming}, ${createdAt}, ${updatedAt})`,
    ),
  );

const threadEventIds = (tid: ThreadId) =>
  Effect.service(SqlClient.SqlClient).pipe(
    Effect.flatMap(
      (sql) =>
        sql<{
          readonly event_id: string;
        }>`SELECT event_id FROM orchestration_events WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${tid} ORDER BY sequence`,
    ),
  );

it.effect(
  "keeps hydrating later transcripts after a defect and leaves the failed thread pending",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* seedProject("project:bg");
      for (const tid of [ThreadId.make("thread:first"), ThreadId.make("thread:later")]) {
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at) VALUES (${tid}, 'project:bg', 'Legacy', ${MODEL}, 'full-access', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`;
        yield* seedMsg(`${tid}:old`, tid, "user", "Old question", "2026-01-01T01:00:00.000Z");
        yield* seedMsg(`${tid}:latest`, tid, "user", "Latest question", "2026-01-02T01:00:00.000Z");
      }
      yield* importer.reconcileShells;
      yield* importer.importPendingTranscripts.pipe(
        Effect.provideService(Statement.CurrentTransformer, (stmt) => {
          const [query, params] = stmt.compile();
          return query.includes("FROM projection_thread_messages") &&
            params.includes("thread:first")
            ? Effect.die(new Error("transcript read failed"))
            : Effect.succeed(stmt);
        }),
      );
      assert.deepStrictEqual(
        (yield* projections.getThreadProjection(ThreadId.make("thread:later"))).messages.map(
          (m) => m.text,
        ),
        ["Old question", "Latest question"],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT thread_id, transcript_imported_at, last_error FROM orchestration_v2_legacy_imports WHERE transcript_imported_at IS NULL OR last_error IS NOT NULL`,
        [
          {
            thread_id: "thread:first",
            transcript_imported_at: null,
            last_error: "Transcript hydration failed; retry on next open.",
          },
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

// regression: #30813 a malformed V1 timestamp stopped the server from starting
it.effect("imports legacy rows with malformed timestamps and keeps the archive marker", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const bad = "2026-07-13T14:13:00.3NZ";
    yield* seedProject("project:bad");
    yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at, archived_at) VALUES ('thread:bad', 'project:bad', 'Legacy', ${MODEL}, 'full-access', 'default', '2026-07-13T14:00:00.000Z', ${bad}, ${bad})`;
    yield* seedMsg("msg:bad", "thread:bad", "user", "Question", bad, "2026-07-13T14:13:00.000Z");
    assert.deepStrictEqual(yield* importer.reconcileShells, {
      importedThreadCount: 1,
      importedMessageCount: 1,
    });
    const p = yield* projections.getThreadProjection(ThreadId.make("thread:bad"));
    assert.isNotNull(p.thread.archivedAt);
    assert.deepStrictEqual(
      p.messages.map((m) => m.text),
      ["Question"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("LegacyV1ThreadImporter", (it) => {
  it.effect("imports lightweight shells, hydrates transcripts, and remains idempotent", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const tid = ThreadId.make("thread:legacy-import");
      yield* seedProject("project:legacy-import", MODEL);
      yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, created_at, updated_at, unsettled_at, snoozed_until, snoozed_at, pinned_at, pin_order_key, linked_pull_request_json) VALUES (${tid}, 'project:legacy-import', 'Migrated conversation', ${MODEL}, 'full-access', 'default', ' main ', ' /tmp/legacy-project ', '2026-01-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z', '2026-01-03T12:00:00.000Z', '2026-02-01T00:00:00.000Z', '2026-01-04T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'm', ${prJson("project:legacy-import", 9000)})`;
      for (const [id, role, text, at, s] of [
        ["message:legacy:1", "user", "First question", "2026-01-01T01:00:00.000Z", 0],
        ["message:legacy:2", "assistant", "First answer", "2026-01-02T01:00:00.000Z", 0],
        ["message:legacy:3", "user", "Follow-up question", "2026-01-03T01:00:00.000Z", 0],
        ["message:legacy:4", "assistant", "Partial answer", "2026-01-04T01:00:00.000Z", 1],
      ] as const) {
        yield* seedMsg(id, tid, role, text, at, at, s);
      }
      const ctx: OrchestrationMessageContext = {
        version: 1,
        records: [
          {
            version: 1,
            contextId: ComposerContextId.make("ctx_1"),
            kind: "skill",
            label: "$test",
            name: "test",
          },
        ],
      };
      yield* sql`UPDATE projection_thread_messages SET context_json = CASE message_id WHEN 'message:legacy:2' THEN '{broken-json' WHEN 'message:legacy:3' THEN '{"version":2,"records":[]}' ELSE ${JSON.stringify(ctx)} END WHERE thread_id = ${tid}`;
      const sourceMsgs =
        yield* sql`SELECT * FROM projection_thread_messages WHERE thread_id = ${tid} ORDER BY message_id`;
      yield* sql`INSERT INTO projection_thread_pull_requests (thread_id, host, repository, number, url, source, linked_at, snapshot_json) VALUES (${tid}, 'github.com', 'Oliver649453661/checode', 9002, 'https://github.com/Oliver649453661/checode/pull/9002', 'created', '2026-01-03T00:00:00.000Z', '{"state":"open","title":"Second PR","headBranch":"feature-two","baseBranch":"main","isDraft":false,"updatedAt":"2026-01-03T00:00:00.000Z","syncedAt":"2026-01-03T00:00:00.000Z"}'), (${tid}, 'github.com', 'Oliver649453661/checode', 9003, 'https://github.com/Oliver649453661/checode/pull/9003', 'manual', '2026-01-04T00:00:00.000Z', NULL)`;

      assert.equal(yield* importer.pendingThreadCount, 1);
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 1,
        importedMessageCount: 2,
      });
      assert.equal(yield* importer.pendingThreadCount, 1);
      assert.equal((yield* threadEventIds(tid)).length, 6);
      assert.isTrue((yield* maintenance.verify).valid);

      const shell = yield* projections.getThreadProjection(tid);
      assert.equal(shell.thread.historyOrigin, "v1_import");
      assert.equal(shell.thread.branch, "main");
      assert.equal(shell.thread.worktreePath, "/tmp/legacy-project");
      assert.deepEqual(shell.thread.pinnedAt, DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"));
      assert.equal(shell.thread.pinOrderKey, "m");
      assert.deepEqual(shell.thread.snoozedUntil, DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"));
      assert.deepEqual(shell.thread.unsettledAt, DateTime.makeUnsafe("2026-01-03T12:00:00.000Z"));
      assert.equal(shell.thread.linkedPullRequest?.number, 9000);
      assert.deepStrictEqual(
        (shell.thread.pullRequests ?? []).map((l) => l.number),
        [9002, 9003, 9000],
      );
      assert.equal(shell.thread.pullRequests?.[0]?.snapshot?.title, "Second PR");
      assert.deepStrictEqual(
        (yield* listLinkedPullRequestThreads({
          host: "github.com",
          repository: "Oliver649453661/checode",
          number: 9002,
        })).threads.map((t) => t.id),
        [tid],
      );
      assert.equal(
        (yield* projections.getShellSnapshot()).threads.find((t) => t.id === tid)?.historyOrigin,
        "v1_import",
      );
      assert.deepStrictEqual(
        shell.messages.map((m) => [m.id, m.text, m.context]),
        [
          ["message:legacy:3", "Follow-up question", undefined],
          ["message:legacy:4", "Partial answer", ctx],
        ],
      );

      const renamedAt = DateTime.makeUnsafe("2026-01-05T00:00:00.000Z");
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:legacy-import:metadata-after-shell"),
            type: "thread.metadata-updated",
            threadId: tid,
            providerInstanceId: shell.thread.providerInstanceId,
            occurredAt: renamedAt,
            payload: {
              ...shell.thread,
              title: "Renamed after shell import",
              runtimeMode: "approval-required",
              interactionMode: "plan",
              archivedAt: renamedAt,
              settledOverride: "settled",
              settledAt: renamedAt,
              updatedAt: renamedAt,
            },
          },
        ],
      });
      assert.deepStrictEqual(yield* importer.importPendingTranscripts, {
        importedThreadCount: 1,
        importedMessageCount: 2,
      });
      assert.equal(yield* importer.pendingThreadCount, 0);

      const p = yield* projections.getThreadProjection(tid);
      assert.equal(p.thread.title, "Renamed after shell import");
      assert.isNull(p.thread.lastVisitedAt);
      assert.equal(p.thread.runtimeMode, "approval-required");
      assert.equal(p.thread.interactionMode, "plan");
      assert.deepEqual(p.thread.archivedAt, renamedAt);
      assert.equal(p.thread.settledOverride, "settled");
      assert.deepEqual(p.thread.settledAt, renamedAt);
      assert.deepStrictEqual(
        p.messages.map((m) => [m.id, m.text, m.context]),
        [
          ["message:legacy:1", "First question", ctx],
          ["message:legacy:2", "First answer", undefined],
          ["message:legacy:3", "Follow-up question", undefined],
          ["message:legacy:4", "Partial answer", ctx],
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM projection_thread_messages WHERE thread_id = ${tid} ORDER BY message_id`,
        sourceMsgs,
      );
      assert.deepStrictEqual(
        p.turnItems
          .filter(
            (i): i is Extract<typeof i, { readonly type: "user_message" | "assistant_message" }> =>
              i.type === "user_message" || i.type === "assistant_message",
          )
          .map((i) => [i.messageId, i.ordinal, i.status]),
        [
          ["message:legacy:1", 1, "completed"],
          ["message:legacy:2", 2, "completed"],
          ["message:legacy:3", 3, "completed"],
          ["message:legacy:4", 4, "interrupted"],
        ],
      );

      yield* eventSink.write({
        events: [
          {
            id: EventId.make("event:legacy-import:explicit-unpin"),
            type: "thread.unpinned",
            threadId: tid,
            providerInstanceId: p.thread.providerInstanceId,
            occurredAt: renamedAt,
            payload: { ...p.thread, pinnedAt: null, pinOrderKey: null },
          },
        ],
      });
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = json_remove(payload_json, '$.snoozedUntil', '$.snoozedAt', '$.unsettledAt', '$.linkedPullRequest', '$.pullRequests') WHERE thread_id = ${tid}`;
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 1,
        importedMessageCount: 0,
      });
      const repaired = yield* projections.getThreadProjection(tid);
      assert.isNull(repaired.thread.pinnedAt);
      assert.isNull(repaired.thread.pinOrderKey);
      assert.deepEqual(
        repaired.thread.snoozedUntil,
        DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"),
      );
      assert.deepEqual(
        repaired.thread.unsettledAt,
        DateTime.makeUnsafe("2026-01-03T12:00:00.000Z"),
      );
      assert.equal(repaired.thread.linkedPullRequest?.number, 9000);
      assert.deepStrictEqual(
        (repaired.thread.pullRequests ?? []).map((l) => l.number),
        [9002, 9003, 9000],
      );
      assert.equal(repaired.thread.pullRequests?.[0]?.snapshot?.title, "Second PR");

      const beforeRetry = (yield* threadEventIds(tid)).length;
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 0,
        importedMessageCount: 0,
      });
      assert.deepStrictEqual(yield* importer.ensureTranscript(tid), {
        importedThreadCount: 0,
        importedMessageCount: 0,
      });
      assert.equal((yield* threadEventIds(tid)).length, beforeRetry);
    }),
  );

  it.effect("repairs newly added metadata after an earlier metadata repair", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const tid = ThreadId.make("thread:legacy-metadata-upgrade");
      const prevId = EventId.make(`migration:v1:thread:${tid}:metadata-repair`);
      yield* seedProject("project:legacy-metadata-upgrade");
      yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, created_at, updated_at, pinned_at, pin_order_key, linked_pull_request_json, branch_pull_request_json, active_order_key) VALUES (${tid}, 'project:legacy-metadata-upgrade', 'Original v1 title', ${MODEL}, 'full-access', 'default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'm', ${prJson("project:legacy-metadata-upgrade", 9000)}, ${prJson("project:legacy-metadata-upgrade", 9001)}, 'az')`;
      yield* importer.reconcileShells;
      yield* maintenance.rebuild;
      const shell = yield* projections.getThreadProjection(tid);
      assert.deepStrictEqual(
        (shell.thread.pullRequests ?? []).map((l) => l.number),
        [9000],
      );
      const prev = {
        ...shell.thread,
        title: "Renamed in v2",
        pinnedAt: null,
        pinOrderKey: null,
        linkedPullRequest: null,
        pullRequests: [],
      };
      delete prev.branchPullRequest;
      delete prev.activeOrderKey;
      yield* eventSink.write({
        events: [
          {
            id: prevId,
            type: "thread.metadata-updated",
            threadId: tid,
            providerInstanceId: prev.providerInstanceId,
            occurredAt: DateTime.makeUnsafe("2026-01-03T00:00:00.000Z"),
            payload: prev,
          },
        ],
      });
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 1,
        importedMessageCount: 0,
      });
      const repaired = yield* projections.getThreadProjection(tid);
      assert.equal(repaired.thread.title, "Renamed in v2");
      assert.isNull(repaired.thread.pinnedAt);
      assert.isNull(repaired.thread.pinOrderKey);
      assert.isNull(repaired.thread.linkedPullRequest);
      assert.deepStrictEqual(repaired.thread.pullRequests, []);
      assert.equal(repaired.thread.branchPullRequest?.number, 9001);
      assert.equal(repaired.thread.activeOrderKey, "az");
      const beforeRetry = yield* threadEventIds(tid);
      assert.equal(beforeRetry.length, 4);
      assert.isTrue(beforeRetry.some((e) => e.event_id === prevId));
      assert.deepStrictEqual(yield* importer.reconcileShells, {
        importedThreadCount: 0,
        importedMessageCount: 0,
      });
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepStrictEqual((yield* projections.getThreadProjection(tid)).thread, repaired.thread);
      assert.deepStrictEqual(
        yield* Effect.service(LegacyV1ThreadImporter.LegacyV1ThreadImporter).pipe(
          Effect.flatMap((restarted) => restarted.reconcileShells),
          Effect.provide(LegacyV1ThreadImporter.layer),
        ),
        { importedThreadCount: 0, importedMessageCount: 0 },
      );
      assert.deepStrictEqual(yield* threadEventIds(tid), beforeRetry);
    }),
  );
});
