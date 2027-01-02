import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const childError = "Failed to initialize session: No space left on device";

type TurnEntry = {
  readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
  readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
};

const emitTerminal = (entry: TurnEntry, status: "completed" | "interrupted") =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const providerTurnId = ProviderTurnId.make(`provider-turn:${entry.turn.attemptId}`);
    yield* Queue.offer(entry.events, {
      type: "provider_turn.updated",
      driver,
      providerTurn: {
        id: providerTurnId,
        providerThreadId: entry.turn.providerThread.id,
        nodeId: entry.turn.rootNodeId,
        runAttemptId: entry.turn.attemptId,
        nativeTurnRef: null,
        ordinal: entry.turn.providerTurnOrdinal,
        status,
        startedAt: now,
        completedAt: now,
      },
    });
    yield* Queue.offer(entry.events, {
      type: "turn.terminal",
      driver,
      providerThreadId: entry.turn.providerThread.id,
      providerTurnId,
      runOrdinal: entry.turn.runOrdinal,
      status,
      failure: null,
      threadDisposition: "reusable",
    });
  });

const makeAdapter = (
  cwd: string,
  turns: Array<TurnEntry>,
  failDelegatedChild: boolean,
): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: (session) =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      return {
        instanceId,
        driver,
        providerSessionId: session.providerSessionId,
        providerSession: {
          id: session.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd,
          model: modelSelection.model,
          capabilities: ClaudeProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId }) =>
          failDelegatedChild && IdAllocator.isDelegatedTaskThread(threadId)
            ? Effect.fail(
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver,
                  threadId,
                  cause: new Error(childError),
                }),
              )
            : Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: session.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
        resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
        startTurn: (turn) =>
          Effect.gen(function* () {
            turns.push({ turn, events });
            yield* Queue.offer(events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            });
          }),
        steerTurn: () => Effect.die(new Error("unused")),
        interruptTurn: ({ providerTurnId }) =>
          Effect.gen(function* () {
            const entry = turns.find(
              (candidate) =>
                ProviderTurnId.make(`provider-turn:${candidate.turn.attemptId}`) === providerTurnId,
            );
            if (entry !== undefined) yield* emitTerminal(entry, "interrupted");
          }),
        respondToRuntimeRequest: () => Effect.die(new Error("unused")),
        readThreadSnapshot: () => Effect.die(new Error("unused")),
        rollbackThread: () => Effect.die(new Error("unused")),
        forkThread: () => Effect.die(new Error("unused")),
      };
    }),
});

const startDelegatedParent = Effect.fn("startDelegatedParent")(function* (
  parentThreadId: ThreadId,
  cwd: string,
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("create-parent"),
    threadId: parentThreadId,
    projectId: ProjectId.make("project:delegated"),
    title: "Parent",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: cwd,
    createdBy: "user",
    creationSource: "web",
  });
  const parentRunning = yield* watch(
    (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
  );
  yield* orchestrator.dispatch({
    type: "message.dispatch",
    commandId: CommandId.make("start-parent"),
    threadId: parentThreadId,
    messageId: MessageId.make("message:start-parent"),
    text: "Delegate",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
  yield* worker.drain();
  yield* Fiber.join(parentRunning);
  const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make("delegate"),
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: "Do work",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
  return { task, childThreadId: task.childThreadId!, watch };
});

it.effect("a delegated child that fails to start reaches its parent after a failed read", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delegated-child-terminal-retry");
    const turns: Array<TurnEntry> = [];
    const parentThreadId = ThreadId.make("thread:delegated-terminal-retry-parent");
    let armed = false;
    const layer = ProviderReplayHarness.layerWithRegistry(
      { name: "delegated-child-terminal-retry" },
      ProviderAdapterRegistry.layerSingle(makeAdapter(cwd, turns, true)),
      {
        runEffectWorker: false,
        runContinuationWorker: true,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) => {
            if (armed && filter?.subagentChildThreadIds !== undefined) {
              armed = false;
              return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
            }
            return store.getThreadRecords(threadId, fields, filter);
          },
        }),
      },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { task, childThreadId, watch } = yield* startDelegatedParent(parentThreadId, cwd);
      armed = true;
      const childFailed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.threadId === childThreadId &&
          event.payload.status === "failed",
      );
      for (let i = 0; i < 5; i++) {
        yield* worker.drain();
        yield* TestClock.adjust("1 second");
      }
      yield* Fiber.join(childFailed);
      yield* emitTerminal(
        turns.find((entry) => entry.turn.threadId === parentThreadId)!,
        "completed",
      );
      for (let i = 0; i < 5; i++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }
      assert.isFalse(armed);
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const settled = parent.subagents.find((row) => row.id === task.id);
      assert.equal(settled?.status, "failed");
      assert.equal(settled?.result, childError);
      assert.isTrue(
        parent.messages.some((m) => m.delegatedCompletion?.taskIds.includes(task.id) === true),
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("stopping a delegated child with a queued message does not report the task ended", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("delegated-stop-race");
    const turns: Array<TurnEntry> = [];
    const parentThreadId = ThreadId.make("thread:delegated-stop-race-parent");
    const layer = ProviderReplayHarness.layerWithRegistry(
      { name: "delegated-stop-race" },
      ProviderAdapterRegistry.layerSingle(makeAdapter(cwd, turns, false)),
      { runEffectWorker: false, runContinuationWorker: true },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const settle = Effect.gen(function* () {
        for (let i = 0; i < 5; i++) {
          yield* worker.drain();
          yield* TestClock.adjust("1 second");
        }
      });
      const { task, childThreadId } = yield* startDelegatedParent(parentThreadId, cwd);
      yield* emitTerminal(
        turns.find((entry) => entry.turn.threadId === parentThreadId)!,
        "completed",
      );
      yield* settle;
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("child-follow-up"),
        threadId: childThreadId,
        messageId: MessageId.make("message:child-follow-up"),
        text: "Follow up",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("child-stop"),
        threadId: childThreadId,
        runId: childRun.id,
        holdQueue: true,
      });
      yield* settle;
      const child = yield* orchestrator.getThreadProjection(childThreadId);
      assert.deepEqual(
        child.runs.map((run) => [run.ordinal, run.status, run.queueHeld ?? false]),
        [
          [1, "interrupted", false],
          [2, "queued", true],
        ],
      );
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.notInclude(
        ["completed", "failed", "cancelled", "interrupted"],
        parent.subagents.find((row) => row.id === task.id)?.status,
      );
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("child-discard"),
        threadId: childThreadId,
        runId: child.runs[1]!.id,
      });
      yield* settle;
      assert.equal(
        (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
          (row) => row.id === task.id,
        )?.status,
        "interrupted",
      );
    }).pipe(Effect.provide(layer));
  }),
);
