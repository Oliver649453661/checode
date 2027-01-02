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
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die(new Error("unused")),
} as ProviderAdapter.ProviderAdapterV2["Service"];

class Offers extends Context.Service<
  Offers,
  Ref.Ref<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>
>()("che/orchestration-v2/RemoteDelegatedTask.test/Offers") {}

const db = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  db,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(db)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "remote-delegated-task" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: db, runEffectWorker: false },
  ),
).pipe(
  Layer.provide(
    Layer.effect(
      ProviderContinuationRequests.ProviderContinuationRequests,
      Offers.pipe(
        Effect.map((offers) => ({
          offer: (req) => Ref.update(offers, (s) => [...s, req]),
          take: Effect.never,
        })),
      ),
    ),
  ),
  Layer.provideMerge(
    Layer.effect(
      Offers,
      Ref.make<ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>>([]),
    ),
  ),
);

const remoteChild = {
  environmentId: EnvironmentId.make("environment:box"),
  threadId: ThreadId.make("thread:on-the-box"),
  label: "Box",
};

const seedLiveParent = (name: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make(`thread:${name}`);
    const runId = RunId.make(`run:${name}`);
    const rootNodeId = NodeId.make(`node:${name}:root`);
    const ptId = ProviderThreadId.make(`pt:${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`c:${name}`),
      threadId,
      projectId: ProjectId.make("project:remote"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* sink.write({
      commandId: CommandId.make(`seed:${name}`),
      events: [
        {
          id: EventId.make(`ev:pt:${name}`),
          type: "provider-thread.updated",
          threadId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: ptId,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: rootNodeId,
            nativeThreadRef: { driver, nativeId: `n:${name}`, strength: "strong" },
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
          id: EventId.make(`ev:n:${name}`),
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
            providerThreadId: ptId,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`ev:r:${name}`),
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
            providerThreadId: ptId,
            userMessageId: MessageId.make(`m:${name}`),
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

const requestFor = (parent: Effect.Success<ReturnType<typeof seedLiveParent>>) => ({
  type: "delegated_task.remote.request" as const,
  commandId: CommandId.make(`req:${parent.threadId}`),
  parentThreadId: parent.threadId,
  parentRunId: parent.runId,
  parentNodeId: parent.rootNodeId,
  task: "Run suite.",
  driver: ProviderDriverKind.make("remote"),
  modelSelection,
  remoteChild,
  completionWake: "always" as const,
});

it.layer(layerTest)("remote delegated tasks", (it) => {
  it.effect("keeps concurrent parent settlement and checkpoint through result and wake", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const live = yield* seedLiveParent("settlement");
      const { threadId, runId } = live;
      yield* orchestrator.dispatch(requestFor(live));
      const seed = yield* orchestrator.getThreadProjection(threadId);
      const taskId = seed.subagents[0]!.id;
      const now = yield* DateTime.now;
      const checkpointId = CheckpointId.make("cp:settlement");
      const settle = (run: (typeof seed.runs)[number], capture: boolean) =>
        sink.write({
          commandId: CommandId.make(`settle:${capture}`),
          events: [
            {
              id: EventId.make(`ev:settle:${capture}`),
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
          commandId: CommandId.make("complete"),
          parentThreadId: threadId,
          taskId,
          status: "completed",
          result: "All green.",
          stoppedThere: "ran-out",
        });
      }
      const completed = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      assert.equal(completed.status, "completed");
      const delivery = completed.delegatedCompletion?.delivery;
      assert.isDefined(delivery);
      if (!delivery) return;
      const wakeId = RunId.make("run:wake");
      yield* sink.write({
        commandId: CommandId.make("seed:wake"),
        events: [
          {
            id: EventId.make("ev:wr"),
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
            id: EventId.make("ev:wm"),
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
      assert.equal(settled.subagents[0]?.completionDelivery?.state, "delivered");
    }),
  );

  it.effect("does not recover a reserved wake or accept its message after rollback", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seedLiveParent("rollback");
      yield* orchestrator.dispatch(requestFor(parent));
      const task = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.remote.complete",
        commandId: CommandId.make("complete:rb"),
        parentThreadId: parent.threadId,
        taskId: task.id,
        status: "completed",
        result: "Done.",
        stoppedThere: "ran-out",
      });
      const run = (yield* orchestrator.getThreadProjection(parent.threadId)).runs[0]!;
      const delivery = run.delegatedCompletion?.delivery;
      assert.isDefined(delivery);
      if (!delivery) return;
      const now = yield* DateTime.now;
      yield* sink.write({
        commandId: CommandId.make("rb"),
        events: [
          {
            id: EventId.make("ev:rb"),
            type: "run.updated",
            threadId: parent.threadId,
            runId: parent.runId,
            occurredAt: now,
            payload: { ...run, status: "rolled_back", completedAt: now },
          },
        ],
      });
      const offers = yield* Offers;
      yield* Ref.set(offers, []);
      yield* orchestrator.recoverDelegatedTasks;
      assert.isFalse((yield* Ref.get(offers)).some((w) => w.threadId === parent.threadId));
      assert.equal(
        (yield* orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("stale"),
            threadId: parent.threadId,
            messageId: delivery.messageId,
            text: "Stale",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: {
              parentRunId: parent.runId,
              generation: delivery.generation,
              taskIds: delivery.taskIds,
            },
          })
          .pipe(Effect.flip))._tag,
        "OrchestratorDispatchError",
      );
    }),
  );

  it.effect.each(["stopped", "ran-out"] as const)(
    "reports remote cancellation unless parent stop was confirmed (%s)",
    (stoppedThere) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const parent = yield* seedLiveParent(`cancel-${stoppedThere}`);
        yield* orchestrator.dispatch(requestFor(parent));
        const [task] = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.complete",
          commandId: CommandId.make(`c:${parent.threadId}`),
          parentThreadId: parent.threadId,
          taskId: task!.id,
          status: "cancelled",
          result: "Cancelled.",
          stoppedThere,
        });
        const [cancelled] = (yield* orchestrator.getThreadProjection(parent.threadId)).subagents;
        assert.equal(
          cancelled?.completionDelivery?.state,
          stoppedThere === "stopped" ? "disposed" : "claimed",
        );
        assert.equal(
          (yield* Ref.get(yield* Offers)).some((w) => w.threadId === parent.threadId),
          stoppedThere !== "stopped",
        );
      }),
  );

  it.effect(
    "records despite unreadable history, wakes once, and refuses duplicate completion",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const brokenParent = yield* seedLiveParent("broken");
        const now = yield* DateTime.now;
        const { runs } = yield* orchestrator.getThreadProjection(brokenParent.threadId);
        const oldRunId = RunId.make("run:broken:finished");
        yield* sink.write({
          commandId: CommandId.make("seed:broken"),
          events: [
            {
              id: EventId.make("ev:broken"),
              type: "run.updated",
              threadId: brokenParent.threadId,
              runId: oldRunId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                ...runs[0]!,
                id: oldRunId,
                ordinal: 2,
                rootNodeId: null,
                status: "completed",
                completedAt: now,
              },
            },
          ],
        });
        yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = ${oldRunId}`;
        assert.isTrue(
          (yield* orchestrator.dispatch(requestFor(brokenParent))).storedEvents.some(
            ({ event }) => event.type === "subagent.updated",
          ),
        );

        const parent = yield* seedLiveParent("completes");
        const recorded = yield* orchestrator.dispatch(requestFor(parent));
        const taskEvent = recorded.storedEvents.find((s) => s.event.type === "subagent.updated");
        const taskId =
          taskEvent?.event.type === "subagent.updated" ? taskEvent.event.payload.id : undefined;
        assert.isDefined(taskId);
        const offers = yield* Offers;
        yield* Ref.set(offers, []);
        const complete = (result: string) =>
          orchestrator.dispatch({
            type: "delegated_task.remote.complete",
            commandId: CommandId.make(`done:${result}`),
            parentThreadId: parent.threadId,
            taskId: taskId!,
            status: "completed",
            result,
            stoppedThere: "ran-out",
          });
        yield* complete("Pass.");
        assert.equal(
          (yield* complete("Late.").pipe(Effect.flip))._tag,
          "OrchestratorDispatchError",
        );
        assert.equal((yield* Ref.get(offers)).length, 1);
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make("arch"),
          threadId: parent.threadId,
        });
        assert.isNotNull((yield* orchestrator.getThreadShell(parent.threadId))?.archivedAt);
      }),
  );
});
