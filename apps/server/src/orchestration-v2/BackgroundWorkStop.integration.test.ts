import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
} from "@cheche/contracts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "test-model" };

const baseItem = (
  threadId: ThreadId,
  runId: RunId | null,
  nodeId: NodeId | null,
  now: DateTime.Utc,
) => ({
  threadId,
  runId,
  nodeId,
  nativeItemRef: null,
  parentItemId: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
  title: null,
});
const makeNode = (
  id: NodeId,
  threadId: ThreadId,
  runId: RunId | null,
  parentNodeId: NodeId | null,
  rootNodeId: NodeId,
  kind: "root_turn" | "subagent",
  status: "running" | "completed",
  now: DateTime.Utc,
  extra?: { readonly pt?: ProviderThreadId; readonly turn?: ProviderTurnId },
) => ({
  id,
  threadId,
  runId,
  parentNodeId,
  rootNodeId,
  kind,
  status,
  countsForRun: kind === "root_turn" && runId !== null,
  providerThreadId: extra?.pt ?? null,
  providerTurnId: extra?.turn ?? null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: now,
  completedAt: status === "completed" ? now : null,
});
const writeEvents = (events: Parameters<EventSink.EventSinkV2["Service"]["write"]>[0]["events"]) =>
  EventSink.EventSinkV2.use((sink) => sink.write({ events }));
const subBase = (
  threadId: ThreadId,
  childThreadId: ThreadId,
  prompt: string,
  now: DateTime.Utc,
) => ({
  threadId,
  origin: "provider_native" as const,
  driver,
  providerInstanceId: instanceId,
  providerThreadId: null,
  childThreadId,
  prompt,
  title: null,
  status: "running" as const,
  result: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
});

const stopEarlierBackgroundWork = (options: {
  readonly wakeAfterStop?: boolean;
  readonly workflowMember?: boolean;
  readonly stalledRun?: boolean;
}) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("background-work-stop");
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    const started: ProviderAdapter.ProviderAdapterV2TurnInput[] = [];
    const interrupts: ProviderAdapter.ProviderAdapterV2InterruptInput[] = [];
    const interruptCalls = yield* Queue.unbounded<void>();
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (input) =>
        DateTime.now.pipe(
          Effect.map((now) => ({
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready" as const,
              cwd,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:codex:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" as const },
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
              Effect.sync(() => void started.push(turn)).pipe(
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
            steerTurn: () => Effect.die(new Error("unused")),
            interruptTurn: (interrupt) =>
              Effect.sync(() => void interrupts.push(interrupt)).pipe(
                Effect.andThen(Queue.offer(interruptCalls, undefined)),
              ),
            respondToRuntimeRequest: () => Effect.die(new Error("unused")),
            readThreadSnapshot: () => Effect.die(new Error("unused")),
            rollbackThread: () => Effect.die(new Error("unused")),
            forkThread: () => Effect.die(new Error("unused")),
          })),
        ),
    };

    yield* Effect.gen(function* () {
      const o = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:background-work-stop");
      const watch = (pred: (e: OrchestrationV2DomainEvent) => boolean) =>
        o.streamDomainEvents.pipe(
          Stream.filter(pred),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      const send = (id: string, provider = false, queue = true) =>
        o.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(`message:${id}`),
          text: id,
          attachments: [],
          dispatchMode: { type: queue ? "queue_after_active" : "start_immediately" },
          createdBy: provider ? "agent" : "user",
          creationSource: provider ? "provider" : "web",
        });
      const createThread = (id: ThreadId, title: string, createdBy: "user" | "agent" = "user") =>
        o.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${id}`),
          threadId: id,
          projectId: ProjectId.make("project:background-work-stop"),
          title,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy,
          creationSource: createdBy === "agent" ? "provider" : "web",
        });
      const stop = (id: string) =>
        o.dispatch({ type: "thread.stop", commandId: CommandId.make(id), threadId });
      const drainUnconfirmedStop = Effect.gen(function* () {
        const drained = yield* Effect.forkChild(worker.drain());
        yield* Queue.take(interruptCalls);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(drained);
      });

      yield* createThread(threadId, "Background work stop");
      const running = yield* watch(
        (e) => e.type === "provider-turn.updated" && e.payload.status === "running",
      );
      yield* send("start-dev-server", false, false);
      yield* worker.drain();
      yield* Fiber.join(running);

      if (options.wakeAfterStop) {
        yield* send("follow-up");
        yield* stop("stop");
        yield* send("Background task completed.", true);
        const [stopped, followUp, wake] = (yield* o.getThreadProjection(threadId)).runs;
        assert.equal(stopped?.status, "running");
        assert.isTrue(followUp?.queueHeld && wake?.queueHeld);
        yield* drainUnconfirmedStop;
        yield* o.resumeQueuedRuns;
        yield* worker.drain();
        assert.deepEqual(
          (yield* o.getThreadProjection(threadId)).runs.map((r) => [
            r.status,
            r.queueHeld === true,
          ]),
          [
            ["interrupted", false],
            ["queued", true],
            ["queued", true],
          ],
        );
        assert.lengthOf(started, 1);
        return;
      }

      const first = started[0]!;
      const codexTurn = (yield* o.getThreadProjection(threadId)).providerTurns[0]!;
      const devServerId = TurnItemId.make("turn-item:dev-server");
      const now = yield* DateTime.now;
      const devServerItem = {
        ...baseItem(threadId, first.runId, first.rootNodeId, now),
        id: devServerId,
        providerThreadId: codexTurn.providerThreadId,
        providerTurnId: codexTurn.id,
        ordinal: 100,
        status: "running" as const,
        type: "command_execution" as const,
        input: "vp run dev --share",
      };
      yield* writeEvents([
        {
          id: EventId.make("dev-server"),
          type: "turn-item.updated",
          threadId,
          runId: first.runId,
          occurredAt: now,
          payload: devServerItem,
        },
      ]);

      if (options.stalledRun) {
        const before = yield* o.getThreadProjection(threadId);
        const run = before.runs[0]!;
        const node = before.nodes.find((c) => c.id === run.rootNodeId)!;
        const [messageId, approvalRequestId, approvalNodeId, approvalItemId] = [
          MessageId.make("partial-output"),
          RuntimeRequestId.make("request:stalled-approval"),
          NodeId.make("node:stalled-approval"),
          TurnItemId.make("turn-item:stalled-approval"),
        ];
        yield* writeEvents([
          {
            id: EventId.make("p-msg"),
            type: "message.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId: run.id,
              nodeId: node.id,
              role: "assistant",
              text: "Partial output",
              attachments: [],
              streaming: true,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("p-item"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...devServerItem,
              id: TurnItemId.make("partial-output"),
              type: "assistant_message",
              messageId,
              text: "Partial output",
              streaming: true,
            },
          },
          {
            id: EventId.make("a-node"),
            type: "node.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...node,
              id: approvalNodeId,
              parentNodeId: node.id,
              kind: "approval_request",
              status: "waiting",
              countsForRun: false,
              runtimeRequestId: approvalRequestId,
            },
          },
          {
            id: EventId.make("a-req"),
            type: "runtime-request.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: approvalRequestId,
              nodeId: approvalNodeId,
              providerTurnId: codexTurn.id,
              nativeRequestRef: { driver, nativeId: "approval", strength: "strong" },
              kind: "command",
              status: "pending",
              responseCapability: {
                type: "live",
                providerSessionId: first.providerThread.providerSessionId!,
              },
              createdAt: now,
              resolvedAt: null,
            },
          },
          {
            id: EventId.make("a-item"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...baseItem(threadId, run.id, approvalNodeId, now),
              id: approvalItemId,
              providerThreadId: codexTurn.providerThreadId,
              providerTurnId: codexTurn.id,
              ordinal: 101,
              status: "waiting",
              type: "approval_request",
              requestId: approvalRequestId,
              requestKind: "command",
              prompt: "rm -rf build",
            },
          },
        ]);
        yield* stop("stop-stalled");
        yield* drainUnconfirmedStop;
        const after = yield* o.getThreadProjection(threadId);
        assert.deepEqual(
          [
            after.runs[0]?.status,
            after.attempts[0]?.status,
            after.providerTurns[0]?.status,
            after.messages.find((m) => m.id === messageId)?.streaming,
            after.turnItems.find((i) => i.id === devServerId)?.status,
          ],
          ["interrupted", "interrupted", "interrupted", false, "interrupted"],
        );
        assert.deepEqual(
          [
            after.runtimeRequests.find((r) => r.id === approvalRequestId)?.status,
            after.nodes.find((n) => n.id === approvalNodeId)?.status,
            after.turnItems.find((i) => i.id === approvalItemId)?.status,
          ],
          ["cancelled", "interrupted", "interrupted"],
        );
        return;
      }

      const settled = yield* watch(
        (e) =>
          e.type === "run.updated" &&
          e.payload.id === first.runId &&
          e.payload.status === "completed",
      );
      yield* Queue.offerAll(events, [
        {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...codexTurn, status: "completed", completedAt: now },
        },
        {
          type: "turn.terminal",
          driver,
          providerThreadId: codexTurn.providerThreadId,
          providerTurnId: codexTurn.id,
          runOrdinal: first.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        },
      ]);
      yield* Fiber.join(settled);
      yield* worker.drain();

      const codexPt = (yield* o.getThreadProjection(threadId)).providerThreads[0]!;
      const subagentThread = (name: string) =>
        Effect.gen(function* () {
          const [id, rootId] = [ThreadId.make(`thread:${name}`), NodeId.make(`node:${name}-root`)];
          yield* createThread(id, name, "agent");
          yield* writeEvents([
            {
              id: EventId.make(`${name}-root`),
              type: "node.updated",
              threadId: id,
              occurredAt: now,
              payload: makeNode(rootId, id, null, null, rootId, "root_turn", "running", now),
            },
          ]);
          return { threadId: id, rootId };
        });
      const [reviewer, tester] = [
        yield* subagentThread("reviewer"),
        yield* subagentThread("tester"),
      ];
      const [nestedId, nestedItemId] = [
        NodeId.make("subagent:nested"),
        TurnItemId.make("turn-item:nested-subagent"),
      ];
      const nested = { ...subBase(reviewer.threadId, tester.threadId, "Check", now), runId: null };
      yield* writeEvents([
        options.workflowMember
          ? {
              id: EventId.make("wf-node"),
              type: "node.updated",
              threadId: reviewer.threadId,
              occurredAt: now,
              payload: makeNode(
                nestedId,
                reviewer.threadId,
                null,
                reviewer.rootId,
                reviewer.rootId,
                "subagent",
                "running",
                now,
              ),
            }
          : {
              id: EventId.make("nested-item"),
              type: "turn-item.updated",
              threadId: reviewer.threadId,
              occurredAt: now,
              payload: {
                ...nested,
                id: nestedItemId,
                nodeId: nestedId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                type: "subagent",
                subagentId: nestedId,
              },
            },
        {
          id: EventId.make("nested"),
          type: "subagent.updated",
          threadId: reviewer.threadId,
          occurredAt: now,
          payload: {
            ...nested,
            id: nestedId,
            parentNodeId: reviewer.rootId,
            createdBy: "agent",
            nativeTaskRef: options.workflowMember
              ? { driver, nativeId: "workflow:member", strength: "strong" }
              : null,
            model: null,
          },
        },
      ]);

      const settledRun = (
        ordinal: number,
        ptId: ProviderThreadId,
        runningItem?: { readonly id: TurnItemId; readonly kind: "command" | "subagent" },
      ) => {
        const [runId, attemptId, nodeId, providerTurnId] = [
          RunId.make(`run:${ordinal}`),
          RunAttemptId.make(`attempt:${ordinal}`),
          NodeId.make(`node:${ordinal}`),
          ProviderTurnId.make(`provider-turn:${ordinal}`),
        ];
        const batch: Array<OrchestrationV2DomainEvent> = [
          {
            id: EventId.make(`run:${ordinal}`),
            type: "run.created",
            threadId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal,
              providerInstanceId: instanceId,
              modelSelection,
              providerThreadId: ptId,
              userMessageId: MessageId.make(`msg:${ordinal}`),
              rootNodeId: nodeId,
              activeAttemptId: attemptId,
              status: "completed",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: EventId.make(`node:${ordinal}`),
            type: "node.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: makeNode(
              nodeId,
              threadId,
              runId,
              null,
              nodeId,
              "root_turn",
              "completed",
              now,
              { pt: ptId, turn: providerTurnId },
            ),
          },
          {
            id: EventId.make(`att:${ordinal}`),
            type: "run-attempt.created",
            threadId,
            occurredAt: now,
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: nodeId,
              providerInstanceId: instanceId,
              providerThreadId: ptId,
              providerTurnId,
              reason: "initial",
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
          {
            id: EventId.make(`pt:${ordinal}`),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: providerTurnId,
              providerThreadId: ptId,
              nodeId,
              runAttemptId: attemptId,
              nativeTurnRef: null,
              ordinal,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
        ];
        if (runningItem !== undefined) {
          const itemBase = {
            ...baseItem(threadId, runId, nodeId, now),
            id: runningItem.id,
            providerThreadId: ptId,
            providerTurnId,
            ordinal: ordinal * 100,
            status: "running" as const,
          };
          if (runningItem.kind === "command") {
            batch.push({
              id: EventId.make(`item:${ordinal}`),
              type: "turn-item.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...itemBase, type: "command_execution", input: "vp run test --watch" },
            });
          } else {
            const sub = { ...subBase(threadId, reviewer.threadId, "Review", now), runId };
            batch.push(
              {
                id: EventId.make(`item:${ordinal}`),
                type: "turn-item.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...itemBase,
                  ...sub,
                  providerThreadId: ProviderThreadId.make("pt:sub"),
                  type: "subagent",
                  subagentId: NodeId.make(`sub:${ordinal}`),
                },
              },
              {
                id: EventId.make(`sub:${ordinal}`),
                type: "subagent.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...sub,
                  id: NodeId.make(`sub:${ordinal}`),
                  parentNodeId: nodeId,
                  createdBy: "agent",
                  nativeTaskRef: null,
                  model: null,
                },
              },
            );
          }
        }
        return { runId, providerTurnId, events: batch };
      };

      const [watcherId, reviewerId, otherPtId] = [
        TurnItemId.make("turn-item:watcher"),
        TurnItemId.make("turn-item:reviewer"),
        ProviderThreadId.make("provider-thread:other"),
      ];
      const watcherRun = settledRun(2, codexPt.id, { id: watcherId, kind: "command" });
      const reviewerRun = settledRun(3, codexPt.id, { id: reviewerId, kind: "subagent" });
      const latestRun = settledRun(4, otherPtId);
      yield* writeEvents([
        ...watcherRun.events,
        ...reviewerRun.events,
        {
          id: EventId.make("pt:other"),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: { ...codexPt, id: otherPtId, firstRunOrdinal: 4, lastRunOrdinal: 4 },
        },
        ...latestRun.events,
      ]);
      const owner = (yield* o.getThreadProjection(threadId)).runs.find(
        (r) => r.id === latestRun.runId,
      )!;
      yield* writeEvents([
        {
          id: EventId.make("owner-wait"),
          type: "run.updated",
          threadId,
          runId: owner.id,
          occurredAt: now,
          payload: { ...owner, status: "waiting", completedAt: null },
        },
      ]);
      yield* send("queue-follow-up");
      const queued = (yield* o.getThreadProjection(threadId)).runs.at(-1)!;
      yield* writeEvents([
        {
          id: EventId.make("q-held"),
          type: "run.updated",
          threadId,
          runId: queued.id,
          occurredAt: now,
          payload: { ...queued, queueHeld: true },
        },
        {
          id: EventId.make("owner-done"),
          type: "run.updated",
          threadId,
          runId: owner.id,
          occurredAt: now,
          payload: owner,
        },
      ]);
      yield* stop("stop-bg");
      yield* worker.drain();

      assert.sameDeepMembers(
        interrupts.map((i) => [i.providerThread.id, i.providerTurnId]),
        [
          [otherPtId, latestRun.providerTurnId],
          [codexPt.id, reviewerRun.providerTurnId],
        ],
      );
      const after = yield* o.getThreadProjection(threadId);
      assert.deepEqual(
        [after.runs.at(-1)?.status, after.runs.at(-1)?.queueHeld, started.length],
        ["queued", true, 1],
      );
      assert.deepEqual(
        [devServerId, watcherId, reviewerId].map(
          (id) => after.turnItems.find((i) => i.id === id)?.status,
        ),
        ["interrupted", "interrupted", "interrupted"],
      );
      assert.equal(after.subagents[0]?.status, "interrupted");
      const rev = yield* o.getThreadProjection(reviewer.threadId);
      assert.deepEqual(
        [rev.nodes[0]?.status, rev.subagents[0]?.status],
        ["interrupted", "interrupted"],
      );
      if (options.workflowMember) {
        assert.isUndefined(rev.turnItems.find((i) => i.id === nestedItemId));
        assert.equal(rev.nodes.find((n) => n.id === nestedId)?.status, "interrupted");
      } else {
        assert.equal(rev.turnItems.find((i) => i.id === nestedItemId)?.status, "interrupted");
      }
      assert.equal((yield* o.getThreadProjection(tester.threadId)).nodes[0]?.status, "interrupted");
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "background-work-stop" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  });

it.effect(
  "Stop reaches background work on an earlier provider thread and holds a queued message",
  () => stopEarlierBackgroundWork({}),
);
it.effect("Stop settles workflow members without subagent turn items", () =>
  stopEarlierBackgroundWork({ workflowMember: true }),
);
it.effect("Stop recovers a stalled run after a returned interrupt", () =>
  stopEarlierBackgroundWork({ stalledRun: true }),
);
it.effect("Stop holds a provider wake that queues before the stopped turn ends", () =>
  stopEarlierBackgroundWork({ wakeAfterStop: true }),
);
