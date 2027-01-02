import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { runMigrations } from "../../persistence/Migrations.ts";
import Migration0042 from "../../persistence/Migrations/042_ProjectionThreadLinkedPullRequest.ts";
import Migration0043 from "../../persistence/Migrations/043_ProjectionThreadsUnsettledAt.ts";
import Migration0044 from "../../persistence/Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import Migration0045 from "../../persistence/Migrations/045_ProjectionProjectsAutoPull.ts";
import Migration0046 from "../../persistence/Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import Migration0047 from "../../persistence/Migrations/047_ProjectionProjectIcon.ts";
import Migration0048 from "../../persistence/Migrations/048_ProjectionThreadBranchPullRequest.ts";
import Migration0049 from "../../persistence/Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import * as ProjectionReplay from "../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as LegacyV1ThreadImporter from "./LegacyV1ThreadImporter.ts";

const PROJECT_ID = "project:cutover";
const [ACTIVE, ARCHIVED, PINNED, SNOOZED, DELETED, INTERRUPTED, LONG] = [
  "thread:cutover:active",
  "thread:cutover:archived",
  "thread:cutover:pinned",
  "thread:cutover:snoozed",
  "thread:cutover:deleted",
  "thread:cutover:interrupted",
  "thread:cutover:long",
] as const;
const ALL_THREADS = [ACTIVE, ARCHIVED, PINNED, SNOOZED, DELETED, INTERRUPTED, LONG] as const;
const EARLIEST = "EARLIEST_IMPORT_MARKER";
const LATEST = "LATEST_IMPORT_MARKER";
const PROMPT = "Continue the migrated thread.";
const FILLER = "history detail ".repeat(800);
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelJson = '{"instanceId":"codex","model":"gpt-5.4"}';

type MsgRow = readonly [
  id: string,
  role: "user" | "assistant",
  text: string,
  at: string,
  streaming?: 0 | 1,
  attachments?: string,
];
interface ThreadSeed {
  readonly id: string;
  readonly updatedAt: string;
  readonly archivedAt?: string;
  readonly snoozedAt?: string;
  readonly snoozedUntil?: string;
  readonly pinnedAt?: string;
  readonly pinOrderKey?: string;
  readonly deletedAt?: string;
  readonly linkedPr?: string;
  readonly useWorkspace?: true;
  readonly msgs: ReadonlyArray<MsgRow>;
}

const SEEDS: ReadonlyArray<ThreadSeed> = [
  {
    id: ACTIVE,
    updatedAt: "2026-01-05T00:00:00.000Z",
    linkedPr:
      '{"projectId":"project:cutover","repository":"Oliver649453661/checode","number":9100,"url":"https://github.com/Oliver649453661/checode/pull/9100"}',
    msgs: [
      ["active:1", "user", "First question", "2026-01-01T01:00:00.000Z"],
      [
        "active:2",
        "assistant",
        "First answer",
        "2026-01-02T01:00:00.000Z",
        0,
        '[{"type":"image","id":"att-1","name":"shot.png","mimeType":"image/png","sizeBytes":1234}]',
      ],
      ["active:3", "user", "Follow-up question", "2026-01-03T01:00:00.000Z"],
      ["active:4", "assistant", "Final answer", "2026-01-05T01:00:00.000Z"],
    ],
  },
  {
    id: ARCHIVED,
    updatedAt: "2026-01-06T00:00:00.000Z",
    archivedAt: "2026-01-06T00:00:00.000Z",
    msgs: [
      ["archived:1", "user", "Archived question", "2026-01-01T02:00:00.000Z"],
      ["archived:2", "assistant", "Archived answer", "2026-01-02T02:00:00.000Z"],
    ],
  },
  {
    id: PINNED,
    updatedAt: "2026-01-07T00:00:00.000Z",
    pinnedAt: "2026-01-03T00:00:00.000Z",
    pinOrderKey: "a0",
    msgs: [
      ["pinned:1", "user", "Pinned question", "2026-01-01T03:00:00.000Z"],
      ["pinned:2", "assistant", "Pinned answer", "2026-01-02T03:00:00.000Z"],
    ],
  },
  {
    id: SNOOZED,
    updatedAt: "2026-01-08T00:00:00.000Z",
    snoozedAt: "2026-01-08T00:00:00.000Z",
    snoozedUntil: "2026-02-01T00:00:00.000Z",
    msgs: [
      ["snoozed:1", "user", "Snoozed question", "2026-01-01T04:00:00.000Z"],
      ["snoozed:2", "assistant", "Snoozed part 1", "2026-01-02T04:00:00.000Z"],
      ["snoozed:3", "assistant", "Snoozed part 2", "2026-01-03T04:00:00.000Z"],
    ],
  },
  {
    id: DELETED,
    updatedAt: "2026-01-09T00:00:00.000Z",
    deletedAt: "2026-01-09T00:00:00.000Z",
    msgs: [
      ["deleted:1", "user", "Deleted question", "2026-01-01T05:00:00.000Z"],
      ["deleted:2", "assistant", "Deleted answer", "2026-01-02T05:00:00.000Z"],
    ],
  },
  {
    id: INTERRUPTED,
    updatedAt: "2026-01-09T01:00:00.000Z",
    msgs: [
      ["interrupted:1", "user", "Interrupted question", "2026-01-01T06:00:00.000Z"],
      ["interrupted:2", "assistant", "Partial answer", "2026-01-02T06:00:00.000Z", 1],
    ],
  },
  {
    id: LONG,
    updatedAt: "2026-01-10T00:00:00.000Z",
    useWorkspace: true,
    msgs: [
      ["long:1", "user", `${EARLIEST} ${FILLER}`, "2026-01-01T07:00:00.000Z"],
      ["long:2", "assistant", `${FILLER} middle answer`, "2026-01-02T07:00:00.000Z"],
      ["long:3", "user", `${FILLER} middle question`, "2026-01-03T07:00:00.000Z"],
      ["long:4", "assistant", `${FILLER} ${LATEST}`, "2026-01-04T07:00:00.000Z"],
    ],
  },
];

type TableSnap = {
  readonly columns: ReadonlyArray<string>;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
};
type DbSnap = {
  readonly projects: TableSnap;
  readonly threads: TableSnap;
  readonly messages: TableSnap;
};

const readLegacyTables = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const cols = (t: string) =>
    sql<{ readonly name: string }>`SELECT name FROM pragma_table_info(${t})`.pipe(
      Effect.map((rs) => rs.map((r) => r.name)),
    );
  return {
    projects: {
      columns: yield* cols("projection_projects"),
      rows: yield* sql<
        Record<string, unknown>
      >`SELECT * FROM projection_projects ORDER BY project_id`,
    },
    threads: {
      columns: yield* cols("projection_threads"),
      rows: yield* sql<
        Record<string, unknown>
      >`SELECT * FROM projection_threads ORDER BY thread_id`,
    },
    messages: {
      columns: yield* cols("projection_thread_messages"),
      rows: yield* sql<
        Record<string, unknown>
      >`SELECT * FROM projection_thread_messages ORDER BY message_id`,
    },
  } satisfies DbSnap;
});

const assertSnapshot = (actual: DbSnap, expected: DbSnap) => {
  for (const k of ["projects", "threads", "messages"] as const) {
    assert.deepStrictEqual(
      actual[k].rows.map((r) => Object.fromEntries(expected[k].columns.map((c) => [c, r[c]]))),
      expected[k].rows,
    );
  }
};

/** Slot 41 models site-local migrations sharing production ids; the V2 runner applies only ids above max. */
const seedV1Database = (fixturePath: string, workspace: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000;`;
      yield* sql`PRAGMA foreign_keys = ON;`;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 40 });
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (41, 'ThreadSummaryTimeline')`;
      yield* sql`CREATE TABLE thread_summary_timeline_entries (entry_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL)`;
      for (const [id, name, mig] of [
        [42, "ProjectionThreadLinkedPullRequest", Migration0042],
        [43, "ProjectionThreadsUnsettledAt", Migration0043],
        [44, "ClearAutomaticProjectModelDefaults", Migration0044],
        [45, "ProjectionProjectsAutoPull", Migration0045],
        [46, "RepairAutomaticSettlementTimestamps", Migration0046],
        [47, "ProjectionProjectIcon", Migration0047],
        [48, "ProjectionThreadBranchPullRequest", Migration0048],
        [49, "ProjectionThreadsActiveOrderKey", Migration0049],
      ] as const) {
        yield* mig;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
      }
      yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at) VALUES (${PROJECT_ID}, 'Cutover project', ${workspace}, '[]', '2026-01-01T00:00:00.000Z', '2026-01-10T00:00:00.000Z', NULL)`;
      for (const t of SEEDS) {
        yield* sql`INSERT INTO projection_threads (thread_id, project_id, title, model_selection_json, runtime_mode, interaction_mode, branch, worktree_path, latest_turn_id, created_at, updated_at, archived_at, settled_override, settled_at, unsettled_at, snoozed_until, snoozed_at, pinned_at, pin_order_key, linked_pull_request_json, deleted_at) VALUES (${t.id}, ${PROJECT_ID}, ${t.id}, ${modelJson}, 'full-access', 'default', 'main', ${t.useWorkspace ? workspace : null}, NULL, '2026-01-01T00:00:00.000Z', ${t.updatedAt}, ${t.archivedAt ?? null}, NULL, NULL, NULL, ${t.snoozedUntil ?? null}, ${t.snoozedAt ?? null}, ${t.pinnedAt ?? null}, ${t.pinOrderKey ?? null}, ${t.linkedPr ?? null}, ${t.deletedAt ?? null})`;
        for (const [id, role, text, at, streaming = 0, attachments = "[]"] of t.msgs) {
          yield* sql`INSERT INTO projection_thread_messages (message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, created_at, updated_at) VALUES (${`message:cutover:${id}`}, ${t.id}, NULL, ${role}, ${text}, ${attachments}, ${streaming}, ${at}, ${at})`;
        }
      }
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE);`;
      return yield* readLegacyTables;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: fixturePath }))),
  );

const unimplemented = (detail: string) =>
  Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));

const makeCodexAdapter = (
  capturedTurns: Ref.Ref<ReadonlyArray<{ readonly text: string }>>,
): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (s) =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      const now = yield* DateTime.now;
      return {
        instanceId,
        driver,
        providerSessionId: s.providerSessionId,
        providerSession: {
          id: s.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: s.runtimePolicy.cwd ?? process.cwd(),
          model: "gpt-5.4",
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromPubSub(events),
        ensureThread: (t) =>
          DateTime.now.pipe(
            Effect.map((createdAt) => {
              const nativeId = `${driver}:${t.threadId}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: s.providerSessionId,
                appThreadId: t.threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId, strength: "strong" as const },
                nativeConversationHeadRef: null,
                status: "idle" as const,
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              };
            }),
          ),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: (t) =>
          Effect.gen(function* () {
            yield* Ref.update(capturedTurns, (turns) => [...turns, { text: t.message.text }]);
            const at = yield* DateTime.now;
            const turnId = ProviderTurnId.make(`provider-turn:${t.threadId}:${t.runOrdinal}`);
            yield* PubSub.publishAll(events, [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: turnId,
                  providerThreadId: t.providerThread.id,
                  nodeId: t.rootNodeId,
                  runAttemptId: t.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native-turn:${t.threadId}:${t.runOrdinal}`,
                    strength: "strong",
                  },
                  ordinal: t.runOrdinal,
                  status: "completed",
                  startedAt: at,
                  completedAt: at,
                },
              },
              {
                type: "turn_item.updated",
                driver,
                turnItem: {
                  id: TurnItemId.make(`turn-item:${t.threadId}:${t.runOrdinal}:assistant`),
                  threadId: t.threadId,
                  runId: t.runId,
                  nodeId: t.rootNodeId,
                  providerThreadId: t.providerThread.id,
                  providerTurnId: turnId,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: t.runOrdinal * 100 + 1,
                  status: "completed",
                  title: null,
                  startedAt: at,
                  completedAt: at,
                  updatedAt: at,
                  type: "assistant_message",
                  messageId: MessageId.make(`message:${t.threadId}:${t.runOrdinal}:assistant`),
                  text: "codex continuation response",
                  streaming: false,
                },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: t.providerThread.id,
                providerTurnId: turnId,
                runOrdinal: t.runOrdinal,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
              },
            ]);
          }),
        steerTurn: () => Effect.void,
        interruptTurn: () => Effect.void,
        respondToRuntimeRequest: () => Effect.void,
        readThreadSnapshot: () => unimplemented("unused"),
        rollbackThread: () => unimplemented("unused"),
        forkThread: () => unimplemented("unused"),
      };
    }),
});

const dispatchAndAwait = (tid: ThreadId, msgId: string, cmdId: string, text: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const sink = yield* EventSink.EventSinkV2;
    const messageId = MessageId.make(msgId);
    const afterSequence = yield* sink.latestSequence();
    const terminal = sink.stream({ afterSequence }).pipe(
      Stream.map((s) => s.event),
      Stream.filter(
        (e): e is Extract<typeof e, { readonly type: "run.updated" }> =>
          e.type === "run.updated" &&
          ["completed", "failed", "interrupted", "cancelled", "rolled_back"].includes(
            e.payload.status,
          ) &&
          e.payload.threadId === tid &&
          e.payload.userMessageId === messageId,
      ),
      Stream.take(1),
      Stream.runForEach((e) => Effect.sync(() => assert.equal(e.payload.status, "completed"))),
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(cmdId),
      threadId: tid,
      messageId,
      text,
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* worker.drain();
    yield* terminal.pipe(
      Effect.timeoutOrElse({
        duration: "30 seconds",
        orElse: () => Effect.die(new Error(`No terminal run.updated for ${messageId}`)),
      }),
    );
    yield* worker.drain();
    return yield* orchestrator.getThreadProjection(tid);
  });

const layerBoot = (
  name: string,
  dbPath: string,
  workspace: string,
  capturedTurns: Ref.Ref<ReadonlyArray<{ readonly text: string }>>,
) => {
  const db = SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));
  const stores = Layer.mergeAll(
    db,
    EventStore.layer.pipe(Layer.provideMerge(db)),
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provideMerge(db)),
  );
  const sink = EventSink.layer.pipe(Layer.provide(stores));
  return Layer.mergeAll(
    stores,
    sink,
    LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(stores, sink))),
    ProjectionReplay.layer.pipe(Layer.provide(stores)),
    ProviderReplayHarness.layerWithRegistry(
      {
        name,
        runtimePolicyOverride: {
          cwd: workspace,
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
        },
      },
      ProviderAdapterRegistry.layerSingle(makeCodexAdapter(capturedTurns)),
      { databaseLayer: db },
    ),
  );
};

interface CapturedLog {
  readonly message: unknown;
  readonly annotations: Readonly<Record<string, unknown>>;
}
const captureLogger = (logs: CapturedLog[]) =>
  Logger.make(({ fiber, message }) => {
    logs.push({ message, annotations: fiber.getRef(References.CurrentLogAnnotations) });
  });
const sha256File = Effect.fn("LegacyV1Cutover.sha256File")(function* (filePath: string) {
  return yield* (yield* Digest.Digest).digestHex(
    Digest.sha256,
    yield* (yield* FileSystem.FileSystem).readFile(filePath),
  );
}, Effect.provide(NodeCrypto.layerDigest));
const ordinals = (p: OrchestrationV2ThreadProjection) =>
  p.turnItems
    .filter(
      (i): i is Extract<typeof i, { readonly type: "user_message" | "assistant_message" }> =>
        i.type === "user_message" || i.type === "assistant_message",
    )
    .map((i) => [String(i.messageId), i.ordinal, i.status] as const);
const migrationEventCount = Effect.service(SqlClient.SqlClient).pipe(
  Effect.flatMap(
    (sql) =>
      sql<{
        readonly count: number;
      }>`SELECT COUNT(*) AS count FROM orchestration_events WHERE application_event_version = 2 AND event_id LIKE 'migration:v1:%'`,
  ),
  Effect.map((rs) => rs[0]?.count ?? 0),
);

describe("orchestration v2 legacy v1 cutover", () => {
  it.live(
    "migrates an untouched v1 database copy through shell import, lazy transcripts, continuation and restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* checkpointWorkspace("legacy-v1-cutover");
        const stateDir = yield* fs.makeTempDirectory({ prefix: "che-v1-cutover-state-" });
        const fixturePath = path.join(stateDir, "v1-source.sqlite");
        const copyPath = path.join(stateDir, "userdata", "state.sqlite");
        yield* fs.makeDirectory(path.join(stateDir, "userdata"), { recursive: true });
        const v1 = yield* seedV1Database(fixturePath, workspace);
        const fixtureHash = yield* sha256File(fixturePath);
        yield* fs.copyFile(fixturePath, copyPath);
        const capturedTurns = yield* Ref.make<ReadonlyArray<{ readonly text: string }>>([]);
        const longId = ThreadId.make(LONG);
        const boot1Logs: CapturedLog[] = [];

        const boot1 = yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
            const maintenance = yield* ProjectionReplay.ProjectionReplay;
            const projections = yield* ProjectionStore.ProjectionStoreV2;

            assert.equal(yield* importer.pendingThreadCount, ALL_THREADS.length);
            assert.deepStrictEqual(yield* importer.reconcileShells, {
              importedThreadCount: ALL_THREADS.length,
              importedMessageCount: 14,
            });
            assert.deepStrictEqual(yield* importer.reconcileShells, {
              importedThreadCount: 0,
              importedMessageCount: 0,
            });
            assert.isTrue((yield* maintenance.rebuild).valid);

            const snap = yield* projections.getShellSnapshot();
            assert.notInclude(
              [...snap.threads, ...snap.archivedThreads].map((t) => t.id),
              ThreadId.make(DELETED),
            );
            assert.include(
              snap.archivedThreads.map((t) => t.id),
              ThreadId.make(ARCHIVED),
            );
            assert.equal(snap.threads.find((t) => t.id === PINNED)?.pinOrderKey, "a0");

            const activeShell = yield* projections.getThreadProjection(ThreadId.make(ACTIVE));
            assert.equal(activeShell.thread.historyOrigin, "v1_import");
            assert.isNull(activeShell.thread.activeProviderThreadId);
            assert.deepStrictEqual(
              activeShell.messages.map((m) => m.id),
              ["message:cutover:active:3", "message:cutover:active:4"],
            );
            assert.isEmpty(activeShell.providerThreads);
            assert.isEmpty(
              activeShell.turnItems.filter(
                (i) => i.type !== "user_message" && i.type !== "assistant_message",
              ),
            );
            assert.equal(
              (yield* projections.getThreadProjection(
                ThreadId.make(DELETED),
              )).thread.deletedAt?.toString(),
              DateTime.makeUnsafe("2026-01-09T00:00:00.000Z").toString(),
            );

            for (const id of ALL_THREADS.filter((x) => x !== SNOOZED))
              yield* importer.ensureTranscript(ThreadId.make(id));
            assert.deepStrictEqual(yield* importer.ensureTranscript(ThreadId.make(ACTIVE)), {
              importedThreadCount: 0,
              importedMessageCount: 0,
            });

            const active = yield* projections.getThreadProjection(ThreadId.make(ACTIVE));
            assert.deepStrictEqual(ordinals(active), [
              ["message:cutover:active:1", 1, "completed"],
              ["message:cutover:active:2", 2, "completed"],
              ["message:cutover:active:3", 3, "completed"],
              ["message:cutover:active:4", 4, "completed"],
            ]);
            assert.deepStrictEqual(
              active.messages.find((m) => m.id === "message:cutover:active:2")?.attachments,
              [
                {
                  type: "image",
                  id: "att-1",
                  name: "shot.png",
                  mimeType: "image/png",
                  sizeBytes: 1234,
                },
              ],
            );
            assert.equal(active.thread.linkedPullRequest?.number, 9100);
            assert.deepStrictEqual(
              active.thread.pullRequests?.map((pr) => pr.number),
              [9100],
            );
            assert.isNotNull(
              (yield* projections.getThreadProjection(ThreadId.make(ARCHIVED))).thread.archivedAt,
            );
            const pinned = yield* projections.getThreadProjection(ThreadId.make(PINNED));
            assert.isNotNull(pinned.thread.pinnedAt);
            assert.equal(pinned.thread.pinOrderKey, "a0");
            const snoozed = yield* projections.getThreadProjection(ThreadId.make(SNOOZED));
            assert.equal(
              snoozed.thread.snoozedUntil?.toString(),
              DateTime.makeUnsafe("2026-02-01T00:00:00.000Z").toString(),
            );
            assert.deepStrictEqual(
              snoozed.messages.map((m) => m.id),
              ["message:cutover:snoozed:1", "message:cutover:snoozed:3"],
            );

            yield* sql`CREATE TRIGGER fail_snoozed_hydration BEFORE INSERT ON orchestration_events WHEN NEW.event_id = 'migration:v1:message:message:cutover:snoozed:2' BEGIN SELECT RAISE(ABORT, 'injected cutover hydration failure'); END`;
            assert.equal(
              (yield* importer.ensureTranscript(ThreadId.make(SNOOZED)).pipe(Effect.flip))._tag,
              "LegacyV1ThreadImportError",
            );
            assert.equal(yield* importer.pendingThreadCount, 1);
            assert.deepStrictEqual(
              ordinals(yield* projections.getThreadProjection(ThreadId.make(INTERRUPTED))),
              [
                ["message:cutover:interrupted:1", 1, "completed"],
                ["message:cutover:interrupted:2", 2, "interrupted"],
              ],
            );

            const continued = yield* dispatchAndAwait(
              longId,
              "message:cutover:long:continuation",
              "command:cutover:continue",
              PROMPT,
            );
            assert.equal(continued.runs.filter((r) => r.ordinal >= 1).at(-1)?.status, "completed");
            assert.lengthOf(continued.providerThreads, 1);
            assert.isNotNull(continued.providerThreads[0]?.nativeThreadRef);
            assert.lengthOf(continued.contextHandoffs, 1);
            assert.equal(continued.contextHandoffs[0]!.strategy, "manual_context");
            assert.isAtMost(continued.contextHandoffs[0]!.summaryText.length, 32_000);
            assert.include(continued.contextHandoffs[0]!.summaryText, LATEST);
            assert.notInclude(continued.contextHandoffs[0]!.summaryText, EARLIEST);
            const turns = yield* Ref.get(capturedTurns);
            assert.lengthOf(turns, 1);
            assert.include(turns[0]!.text, "Context handoff (manual_context):");
            assert.include(turns[0]!.text, `User message:\n${PROMPT}`);

            const continuedAgain = yield* dispatchAndAwait(
              longId,
              "message:cutover:long:continuation:2",
              "command:cutover:continue:again",
              "One more.",
            );
            assert.lengthOf(continuedAgain.contextHandoffs, 1);
            assert.lengthOf(yield* Ref.get(capturedTurns), 2);
            yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();

            return {
              count: yield* migrationEventCount,
              importRows: yield* sql<{
                readonly thread_id: string;
                readonly transcript_imported_at: string | null;
              }>`SELECT thread_id, transcript_imported_at FROM orchestration_v2_legacy_imports ORDER BY thread_id`,
              tables: yield* readLegacyTables,
              longRuns: continuedAgain.runs.map((r) => r.status),
              mig41:
                (yield* sql<{
                  readonly name: string;
                }>`SELECT name FROM effect_sql_migrations WHERE migration_id = 41`)[0]?.name ??
                null,
              authCols: (yield* sql<{
                readonly name: string;
              }>`PRAGMA table_info(auth_sessions)`).map((c) => c.name),
            };
          }).pipe(
            Effect.provide(
              layerBoot("legacy-v1-cutover-first", copyPath, workspace, capturedTurns),
            ),
            Effect.provideService(Logger.CurrentLoggers, new Set([captureLogger(boot1Logs)])),
          ),
        );

        assert.deepStrictEqual(
          boot1Logs.find((l) => String(l.message).includes("migration history diverges"))
            ?.annotations.divergent,
          ["41:ThreadSummaryTimeline (this build: AuthSessionClientConnection)"],
        );
        assert.equal(boot1.mig41, "ThreadSummaryTimeline");
        assert.notInclude(boot1.authCols, "client_surface");
        assert.notInclude(boot1.authCols, "client_app_version");
        assertSnapshot(boot1.tables, v1);
        assert.equal(boot1.importRows.length, ALL_THREADS.length);
        assert.deepStrictEqual(
          boot1.importRows.filter((r) => r.transcript_imported_at === null).map((r) => r.thread_id),
          [SNOOZED],
        );

        const boot2Logs: CapturedLog[] = [];
        yield* Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
            const projections = yield* ProjectionStore.ProjectionStoreV2;
            assert.equal(yield* importer.pendingThreadCount, 1);
            assert.deepStrictEqual(yield* importer.reconcileShells, {
              importedThreadCount: 0,
              importedMessageCount: 0,
            });
            yield* sql`DROP TRIGGER fail_snoozed_hydration`;
            assert.deepStrictEqual(yield* importer.ensureTranscript(ThreadId.make(SNOOZED)), {
              importedThreadCount: 1,
              importedMessageCount: 1,
            });
            assert.deepStrictEqual(
              (yield* projections.getThreadProjection(ThreadId.make(SNOOZED))).messages.map(
                (m) => m.id,
              ),
              [
                "message:cutover:snoozed:1",
                "message:cutover:snoozed:2",
                "message:cutover:snoozed:3",
              ],
            );
            assert.equal(yield* importer.pendingThreadCount, 0);
            for (const id of ALL_THREADS)
              assert.deepStrictEqual(yield* importer.ensureTranscript(ThreadId.make(id)), {
                importedThreadCount: 0,
                importedMessageCount: 0,
              });
            assert.equal(yield* migrationEventCount, boot1.count + 2);
            const restarted = yield* projections.getThreadProjection(longId);
            assert.equal(restarted.thread.historyOrigin, "v1_import");
            assert.lengthOf(restarted.contextHandoffs, 1);
            assert.isNotNull(restarted.thread.activeProviderThreadId);
            assert.deepStrictEqual(
              restarted.runs.map((r) => r.status),
              boot1.longRuns,
            );
            assertSnapshot(yield* readLegacyTables, v1);
            assert.deepStrictEqual(
              (yield* sql<{ readonly quick_check: string }>`PRAGMA quick_check`).map(
                (r) => r.quick_check,
              ),
              ["ok"],
            );
          }).pipe(
            Effect.provide(
              layerBoot("legacy-v1-cutover-restart", copyPath, workspace, capturedTurns),
            ),
            Effect.provideService(Logger.CurrentLoggers, new Set([captureLogger(boot2Logs)])),
          ),
        );
        assert.isTrue(
          boot2Logs.some((l) => String(l.message).includes("migration history diverges")),
        );
        assert.equal(yield* sha256File(fixturePath), fixtureHash);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
