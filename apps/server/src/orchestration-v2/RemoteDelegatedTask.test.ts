import { assert, it, vi } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

// A delegated task whose child runs in a linked environment is recorded on
// its parent without a child thread here, and completing it wakes the parent
// the way a local child's result does.

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for delegated task records"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/** Every parent wake the orchestrator offers, for the tests to read. */
class Offers extends Context.Service<
  Offers,
  Ref.Ref<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>
>()("che/orchestration-v2/RemoteDelegatedTask.test/Offers") {}
const layerOffers = Layer.effect(
  Offers,
  Ref.make<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>([]),
);
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "remote-delegated-task" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
).pipe(
  Layer.provide(
    Layer.effect(
      ProviderContinuationRequests.ProviderContinuationRequests,
      Offers.pipe(
        Effect.map((offers) => ({
          offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
            Ref.update(offers, (seen) => [...seen, request]),
          take: Effect.never,
        })),
      ),
    ),
  ),
  Layer.provideMerge(layerOffers),
);

/** A parent thread whose run is live, as when its agent calls delegate_task. */
const seedLiveParent = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const rootNodeId = NodeId.make(`node:${name}:root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:create:${name}`),
      threadId,
      projectId: ProjectId.make("project:remote-delegated-task"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* sink.write({
      commandId: CommandId.make(`command:seed:${name}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${name}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `native:${name}`, strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:seed-node:${name}`),
          type: "node.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: rootNodeId,
            threadId,
            runId,
            parentNodeId: null,
            rootNodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:seed-run:${name}`),
          type: "run.updated",
          threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: 1,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${name}`),
            rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    return { threadId, runId, rootNodeId };
  });

const remoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:on-the-box"),
  label: "Box",
};

const requestFor = (
  parent: Effect.Success<ReturnType<typeof seedLiveParent>>,
  completionWake: "always" | "settled_only" = "always",
  suffix = "",
) => ({
  type: "delegated_task.remote.request" as const,
  commandId: CommandId.make(`command:remote-delegate:${parent.threadId}${suffix}`),
  parentThreadId: parent.threadId,
  parentRunId: parent.runId,
  parentNodeId: parent.rootNodeId,
  task: "Run the suite there.",
  driver: ProviderDriverKind.make("remote"),
  modelSelection,
  remoteChild,
  completionWake,
});

it.layer(layerTest)("a delegated task in a linked environment", (it) => {
  it.effect(
    "keeps a concurrent parent settlement and checkpoint through a remote result and wake",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const live = yield* seedLiveParent("remote-settlement");
        const { threadId, runId } = live;
        yield* orchestrator.dispatch(requestFor(live));
        const seed = yield* orchestrator.getThreadProjection(threadId);
        const taskId = seed.subagents[0]!.id;
        const now = yield* DateTime.now;
        const checkpointId = CheckpointId.make("checkpoint:remote-settlement");
        const settle = (run: (typeof seed.runs)[number], capture: boolean) =>
          sink.write({
            commandId: CommandId.make(`command:runtime-reconcile:remote-settlement:${capture}`),
            events: [
              {
                id: EventId.make(`event:remote-settlement:${capture}`),
                type: "run.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...run,
                  status: "completed",
                  completedAt: now,
                  checkpointId: capture ? checkpointId : null,
                },
              },
            ],
          });
        const commit = sink.commitCommand;
        {
          using _race = vi
            .spyOn(sink, "commitCommand")
            .mockImplementation((input) =>
              input.commandType === "delegated_task.remote.complete"
                ? settle(seed.runs[0]!, false).pipe(Effect.andThen(commit(input)))
                : commit(input),
            );
          yield* orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make("command:complete:remote-settlement"),
            parentThreadId: threadId,
            taskId,
            status: "completed",
            result: "All green.",
            stoppedThere: "ran-out",
          });
        }
        const completed = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        assert.equal(completed.status, "completed");
        assert.deepEqual(completed.completedAt, now);
        const delivery = completed.delegatedCompletion!.delivery!;
        const wakeId = RunId.make("run:remote-settlement:wake");
        yield* sink.write({
          commandId: CommandId.make("command:runtime-reconcile:seed-terminal-wake"),
          events: [
            {
              id: EventId.make("event:remote-settlement:wake-run"),
              type: "run.updated",
              threadId,
              runId: wakeId,
              occurredAt: now,
              payload: {
                ...seed.runs[0]!,
                id: wakeId,
                ordinal: 2,
                userMessageId: delivery.messageId,
                rootNodeId: null,
                status: "completed",
                completedAt: now,
              },
            },
            {
              id: EventId.make("event:remote-settlement:wake-message"),
              type: "message.updated",
              threadId,
              runId: wakeId,
              occurredAt: now,
              payload: {
                id: delivery.messageId,
                threadId,
                runId: wakeId,
                nodeId: null,
                role: "user",
                text: "Wake",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
                delegatedCompletion: {
                  parentRunId: runId,
                  generation: delivery.generation,
                  taskIds: [taskId],
                },
              },
            },
          ],
        });
        const write = sink.writeWithEffects;
        let captured = false;
        using _capture = vi.spyOn(sink, "writeWithEffects").mockImplementation((input) => {
          if (captured || !input.events.some((e) => e.type === "run.updated" && e.runId === runId))
            return write(input);
          captured = true;
          return settle(completed, true).pipe(Effect.andThen(write(input)));
        });
        yield* orchestrator.recoverDelegatedTasks;
        const settled = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(captured);
        assert.equal(settled.runs[0]!.checkpointId, checkpointId);
        assert.isNull(settled.runs[0]!.delegatedCompletion?.delivery);
        assert.equal(settled.subagents[0]?.completionDelivery?.state, "delivered");
      }),
  );

  it.effect("does not recover a reserved wake or accept its message after a rollback", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seedLiveParent("rolled-back-wake");
      const { threadId, runId } = parent;
      yield* orchestrator.dispatch(requestFor(parent));
      const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("command:complete:rolled-back-wake"),
        parentThreadId: threadId,
        taskId: task.id,
        status: "completed",
        result: "Finished.",
        stoppedThere: "ran-out",
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const delivery = run.delegatedCompletion!.delivery!;
      const now = yield* DateTime.now;
      yield* sink.write({
        commandId: CommandId.make("command:runtime-reconcile:rolled-back-wake"),
        events: [
          {
            id: EventId.make("event:rolled-back-wake"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: { ...run, status: "rolled_back", completedAt: now },
          },
        ],
      });
      const offers = yield* Offers;
      yield* Ref.set(offers, []);
      yield* orchestrator.recoverDelegatedTasks;
      assert.isFalse((yield* Ref.get(offers)).some((wake) => wake.threadId === threadId));
      const error = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:stale-wake"),
          threadId,
          messageId: delivery.messageId,
          text: "Stale result",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: runId,
            generation: delivery.generation,
            taskIds: delivery.taskIds,
          },
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
    }),
  );

  it.effect("is recorded on its parent without a child thread here, once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveParent("records");
      const request = requestFor(parent);
      yield* orchestrator.dispatch(request);
      yield* orchestrator.dispatch(request);
      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      assert.equal(projection.subagents.length, 1);
      const [task] = projection.subagents;
      assert.equal(task?.childThreadId, null);
      assert.deepEqual(task?.remoteChild, remoteChild);
      assert.deepEqual(task?.modelSelection, modelSelection);
      assert.equal(task?.status, "running");
      const item = projection.turnItems.find((candidate) => candidate.type === "subagent");
      assert.deepEqual(item?.type === "subagent" ? item.remoteChild : undefined, remoteChild);
      // No thread was created here for the child.
      assert.equal(yield* orchestrator.getThreadShell(remoteChild.threadId), null);
      const other = yield* seedLiveParent("records-no-task");
      const index = yield* (yield* ProjectionStore.ProjectionStoreV2).listActiveShellIndex();
      assert.isTrue(index.find((entry) => entry.id === parent.threadId)?.hasRemoteTasks);
      assert.isFalse(index.find((entry) => entry.id === other.threadId)?.hasRemoteTasks);
      // Nothing here can cancel the task there, so it must not block archiving.
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:records"),
        threadId: parent.threadId,
      });
      assert.isNotNull((yield* orchestrator.getThreadShell(parent.threadId))?.archivedAt);
    }),
  );

  it.effect.each(["timeout", "late read", "restart"] as const)(
    "recovers a result when the blocking parent ended before its receipt (%s)",
    (ending) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const live = yield* seedLiveParent(ending);
        const { threadId, runId } = live;
        yield* orchestrator.dispatch(requestFor(live, "settled_only"));
        if (ending === "restart") {
          yield* orchestrator.dispatch(requestFor(live, "settled_only", ":second"));
        }
        const parent = yield* orchestrator.getThreadProjection(threadId);
        const taskIds = parent.subagents.map((task) => task.id);
        const [taskId] = taskIds;
        for (const [index, id] of taskIds.entries()) {
          yield* orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make(`command:complete:${ending}:${index}`),
            parentThreadId: threadId,
            taskId: id,
            status: ending === "restart" ? "failed" : "completed",
            result: ending === "restart" ? "Tests failed." : "All green.",
            stoppedThere: "ran-out",
          });
        }
        const offers = yield* Offers;
        const wakes = Ref.get(offers).pipe(
          Effect.map((all) => all.filter((wake) => wake.threadId === threadId)),
        );
        assert.isEmpty(yield* wakes);
        const now = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make(`command:runtime-reconcile:${ending}`),
          events: [
            {
              id: EventId.make(`event:cut:${ending}`),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...parent.runs[0]!, status: "cancelled", completedAt: now },
            },
          ],
        });
        if (ending === "restart") yield* orchestrator.recoverDelegatedTasks;
        else
          yield* orchestrator.dispatch({
            commandId: CommandId.make(`command:release:${ending}`),
            parentThreadId: threadId,
            taskId: taskId!,
            ...(ending === "timeout"
              ? { type: "delegated_task.wake-policy" as const, completionWake: "always" as const }
              : {
                  type: "delegated_task.completion-delivery.acknowledge" as const,
                  observedByRunId: null,
                }),
          });
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(recovered.runs[0]?.delegatedCompletion?.delivery?.taskIds, taskIds);
        assert.deepEqual(
          recovered.subagents.map((task) => task.completionDelivery?.state),
          taskIds.map(() => "claimed" as const),
        );
        assert.lengthOf(yield* wakes, 1);
      }),
  );

  it.effect(
    "cancelling a sibling queued wake while the parent is live does not claim a pending blocking wait",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const live = yield* seedLiveParent("live-sibling-cancel");
        const { threadId, runId } = live;
        yield* orchestrator.dispatch(requestFor(live, "always", ":async"));
        yield* orchestrator.dispatch(requestFor(live, "settled_only", ":wait"));
        const [asyncTask, waitTask] = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("command:complete:live-sibling:async"),
          parentThreadId: threadId,
          taskId: asyncTask!.id,
          status: "completed",
          result: "Async done.",
          stoppedThere: "ran-out",
        });
        const delivery = (yield* orchestrator.getThreadProjection(threadId)).runs[0]
          ?.delegatedCompletion?.delivery;
        assert.isDefined(delivery);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:dispatch:live-sibling:wake"),
          threadId,
          messageId: delivery!.messageId,
          text: "Async wake",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: runId,
            generation: delivery!.generation,
            taskIds: delivery!.taskIds,
          },
        });
        const wakeRun = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === delivery!.messageId,
        );
        assert.equal(wakeRun?.status, "queued");
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make("command:complete:live-sibling:wait"),
          parentThreadId: threadId,
          taskId: waitTask!.id,
          status: "completed",
          result: "Wait done.",
          stoppedThere: "ran-out",
        });
        const offers = yield* Offers;
        yield* Ref.set(offers, []);
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("command:cancel:live-sibling:wake"),
          threadId,
          runId: wakeRun!.id,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.subagents.find((candidate) => candidate.id === waitTask!.id)?.completionDelivery
            ?.state,
          "pending",
        );
        assert.isNull(after.runs[0]?.delegatedCompletion?.delivery);
        assert.isFalse((yield* Ref.get(offers)).some((wake) => wake.threadId === threadId));
      }),
  );

  it.effect.each(["stopped", "ran-out", undefined] as const)(
    "reports a remote cancellation unless the parent's stop was confirmed (%s)",
    (stoppedThere) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seedLiveParent(`cancel-${stoppedThere}`);
        yield* orchestrator.dispatch(requestFor(parent));
        const { threadId } = parent;
        const [task] = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`command:complete:${threadId}`),
          parentThreadId: threadId,
          taskId: task!.id,
          status: "cancelled",
          result: stoppedThere === undefined ? "Could not stop it there." : "Cancelled.",
          ...(stoppedThere === undefined ? {} : { stoppedThere }),
        });
        const [cancelled] = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        assert.equal(cancelled?.status, "cancelled");
        assert.equal(
          cancelled?.completionDelivery?.state,
          stoppedThere === "stopped" ? "disposed" : "claimed",
        );
        const offers = yield* Ref.get(yield* Offers);
        assert.equal(
          offers.some((wake) => wake.threadId === threadId),
          stoppedThere !== "stopped",
        );
      }),
  );

  it.effect("wakes its parent with the result when it completes there", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seedLiveParent("completes");
      const recorded = yield* orchestrator.dispatch(requestFor(parent));
      const taskEvent = recorded.storedEvents.find(
        (stored) => stored.event.type === "subagent.updated",
      );
      const taskId =
        taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
      assert.isDefined(taskId);
      // Until it completes, it is open, and a restarted follower picks it up.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const openFor = projections.getOpenRemoteDelegatedTasks.pipe(
        Effect.map((open) => open.filter((task) => task.parentThreadId === parent.threadId)),
      );
      assert.deepEqual(yield* openFor, [{ parentThreadId: parent.threadId, taskId: taskId! }]);
      const offers = yield* Offers;
      yield* Ref.set(offers, []);
      const complete = (result: string) =>
        orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`command:remote-complete:${result}`),
          parentThreadId: parent.threadId,
          taskId: taskId!,
          status: "completed",
          result,
          stoppedThere: "ran-out",
        });
      yield* complete("All 412 tests pass on the box.");
      // A second report is refused, so the first result stands.
      const late = yield* complete("A late, different answer.").pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");

      const projection = yield* orchestrator.getThreadProjection(parent.threadId);
      const task = projection.subagents.find((candidate) => candidate.id === taskId);
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "All 412 tests pass on the box.");
      // The live parent run claimed it, so task_status acknowledges it as for a local child.
      assert.equal(task?.completionDelivery?.state, "claimed");
      // Nothing is left for the follower to pick up after a restart.
      assert.deepEqual(yield* openFor, []);
      const item = projection.turnItems.find(
        (candidate) => candidate.type === "subagent" && candidate.subagentId === taskId,
      );
      assert.equal(item?.status, "completed");
      // The parent's live run is offered the delivery, as for a local child.
      const delivery = projection.runs.find((run) => run.id === parent.runId)?.delegatedCompletion
        ?.delivery;
      assert.deepEqual(delivery?.taskIds, [taskId]);
      const offered = yield* Ref.get(offers);
      assert.equal(offered.length, 1);
      assert.equal(offered[0]?.threadId, parent.threadId);
    }),
  );
});
