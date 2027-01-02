import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
} from "@cheche/contracts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

declare module "node:sqlite" {
  interface StatementSync {
    // Node 26 has this; @types/node 24 does not declare it yet.
    stat(counter: "vmStep"): number;
  }
}

const instanceId = ProviderInstanceId.make("codex");
const codexDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const nativeRef = (nativeId: string) => ({
  driver: codexDriver,
  nativeId,
  strength: "strong" as const,
});

const adapter = {
  instanceId,
  driver: codexDriver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die(new Error("No provider process needed for metadata controls")),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const makeTestLayer = (testAdapter = adapter) =>
  Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "control-reads" },
      ProviderAdapterRegistry.layerFromAdapters([testAdapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
const layerTest = makeTestLayer();
const layerQuestionTest = DelegatedTaskQuestionReactor.layer.pipe(Layer.provideMerge(layerTest));
const layerLiveSessionTest = makeTestLayer({
  ...adapter,
  openSession: ({ providerSessionId, runtimePolicy }) =>
    Effect.map(
      DateTime.now,
      (now) =>
        ({
          instanceId,
          driver: codexDriver,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver: codexDriver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: runtimePolicy.cwd,
            model: modelSelection.model,
            capabilities: CodexProviderCapabilitiesV2,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.never,
        }) as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime,
    ),
});

const createThread = (
  threadId: ThreadId,
  opts: {
    readonly title?: string;
    readonly projectId?: string;
    readonly interactionMode?: "default" | "plan";
    readonly createdBy?: "user" | "agent";
    readonly creationSource?: "web" | "mcp";
    readonly commandId?: string;
    readonly importedNativeThread?: { readonly ref: ReturnType<typeof nativeRef> };
  } = {},
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(opts.commandId ?? `create:${threadId}`),
      threadId,
      projectId: ProjectId.make(opts.projectId ?? `project:${threadId}`),
      title: opts.title ?? threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: opts.interactionMode ?? "default",
      branch: null,
      worktreePath: null,
      createdBy: opts.createdBy ?? "user",
      creationSource: opts.creationSource ?? "web",
      ...(opts.importedNativeThread === undefined
        ? {}
        : { importedNativeThread: opts.importedNativeThread }),
    }),
  );

const dispatchMessage = (
  threadId: ThreadId,
  id: string,
  text: string,
  mode: "start_immediately" | "defer_start" = "defer_start",
  by: { readonly createdBy?: "user" | "agent"; readonly creationSource?: "web" | "mcp" } = {},
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(id),
      threadId,
      messageId: MessageId.make(id),
      text,
      attachments: [],
      dispatchMode: { type: mode },
      createdBy: by.createdBy ?? "user",
      creationSource: by.creationSource ?? "web",
    }),
  );

const attachSession = (
  threadId: ThreadId,
  id: ProviderSessionId,
  now: DateTime.Utc,
  model = modelSelection.model,
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`session:${threadId}:${id}`),
      type: "provider-session.attached",
      threadId,
      occurredAt: now,
      payload: {
        id,
        driver: codexDriver,
        providerInstanceId: instanceId,
        status: "ready",
        cwd: "/repo",
        model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    }),
  );

const putProviderThread = (
  threadId: ThreadId,
  id: ProviderThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`pt:${threadId}:${id}`),
      type: "provider-thread.updated",
      threadId,
      driver: codexDriver,
      providerInstanceId: instanceId,
      occurredAt: now,
      payload: {
        id,
        driver: codexDriver,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        ...overrides,
      },
    }),
  );

const putRun = (
  threadId: ThreadId,
  id: RunId,
  ordinal: number,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Run> = {},
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`run:${threadId}:${id}`),
      type: "run.created",
      threadId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        ordinal,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${id}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
        ...overrides,
      },
    }),
  );

const putAttempt = (
  threadId: ThreadId,
  id: RunAttemptId,
  runId: RunId,
  rootNodeId: NodeId,
  providerThreadId: ProviderThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2RunAttempt> = {},
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`attempt:${id}`),
      type: "run-attempt.created",
      threadId,
      occurredAt: now,
      payload: {
        id,
        runId,
        attemptOrdinal: 1,
        rootNodeId,
        providerInstanceId: instanceId,
        providerThreadId,
        providerTurnId: null,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
        ...overrides,
      },
    }),
  );

const putTurn = (
  threadId: ThreadId,
  id: ProviderTurnId,
  providerThreadId: ProviderThreadId,
  nodeId: NodeId,
  runAttemptId: RunAttemptId | null,
  ordinal: number,
  now: DateTime.Utc,
  status: "running" | "completed" = "running",
  turnNativeRef: ReturnType<typeof nativeRef> | null = null,
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`turn:${id}`),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        providerThreadId,
        nodeId,
        runAttemptId,
        nativeTurnRef: turnNativeRef,
        ordinal,
        status,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
      },
    }),
  );

const putNode = (
  threadId: ThreadId,
  id: NodeId,
  kind: "root_turn" | "tool_call" | "assistant_message" | "user_input_request",
  status: "waiting" | "running" | "completed",
  now: DateTime.Utc,
  extras: {
    readonly runId?: RunId | null;
    readonly rootNodeId?: NodeId;
    readonly parentNodeId?: NodeId | null;
    readonly runtimeRequestId?: RuntimeRequestId | null;
    readonly providerThreadId?: ProviderThreadId | null;
  } = {},
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`node:${id}`),
      type: "node.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: extras.runId ?? null,
        parentNodeId: extras.parentNodeId ?? null,
        rootNodeId: extras.rootNodeId ?? id,
        kind,
        status,
        countsForRun: false,
        providerThreadId: extras.providerThreadId ?? null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: extras.runtimeRequestId ?? null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: status === "completed" ? now : null,
      },
    }),
  );

const putRequest = (
  threadId: ThreadId,
  id: RuntimeRequestId,
  nodeId: NodeId,
  kind: OrchestrationV2RuntimeRequest["kind"],
  status: "pending" | "resolved",
  now: DateTime.Utc,
  responseCapability: OrchestrationV2RuntimeRequest["responseCapability"],
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`request:${id}:${status}`),
      type: "runtime-request.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status,
        responseCapability,
        createdAt: now,
        resolvedAt: status === "resolved" ? now : null,
      },
    }),
  );

const putUserInputItem = (
  threadId: ThreadId,
  id: TurnItemId,
  nodeId: NodeId,
  requestId: RuntimeRequestId,
  ordinal: number,
  now: DateTime.Utc,
  questionIds: ReadonlyArray<string>,
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`item:${id}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id,
        threadId,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        questions: questionIds.map((q) => ({ id: q, header: q, question: q, options: [] })),
      },
    }),
  );

const delegateTask = (
  parentThreadId: ThreadId,
  parentRun: OrchestrationV2Run,
  task: string,
  completionWake: "settled_only" | "always",
  commandId: string,
) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(commandId),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      completionWake,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    }),
  );

it.effect.each([
  { type: "provider.switch", active: true, selectionChange: "instance" },
  { type: "provider.switch", active: false, selectionChange: "instance" },
  { type: "thread.model-selection.set", active: true, selectionChange: "next-turn" },
  { type: "thread.model-selection.set", active: true, selectionChange: "restart" },
] as const)("$type $selectionChange (active=$active)", ({ type, active, selectionChange }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threadId = ThreadId.make("thread:instance-switch");
    const now = yield* DateTime.now;
    const sessionId = ProviderSessionId.make("session:instance-switch");
    const ptId = ProviderThreadId.make("provider-thread:instance-switch");
    const runId = RunId.make("run:instance-switch");
    const nodeId = NodeId.make("node:instance-switch");
    const attemptId = RunAttemptId.make("attempt:instance-switch");
    yield* createThread(threadId, { title: "Instance switch" });
    yield* attachSession(threadId, sessionId, now);
    yield* putProviderThread(threadId, ptId, now, {
      providerSessionId: sessionId,
      nativeThreadRef: nativeRef("native:instance-switch"),
    });
    if (active) {
      yield* putRun(threadId, runId, 1, now, {
        providerThreadId: ptId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
      });
      yield* putTurn(
        threadId,
        ProviderTurnId.make("provider-turn:instance-switch"),
        ptId,
        nodeId,
        attemptId,
        1,
        now,
        "running",
        nativeRef("native:turn"),
      );
    }
    const before = yield* projections.getThreadProjection(threadId);
    const sequence = yield* orchestrator.getThreadEventSequence(threadId);
    const commandId = CommandId.make("switch-instance");
    const target = {
      instanceId:
        selectionChange === "instance" ? ProviderInstanceId.make("codex-other") : instanceId,
      model: selectionChange === "instance" ? modelSelection.model : "gpt-6",
    };
    const outcome = yield* orchestrator
      .dispatch({ type, commandId, threadId, modelSelection: target })
      .pipe(Effect.result);
    const after = yield* projections.getThreadProjection(threadId);
    if (active && selectionChange !== "next-turn") {
      assert.deepEqual(after, before);
      assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
      assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
      assert.ok(Result.isFailure(outcome));
      assert.instanceOf(outcome.failure, Orchestrator.OrchestratorProviderSelectionBusyError);
    } else {
      assert.ok(Result.isSuccess(outcome));
      assert.deepEqual(after.thread.modelSelection, target);
      assert.equal(after.thread.providerInstanceId, target.instanceId);
      assert.deepEqual(after.runs, before.runs);
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "instance-switch" },
          ProviderAdapterRegistry.layerFromAdapters([
            {
              ...adapter,
              planSelectionTransition: () =>
                Effect.succeed(
                  selectionChange === "restart"
                    ? { type: "restart_session" as const }
                    : { type: "apply_on_next_turn" as const },
                ),
            },
            { ...adapter, instanceId: ProviderInstanceId.make("codex-other") },
          ]),
          { databaseLayer: layerDatabase, runEffectWorker: false },
        ),
      ),
    ),
  ),
);

it.effect("records approval feedback and gates tool overrides on active work", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:approval-feedback");
    const sessionId = ProviderSessionId.make("session:approval-feedback");
    yield* createThread(threadId, { title: "Parent" });
    yield* attachSession(threadId, sessionId, now);
    for (const name of ["child", "other"]) {
      yield* putRequest(
        threadId,
        RuntimeRequestId.make(name),
        NodeId.make(`node:${name}`),
        "command",
        "pending",
        now,
        {
          type: "live",
          providerSessionId: sessionId,
          supportsFeedback: name === "child",
        },
      );
    }
    const feedback = "Run it in a safer manner.";
    for (const [i, invalid] of [
      { requestId: RuntimeRequestId.make("other"), decision: "decline" as const, feedback },
      { requestId: RuntimeRequestId.make("child"), decision: "accept" as const, feedback },
      { requestId: RuntimeRequestId.make("child"), decision: "decline" as const, feedback: "  " },
    ].entries()) {
      const cmdId = CommandId.make(`invalid-feedback:${i}`);
      assert.isTrue(
        Result.isFailure(
          yield* orchestrator
            .dispatch({ type: "runtime-request.respond", commandId: cmdId, threadId, ...invalid })
            .pipe(Effect.result),
        ),
      );
      assert.deepEqual(yield* outbox.listByCommandId(cmdId), []);
    }
    const cmdId = CommandId.make("respond:approval-feedback");
    yield* orchestrator.dispatch({
      type: "runtime-request.respond",
      commandId: cmdId,
      threadId,
      requestId: RuntimeRequestId.make("child"),
      decision: "decline",
      feedback,
    });
    const projection = yield* projections.getThreadProjection(threadId);
    assert.equal(projection.runtimeRequests.find((r) => r.id === "child")?.feedback, feedback);
    assert.equal(projection.runtimeRequests.find((r) => r.id === "other")?.status, "pending");
    assert.equal(projection.messages.at(-1)?.text, feedback);
    assert.ok(
      (yield* projections.getTimelinePage(threadId, { limit: 20, view: "messages" })).items.some(
        ({ item }) => item.type === "user_message" && item.messageId === "approval-feedback:child",
      ),
    );
    assert.equal(projection.runs.length, 0);
    assert.deepEqual(
      (yield* outbox.listByCommandId(cmdId)).map((e) => e.request),
      [
        {
          type: "runtime-request.respond",
          providerSessionId: sessionId,
          requestId: RuntimeRequestId.make("child"),
          decision: "decline",
          feedback,
        },
      ],
    );

    // Tool overrides refuse while a request is pending, detach once resolved, and no-op when unchanged.
    const setOverrides = (id: string) =>
      orchestrator.dispatch({
        type: "thread.tool-overrides.set",
        commandId: CommandId.make(id),
        threadId,
        toolOverrides: { mcpServers: { github: true } },
      });
    assert.isTrue(Result.isFailure(yield* setOverrides("tool-overrides:busy").pipe(Effect.result)));
    assert.deepEqual(yield* outbox.listByCommandId(CommandId.make("tool-overrides:busy")), []);
    yield* putRequest(
      threadId,
      RuntimeRequestId.make("other"),
      NodeId.make("node:other"),
      "command",
      "resolved",
      now,
      {
        type: "live",
        providerSessionId: sessionId,
        supportsFeedback: false,
      },
    );
    yield* setOverrides("tool-overrides:changed");
    assert.deepEqual((yield* projections.getThreadProjection(threadId)).thread.toolOverrides, {
      mcpServers: { github: true },
    });
    assert.deepEqual(
      (yield* outbox.listByCommandId(CommandId.make("tool-overrides:changed"))).map(
        (e) => e.request,
      ),
      [{ type: "provider-session.detach", providerSessionId: sessionId, detail: "Tools changed." }],
    );
    yield* setOverrides("tool-overrides:unchanged");
    assert.deepEqual(yield* outbox.listByCommandId(CommandId.make("tool-overrides:unchanged")), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "marks never-visited completion unread and keeps future snooze untouched on mark-unread",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:completion-watermark");
      yield* createThread(threadId, { title: "Background task" });
      assert.isNull((yield* projections.getThreadShell(threadId))?.lastVisitedAt);
      yield* TestClock.adjust("1 second");
      const dispatchedAt = yield* DateTime.now;
      yield* dispatchMessage(threadId, "first-completion", "Run in background", "defer_start", {
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-completion"),
        threadId,
        runId: (yield* projections.getThreadProjection(threadId)).runs[0]!.id,
      });
      const ended = yield* projections.getThreadShell(threadId);
      assert.ok(ended?.lastVisitedAt && ended.latestRunCompletedAt);
      assert.equal(
        DateTime.toEpochMillis(ended.lastVisitedAt),
        DateTime.toEpochMillis(dispatchedAt) - 1,
      );
      assert.isAbove(
        DateTime.toEpochMillis(ended.latestRunCompletedAt),
        DateTime.toEpochMillis(ended.lastVisitedAt),
      );

      yield* TestClock.adjust("1 second");
      yield* dispatchMessage(threadId, "second-completion", "Run again", "defer_start", {
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.deepEqual(
        (yield* projections.getThreadShell(threadId))?.lastVisitedAt,
        ended.lastVisitedAt,
      );
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("interrupt-second-completion"),
        threadId,
        runId: (yield* projections.getThreadProjection(threadId)).runs[1]!.id,
      });
      const secondCompletedAt = (yield* projections.getThreadShell(threadId))?.latestRunCompletedAt;
      assert.ok(secondCompletedAt);

      const snoozedUntil = DateTime.add(yield* DateTime.now, { minutes: 60 });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze-wm"),
        threadId,
        snoozedUntil: DateTime.formatIso(snoozedUntil),
      });
      yield* TestClock.adjust("1 minute");
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("visit-wm"),
        threadId,
        visitedAt: DateTime.formatIso(yield* DateTime.now),
      });
      const visited = yield* projections.getThread(threadId);
      assert.isNotNull(visited.snoozedUntil);
      yield* orchestrator.dispatch({
        type: "thread.mark-unread",
        commandId: CommandId.make("unread-wm"),
        threadId,
      });
      assert.deepEqual(yield* projections.getThread(threadId), {
        ...visited,
        lastVisitedAt: DateTime.subtract(secondCompletedAt, { milliseconds: 1 }),
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "dispatches metadata, queue resume, and request controls without hydrating unrelated history",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:control-dispatch");
      const now = yield* DateTime.now;
      const iso = DateTime.formatIso(now);
      yield* createThread(threadId, { title: "Before" });
      for (const enabled of [false, true]) {
        yield* orchestrator.dispatch({
          type: "thread.auto-settle.set",
          commandId: CommandId.make(`auto-settle-${enabled}`),
          threadId,
          enabled,
        });
        assert.equal(
          (yield* projections.getThreadProjection(threadId)).thread.autoSettleDisabledAt == null,
          enabled,
        );
        assert.equal(
          (yield* projections.getThreadShell(threadId))?.autoSettleDisabledAt == null,
          enabled,
        );
      }
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json) VALUES ('obsolete', ${threadId}, NULL, NULL, 'assistant', 0, ${iso}, ${iso}, '{"obsolete":true}')`;
      assert.equal((yield* Effect.exit(projections.getThreadProjection(threadId)))._tag, "Failure");
      yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'user' WHERE message_id = 'obsolete'`;
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-empty"),
        threadId,
      });
      yield* sql`UPDATE orchestration_v2_projection_messages SET role = 'assistant' WHERE message_id = 'obsolete'`;
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("mode"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("model"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-6" },
      });
      const sessionId = ProviderSessionId.make("session:control-dispatch");
      yield* attachSession(threadId, sessionId, now, "gpt-6");

      for (const mode of ["live", "message"] as const) {
        const requestId = RuntimeRequestId.make(`request:${mode}`);
        const nodeId = NodeId.make(`node:${mode}`);
        yield* putRequest(
          threadId,
          requestId,
          nodeId,
          "user_input",
          "pending",
          now,
          mode === "live" ? { type: "live", providerSessionId: sessionId } : { type: "message" },
        );
        yield* putNode(threadId, nodeId, "user_input_request", "waiting", now, {
          runtimeRequestId: requestId,
        });
        yield* putUserInputItem(
          threadId,
          TurnItemId.make(`item:${mode}`),
          nodeId,
          requestId,
          mode === "live" ? 1 : 2,
          now,
          ["text", "list", "codex", "invalid"],
        );
        const answers = { text: "Blue", list: ["Red"], codex: { answers: ["Green"] } };
        const normalized = { ...answers, codex: ["Green"] };
        if (mode === "live") {
          const pending = yield* projections.getRuntimeResponseContext(threadId, requestId);
          const seq = yield* orchestrator.getThreadEventSequence(threadId);
          for (const [i, value] of [
            null,
            42,
            { choice: "Blue" },
            ["Blue", 42],
            { answers: [42] },
          ].entries()) {
            const cmdId = CommandId.make(`invalid-answer:${i}`);
            assert.isTrue(
              Result.isFailure(
                yield* orchestrator
                  .dispatch({
                    type: "runtime-request.respond",
                    commandId: cmdId,
                    threadId,
                    requestId,
                    answers: { ...answers, invalid: value },
                  })
                  .pipe(Effect.result),
              ),
            );
            assert.deepEqual(
              yield* projections.getRuntimeResponseContext(threadId, requestId),
              pending,
            );
            assert.equal(yield* orchestrator.getThreadEventSequence(threadId), seq);
            assert.deepEqual(yield* outbox.listByCommandId(cmdId), []);
          }
          yield* orchestrator.dispatch({
            type: "thread.snooze",
            commandId: CommandId.make("snooze-live"),
            threadId,
            snoozedUntil: "2099-07-25T09:00:00.000Z",
          });
        }
        yield* orchestrator.dispatch(
          mode === "live"
            ? {
                type: "runtime-request.respond",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
                answers,
              }
            : {
                type: "thread.user-input.dismiss",
                commandId: CommandId.make(`respond:${mode}`),
                threadId,
                requestId,
              },
        );
        const response = yield* projections.getRuntimeResponseContext(threadId, requestId);
        assert.equal(response.request?.status, "resolved");
        assert.equal(response.node?.status, mode === "live" ? "completed" : "cancelled");
        if (mode === "live") {
          assert.isNull((yield* projections.getThread(threadId)).snoozedUntil);
          assert.deepEqual(response.request?.answers, normalized);
          assert.deepEqual(
            (yield* outbox.listByCommandId(CommandId.make("respond:live"))).map((e) => e.request),
            [
              {
                type: "runtime-request.respond",
                providerSessionId: sessionId,
                requestId,
                answers: normalized,
              },
            ],
          );
        }
      }
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("ws"),
        threadId,
        worktreePath: "/new-repo",
      });
      const thread = yield* projections.getThread(threadId);
      assert.equal(thread.title, "After");
      assert.equal(thread.modelSelection.model, "gpt-6");
      assert.equal(thread.runtimeMode, "approval-required");
      assert.deepEqual(
        (yield* projections.getThreadProviderContext(threadId)).providerSessions,
        [],
      );

      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id, type, status, ordinal, updated_at, payload_json) VALUES ('obsolete-output', ${threadId}, NULL, NULL, NULL, NULL, 'command_execution', 'completed', 900, ${iso}, '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_plans (plan_id, thread_id, run_id, node_id, kind, status, payload_json) VALUES ('obsolete-plan', ${threadId}, NULL, 'old-node', 'proposed', 'completed', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_context_handoffs (context_handoff_id, thread_id, target_run_id, to_provider_thread_id, strategy, status, updated_at, payload_json) VALUES ('obsolete-handoff', ${threadId}, 'old-run', 'old-pt', 'full_thread_summary', 'ready', ${iso}, '{"obsolete":true}')`;
      for (const status of [
        "resolved_native",
        "resolved_portable",
        "failed",
        "consumed",
        "superseded",
      ]) {
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers (context_transfer_id, source_thread_id, target_thread_id, target_run_id, type, status, updated_at, payload_json) VALUES (${`obsolete-transfer:${status}`}, 'old-source', ${threadId}, NULL, 'merge_back', ${status}, ${iso}, '{"obsolete":true}')`;
      }
      assert.equal(
        (yield* Effect.exit(projections.getThreadRecords(threadId, ["contextTransfers"])))._tag,
        "Failure",
      );
      yield* dispatchMessage(threadId, "fresh-input", "Continue");
      assert.isAbove(
        (yield* projections.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["user_message"],
        })).turnItems.at(-1)!.ordinal,
        900,
      );
      yield* sql`DELETE FROM orchestration_v2_projection_context_transfers WHERE target_thread_id = ${threadId}`;
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("archive-old"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete-old"),
        threadId,
      });
      assert.isNotNull((yield* projections.getThread(threadId)).deletedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "preserves projection read failure cause, refuses unknown answer keys, and avoids reading history for snooze/unused-delete",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const iso = DateTime.formatIso(now);

      const unreadableQueue = ThreadId.make("thread:unreadable-queue");
      const unreadableRequest = ThreadId.make("thread:unreadable-request");
      for (const t of [unreadableQueue, unreadableRequest]) yield* createThread(t);
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json) VALUES ('unreadable-run', ${unreadableQueue}, 1, 'codex', 'queued', ${iso}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json) VALUES ('request:unreadable', ${unreadableRequest}, 'node:unreadable', 'user-input', 'pending', ${iso}, '{}')`;
      for (const command of [
        {
          type: "queue.resume",
          commandId: CommandId.make("resume-unreadable"),
          threadId: unreadableQueue,
        },
        {
          type: "thread.user-input.dismiss",
          commandId: CommandId.make("dismiss-unreadable"),
          threadId: unreadableRequest,
          requestId: RuntimeRequestId.make("request:unreadable"),
        },
      ] as const) {
        const failure = yield* orchestrator.dispatch(command).pipe(Effect.flip);
        assert.instanceOf(failure, Orchestrator.OrchestratorProjectionError);
        assert.instanceOf(failure.cause, ProjectionStore.ProjectionStoreReadError);
      }

      // Unknown question id is rejected without emitting an effect.
      const unknownThread = ThreadId.make("thread:unknown-answer-key");
      const sessionId = ProviderSessionId.make("session:unknown-answer-key");
      const requestId = RuntimeRequestId.make("request:unknown-answer-key");
      const nodeId = NodeId.make("node:unknown-answer-key");
      const questionId = "Should I restart Helium?";
      yield* createThread(unknownThread);
      yield* attachSession(unknownThread, sessionId, now);
      yield* putRequest(unknownThread, requestId, nodeId, "user_input", "pending", now, {
        type: "live",
        providerSessionId: sessionId,
      });
      yield* putNode(unknownThread, nodeId, "user_input_request", "waiting", now, {
        runtimeRequestId: requestId,
      });
      yield* putUserInputItem(
        unknownThread,
        TurnItemId.make("item:unknown-answer-key"),
        nodeId,
        requestId,
        1,
        now,
        [questionId],
      );
      const badCmd = CommandId.make("respond-unknown-answer-key");
      assert.isTrue(
        Result.isFailure(
          yield* orchestrator
            .dispatch({
              type: "runtime-request.respond",
              commandId: badCmd,
              threadId: unknownThread,
              requestId,
              answers: { [`"${questionId}"`]: "Continue" },
            })
            .pipe(Effect.result),
        ),
      );
      assert.equal(
        (yield* projections.getRuntimeRequest(unknownThread, requestId))?.status,
        "pending",
      );
      assert.deepEqual(yield* outbox.listByCommandId(badCmd), []);

      // Snooze skips obsolete finished runs/answered requests; onlyIfUnused delete skips undecodable messages.
      const snoozeThread = ThreadId.make("thread:snooze-long-history");
      yield* createThread(snoozeThread);
      yield* dispatchMessage(snoozeThread, "start-snooze", "Work", "start_immediately");
      yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json) VALUES ('obsolete-run', ${snoozeThread}, 0, 'codex', 'completed', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json) VALUES ('obsolete-request', ${snoozeThread}, 'old-node', 'command', 'resolved', '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("snooze-lh"),
        threadId: snoozeThread,
        snoozedUntil: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
      });
      assert.isNotNull((yield* projections.getThread(snoozeThread)).snoozedUntil);

      const sideChat = ThreadId.make("thread:close-used-side-chat");
      yield* createThread(sideChat);
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, role, streaming, created_at, updated_at, payload_json) VALUES ('undecodable-message', ${sideChat}, 'user', 0, '2026-01-01', '2026-01-01', '{"obsolete":true}')`;
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("close-used-side-chat"),
        threadId: sideChat,
        onlyIfUnused: true,
      });
      assert.isNull((yield* projections.getThread(sideChat)).deletedAt);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "implements an omitted proposed plan and settles only the stopped run's background work once",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const planThread = ThreadId.make("thread:implement-plan");
      const planId = PlanId.make("plan:implement-plan");
      yield* createThread(planThread, { interactionMode: "plan" });
      yield* projections.apply({
        id: EventId.make("plan:implement-plan"),
        type: "plan.updated",
        threadId: planThread,
        occurredAt: now,
        payload: {
          id: planId,
          threadId: planThread,
          runId: null,
          nodeId: NodeId.make("node:implement-plan"),
          kind: "proposed_plan",
          status: "active",
          markdown: "# Plan",
        },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("implement-plan"),
        threadId: planThread,
        messageId: MessageId.make("implement-plan-input"),
        text: "Implement the plan.",
        attachments: [],
        sourcePlanRef: { threadId: planThread, planId },
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      assert.equal((yield* projections.getPlan(planThread, planId))?.status, "completed");

      const threadId = ThreadId.make("thread:settle-binding");
      const ptId = ProviderThreadId.make("provider-thread:settle-binding");
      yield* createThread(threadId);
      yield* putProviderThread(threadId, ptId, now, { lastRunOrdinal: 2 });
      const commandItem = (ordinal: number) =>
        TurnItemId.make(`turn-item:settle-binding:${ordinal}`);
      for (const ordinal of [1, 2]) {
        const runId = RunId.make(`run:settle-binding:${ordinal}`);
        const attemptId = RunAttemptId.make(`attempt:settle-binding:${ordinal}`);
        const nodeId = NodeId.make(`node:settle-binding:${ordinal}`);
        const turnId = ProviderTurnId.make(`provider-turn:settle-binding:${ordinal}`);
        yield* putRun(threadId, runId, ordinal, now, {
          providerThreadId: ptId,
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "completed",
          completedAt: now,
        });
        yield* putAttempt(threadId, attemptId, runId, nodeId, ptId, now, {
          providerTurnId: turnId,
        });
        yield* putTurn(threadId, turnId, ptId, nodeId, attemptId, ordinal, now, "completed");
        yield* projections.apply({
          id: EventId.make(`settle-binding:item:${ordinal}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: commandItem(ordinal),
            threadId,
            runId,
            nodeId,
            providerThreadId: ptId,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: ordinal * 10,
            status: "running",
            title: `bg ${ordinal}`,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "command_execution",
            input: `sleep ${ordinal}`,
          },
        });
      }
      const statuses = Effect.map(projections.getThreadProjection(threadId), (p) =>
        p.turnItems
          .flatMap((i) => (i.type === "command_execution" ? [`${i.id}:${i.status}`] : []))
          .toSorted(),
      );
      const settle = {
        type: "thread.background-work.settle",
        commandId: CommandId.make("stop-run-1"),
        threadId,
        providerThreadId: ptId,
        providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
      } as const;
      yield* orchestrator.dispatch(settle);
      assert.deepEqual(yield* statuses, [
        `${commandItem(1)}:interrupted`,
        `${commandItem(2)}:running`,
      ]);
      const repeat = { ...settle, commandId: CommandId.make("stop-run-1-again") };
      assert.lengthOf((yield* orchestrator.dispatch(repeat)).storedEvents, 0);
      yield* projections.apply({
        id: EventId.make("settle-binding:item:late"),
        type: "turn-item.updated",
        threadId,
        runId: RunId.make("run:settle-binding:1"),
        occurredAt: now,
        payload: {
          id: commandItem(3),
          threadId,
          runId: RunId.make("run:settle-binding:1"),
          nodeId: NodeId.make("node:settle-binding:1"),
          providerThreadId: ptId,
          providerTurnId: ProviderTurnId.make("provider-turn:settle-binding:1"),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 30,
          status: "running",
          title: "late",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "command_execution",
          input: "sleep 3",
        },
      });
      assert.lengthOf((yield* orchestrator.dispatch(repeat)).storedEvents, 0);
      assert.deepEqual(yield* statuses, [
        `${commandItem(1)}:interrupted`,
        `${commandItem(2)}:running`,
        `${commandItem(3)}:running`,
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop ends a stuck native subagent sharing the parent's live session", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:stuck-native");
    const childThreadId = ThreadId.make("thread:stuck-native-child");
    const sessionId = ProviderSessionId.make("session:stuck-native");
    const ptId = ProviderThreadId.make("provider-thread:stuck-native");
    const childPtId = ProviderThreadId.make("provider-thread:stuck-native-child");
    const turnId = ProviderTurnId.make("provider-turn:stuck-native");
    const runId = RunId.make("run:stuck-native");
    const attemptId = RunAttemptId.make("attempt:stuck-native");
    const nodeId = NodeId.make("node:stuck-native");
    const subagentId = NodeId.make("node:stuck-native-subagent");
    yield* createThread(threadId);
    yield* sessions.open({
      threadId,
      providerSessionId: sessionId,
      modelSelection,
      runtimePolicy: { cwd: process.cwd(), runtimeMode: "full-access", interactionMode: "default" },
    });
    yield* putProviderThread(threadId, ptId, now, {
      providerSessionId: sessionId,
      firstRunOrdinal: null,
      lastRunOrdinal: null,
    });
    yield* putProviderThread(threadId, childPtId, now, {
      appThreadId: childThreadId,
      providerSessionId: sessionId,
      firstRunOrdinal: null,
      lastRunOrdinal: null,
    });
    yield* putRun(threadId, runId, 1, now, {
      providerThreadId: ptId,
      rootNodeId: nodeId,
      activeAttemptId: attemptId,
      status: "completed",
      completedAt: now,
    });
    yield* putAttempt(threadId, attemptId, runId, nodeId, ptId, now, { providerTurnId: turnId });
    yield* putTurn(threadId, turnId, ptId, nodeId, attemptId, 1, now, "completed");
    const sub = {
      threadId,
      runId,
      origin: "provider_native" as const,
      driver: codexDriver,
      providerInstanceId: instanceId,
      providerThreadId: childPtId,
      childThreadId,
      prompt: "",
      title: "worker",
      model: null,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* projections.apply({
      id: EventId.make("stuck-native:sub"),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...sub,
        id: subagentId,
        parentNodeId: nodeId,
        createdBy: "agent",
        nativeTaskRef: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("stuck-native:item"),
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload: {
        ...sub,
        id: TurnItemId.make("turn-item:stuck-native"),
        type: "subagent",
        subagentId,
        nodeId: subagentId,
        providerTurnId: turnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 10,
      },
    });
    yield* orchestrator.dispatch({
      type: "thread.background-work.settle",
      commandId: CommandId.make("stop-stuck-native"),
      threadId,
      providerThreadId: ptId,
      providerTurnId: turnId,
    });
    assert.deepEqual(
      (yield* projections.getThreadProjection(threadId)).turnItems.flatMap((i) =>
        i.type === "subagent" ? [i.status] : [],
      ),
      ["interrupted"],
    );
  }).pipe(Effect.provide(layerLiveSessionTest)),
);

it.effect(
  "wakes parent once for delegated task questions, drops stale wakes, and upgrades wait policy without reading old messages",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const eventSink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const parentThreadId = ThreadId.make("thread:question-parent");
      yield* createThread(parentThreadId, { projectId: "project:question" });
      yield* dispatchMessage(
        parentThreadId,
        "start-question-parent",
        "Delegate",
        "start_immediately",
      );
      const parentRun = (yield* projections.getThreadProjection(parentThreadId)).runs[0]!;
      yield* delegateTask(
        parentThreadId,
        parentRun,
        "Research the sources",
        "settled_only",
        "delegate-q",
      );
      const task = (yield* projections.getThreadProjection(parentThreadId)).subagents[0]!;
      const childRun = (yield* projections.getThreadRecords(task.childThreadId!, ["runs"]))
        .runs[0]!;
      const reqEvent = (
        id: string,
        cap: "live" | "message" = "message",
        kind: "user_input" | "command" = "user_input",
        run = childRun,
      ) =>
        ({
          id: EventId.make(`event:${id}`),
          type: "runtime-request.updated",
          threadId: task.childThreadId!,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: RuntimeRequestId.make(`request:${id}`),
            nodeId: run.rootNodeId!,
            providerTurnId: null,
            nativeRequestRef: null,
            kind,
            status: "pending",
            responseCapability:
              cap === "live"
                ? { type: "live", providerSessionId: ProviderSessionId.make("session:q") }
                : { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        }) satisfies OrchestrationV2DomainEvent;
      const question = reqEvent("q", "live");
      const asyncQ = reqEvent("async-q");
      const answered = reqEvent("answered", "live");
      const approval = reqEvent("approval", "message", "command");
      yield* eventSink.write({ events: [question, asyncQ, answered, approval] });

      const notifications = Effect.map(projections.getThreadProjection(parentThreadId), (p) =>
        p.messages.filter((m) => m.notification !== undefined),
      );
      yield* reactor.handle(question);
      assert.lengthOf(yield* notifications, 0);
      yield* reactor.handle(asyncQ);
      yield* reactor.handle(asyncQ);
      yield* reactor.handle(answered);
      yield* eventSink.write({
        events: [
          {
            ...answered,
            id: EventId.make("event:answered-resolved"),
            payload: { ...answered.payload, status: "resolved", resolvedAt: now },
          },
        ],
      });
      yield* reactor.handle(answered);
      yield* reactor.handle(approval);
      const wakes = yield* notifications;
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]!.text, "asked a question and is still working");
      const wakeRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (r) => r.userMessageId === wakes[0]!.id,
      )!;
      assert.equal(wakeRun.status, "queued");

      // Resolving the async question cancels its queued wake.
      const resolved = {
        ...asyncQ,
        id: EventId.make("event:async-q-resolved"),
        payload: { ...asyncQ.payload, status: "resolved" as const, resolvedAt: now },
      };
      yield* eventSink.write({ events: [resolved] });
      yield* reactor.handle(resolved);
      assert.equal(
        (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (r) => r.id === wakeRun.id,
        )?.status,
        "cancelled",
      );

      // Parent completion catches up unresolved live question once, skipping disposed tasks.
      const parentCompleted: OrchestrationV2DomainEvent = {
        id: EventId.make("event:p-done"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: now,
        payload: { ...parentRun, status: "completed", completedAt: now },
      };
      yield* eventSink.write({ events: [parentCompleted] });
      for (const state of ["disposed", "pending"] as const) {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`event:task-${state}`),
              type: "subagent.updated",
              threadId: parentThreadId,
              occurredAt: now,
              payload: { ...task, completionDelivery: { state, observedByRunId: null } },
            },
          ],
        });
        yield* reactor.handle(parentCompleted);
      }
      yield* reactor.handle(parentCompleted);
      const caughtUp = yield* notifications;
      assert.lengthOf(caughtUp, 2);
      assert.include(caughtUp[1]!.text, "is blocked on a question");
      assert.isFalse(caughtUp.some((m) => m.text.includes(`requestId ${answered.payload.id}.`)));

      // Ending wait policy works without reading obsolete historical messages.
      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json) VALUES ('obsolete-q-msg', ${parentThreadId}, 'old-run', 'assistant', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{"obsolete":true}')`;
      yield* orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make("upgrade-wait"),
        parentThreadId,
        taskId: task.id,
        completionWake: "always",
      });
      assert.equal(
        (yield* projections.getThreadRecords(parentThreadId, ["subagents"])).subagents[0]
          ?.completionWake,
        "always",
      );

      // Stale question wake on a finished child is cancelled while a follow-up task's question stays queued.
      const staleQ = reqEvent("stale-q", "message");
      yield* eventSink.write({ events: [staleQ] });
      yield* reactor.handle(staleQ);
      const staleRun = (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
        (r) =>
          r.userMessageId ===
          `message:delegated-task-question:${parentThreadId}:${staleQ.payload.id}`,
      )!;
      assert.equal(staleRun.status, "queued");
      const taskCompleted: OrchestrationV2DomainEvent = {
        id: EventId.make("event:task-done"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: now,
        payload: { ...task, status: "completed", result: "Done", completedAt: now },
      };
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:stale-q"),
        events: [
          {
            id: EventId.make("event:child-done"),
            type: "run.updated",
            threadId: task.childThreadId!,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          taskCompleted,
        ],
      });
      yield* reactor.handle(taskCompleted);
      assert.equal(
        (yield* projections.getThreadRecords(parentThreadId, ["runs"])).runs.find(
          (r) => r.id === staleRun.id,
        )?.status,
        "cancelled",
      );

      yield* dispatchMessage(task.childThreadId!, "q-followup", "Check again", "start_immediately");
      const followup = (yield* projections.getThreadRecords(task.childThreadId!, [
        "runs",
      ])).runs.find((r) => r.userMessageId === "q-followup")!;
      assert.isDefined(followup.delegatedTaskId);
      assert.notEqual(followup.delegatedTaskId, task.id);
      const followupQ = reqEvent("followup-q", "message", "user_input", followup);
      yield* eventSink.write({ events: [followupQ] });
      yield* reactor.handle(followupQ);
      yield* reactor.handle(taskCompleted);
      const { runs } = yield* projections.getThreadRecords(parentThreadId, ["runs"]);
      const pending = runs.find(
        (r) =>
          r.userMessageId ===
          `message:delegated-task-question:${parentThreadId}:${followupQ.payload.id}`,
      )!;
      assert.equal(pending.status, "queued");

      // The child answered before the reactor ran. Resuming must cancel all three records.
      yield* projections.apply({
        ...followupQ,
        id: EventId.make("event:followup-answered"),
        payload: { ...followupQ.payload, status: "resolved", resolvedAt: now },
      });
      const active = runs.find((r) => r.status === "starting" || r.status === "running")!;
      yield* projections.apply({
        ...parentCompleted,
        id: EventId.make("event:question-wake-done"),
        payload: { ...active, status: "completed", completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-after-answer"),
        threadId: parentThreadId,
      });
      const after = yield* projections.getThreadRecords(parentThreadId, [
        "runs",
        "nodes",
        "attempts",
      ]);
      assert.equal(after.runs.find((r) => r.id === pending.id)?.status, "cancelled");
      assert.equal(after.nodes.find((n) => n.id === pending.rootNodeId)?.status, "cancelled");
      assert.equal(
        after.attempts.find((a) => a.id === pending.activeAttemptId)?.status,
        "cancelled",
      );
    }).pipe(Effect.provide(layerQuestionTest)),
);

it.effect(
  "preserves distinct provider threads on reimport, rejects duplicate create, and replays receipts",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const original = ThreadId.make("thread:native-import-original");
      const replacement = ThreadId.make("thread:native-import-replacement");
      const ref = nativeRef("native-reimport");
      yield* createThread(original, { importedNativeThread: { ref } });
      const origPtId = (yield* projections.getThreadRecords(original, ["providerThreads"]))
        .providerThreads[0]?.id;
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("delete:native-import"),
        threadId: original,
      });
      yield* createThread(replacement, { importedNativeThread: { ref } });
      const retained = yield* projections.getThreadRecords(original, ["providerThreads"]);
      const imported = yield* projections.getThreadRecords(replacement, ["providerThreads"]);
      assert.equal(retained.providerThreads[0]?.id, origPtId);
      assert.notEqual(imported.providerThreads[0]?.id, origPtId);
      assert.deepEqual(imported.providerThreads[0]?.nativeThreadRef, ref);

      // Duplicate create fails without recording an error span on the initial miss; receipt replay succeeds.
      const dupId = ThreadId.make("thread:duplicate-create");
      const failedSpans: string[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            if (Exit.isFailure(exit)) failedSpans.push(span.name);
          };
          return span;
        },
      });
      const first = yield* createThread(dupId, { commandId: "create:dup", title: "Original" }).pipe(
        Effect.withTracer(tracer),
      );
      assert.deepEqual(failedSpans, []);
      const replayed = yield* createThread(dupId, { commandId: "create:dup", title: "Original" });
      assert.deepEqual(replayed, { ...first, replayed: true });
      const dupAttempt = () =>
        createThread(dupId, { commandId: "create:dup-2", title: "Replacement" }).pipe(Effect.flip);
      assert.equal((yield* dupAttempt())._tag, "OrchestratorThreadAlreadyExistsError");
      assert.equal((yield* dupAttempt())._tag, "OrchestratorCommandPreviouslyRejectedError");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("starts, finishes, and follows up a delegated task with flat SQLite VM steps", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:long-parent");
    const now = yield* DateTime.now;
    yield* createThread(parentThreadId);
    yield* dispatchMessage(parentThreadId, "start-long-parent", "Delegate", "start_immediately");
    const parent = yield* projections.getThreadRecords(parentThreadId, [
      "runs",
      "attempts",
      "providerThreads",
    ]);
    const parentRun = parent.runs[0]!;
    const turnId = ProviderTurnId.make("provider-turn:long-parent");
    yield* putProviderThread(parentThreadId, parent.providerThreads[0]!.id, now, {
      nativeThreadRef: nativeRef("native:parent"),
    });
    yield* putTurn(
      parentThreadId,
      turnId,
      parentRun.providerThreadId!,
      parentRun.rootNodeId!,
      null,
      1,
      now,
      "running",
      nativeRef("native:parent:turn"),
    );
    yield* projections.apply({
      id: EventId.make("lp:attempt"),
      type: "run-attempt.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...parent.attempts[0]!, providerTurnId: turnId },
    });

    const taskSpans = [
      "orchestrationV2.dispatch.delegatedTaskRequest",
      "Orchestrator.finalizeAppOwnedSubagent",
      "test.followUp",
    ];
    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const record = Effect.provideService(
      Statement.CurrentTransformer,
      (statement, _m, _f, span) => {
        for (
          let p = Option.some<Tracer.AnySpan>(span);
          Option.isSome(p) && p.value._tag === "Span";
          p = p.value.parent
        ) {
          if (taskSpans.includes(p.value.name)) {
            statements.push(statement.compile());
            break;
          }
        }
        return Effect.succeed(statement);
      },
    );
    yield* delegateTask(parentThreadId, parentRun, "Do the work", "always", "delegate-lp").pipe(
      record,
    );
    const task = (yield* projections.getThreadRecords(parentThreadId, ["subagents"])).subagents[0]!;
    const child = yield* projections.getThreadRecords(task.childThreadId!, [
      "runs",
      "contextTransfers",
    ]);
    yield* eventSink.write({
      commandId: CommandId.make("command:runtime-reconcile:lp"),
      events: [
        {
          id: EventId.make("lp:child-done"),
          type: "run.updated",
          threadId: task.childThreadId!,
          runId: child.runs[0]!.id,
          occurredAt: now,
          payload: { ...child.runs[0]!, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.recoverDelegatedTasks.pipe(record);
    yield* dispatchMessage(
      task.childThreadId!,
      "lp-follow",
      "One more thing",
      "start_immediately",
    ).pipe(Effect.withSpan("test.followUp"), record);

    const copyPath = "file:/delegated-task-reads?vfs=memdb";
    using copy = new NodeSqlite.DatabaseSync(copyPath);
    yield* sql`VACUUM INTO ${copyPath}`;
    const reads = statements.filter(
      ([q]) => /^\s*(SELECT|WITH)\b/.test(q) && !q.includes("COUNT(*)"),
    );
    const readSteps = () =>
      reads.reduce((steps, [q, params]) => {
        const stmt = copy.prepare(q);
        stmt.all(...(params as ReadonlyArray<NodeSqlite.SQLInputValue>));
        return steps + stmt.stat("vmStep");
      }, 0);
    const shortSteps = readSteps();
    const addHistory = (table: string, key: string, renamed: ReadonlyArray<string> = []) => {
      const name = `orchestration_v2_projection_${table}`;
      const cols = copy
        .prepare(`SELECT name FROM pragma_table_info('${name}')`)
        .all()
        .map((c) => String(c.name));
      const vals = cols.map((c) =>
        c === key || renamed.includes(c)
          ? `CASE WHEN ${c} = '${parentThreadId}' THEN ${c} ELSE ${c} || ':h:' || h.n END`
          : c === "ordinal"
            ? "ordinal + h.n"
            : c,
      );
      copy.exec(
        `WITH RECURSIVE h(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM h WHERE n < 300) INSERT INTO ${name} (${cols.join(", ")}) SELECT ${vals.join(", ")} FROM ${name}, h WHERE '${parentThreadId}' IN (${cols.filter((c) => c.endsWith("thread_id")).join(", ")})`,
      );
    };
    addHistory("nodes", "node_id");
    addHistory("turn_items", "turn_item_id", ["node_id"]);
    addHistory("subagents", "subagent_id", ["child_thread_id"]);
    addHistory("context_transfers", "context_transfer_id", [
      "source_thread_id",
      "target_thread_id",
    ]);
    addHistory("runs", "run_id");
    copy.exec(
      `UPDATE orchestration_v2_projection_runs SET status = 'completed', completed_at = requested_at WHERE run_id LIKE '%:h:%'`,
    );
    addHistory("run_attempts", "attempt_id", ["run_id"]);
    addHistory("messages", "message_id");
    addHistory("provider_turns", "provider_turn_id", ["run_attempt_id"]);
    assert.isAtMost(readSteps(), shortSteps * 1.1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("explicit settle clears snooze atomically and undo restores unsettledAt", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("thread:settle-snoozed");
    yield* createThread(threadId);
    const now = yield* DateTime.now;
    const snoozedUntil = DateTime.add(now, { hours: 1 });
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("snooze-s"),
      threadId,
      snoozedUntil: DateTime.formatIso(snoozedUntil),
    });
    yield* TestClock.adjust("1 second");
    const settleCmd = CommandId.make("settle-s");
    yield* orchestrator.dispatch({ type: "thread.settle", commandId: settleCmd, threadId });
    const committed = yield* events
      .readByCommandId({ commandId: settleCmd })
      .pipe(Stream.runCollect);
    assert.lengthOf(committed, 1);
    assert.equal(committed[0]?.event.type, "thread.settled");
    const settled = yield* projections.getThreadShell(threadId);
    assert.deepInclude(settled, {
      settledOverride: "settled",
      snoozedUntil: null,
      snoozedAt: null,
    });
    yield* TestClock.adjust("1 second");
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-s-2"),
      threadId,
    });
    assert.deepEqual(yield* projections.getThreadShell(threadId), settled);

    for (const restoreUnsettledAt of [DateTime.formatIso(now), null]) {
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`settle-undo-${restoreUnsettledAt}`),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`undo-${restoreUnsettledAt}`),
        threadId,
        reason: "user",
        restoreUnsettledAt,
      });
      assert.deepInclude(yield* projections.getThreadShell(threadId), {
        settledOverride: "active",
        settledAt: null,
        unsettledAt: restoreUnsettledAt === null ? null : now,
      });
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("queue commands and run.interrupt do not walk a long thread's history", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:long-history-reads");
    const ptId = ProviderThreadId.make("provider-thread:long-history-reads");
    const now = yield* DateTime.now;
    yield* createThread(threadId);
    yield* putProviderThread(threadId, ptId, now, { lastRunOrdinal: 4 });
    let ordinal = 1;
    for (const name of ["1", "2", "3", "active"]) {
      yield* dispatchMessage(
        threadId,
        `msg:lh:${name}`,
        name === "active" ? "/compact" : `Request ${name}`,
      );
      const run = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
      const active = name === "active";
      yield* projections.apply({
        id: EventId.make(`lh:run:${name}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          ...run,
          providerThreadId: ptId,
          status: active ? "running" : "completed",
          queuePosition: null,
          startedAt: now,
          completedAt: active ? null : now,
        },
      });
      if (active) continue;
      const toolNode = NodeId.make(`node:lh:${name}:tool`);
      const replyNode = NodeId.make(`node:lh:${name}:reply`);
      const replyId = MessageId.make(`msg:lh:${name}:reply`);
      yield* putNode(threadId, toolNode, "tool_call", "completed", now, {
        runId: run.id,
        rootNodeId: run.rootNodeId!,
        parentNodeId: run.rootNodeId,
        providerThreadId: ptId,
      });
      yield* putNode(threadId, replyNode, "assistant_message", "completed", now, {
        runId: run.id,
        rootNodeId: run.rootNodeId!,
        parentNodeId: run.rootNodeId,
        providerThreadId: ptId,
      });
      yield* projections.apply({
        id: EventId.make(`lh:msg:${name}`),
        type: "message.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: replyId,
          threadId,
          runId: run.id,
          nodeId: replyNode,
          createdBy: "agent",
          creationSource: "server",
          role: "assistant",
          text: `Reply ${name}`,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      });
      yield* projections.apply({
        id: EventId.make(`lh:cmd:${name}`),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`item:lh:${name}:cmd`),
          threadId,
          runId: run.id,
          nodeId: toolNode,
          providerThreadId: ptId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal++,
          status: "completed",
          title: "cmd",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "command_execution",
          input: "cat build.log",
        },
      });
      yield* projections.apply({
        id: EventId.make(`lh:reply:${name}`),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`item:lh:${name}:reply`),
          threadId,
          runId: run.id,
          nodeId: replyNode,
          providerThreadId: ptId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: ordinal++,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: replyId,
          text: `Reply ${name}`,
          streaming: false,
        },
      });
    }
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    const oldRun = runs[0]!;
    const activeRun = runs.at(-1)!;
    yield* putTurn(
      threadId,
      ProviderTurnId.make("pt:lh"),
      ptId,
      activeRun.rootNodeId!,
      activeRun.activeAttemptId!,
      4,
      now,
      "running",
      nativeRef("native:lh"),
    );

    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const stopReads: typeof statements = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (/_(nodes|turn_items)\b/.test(compiled[0]) && /payload_json|GROUP BY/.test(compiled[0]))
        statements.push(compiled);
      if (
        /^\s*SELECT payload_json\s+FROM orchestration_v2_projection_(runs|messages)\b/.test(
          compiled[0],
        )
      )
        stopReads.push(compiled);
      return Effect.succeed(statement);
    };
    const historyWalks = Effect.fnUntraced(function* (label: string) {
      const walks: string[] = [];
      for (const [q, params] of statements.splice(0)) {
        const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${q}`, params);
        for (const { detail } of plan) {
          if (
            (detail.includes("TEMP B-TREE FOR GROUP BY") && q.includes("json_each")) ||
            (/^SEARCH .*(node|turn_item).* \(thread_id=\?\)$/.test(detail) &&
              !detail.includes("USING COVERING INDEX") &&
              !detail.includes("failed_error_idx") &&
              !(detail.includes("message_ordinal_idx") && !q.includes("json_each"))) ||
            /^SEARCH .*runs.* \(status=\?\)$/.test(detail) ||
            (/^SEARCH .*turn_items USING INDEX .* \(thread_id=\? AND type=\?\)$/.test(detail) &&
              q.includes("status IN"))
          ) {
            walks.push(`${label}: ${detail}`);
          }
        }
      }
      return walks;
    });
    const obs = <A, E, R>(eff: Effect.Effect<A, E, R>) =>
      eff.pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    yield* obs(dispatchMessage(threadId, "lh-q", "Request queued"));
    assert.isFalse(
      statements.some(([q]) =>
        /SELECT\s+(?:node\.)?payload_json\s+FROM orchestration_v2_projection_nodes\b/.test(q),
      ),
      "queueing a message must not read the active run's execution nodes",
    );
    const walks = yield* historyWalks("message.dispatch");
    const queuedRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    yield* obs(
      orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("lh-edit"),
        threadId,
        runId: queuedRun.id,
        text: "Request queued, edited",
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.edit")));
    yield* obs(
      orchestrator.dispatch({
        type: "queued-message.promote-to-steer",
        commandId: CommandId.make("lh-promote"),
        threadId,
        queuedRunId: queuedRun.id,
        targetRunId: activeRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-message.promote-to-steer")));
    yield* dispatchMessage(threadId, "lh-c", "Request cancelled");
    const cancelledRun = (yield* projections.getThreadProjection(threadId)).runs.at(-1)!;
    statements.splice(0);
    yield* obs(
      orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("lh-cancel"),
        threadId,
        runId: cancelledRun.id,
      }),
    );
    walks.push(...(yield* historyWalks("queued-run.cancel")));
    stopReads.length = 0;
    const res = yield* obs(
      orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("lh-interrupt"),
        threadId,
        runId: activeRun.id,
        holdQueue: true,
      }),
    );
    assert.isTrue(
      res.storedEvents.some(
        ({ event }) =>
          event.type === "turn-item.updated" && event.payload.type === "run_interrupt_request",
      ),
    );
    for (const [q, params] of stopReads) {
      for (const row of yield* sql.unsafe<{ payload_json: string }>(q, params)) {
        assert.notInclude([oldRun.id, oldRun.userMessageId], JSON.parse(row.payload_json).id);
      }
    }
    walks.push(...(yield* historyWalks("run.interrupt")));
    assert.deepEqual(walks, [], walks.join("\n"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "keeps active session on worktree bind and holds message dispatch until worktree setup finishes",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const now = yield* DateTime.now;
      const bindActive = ThreadId.make("thread:bind-active");
      const sessionId = ProviderSessionId.make("session:bind-active");
      const ptId = ProviderThreadId.make("pt:bind-active");
      const runId = RunId.make("run:bind-active");
      const nodeId = NodeId.make("node:bind-active");
      const attemptId = RunAttemptId.make("attempt:bind-active");
      yield* createThread(bindActive, { createdBy: "agent", creationSource: "mcp" });
      yield* attachSession(bindActive, sessionId, now);
      yield* putProviderThread(bindActive, ptId, now, {
        providerSessionId: sessionId,
        nativeThreadRef: nativeRef("native:bind"),
        status: "active",
      });
      yield* putRun(bindActive, runId, 1, now, {
        providerThreadId: ptId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
      });
      yield* putTurn(
        bindActive,
        ProviderTurnId.make("turn:bind"),
        ptId,
        nodeId,
        attemptId,
        1,
        now,
        "running",
        nativeRef("native:turn"),
      );
      const bindCmd = CommandId.make("bind-active:ws");
      yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: bindCmd,
          threadId: bindActive,
          worktreePath: "/repo-worktrees/active",
        })
        .pipe(Effect.result);
      assert.deepEqual(
        (yield* outbox.listByCommandId(bindCmd)).filter(
          (e) => e.request.type === "provider-session.detach",
        ),
        [],
      );
      assert.equal((yield* projections.getThreadProjection(bindActive)).runs[0]?.status, "running");

      const waitThread = ThreadId.make("thread:send-before-bind");
      yield* createThread(waitThread, { createdBy: "agent", creationSource: "mcp" });
      const release = yield* tracker.holdWorkspace(waitThread);
      const sent = yield* dispatchMessage(
        waitThread,
        "send-before-bind",
        "Run pwd",
        "start_immediately",
        { createdBy: "agent", creationSource: "mcp" },
      ).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.deepEqual((yield* projections.getThreadProjection(waitThread)).runs, []);
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("wait-ws"),
        threadId: waitThread,
        worktreePath: "/repo-worktrees/wait",
      });
      yield* release;
      yield* Fiber.join(sent);
      const after = yield* projections.getThreadProjection(waitThread);
      assert.equal(after.thread.worktreePath, "/repo-worktrees/wait");
      assert.lengthOf(after.runs, 1);
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, WorktreeSetupTracker.layer))),
);
