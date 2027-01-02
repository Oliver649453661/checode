import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import { AgentScope } from "@cheche/shared/AgentScope";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CLAUDE_PROVIDER } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { pendingStoppedDelegatedTasks } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die(new Error("Runs here never reach a provider")),
};
const makeLayer = (
  name: string,
  adapters: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>,
  extraSessions?: Layer.Layer<
    ProviderSessionManager.ProviderSessionManagerV2,
    never,
    ProviderSessionManager.ProviderSessionManagerV2 | EffectWorker.OrchestrationEffectWorkerV2
  >,
) => {
  const db = SqlitePersistence.layerMemory;
  const base = Layer.mergeAll(
    db,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(db)),
    EventStore.layer.pipe(Layer.provide(db)),
    EffectOutbox.layer.pipe(Layer.provide(db)),
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters(adapters),
      { databaseLayer: db, runEffectWorker: false },
    ),
  );
  const service =
    extraSessions === undefined
      ? ThreadManagementService.layer
      : ThreadManagementService.layer.pipe(Layer.provide(extraSessions));
  return service.pipe(
    Layer.provideMerge(base),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(db))),
  );
};
const layerTest = makeLayer("thread-stop", [adapter]);
const encodeEffectRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const pr = (number: number) => ({
  host: "github.com",
  repository: "Oliver649453661/checode",
  number,
});
const applyEv = (event: Omit<OrchestrationV2DomainEvent, "id"> & { readonly id: string }) =>
  ProjectionStore.ProjectionStoreV2.use((p) =>
    p.apply({ ...event, id: EventId.make(event.id) } as OrchestrationV2DomainEvent),
  );
const applyAll = (events: ReadonlyArray<Parameters<typeof applyEv>[0]>) =>
  Effect.forEach(events, applyEv, { discard: true });
const runEv = (
  id: string,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
  patch: Partial<OrchestrationV2Run>,
) => ({
  id,
  type: "run.updated" as const,
  threadId: run.threadId,
  runId: run.id,
  occurredAt: now,
  payload: { ...run, ...patch },
});
const subEv = (
  id: string,
  task: OrchestrationV2Subagent,
  now: DateTime.Utc,
  patch: Partial<OrchestrationV2Subagent>,
) => ({
  id,
  type: "subagent.updated" as const,
  threadId: task.threadId,
  ...(task.runId === null ? {} : { runId: task.runId }),
  nodeId: patch.id ?? task.id,
  occurredAt: now,
  payload: { ...task, ...patch },
});
const nodeEv = (
  id: string,
  node: OrchestrationV2ExecutionNode,
  now: DateTime.Utc,
  patch: Partial<OrchestrationV2ExecutionNode>,
) => ({
  id,
  type: "node.updated" as const,
  threadId: patch.threadId ?? node.threadId,
  nodeId: patch.id ?? node.id,
  occurredAt: now,
  payload: { ...node, ...patch },
});
const itemEv = (
  id: string,
  threadId: ThreadId,
  runId: RunId | null,
  now: DateTime.Utc,
  payload: OrchestrationV2TurnItem,
) => ({
  id,
  type: "turn-item.updated" as const,
  threadId,
  ...(runId === null ? {} : { runId }),
  occurredAt: now,
  payload,
});
const interruptReqEv = (
  id: string,
  run: OrchestrationV2Run,
  now: DateTime.Utc,
  providerTurnId: ProviderTurnId | null,
  message: string,
) =>
  itemEv(id, run.threadId, run.id, now, {
    id: TurnItemId.make(id),
    threadId: run.threadId,
    runId: run.id,
    nodeId: run.rootNodeId!,
    providerThreadId: run.providerThreadId!,
    providerTurnId,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1_000,
    status: "completed",
    title: "Interrupt requested",
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type: "run_interrupt_request",
    message,
  });
const turnEv = (
  id: string,
  threadId: ThreadId,
  turnId: ProviderTurnId,
  providerThreadId: ProviderThreadId,
  nodeId: NodeId,
  runAttemptId: RunAttemptId | null,
  status: "running" | "completed",
  now: DateTime.Utc,
) => ({
  id,
  type: "provider-turn.updated" as const,
  threadId,
  nodeId,
  occurredAt: now,
  payload: {
    id: turnId,
    providerThreadId,
    nodeId,
    runAttemptId,
    nativeTurnRef: null,
    ordinal: 1,
    status,
    startedAt: now,
    completedAt: status === "completed" ? now : null,
  },
});
const watch = (threadId: ThreadId, number: number) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pr(number),
      watching: true,
      link: { url: `https://github.com/Oliver649453661/checode/pull/${number}`, source: "agent" },
    }),
  );
const createThread = (threadId: ThreadId, worktreePath: string | null = null) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      createdBy: "user",
      creationSource: "web",
    }),
  );
const createWatchingThread = (threadId: ThreadId, number: number) =>
  createThread(threadId).pipe(Effect.andThen(watch(threadId, number)));
const send = (
  threadId: ThreadId,
  text: string,
  type: "start_immediately" | "queue_after_active",
  extra?: Record<string, unknown>,
) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
      ...extra,
    }),
  );
const stopThread = (commandId: string, threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.dispatch({ type: "thread.stop", commandId: CommandId.make(commandId), threadId }),
  );
const startLiveTurn = (threadId: ThreadId, cwd: string, text = "work") =>
  Effect.gen(function* () {
    const o = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const running = yield* o.streamDomainEvents.pipe(
      Stream.filter((e) => e.type === "provider-turn.updated" && e.payload.status === "running"),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* createThread(threadId, cwd);
    yield* send(threadId, text, "start_immediately");
    yield* worker.drain();
    yield* Fiber.join(running);
  });
const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const o = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* o.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* o.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    return (yield* o.getThreadProjection(parentThreadId)).subagents.find((c) => c.prompt === task)!
      .childThreadId!;
  });
const threadState = (threadId: ThreadId) =>
  Orchestrator.OrchestratorV2.use((o) =>
    o.getThreadProjection(threadId).pipe(
      Effect.map((p) => ({
        runs: p.runs.map((r) => `${r.status}${r.queueHeld === true ? ":held" : ""}`),
        watched: (p.thread.pullRequests ?? [])
          .filter((l) => l.watch !== undefined)
          .map((l) => l.number),
      })),
    ),
  );
const makeLiveAdapter = (opts: {
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
  readonly onOpen?: (
    id: ProviderSessionId,
    events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
  ) => void;
  readonly onStart?: (turn: ProviderAdapter.ProviderAdapterV2TurnInput) => void;
  readonly onInterrupt?: (interrupt: ProviderAdapter.ProviderAdapterV2InterruptInput) => void;
  readonly steerTurn?: ProviderAdapter.ProviderAdapterV2SessionRuntime["steerTurn"];
}): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  ...adapter,
  instanceId: opts.instanceId,
  openSession: (input) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>().pipe(
          Effect.map((events) => {
            opts.onOpen?.(input.providerSessionId, events);
            return {
              instanceId: opts.instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: opts.instanceId,
                status: "ready" as const,
                cwd: opts.cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(`pt:${input.providerSessionId}:${threadId}`),
                  driver,
                  providerInstanceId: opts.instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native", strength: "strong" as const },
                  nativeConversationHeadRef: null,
                  status: "idle" as const,
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.sync(() => opts.onStart?.(turn)).pipe(
                  Effect.andThen(
                    Queue.offer(events, {
                      type: "provider_turn.updated",
                      driver,
                      providerTurn: {
                        id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                        providerThreadId: turn.providerThread.id,
                        nodeId: turn.rootNodeId,
                        runAttemptId: turn.attemptId,
                        nativeTurnRef: {
                          driver,
                          nativeId: `native:${turn.attemptId}`,
                          strength: "strong",
                        },
                        ordinal: turn.providerTurnOrdinal,
                        status: "running",
                        startedAt: now,
                        completedAt: null,
                      },
                    }),
                  ),
                ),
              steerTurn: opts.steerTurn ?? (() => Effect.die(new Error("unused"))),
              interruptTurn: (interrupt) => Effect.sync(() => opts.onInterrupt?.(interrupt)),
              respondToRuntimeRequest: () => Effect.die(new Error("unused")),
              readThreadSnapshot: () => Effect.die(new Error("unused")),
              rollbackThread: () => Effect.die(new Error("unused")),
              forkThread: () => Effect.die(new Error("unused")),
            };
          }),
        ),
      ),
    ),
});

it.effect.each([
  ["idle", "thread.stop"],
  ["idle", "subagent.stop"],
  ["bound", "subagent.stop"],
  ["correlated", "thread.stop"],
] as const)(
  "Stop clears finished orphan follow-up unless active or bound (%s via %s)",
  ([childState, type]) =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const key = `${childState}:${type}`;
      const parentId = ThreadId.make(`orphan-p:${key}`);
      yield* createWatchingThread(parentId, 1);
      yield* send(parentId, "parent", "start_immediately");
      const childId = yield* delegate(parentId, "original task");
      const [parent, child, now] = [
        yield* o.getThreadProjection(parentId),
        yield* o.getThreadProjection(childId),
        yield* DateTime.now,
      ];
      const original = parent.subagents[0]!;
      const originalItem = parent.turnItems.find((item) => item.type === "subagent")!;
      if (originalItem.type !== "subagent") return;
      const originalNode = parent.nodes.find((n) => n.id === original.id)!;
      const [taskId, itemId, runAtStart] = [
        NodeId.make(`orphan-fu:${childState}`),
        TurnItemId.make(`orphan-item:${childState}`),
        child.runs[0]!,
      ];
      const childStatus = childState === "bound" ? "running" : "completed";
      yield* applyAll([
        subEv(`o:1:${key}`, original, now, {
          status: "completed",
          result: "Original result",
          completedAt: now,
          completionDelivery: { state: "acknowledged", observedByRunId: null },
        }),
        {
          id: `o:2:${key}`,
          type: "context-transfer.created",
          threadId: parentId,
          occurredAt: now,
          payload: {
            ...child.contextTransfers[0]!,
            id: ContextTransferId.make(`tr:${key}`),
            type: "subagent_result",
            sourceThreadId: childId,
            targetThreadId: parentId,
            sourcePoint: { threadId: childId, runId: runAtStart.id },
            targetRunId: parent.runs[0]!.id,
          },
        },
        nodeEv(`o:3:${key}`, originalNode, now, { status: "completed", completedAt: now }),
        itemEv(`o:4:${key}`, parentId, originalItem.runId, now, {
          ...originalItem,
          status: "completed",
          completedAt: now,
        }),
        subEv(`o:5:${key}`, original, now, {
          id: taskId,
          childThreadId: childId,
          status: "running",
          result: null,
          completedAt: null,
        }),
        nodeEv(`o:6:${key}`, originalNode, now, { id: taskId, status: "running" }),
        itemEv(`o:7:${key}`, parentId, originalItem.runId, now, {
          ...originalItem,
          id: itemId,
          nodeId: taskId,
          subagentId: taskId,
          childThreadId: childId,
          status: "running",
        }),
        runEv(`o:8:${key}`, runAtStart, now, { status: "running", delegatedTaskId: taskId }),
        runEv(`o:9:${key}`, runAtStart, now, {
          status: childStatus,
          completedAt: childStatus === "completed" ? now : null,
          ...(childState === "correlated" || childState === "bound"
            ? { delegatedTaskId: taskId }
            : {}),
        }),
        runEv(`o:p:${key}`, parent.runs[0]!, now, { status: "completed", completedAt: now }),
      ]);
      const childBefore = yield* o.getThreadProjection(childId);
      yield* o.dispatch(
        type === "subagent.stop"
          ? {
              type,
              commandId: CommandId.make(`stop:${key}`),
              threadId: parentId,
              runId: original.runId!,
              subagentId: taskId,
            }
          : { type, commandId: CommandId.make(`stop:${key}`), threadId: parentId },
      );
      const after = yield* o.getThreadProjection(parentId);
      const expected =
        childState === "bound" || childState === "correlated" ? "running" : "cancelled";
      assert.deepEqual(
        [
          after.subagents.find((t) => t.id === taskId)?.status,
          after.nodes.find((n) => n.id === taskId)?.status,
          after.turnItems.find((i) => i.id === itemId)?.status,
        ],
        [expected, expected, expected],
      );
      assert.lengthOf(
        (after.thread.pullRequests ?? []).filter((l) => l.watch !== undefined),
        type === "subagent.stop" ? 1 : 0,
      );
      assert.deepEqual(yield* o.getThreadProjection(childId), childBefore);
      if (expected === "cancelled" && type === "subagent.stop") {
        const store = yield* EventStore.EventStoreV2;
        const afterSeq = yield* store.latestSequence({ threadId: parentId });
        yield* o.dispatch({
          type,
          commandId: CommandId.make(`stale:${key}`),
          threadId: parentId,
          runId: original.runId!,
          subagentId: taskId,
        });
        assert.deepEqual(
          (yield* store
            .read({ threadId: parentId, afterSequence: afterSeq })
            .pipe(Stream.runCollect)).flatMap(({ event }) =>
            event.type === "subagent.updated" ? [event.payload.status] : [],
          ),
          ["cancelled"],
        );
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop still stops the thread when a delegated child cannot be read", () =>
  Effect.gen(function* () {
    const parentId = ThreadId.make("thread:unreadable-child-parent");
    yield* createWatchingThread(parentId, 1);
    yield* send(parentId, "parent", "start_immediately");
    const childId = yield* delegate(parentId, "unreadable child");
    yield* (yield* SqlClient.SqlClient)`UPDATE orchestration_v2_projection_runs SET payload_json = '{"obsolete":true}' WHERE thread_id = ${childId}`;
    const runId = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
      parentId,
    )).runs.at(-1)!.id;
    yield* (yield* Orchestrator.OrchestratorV2).dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop:unreadable"),
      threadId: parentId,
      runId,
      holdQueue: true,
    });
    assert.deepEqual(yield* threadState(parentId), { runs: ["interrupted"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "thread.stop ends watches, holds queues, and stops the delegated tasks under the thread",
  () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentId = ThreadId.make("thread:stop-parent");
      yield* createWatchingThread(parentId, 1);
      yield* send(parentId, "first", "start_immediately");
      const childId = yield* delegate(parentId, "child task");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(childId, 2))));
      const grandchildId = yield* delegate(childId, "grandchild task");
      yield* send(childId, "child follow-up", "queue_after_active");
      const firstRun = (yield* o.getThreadProjection(parentId)).runs[0]!;
      yield* applyEv(
        runEv("sp:done", firstRun, yield* DateTime.now, {
          status: "completed",
          completedAt: yield* DateTime.now,
        }),
      );
      yield* send(parentId, "second", "start_immediately");
      const stopCmd = CommandId.make("stop-parent");
      yield* stopThread(stopCmd, parentId);
      assert.deepEqual(yield* threadState(parentId), {
        runs: ["completed", "interrupted"],
        watched: [],
      });
      assert.equal(
        (yield* o.getThreadProjection(parentId)).subagents[0]?.completionDelivery?.state,
        "disposed",
      );
      yield* threads.stopDelegatedTasks({ threadId: parentId, commandId: stopCmd });
      assert.deepEqual(yield* threadState(childId), {
        runs: ["interrupted", "queued:held"],
        watched: [],
      });
      assert.deepEqual((yield* threadState(grandchildId)).runs, ["interrupted"]);
      yield* threads.stopDelegatedTasks({ threadId: parentId, commandId: stopCmd });
      const walks = yield* (yield* SqlClient.SqlClient)<{
        readonly command_id: string;
      }>`SELECT command_id FROM orchestration_v2_effect_outbox WHERE effect_type = 'delegated-tasks.stop'`;
      assert.deepEqual(
        walks.map((r) => r.command_id),
        [stopCmd],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "stopDelegatedTasks skips idle completed children while still stopping active follow-ups and grandchildren",
  () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const parentId = ThreadId.make("thread:stop-skip-idle-parent");
      yield* createWatchingThread(parentId, 30);
      yield* send(parentId, "parent", "start_immediately");
      const [idleChild, midChild] = [
        yield* delegate(parentId, "idle"),
        yield* delegate(parentId, "mid"),
      ];
      const activeGrandchild = yield* delegate(midChild, "grandchild");
      const followupChild = yield* delegate(parentId, "followup");
      const doneSub = {
        status: "completed" as const,
        result: "done",
        completedAt: now,
        completionDelivery: { state: "acknowledged" as const, observedByRunId: null },
      };
      for (const id of [idleChild, midChild, followupChild]) {
        const run = (yield* o.getThreadProjection(id)).runs[0]!;
        yield* applyEv(
          runEv(`skip:${id}`, run, now, { status: "completed", startedAt: now, completedAt: now }),
        );
      }
      const midProj = yield* o.getThreadProjection(midChild);
      const midTask = midProj.subagents[0]!;
      const midItem = midProj.turnItems.find(
        (i) => i.type === "subagent" && i.subagentId === midTask.id,
      )!;
      yield* applyAll([
        ...(yield* o.getThreadProjection(parentId)).subagents.map((t) =>
          subEv(`skip:t:${t.id}`, t, now, doneSub),
        ),
        subEv("skip:gt", midTask, now, doneSub),
        itemEv("skip:gi", midChild, midTask.runId, now, {
          ...midItem,
          status: "completed",
          completedAt: now,
          updatedAt: now,
        }),
      ]);
      yield* send(followupChild, "follow-up", "start_immediately");
      yield* (yield* ThreadManagementService.ThreadManagementService).stopDelegatedTasks({
        threadId: parentId,
        commandId: CommandId.make("stop-skip-idle"),
      });
      for (const id of [idleChild, midChild])
        assert.isEmpty(
          (yield* o.getThreadProjection(id)).turnItems.filter(
            (i) => i.type === "run_interrupt_request",
          ),
        );
      assert.deepEqual((yield* threadState(activeGrandchild)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(followupChild)).runs, ["completed", "interrupted"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message the user sends after Stop releases the held queue; an agent's does not", () =>
  Effect.gen(function* () {
    const o = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:stop-release");
    const now = yield* DateTime.now;
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "queued", "queue_after_active");
    yield* stopThread("stop-release", threadId);
    yield* send(threadId, "agent-nudge", "queue_after_active", {
      createdBy: "agent",
      creationSource: "mcp",
    });
    const nudge = (yield* o.getThreadProjection(threadId)).runs.at(-1)!;
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "starting",
    ]);
    yield* applyEv(runEv("sr:nudge", nudge, now, { status: "completed", completedAt: now }));
    yield* send(threadId, "scheduled", "queue_after_active", {
      scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
    });
    const sched = (yield* o.getThreadProjection(threadId)).runs.at(-1)!;
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "completed",
      "starting",
    ]);
    yield* applyEv(runEv("sr:sched", sched, now, { status: "completed", completedAt: now }));
    yield* send(threadId, "back", "start_immediately");
    yield* send(threadId, "task-finished", "queue_after_active", {
      createdBy: "agent",
      creationSource: "mcp",
    });
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued",
      "completed",
      "completed",
      "starting",
      "queued",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a run Stop reached cannot delegate or start a watch, even after it ends", () =>
  Effect.gen(function* () {
    const o = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:stop-barrier");
    const now = yield* DateTime.now;
    yield* createWatchingThread(threadId, 4);
    yield* send(threadId, "work", "start_immediately");
    const run = { ...(yield* o.getThreadProjection(threadId)).runs[0]!, startedAt: now };
    yield* applyAll([
      runEv("sb:r", run, now, { status: "running" }),
      interruptReqEv("sb:i", run, now, null, "Stop"),
    ]);
    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegate(threadId, "late task"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
    yield* applyEv(runEv("sb:end", run, now, { status: "interrupted", completedAt: now }));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop keeps a restart continuation of the stopped run from starting", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:stop-restart");
    const now = yield* DateTime.now;
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "work", "start_immediately");
    const run = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId))
      .runs[0]!;
    yield* applyEv(
      runEv("sr:c", run, now, { status: "cancelled", startedAt: null, completedAt: now }),
    );
    const at = DateTime.formatIso(now);
    yield* (yield* SqlClient.SqlClient)`INSERT INTO orchestration_v2_effect_outbox (effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count, available_at, created_at, updated_at) VALUES (${`effect:restart-continuation:${run.id}`}, 'command:restart', ${threadId}, 'provider-runtime.continue', ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: run.id })}, 'pending', 0, ${at}, ${at}, ${at})`;
    yield* stopThread("stop-restart", threadId);
    yield* send(threadId, "Continue.", "start_immediately", {
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: run.id,
    });
    assert.deepEqual(yield* threadState(threadId), { runs: ["cancelled"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { ending: "interrupted", question: "resolved" },
  { ending: "completed", question: "pending" },
] as const)(
  "a $ending delegated task leaves its async question $question",
  ({ ending, question }) =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const parentId = ThreadId.make(`thread:sq-p:${ending}`);
      yield* createWatchingThread(parentId, 20);
      yield* send(parentId, "first", "start_immediately");
      const childId = yield* delegate(parentId, `q-${ending}`);
      const childRun = (yield* o.getThreadProjection(childId)).runs[0]!;
      yield* applyEv({
        id: `sq:${ending}`,
        type: "runtime-request.updated",
        threadId: childId,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`req:${ending}`),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      yield* o.recoverDelegatedTask(childId, { sourceRunId: childRun.id });
      if (ending === "interrupted") yield* stopThread(`stop-q:${ending}`, childId);
      else
        yield* applyEv(
          runEv(`sq:done:${ending}`, childRun, now, {
            status: ending,
            startedAt: now,
            completedAt: now,
          }),
        );
      yield* o.recoverDelegatedTask(childId, { sourceRunId: childRun.id });
      const req = (yield* o.getThreadProjection(childId)).runtimeRequests[0];
      assert.deepEqual(
        [req?.status, req?.decision],
        [question, question === "resolved" ? "cancel" : undefined],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["missing session", "completed"] as const)(
  "a native child Stop only settles a confirmed %s outcome and preserves its owner and sibling",
  (providerState) =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make(`thread:native-child-stop:${providerState}`);
      const now = yield* DateTime.now;
      yield* createWatchingThread(threadId, 20);
      yield* send(threadId, "owner", "start_immediately");
      yield* delegate(threadId, "native-child-fixture");
      const before = yield* o.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
      const subagent = {
        ...before.subagents[0]!,
        origin: "provider_native" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: claudeInstanceId,
        nativeTaskRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: "claude-task",
          strength: "strong" as const,
        },
        status: "running" as const,
        startedAt: now,
      };
      const sibling = { ...subagent, id: NodeId.make("nc-sibling"), childThreadId: null };
      const item = before.turnItems.find(
        (c) => c.type === "subagent" && c.subagentId === subagent.id,
      )!;
      const childRootId = NodeId.make("nc-child-root");
      const pt = before.providerThreads.find((t) => t.id === run.providerThreadId)!;
      const providerTurnId = ProviderTurnId.make("nc-turn");
      yield* applyAll([
        subEv("nc:a", subagent, now, {}),
        subEv("nc:s", sibling, now, {}),
        itemEv("nc:i", threadId, run.id, now, { ...item, status: "running", completedAt: null }),
        nodeEv(
          "nc:cr",
          before.nodes.find((n) => n.id === run.rootNodeId)!,
          now,
          {
            id: childRootId,
            threadId: subagent.childThreadId!,
            runId: null,
            parentNodeId: null,
            status: "running",
            countsForRun: false,
            completedAt: null,
          },
        ),
        turnEv(
          "nc:ct",
          subagent.childThreadId!,
          ProviderTurnId.make("nc-child-turn"),
          ProviderThreadId.make("nc-child-pt"),
          childRootId,
          null,
          "running",
          now,
        ),
        {
          id: "nc:pt",
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...pt,
            driver: CLAUDE_PROVIDER,
            providerInstanceId: claudeInstanceId,
            providerSessionId: ProviderSessionId.make("session:nc"),
          },
        },
        turnEv(
          "nc:t",
          threadId,
          providerTurnId,
          pt.id,
          run.rootNodeId!,
          run.activeAttemptId!,
          "completed",
          now,
        ),
        runEv("nc:od", run, now, { status: "completed", startedAt: now, completedAt: now }),
      ]);
      yield* send(threadId, "queued", "queue_after_active");
      const cmdId = CommandId.make("stop-nc");
      yield* o.dispatch({
        type: "subagent.stop",
        commandId: cmdId,
        threadId,
        runId: run.id,
        subagentId: subagent.id,
      });
      const effects = yield* sql<{
        payload_json: string;
      }>`SELECT payload_json FROM orchestration_v2_effect_outbox WHERE command_id = ${cmdId}`;
      assert.deepEqual(JSON.parse(effects[0]!.payload_json), {
        type: "provider-turn.interrupt",
        providerSessionId: "session:nc",
        providerThreadId: pt.id,
        providerTurnId,
        subagent: { id: subagent.id, nativeTaskId: "claude-task" },
      });
      yield* TestClock.adjust("1 second");
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE command_id != ${cmdId}`;
      const outcome = { status: "completed" as const, completedAt: now, result: "Actual outcome" };
      if (providerState === "missing session")
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      else
        yield* o.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("repair-nc"),
          threadId,
          providerThreadId: pt.id,
          providerTurnId,
          subagent: { id: subagent.id, stoppedAt: now, outcome },
        });
      const settled = yield* o.getThreadProjection(threadId);
      const target = settled.subagents.find((t) => t.id === subagent.id)!;
      const expectedStatus = providerState === "completed" ? "completed" : "running";
      assert.equal(target.status, expectedStatus);
      assert.equal(
        (yield* o.getThreadProjection(subagent.childThreadId!)).nodes.find(
          (n) => n.id === childRootId,
        )?.status,
        expectedStatus,
      );
      assert.equal(settled.subagents.find((t) => t.id === sibling.id)?.status, "running");
      if (providerState === "completed") {
        yield* TestClock.adjust("1 second");
        const resumedAt = yield* DateTime.now;
        yield* applyEv(
          subEv("nc:res", target, resumedAt, {
            status: "running",
            startedAt: resumedAt,
            completedAt: null,
          }),
        );
        yield* o.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("old-nc"),
          threadId,
          providerThreadId: pt.id,
          providerTurnId,
          subagent: { id: subagent.id, stoppedAt: now, outcome },
        });
        assert.equal(
          (yield* o.getThreadProjection(threadId)).subagents.find((t) => t.id === subagent.id)
            ?.status,
          "running",
        );
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Force stop succeeds when its target finishes before the interrupt", () =>
  Effect.gen(function* () {
    const preflight = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const layerRace = layerTest.pipe(
      Layer.provide(
        Layer.succeed(AgentScope, {
          ...AgentScope.defaultValue(),
          kill: () =>
            Deferred.succeed(preflight, undefined).pipe(
              Effect.andThen(Deferred.await(resume)),
              Effect.as(false),
            ),
        }),
      ),
    );
    yield* Effect.gen(function* () {
      const threadId = ThreadId.make("thread:force-stop-finished");
      yield* createWatchingThread(threadId, 1);
      yield* send(threadId, "go", "start_immediately");
      const run = (yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadRecords(threadId, [
        "runs",
      ])).runs[0]!;
      const stopping = yield* (yield* ThreadManagementService.ThreadManagementService)
        .forceStopThread({ threadId, runId: run.id })
        .pipe(Effect.forkChild);
      yield* Deferred.await(preflight);
      const now = yield* DateTime.now;
      yield* applyEv(
        runEv("fs:done", run, now, { status: "completed", startedAt: now, completedAt: now }),
      );
      yield* Deferred.succeed(resume, undefined);
      assert.equal((yield* Fiber.join(stopping)).outcome, "released");
      assert.equal(
        (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(threadId)).runs[0]?.status,
        "completed",
      );
    }).pipe(Effect.provide(layerRace));
  }),
);

it.effect("an unanswered Stop is flagged until Force stop ends the run with its own reason", () =>
  Effect.gen(function* () {
    const o = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:force-stop");
    const now = yield* DateTime.now;
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "work", "start_immediately");
    const started = yield* o.getThreadProjection(threadId);
    const [run, attempt] = [started.runs[0]!, started.attempts[0]!];
    const [ptId, turnId] = [run.providerThreadId!, ProviderTurnId.make("pt:fs")];
    yield* applyAll([
      runEv("fs:r", run, now, { status: "running", startedAt: now, activeAttemptId: attempt.id }),
      {
        id: "fs:a",
        type: "run-attempt.updated",
        threadId,
        occurredAt: now,
        payload: { ...attempt, status: "running", startedAt: now },
      },
      turnEv("fs:t", threadId, turnId, ptId, run.rootNodeId!, attempt.id, "running", now),
      interruptReqEv("fs:q", run, now, turnId, "Stopped by user"),
    ]);
    const target = { threadId, providerThreadId: ptId, providerTurnId: turnId };
    yield* o.dispatch({
      ...target,
      type: "thread.interrupt.unresponsive",
      commandId: CommandId.make("fs:u"),
    });
    const flagged = (yield* o.getThreadProjection(threadId)).turnItems.find(
      (i) => i.type === "run_interrupt_request",
    );
    assert.isTrue(
      flagged?.type === "run_interrupt_request" && flagged.unresponsiveAt !== undefined,
    );
    yield* o.dispatch({
      ...target,
      type: "thread.background-work.settle",
      commandId: CommandId.make("fs:s"),
      reason: "Force stopped by user",
    });
    assert.deepEqual(
      (yield* o.getThreadProjection(threadId)).runs.map((r) => r.status),
      ["interrupted"],
    );
    assert.lengthOf(
      (yield* o.dispatch({
        ...target,
        type: "thread.interrupt.unresponsive",
        commandId: CommandId.make("fs:late"),
      })).storedEvents,
      0,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("Force stop ends a running run whose provider turn already completed", () =>
  Effect.gen(function* () {
    const o = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:sct");
    const now = yield* DateTime.now;
    yield* createWatchingThread(threadId, 7);
    yield* send(threadId, "go", "start_immediately");
    const started = yield* o.getThreadProjection(threadId);
    const [run, attempt] = [started.runs[0]!, started.attempts[0]!];
    const ptId = run.providerThreadId!;
    yield* applyAll([
      runEv("sct:r", run, now, { status: "running", startedAt: now, activeAttemptId: attempt.id }),
      {
        id: "sct:a",
        type: "run-attempt.updated",
        threadId,
        occurredAt: now,
        payload: { ...attempt, status: "completed", startedAt: now, completedAt: now },
      },
      turnEv(
        "sct:t",
        threadId,
        ProviderTurnId.make("pt:sct"),
        ptId,
        run.rootNodeId!,
        attempt.id,
        "completed",
        now,
      ),
      {
        id: "sct:p",
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...started.providerThreads.find((t) => t.id === ptId)!,
          providerSessionId: ProviderSessionId.make("session:gone"),
        },
      },
    ]);
    yield* send(threadId, "follow", "queue_after_active");
    yield* (yield* ThreadManagementService.ThreadManagementService).forceStopThread({ threadId });
    const stopped = yield* o.getThreadProjection(threadId);
    assert.notEqual(stopped.runs[0]?.status, "running");
    assert.isTrue(stopped.turnItems.some((i) => i.type === "run_interrupt_result"));
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { followUp: "started its turn", switchesInstance: false },
  { followUp: "switched provider instance", switchesInstance: true },
] as const)(
  "Force stop keeps only the session of a queued follow-up that $followUp",
  ({ switchesInstance }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-fs-fu");
      const otherInstanceId = ProviderInstanceId.make("codex-other");
      const eventQueues = new Map<
        ProviderSessionId,
        Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>
      >();
      const started: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
      const interrupted: Array<ProviderAdapter.ProviderAdapterV2InterruptInput> = [];
      let opened = 0;
      const onOpen = (
        id: ProviderSessionId,
        events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>,
      ) => {
        opened += 1;
        eventQueues.set(id, events);
      };
      const layerLive = makeLayer(
        "thread-stop-fs-fu",
        [
          makeLiveAdapter({
            instanceId,
            cwd,
            onOpen,
            onStart: (t) => started.push(t),
            onInterrupt: (i) => interrupted.push(i),
          }),
          makeLiveAdapter({
            instanceId: otherInstanceId,
            cwd,
            onOpen,
            onStart: (t) => started.push(t),
            onInterrupt: (i) => interrupted.push(i),
          }),
        ],
        Layer.effect(
          ProviderSessionManager.ProviderSessionManagerV2,
          Effect.gen(function* () {
            const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
            const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
            return ProviderSessionManager.ProviderSessionManagerV2.of({
              ...sessions,
              releaseUnlessBusy: (input) =>
                worker
                  .drain()
                  .pipe(Effect.orDie, Effect.andThen(sessions.releaseUnlessBusy(input))),
            });
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threadId = ThreadId.make("thread:fs-fu");
        yield* startLiveTurn(threadId, cwd, "first");
        yield* send(
          threadId,
          "follow-up",
          "queue_after_active",
          switchesInstance
            ? { modelSelection: { ...modelSelection, instanceId: otherInstanceId } }
            : undefined,
        );
        const res = yield* (yield* ThreadManagementService.ThreadManagementService).forceStopThread(
          { threadId },
        );
        yield* worker.drain();
        const [stopped, followUp] = [started[0]!, started[1]!];
        const psId = followUp.providerThread.providerSessionId!;
        assert.deepEqual(
          [
            opened,
            yield* sessions.isLive(stopped.providerThread.providerSessionId!),
            yield* sessions.isLive(psId),
            res.outcome,
          ],
          [switchesInstance ? 2 : 1, !switchesInstance, true, "released"],
        );
        assert.isFalse(
          interrupted.some((i) => String(i.providerTurnId).includes(followUp.attemptId)),
        );
        yield* Queue.offer(eventQueues.get(psId)!, {
          type: "turn.terminal",
          driver,
          providerThreadId: followUp.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${followUp.attemptId}`),
          runOrdinal: followUp.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* worker.drain();
        yield* TestClock.adjust("31 minutes");
        assert.isFalse(yield* sessions.isLive(psId));
      }).pipe(Effect.provide(layerLive));
    }),
);

it.effect(
  "a child the user resumes after the parent's Stop wakes the parent when it finishes",
  () =>
    Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const parentId = ThreadId.make("thread:stop-resume-parent");
      yield* createWatchingThread(parentId, 3);
      yield* send(parentId, "first", "start_immediately");
      const childId = yield* delegate(parentId, "resumed child");
      const parentRun = (yield* o.getThreadProjection(parentId)).runs[0]!;
      const stopCmd = CommandId.make("stop-resume-parent");
      yield* o.dispatch({
        type: "run.interrupt",
        commandId: stopCmd,
        threadId: parentId,
        runId: parentRun.id,
        holdQueue: true,
      });
      yield* (yield* ThreadManagementService.ThreadManagementService).stopDelegatedTasks({
        threadId: parentId,
        commandId: stopCmd,
      });
      yield* o.recoverDelegatedTasks;
      const interrupted = (yield* o.getThreadProjection(childId)).runs[0]!;
      const childTask = (yield* o.getThreadProjection(parentId)).subagents[0]!;
      yield* send(childId, "", "start_immediately", { manualContinuationOfRunId: interrupted.id });
      const resumed = (yield* o.getThreadProjection(childId)).runs.at(-1)!;
      const now = yield* DateTime.now;
      yield* applyAll([
        {
          id: "res:ans",
          type: "message.updated",
          threadId: childId,
          runId: resumed.id,
          occurredAt: now,
          payload: {
            id: MessageId.make("res:ans"),
            threadId: childId,
            runId: resumed.id,
            nodeId: null,
            role: "assistant",
            text: "CHILD_DONE",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "server",
            createdAt: now,
            updatedAt: now,
          },
        },
        runEv("res:done", resumed, now, { status: "completed", startedAt: now, completedAt: now }),
      ]);
      yield* o.recoverDelegatedTasks;
      const p = yield* o.getThreadProjection(parentId);
      const followup = p.subagents.find((t) => t.id === resumed.delegatedTaskId);
      assert.equal(followup?.status, "completed");
      assert.notEqual(followup?.completionDelivery?.state, "disposed");
      assert.deepEqual(
        pendingStoppedDelegatedTasks({
          providerThreadId: parentRun.providerThreadId,
          runs: p.runs,
          providerTurns: p.providerTurns,
          attempts: p.attempts,
          subagents: p.subagents,
          compactionMessageIds: new Set(),
        }).map((t) => t.id),
        [childTask.id],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop reaches the provider while a steer on the same turn is still running", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("thread-stop-behind-steer");
    const steerStarted = yield* Deferred.make<void>();
    const layerLive = makeLayer("thread-stop-behind-steer", [
      makeLiveAdapter({
        instanceId,
        cwd,
        steerTurn: () =>
          Deferred.succeed(steerStarted, undefined).pipe(Effect.andThen(Effect.never)),
      }),
    ]);
    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:stop-behind-steer");
      yield* startLiveTurn(threadId, cwd);
      const run = (yield* o.getThreadProjection(threadId)).runs[0]!;
      yield* o.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer:sbs"),
        threadId,
        messageId: MessageId.make("msg:sbs"),
        text: "Also do this.",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: run.id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steerStarted);
      yield* stopThread("stop:sbs", threadId);
      assert.deepEqual(
        (yield* outbox.listByCommandId(CommandId.make("stop:sbs"))).map(
          (e) => `${e.request.type}:${e.status}`,
        ),
        ["provider-turn.interrupt:pending"],
      );
      assert.equal(
        Option.getOrUndefined(yield* outbox.claimNext({ workerId: "sbs-worker" }))?.request.type,
        "provider-turn.interrupt",
      );
    }).pipe(Effect.provide(layerLive));
  }),
);
