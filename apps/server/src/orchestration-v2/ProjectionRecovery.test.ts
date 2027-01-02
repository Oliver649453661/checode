import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { restartContinuationRun } from "./RestartContinuation.ts";

const layerProjection = ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest));
const layerTest = Layer.mergeAll(layerProjection, EffectOutbox.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerRecoveryTest = ProviderRuntimeRecovery.layer.pipe(
  Layer.provideMerge(
    EventSink.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          EventStore.layer,
          layerProjection,
          EffectOutbox.layer,
          IdAllocator.layer,
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
  ),
  Layer.provide(ServerSettings.layerTest()),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");
const nativeRef = (nativeId: string) => ({ driver, nativeId, strength: "strong" as const });

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:recovery:${name}`);
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:recovery"),
      title: name,
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...overrides,
    },
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const ordinal = overrides.ordinal ?? 1;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* projections.apply({
    id: EventId.make(`event:${runId}:created`),
    type: "run.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: now,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

const attachSession = Effect.fn(function* (
  threadId: ThreadId,
  id: ProviderSessionId,
  status: "ready" | "stopped" = "ready",
  eventId = `event:${threadId}:${id}:attached`,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* projections.apply({
    id: EventId.make(eventId),
    type: "provider-session.attached",
    threadId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id,
      driver,
      providerInstanceId,
      status,
      cwd: "/workspace",
      model: modelSelection.model,
      capabilities: CodexProviderCapabilitiesV2,
      createdAt: now,
      updatedAt: now,
      lastError: null,
    },
  });
});

const putProviderThread = Effect.fn(function* (
  threadId: ThreadId,
  id: ProviderThreadId,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
  eventId = `event:${threadId}:${id}`,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* projections.apply({
    id: EventId.make(eventId),
    type: "provider-thread.updated",
    threadId,
    driver,
    providerInstanceId,
    occurredAt: now,
    payload: {
      id,
      appThreadId: threadId,
      ownerNodeId: null,
      driver,
      providerInstanceId,
      providerSessionId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    },
  });
});

const putSubagentResultTransfer = Effect.fn(function* (
  parent: ThreadId,
  child: ThreadId,
  id: string,
  runId?: RunId,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const transferId = ContextTransferId.make(id);
  yield* projections.apply({
    id: EventId.make(`event:${id}`),
    type: "context-transfer.created",
    threadId: parent,
    occurredAt: now,
    payload: {
      id: transferId,
      type: "subagent_result",
      sourceThreadId: child,
      targetThreadId: parent,
      sourcePoint: runId === undefined ? { threadId: child } : { threadId: child, runId },
      basePoint: null,
      sourceProviderInstanceId: providerInstanceId,
      targetProviderInstanceId: providerInstanceId,
      targetRunId: null,
      status: "pending",
      resolution: null,
      createdBy: "system",
      error: null,
      createdAt: now,
      updatedAt: now,
      consumedAt: null,
    },
  });
  return transferId;
});

const makeSubagent = (
  parent: ThreadId,
  id: NodeId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Subagent> = {},
): OrchestrationV2Subagent => ({
  id,
  threadId: parent,
  runId: null,
  parentNodeId: NodeId.make(`node:${parent}:parent`),
  origin: "app_owned",
  createdBy: "agent",
  driver,
  providerInstanceId,
  providerThreadId: null,
  childThreadId: null,
  nativeTaskRef: null,
  prompt: "task",
  title: null,
  model: null,
  status: "running",
  result: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
  ...overrides,
});

it.effect.each(["startup", "shutdown"] as const)(
  "%s cancels queued buffered wakes and holds durable messages",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const buffered: ThreadId[] = [];
      const durable: ThreadId[] = [];
      for (const kind of ["buffered", "user", "notification", "delegated"] as const) {
        const threadId = yield* createThread(`wake:${trigger}:${kind}`);
        const isBuffered = kind === "buffered";
        (isBuffered ? buffered : durable).push(threadId);
        const messageId = MessageId.make(`message:${threadId}`);
        const runId = yield* createRun(threadId, "queued", {
          userMessageId: messageId,
          startedAt: null,
          queuePosition: 1,
        });
        yield* createRun(threadId, "completed", { ordinal: 2 });
        yield* projections.apply({
          id: EventId.make(`message:${threadId}`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId,
            runId,
            nodeId: null,
            role: "user",
            text: "Queued work",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy: kind === "user" ? "user" : "agent",
            creationSource: isBuffered ? "provider" : "server",
            ...(kind === "buffered" || kind === "notification"
              ? {
                  notification: {
                    source: { kind: "background_task" as const },
                    outcome: "updated" as const,
                    summary: "Background activity updated",
                  },
                }
              : {}),
            ...(kind === "delegated"
              ? { delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] } }
              : {}),
          },
        });
      }
      assert.deepEqual(
        new Set(yield* projections.getRecoveryThreadIds("runtime")),
        new Set([...buffered, ...durable]),
      );
      assert.equal((yield* recovery.reconcile(trigger)).terminalizedRuns, 1);
      for (const threadId of buffered) {
        const { runs } = yield* projections.getThreadProjection(threadId);
        assert.equal(runs[0]?.status, "cancelled");
        assert.isNotNull(runs[0]?.completedAt);
        assert.isNull(runs[0]?.queuePosition);
        assert.equal(runs[1]?.status, "completed");
      }
      for (const threadId of durable) {
        const { runs } = yield* projections.getThreadProjection(threadId);
        assert.equal(runs[0]?.status, "queued");
        assert.isTrue(runs[0]?.queueHeld);
      }
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("stops a detached session and its orphaned active provider thread on startup", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("detached-session");
    const sessionId = ProviderSessionId.make("session:recovery:detached");
    yield* attachSession(threadId, sessionId);
    yield* projections.apply({
      id: EventId.make("event:recovery:detached-session:detached"),
      type: "provider-session.detached",
      threadId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: { providerSessionId: sessionId, detachedAt: now, reason: "Thread settled." },
    });
    yield* putProviderThread(threadId, ProviderThreadId.make("provider-thread:recovery:detached"), {
      status: "active",
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), [threadId]);
    assert.equal((yield* recovery.reconcile("startup")).stoppedSessions, 1);
    assert.deepEqual(
      yield* sql<{ readonly status: string }>`
        SELECT status FROM orchestration_v2_projection_provider_sessions
        WHERE provider_session_id = ${sessionId}
      `,
      [{ status: "stopped" }],
    );
    assert.equal(
      (yield* projections.getThreadProjection(threadId)).providerThreads[0]?.status,
      "idle",
    );
    const eventStore = yield* EventStore.EventStoreV2;
    const sequence = yield* eventStore.latestSequence();
    assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    yield* recovery.reconcile("startup");
    assert.equal(yield* eventStore.latestSequence(), sequence);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("selects unfinished recovery work without reading settled thread histories", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (let i = 0; i < 600; i += 1) {
      yield* createRun(yield* createThread(`settled-${i}`), "completed");
    }
    const queued = yield* createThread("queued");
    const archived = yield* createThread("archived", { archivedAt: now });
    const deleted = yield* createThread("deleted", { deletedAt: now });
    const blocked = yield* createThread("blocked");
    yield* createRun(queued, "completed");
    for (const threadId of [queued, archived, deleted, blocked]) {
      yield* createRun(threadId, "queued", threadId === queued ? { ordinal: 2 } : {});
    }
    yield* createRun(blocked, "waiting", { ordinal: 2 });
    const background = yield* createThread("background");
    yield* createRun(background, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:background"),
      type: "turn-item.updated",
      threadId: background,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:background"),
        threadId: background,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        toolName: "background",
        input: null,
        output: null,
      },
    });
    const outboxOnly = yield* createThread("outbox-only");
    yield* outbox.enqueue([
      {
        id: "effect:recovery:outbox-only",
        commandId: CommandId.make("command:recovery:outbox-only"),
        threadId: outboxOnly,
        request: { type: "provider-turn.start", runId: RunId.make("run:outbox-only") },
      },
    ]);
    const requestOnly = yield* createThread("request-only");
    yield* projections.apply({
      id: EventId.make("event:recovery:request-only"),
      type: "runtime-request.updated",
      threadId: requestOnly,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:recovery:pending"),
        nodeId: NodeId.make("node:recovery:request"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Process stopped" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    const delivery = yield* createThread("delivery", { archivedAt: now });
    yield* createRun(delivery, "completed", {
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: MessageId.make("message:delivery"), taskIds: [] },
      },
    });
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{broken' WHERE thread_id = ${ThreadId.make("thread:recovery:settled-599")}`;
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{broken' WHERE thread_id = ${queued} AND ordinal = 1`;
    assert.deepEqual(yield* projections.getRecoveryThreadIds("queued-runs"), [queued]);

    for (const [kind, expected, index] of [
      [
        "runtime",
        [queued, archived, blocked, background, outboxOnly, requestOnly],
        "nodes_live_idx",
      ],
      ["delegated-completions", [delivery], "runs_delegated_delivery_idx"],
      ["subagent-results", [], "threads_subagent_result_idx"],
      ["unread-steers", [], "turn_items_unread_steer_idx"],
    ] as const) {
      const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
      const observe: Statement.Transformer = (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      };
      assert.deepEqual(
        new Set(
          yield* projections
            .getRecoveryThreadIds(kind)
            .pipe(Effect.provideService(Statement.CurrentTransformer, observe)),
        ),
        new Set<ThreadId>(expected),
      );
      const [query, params] = statements[0]!;
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      assert.isTrue(
        plan.some((row) => row.detail.includes(index)),
        JSON.stringify(plan),
      );
      if (kind === "runtime") {
        assert.isAtLeast(
          plan.filter(
            ({ detail }) => detail.startsWith("SEARCH ") && detail.includes("runs_recovery_idx"),
          ).length,
          2,
          JSON.stringify(plan),
        );
      }
      if (kind === "delegated-completions") {
        assert.isTrue(
          plan.some((row) => row.detail.includes("subagents_pending_delivery_idx")),
          JSON.stringify(plan),
        );
      }
    }
    assert.deepEqual(
      (yield* projections.getRuntimeRecoveryProjection(queued)).runs.map((r) => r.id),
      [RunId.make(`run:${queued}:2`)],
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), [
      queued,
      ThreadId.make("thread:recovery:settled-599"),
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("recovers terminal subagent and recorded follow-up results until transfers exist", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const parent = yield* createThread("subagent-parent");
    const children: ThreadId[] = [];
    for (const name of ["terminal", "archived", "deleted", "running", "held", "queued"]) {
      const child = yield* createThread(`subagent-${name}`, {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
        forkedFrom: { type: "node", nodeId: NodeId.make(`node:${name}`) },
        archivedAt: name === "archived" ? now : null,
        deletedAt: name === "deleted" ? now : null,
      });
      yield* createRun(child, name === "running" ? "running" : "completed");
      if (name === "held" || name === "queued") {
        yield* createRun(child, "queued", {
          ordinal: 2,
          startedAt: null,
          ...(name === "held" ? { queueHeld: true } : {}),
        });
      }
      children.push(child);
    }
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set([children[0]!, children[1]!, children[4]!]),
    );
    const transferId = yield* putSubagentResultTransfer(
      parent,
      children[0]!,
      "transfer:recovery:subagent-result",
    );
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set([children[1]!, children[4]!]),
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`UPDATE orchestration_v2_projection_context_transfers SET payload_json = '{}' WHERE context_transfer_id = ${transferId}`;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([parent, children[0]!]),
    );

    // Only recorded follow-up delegated tasks re-enter subagent-results recovery.
    const followParent = yield* createThread("followup-parent");
    const followChild = yield* createThread("followup-child", {
      lineage: {
        parentThreadId: followParent,
        relationshipToParent: "subagent",
        rootThreadId: followParent,
      },
      forkedFrom: { type: "node", nodeId: NodeId.make("node:original") },
    });
    const originalRunId = yield* createRun(followChild, "completed");
    yield* putSubagentResultTransfer(
      followParent,
      followChild,
      "transfer:original-result",
      originalRunId,
    );
    yield* createRun(followChild, "completed", { ordinal: 2 });
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set([children[1]!, children[4]!]),
    );
    const taskId = NodeId.make("node:followup");
    yield* createRun(followChild, "completed", { ordinal: 3, delegatedTaskId: taskId });
    yield* createRun(followChild, "running", { ordinal: 4 });
    const task = makeSubagent(followParent, taskId, now, {
      childThreadId: followChild,
      prompt: "Check follow-up.",
    });
    yield* projections.apply({
      id: EventId.make("event:followup-task"),
      type: "subagent.updated",
      threadId: followParent,
      occurredAt: now,
      payload: task,
    });
    assert.include(yield* projections.getRecoveryThreadIds("subagent-results"), followChild);
    yield* projections.apply({
      id: EventId.make("event:followup-settled"),
      type: "subagent.updated",
      threadId: followParent,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Done.", completedAt: now },
    });
    assert.notInclude(yield* projections.getRecoveryThreadIds("subagent-results"), followChild);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("includes shared sessions and provider-owned background rosters in recovery", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const first = yield* createThread("shared-first");
    const second = yield* createThread("shared-second", { archivedAt: now });
    const idleShared = [first, second];
    const sharedWork = yield* createThread("shared-work");
    const sessionId = ProviderSessionId.make("session:recovery:shared");
    for (const threadId of [...idleShared, sharedWork]) {
      yield* attachSession(threadId, sessionId);
    }
    yield* putProviderThread(
      sharedWork,
      ProviderThreadId.make("provider-thread:recovery:shared-work"),
      {
        providerSessionId: sessionId,
        nativeThreadRef: nativeRef("native:shared-work"),
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        pendingBackgroundTasks: [
          { taskId: "awaited", description: "Awaited subagent", kind: "subagent" },
        ],
      },
    );
    const roster = yield* createThread("roster");
    yield* putProviderThread(roster, ProviderThreadId.make("provider-thread:recovery:roster"), {
      pendingBackgroundTasks: [
        { taskId: "background", description: "Still running", kind: "command" },
      ],
    });
    const prepared = yield* createThread("prepared-continuation");
    const preparedSessionId = ProviderSessionId.make("session:recovery:prepared");
    const preparedPtId = ProviderThreadId.make("provider-thread:recovery:prepared");
    yield* attachSession(prepared, preparedSessionId, "stopped");
    yield* putProviderThread(prepared, preparedPtId, {
      providerSessionId: preparedSessionId,
      nativeThreadRef: nativeRef("native:prepared"),
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      pendingBackgroundTasks: [],
    });
    const preparedRunId = yield* createRun(prepared, "starting", {
      providerThreadId: preparedPtId,
      restartContinuationOfRunId: RunId.make("run:recovery:source"),
    });
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("restart-continuations")),
      new Set([sharedWork, prepared]),
    );
    const runtime = yield* projections.getRecoveryThreadIds("runtime");
    assert.deepEqual(
      new Set(runtime.filter((id) => !idleShared.includes(id))),
      new Set([sharedWork, roster, prepared]),
    );
    assert.equal(runtime.filter((id) => idleShared.includes(id)).length, 1);
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("restart-continuations", { include: [] }),
      [],
    );
    assert.deepEqual(
      yield* projections.getRecoveryThreadIds("restart-continuations", {
        exclude: ["project:recovery"],
      }),
      [],
    );
    assert.deepEqual(
      new Set(
        yield* projections.getRecoveryThreadIds("restart-continuations", {
          include: ["project:recovery"],
        }),
      ),
      new Set([sharedWork, prepared]),
    );
    const preparedState = yield* projections.getRuntimeRecoveryProjection(prepared);
    assert.deepEqual(
      preparedState.providerSessions.map((s) => s.id),
      [preparedSessionId],
    );
    assert.equal(restartContinuationRun(preparedState, yield* DateTime.now)?.id, preparedRunId);
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`UPDATE orchestration_v2_projection_provider_sessions SET payload_json = '{}' WHERE provider_session_id = ${sessionId}`;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([...idleShared, sharedWork]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds streaming recovery reads by candidate runs and preserves message ordering", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("streaming");
    const other = yield* createThread("streaming-other");
    const empty = yield* createThread("streaming-empty");
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT message.payload_json")) statements.push(compiled);
      return Effect.succeed(statement);
    };
    const expected: MessageId[] = [];
    const statuses = [
      "queued",
      "preparing",
      "starting",
      "running",
      "waiting",
      "completed",
      "interrupted",
      "rolled_back",
      "failed",
      "cancelled",
    ] as const;
    for (const [index, status] of statuses.entries()) {
      const runId = yield* createRun(threadId, status, { ordinal: index + 1 });
      for (const suffix of ["b", "a", "settled", "wrong-thread"]) {
        const id = MessageId.make(`message:streaming:${index}:${suffix}`);
        const messageThread = suffix === "wrong-thread" ? other : threadId;
        yield* projections.apply({
          id: EventId.make(`event:${id}`),
          type: "message.updated",
          threadId: messageThread,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId: messageThread,
            runId,
            nodeId: null,
            role: "assistant",
            text: id,
            attachments: [],
            streaming: suffix !== "settled",
            createdAt: DateTime.add(now, { seconds: -index }),
            updatedAt: now,
            createdBy: "agent",
            creationSource: "provider",
          },
        });
      }
      if (index < 5) {
        expected.unshift(
          MessageId.make(`message:streaming:${index}:a`),
          MessageId.make(`message:streaming:${index}:b`),
        );
      }
    }
    const foreignRun = yield* createRun(other, "running");
    yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES ('foreign-run', ${threadId}, ${foreignRun}, 'assistant', 1, '', '', '{}')`;
    yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES ('old-history', ${empty}, NULL, 'assistant', 1, '', '', '{}')`;

    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(
      projection.messages.map((m) => m.id),
      expected,
    );
    const emptyProjection = yield* projections
      .getRuntimeRecoveryProjection(empty)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(emptyProjection.messages, []);
    assert.equal(statements.length, 2);
    for (const [query, params] of statements) {
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      assert.isTrue(
        plan.some((r) => r.detail.includes("SEARCH message_run ")),
        JSON.stringify(plan),
      );
      assert.isTrue(
        plan.some((r) => r.detail.includes("messages_run_idx")),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((r) => /\bSCAN message\b/.test(r.detail)),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((r) => r.detail.includes("messages_thread_created_idx")),
        JSON.stringify(plan),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds runtime provider-thread reads by ownership and preserves recovery liveness", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("ownership");
    const other = yield* createThread("other-owner");
    const ownerNodeId = NodeId.make("node:recovery:owner");
    yield* projections.apply({
      id: EventId.make("event:recovery:owner"),
      type: "node.updated",
      threadId,
      nodeId: ownerNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: ownerNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: ownerNodeId,
        kind: "root_turn",
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    });
    const cases = [
      { name: "direct", ownership: "direct", status: "active", ordinal: 2, included: true },
      { name: "owner", ownership: "owner", status: "active", ordinal: null, included: true },
      { name: "owner-only", ownership: "owner", status: "active", ordinal: 1, included: true },
      { name: "subagent", ownership: "subagent", status: "active", ordinal: 1, included: true },
      { name: "duplicate", ownership: "all", status: "active", ordinal: 1, included: true },
      { name: "roster", ownership: "direct", status: "idle", ordinal: 3, included: true },
      { name: "run", ownership: "owner", status: "idle", ordinal: 4, included: true },
      { name: "item", ownership: "subagent", status: "idle", ordinal: 5, included: true },
      { name: "waiting-run", ownership: "direct", status: "idle", ordinal: 6, included: true },
      { name: "settled", ownership: "all", status: "idle", ordinal: 7, included: false },
      { name: "unrelated", ownership: "none", status: "active", ordinal: 8, included: false },
      { name: "unrelated-run", ownership: "none", status: "idle", ordinal: 9, included: false },
    ] as const;
    for (const entry of cases) {
      const id = ProviderThreadId.make(`provider-thread:ownership:${entry.name}`);
      yield* putProviderThread(
        threadId,
        id,
        {
          appThreadId:
            entry.name === "owner-only"
              ? null
              : entry.ownership === "direct" || entry.ownership === "all"
                ? threadId
                : other,
          ownerNodeId:
            entry.ownership === "owner" || entry.ownership === "all" ? ownerNodeId : null,
          status: entry.status,
          firstRunOrdinal: entry.ordinal,
          lastRunOrdinal: entry.ordinal,
          pendingBackgroundTasks:
            entry.name === "roster"
              ? [{ taskId: "shell", description: "background", kind: "command" }]
              : [],
        },
        `event:${id}`,
      );
      if (entry.ownership === "subagent" || entry.ownership === "all") {
        for (const suffix of ["a", "b"]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, parent_node_id, provider, provider_thread_id, origin, status, updated_at, payload_json)
            VALUES (${`${id}:${suffix}`}, ${threadId}, ${ownerNodeId}, 'codex', ${id}, 'provider_native', 'completed', '', '{}')
          `;
        }
      }
      if (entry.name === "run" || entry.name === "unrelated-run") {
        yield* createRun(threadId, "waiting", { ordinal: entry.ordinal, providerThreadId: id });
      }
    }
    const waitingRunId = yield* createRun(threadId, "completed", {
      ordinal: 6,
      providerThreadId: ProviderThreadId.make("provider-thread:ownership:waiting-run"),
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, node_id, provider_thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('item:ownership', ${threadId}, ${waitingRunId}, ${ownerNodeId},
        ${ProviderThreadId.make("provider-thread:ownership:item")}, 1, 'assistant_message', 'waiting', '', '{}')
    `;
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const nodeStatements: typeof statements = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT provider_thread.payload_json")) statements.push(compiled);
      if (compiled[0].includes("SELECT node.payload_json")) nodeStatements.push(compiled);
      return Effect.succeed(statement);
    };
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.equal(nodeStatements.length, 1);
    const nodePlan = yield* sql.unsafe<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${nodeStatements[0]![0]}`,
      nodeStatements[0]![1],
    );
    assert.isTrue(
      nodePlan.some((r) => /^SEARCH node USING INDEX .*nodes_live_idx/.test(r.detail)),
      JSON.stringify(nodePlan),
    );
    assert.deepEqual(
      projection.providerThreads.map((row) => row.id),
      cases
        .filter((e) => e.included)
        .toSorted((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || a.name.localeCompare(b.name))
        .map((e) => ProviderThreadId.make(`provider-thread:ownership:${e.name}`)),
    );
    assert.equal(statements.length, 1);
    const plan = yield* sql.unsafe<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${statements[0]![0]}`,
      statements[0]![1],
    );
    assert.isFalse(
      plan.some((r) => /^SCAN provider_thread(?:$| )/.test(r.detail)),
      JSON.stringify(plan),
    );
    assert.isTrue(
      plan.some((r) => r.detail.includes("provider_threads_owner_idx")),
      JSON.stringify(plan),
    );
    assert.isFalse(
      plan.some((r) => /SEARCH (owner|n) USING INDEX .*nodes_thread/.test(r.detail)),
      JSON.stringify(plan),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("wakes the run whose subagent lost its shell past a wake cut before starting", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const threadId = yield* createThread("subagent-shell");
    const ptId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const sessionId = ProviderSessionId.make(`session:${threadId}`);
    yield* attachSession(threadId, sessionId);
    const settledRun = yield* createRun(threadId, "completed", { providerThreadId: ptId });
    yield* createRun(threadId, "starting", {
      ordinal: 2,
      providerThreadId: ptId,
      startedAt: null,
      completedAt: null,
    });
    yield* putProviderThread(threadId, ptId, {
      providerSessionId: sessionId,
      nativeThreadRef: nativeRef("native-thread"),
      firstRunOrdinal: 1,
      lastRunOrdinal: 2,
      pendingBackgroundTasks: [
        { taskId: "shell", description: "sleep 150", kind: "command", parentTaskId: "agent" },
      ],
    });
    yield* recovery.reconcile("startup");
    assert.deepEqual(
      yield* sql<{
        readonly effect_id: string;
      }>`SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}`,
      [{ effect_id: `effect:restart-continuation:${settledRun}` }],
    );
    assert.deepEqual(
      (yield* projections.getThreadProjection(threadId)).runs[0]?.restartCancelledBackgroundWork,
      [{ kind: "subagent", label: "sleep 150 (subagent agent)", id: "agent" }],
    );
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("wakes a settled run whose native subagent ran on its own provider thread", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("native-subagent");
    const parentPtId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const childPtId = ProviderThreadId.make(`provider-thread:${threadId}:child`);
    const sessionId = ProviderSessionId.make(`session:${threadId}`);
    const subagentId = NodeId.make(`node:${threadId}:subagent`);
    const sibling = yield* createThread("a-shared-session");
    yield* createRun(sibling, "completed");
    yield* attachSession(sibling, sessionId);
    yield* attachSession(threadId, sessionId);
    const settledRun = yield* createRun(threadId, "completed", { providerThreadId: parentPtId });
    yield* putProviderThread(
      threadId,
      parentPtId,
      {
        providerSessionId: sessionId,
        nativeThreadRef: nativeRef("native-thread"),
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
      },
      `event:${parentPtId}`,
    );
    yield* putProviderThread(
      threadId,
      childPtId,
      {
        appThreadId: ThreadId.make(`${threadId}:child`),
        providerSessionId: sessionId,
        nativeThreadRef: nativeRef("agent-thread"),
      },
      `event:${childPtId}`,
    );
    const subagent = makeSubagent(threadId, subagentId, now, {
      runId: settledRun,
      origin: "provider_native",
      providerThreadId: childPtId,
      nativeTaskRef: nativeRef("call_1:agent-thread"),
      prompt: "audit src",
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: subagent,
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent-item`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make(`item:${threadId}:subagent`),
        threadId,
        runId: settledRun,
        nodeId: subagentId,
        providerThreadId: childPtId,
        providerTurnId: null,
        nativeItemRef: nativeRef("call_1:agent-thread"),
        parentItemId: null,
        ordinal: 1,
        type: "subagent",
        title: "audit",
        subagentId,
        origin: "provider_native",
        driver,
        providerInstanceId,
        childThreadId: null,
        prompt: "audit src",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* recovery.reconcile("startup");
    assert.deepEqual(
      yield* sql<{
        readonly effect_id: string;
      }>`SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}`,
      [{ effect_id: `effect:restart-continuation:${settledRun}` }],
    );
    assert.deepEqual(
      (yield* projections.getThreadProjection(threadId)).runs[0]?.restartCancelledBackgroundWork,
      [
        {
          kind: "subagent",
          label: "audit (id agent-thread)",
          id: TurnItemId.make(`item:${threadId}:subagent`),
        },
      ],
    );
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("startup ends the provider turn of a native child root it cancels", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const now = yield* DateTime.now;
    const parentThreadId = yield* createThread("native-child-root-turn-parent");
    const threadId = yield* createThread("native-child-root-turn");
    const rootNodeId = NodeId.make(`node:${threadId}:thread-root`);
    const ptId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const turnId = ProviderTurnId.make(`provider-turn:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:root`),
      type: "node.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: false,
        providerThreadId: ptId,
        providerTurnId: turnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:provider-turn`),
      type: "provider-turn.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: turnId,
        providerThreadId: ptId,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${parentThreadId}:subagent`),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: makeSubagent(parentThreadId, NodeId.make(`node:${parentThreadId}:subagent`), now, {
        origin: "provider_native",
        providerThreadId: ptId,
        childThreadId: threadId,
        prompt: "sleep 300",
      }),
    });
    yield* recovery.reconcile("startup");
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      {
        root: projection.nodes.find((n) => n.id === rootNodeId)?.status,
        providerTurn: projection.providerTurns.find((t) => t.id === turnId)?.status,
      },
      { root: "cancelled", providerTurn: "cancelled" },
    );
  }).pipe(Effect.provide(layerRecoveryTest)),
);
