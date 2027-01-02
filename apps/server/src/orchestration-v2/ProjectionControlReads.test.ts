import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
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
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:control-reads");
const providerThreadId = ProviderThreadId.make("pt:control-reads");
const providerTurnId = ProviderTurnId.make("turn:control-reads");
const providerSessionId = ProviderSessionId.make("session:control-reads");
const attemptId = RunAttemptId.make("attempt:control-reads");
const runId = RunId.make("run:control-reads");
const messageId = MessageId.make("msg:control-reads");
const requestId = RuntimeRequestId.make("req:control-reads");
const nodeId = NodeId.make("node:control-reads");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-6" };

const fixtureEvents = (now: DateTime.Utc): ReadonlyArray<OrchestrationV2DomainEvent> => [
  {
    threadId,
    occurredAt: now,
    id: EventId.make("c:t"),
    type: "thread.created",
    payload: {
      id: threadId,
      projectId: ProjectId.make("p:control"),
      title: "Control",
      providerInstanceId: instanceId,
      modelSelection,
      createdBy: "user",
      creationSource: "web",
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: "/workspace",
      activeProviderThreadId: providerThreadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  },
  {
    threadId,
    occurredAt: now,
    id: EventId.make("c:pt"),
    type: "provider-thread.updated",
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId: instanceId,
      providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: "native", strength: "strong" },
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
    threadId,
    occurredAt: now,
    id: EventId.make("c:r"),
    type: "run.created",
    payload: {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: instanceId,
      modelSelection,
      providerThreadId,
      userMessageId: messageId,
      rootNodeId: nodeId,
      activeAttemptId: attemptId,
      status: "running",
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    },
  },
  {
    threadId,
    occurredAt: now,
    id: EventId.make("c:a"),
    type: "run-attempt.created",
    payload: {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: nodeId,
      providerInstanceId: instanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  },
  {
    threadId,
    occurredAt: now,
    id: EventId.make("c:tn"),
    type: "provider-turn.updated",
    payload: {
      id: providerTurnId,
      providerThreadId,
      nodeId,
      runAttemptId: attemptId,
      nativeTurnRef: { driver, nativeId: "nt", strength: "strong" },
      ordinal: 1,
      status: "running",
      startedAt: now,
      completedAt: null,
    },
  },
  {
    threadId,
    occurredAt: now,
    id: EventId.make("c:m"),
    type: "message.updated",
    payload: {
      id: messageId,
      threadId,
      runId,
      nodeId,
      role: "user",
      text: "Fix it.",
      attachments: [],
      streaming: false,
      createdBy: "user",
      creationSource: "web",
      createdAt: now,
      updatedAt: now,
    },
  },
  {
    threadId,
    occurredAt: now,
    id: EventId.make("c:req"),
    type: "runtime-request.updated",
    payload: {
      id: requestId,
      nodeId,
      providerTurnId,
      nativeRequestRef: null,
      kind: "command",
      status: "resolved",
      responseCapability: { type: "live", providerSessionId },
      createdAt: now,
      resolvedAt: now,
    },
  },
];

const layerHarness = Layer.fresh(
  ProviderReplayHarness.layerWithRegistry(
    { name: "control-reads" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
  ),
);

const storeLayer = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect(
  "reads indexed durable targets without obsolete transcript, blocks wrong session, and waits for attempt finalize on stop",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now);
      yield* Effect.forEach(events, (e) => store.apply(e), { discard: true });
      assert.equal((yield* store.getRunningTurnContext(threadId)).providerTurn?.id, providerTurnId);

      yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('obsolete', ${threadId}, ${runId}, ${nodeId}, 'assistant', 0, ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":true}')`;
      assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
      SELECT payload_json FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND node_id = ${nodeId}
        AND type IN ('approval_request', 'user_input_request')
        AND json_extract(payload_json, '$.requestId') = ${requestId}
      ORDER BY ordinal ASC LIMIT 1`;
      assert.isTrue(plan.some((r) => r.detail.includes("turn_items_node_ordinal_idx")));

      const calls: string[] = [];
      const pulls = yield* Queue.unbounded<void>();
      const committed = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
      const target = { providerThreadId, providerTurnId, attemptId, messageId };
      const context = yield* store.getProviderControlContext(threadId, target);

      yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        const reply = yield* RuntimeRequestService.RuntimeRequestServiceV2;
        const interrupt = control.interrupt({
          threadId,
          providerThreadId,
          providerTurnId,
          providerSessionId,
        });
        const bounded = yield* Effect.forkChild(interrupt);
        yield* Queue.take(pulls);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(bounded);
        yield* control.steer({
          threadId,
          providerThreadId,
          providerTurnId,
          providerSessionId,
          messageId,
        });
        yield* reply.respond({ threadId, providerSessionId, requestId, decision: "accept" });
        assert.deepEqual(calls, ["interrupt", "Fix it.", "reply"]);

        const wrong = ProviderSessionId.make("session:wrong");
        assert.equal(
          (yield* Effect.exit(
            control.interrupt({
              threadId,
              providerThreadId,
              providerTurnId,
              providerSessionId: wrong,
            }),
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            reply.respond({ threadId, providerSessionId: wrong, requestId, decision: "accept" }),
          ))._tag,
          "Failure",
        );
        assert.lengthOf(calls, 3);

        const confirmed = yield* Effect.forkChild(interrupt);
        yield* Queue.take(pulls);
        const ingest = (sequence: number, event: OrchestrationV2DomainEvent) =>
          store
            .apply(event)
            .pipe(Effect.andThen(Queue.offer(committed, { sequence, commandId: null, event })));
        yield* ingest(1, {
          id: EventId.make("c:tc"),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: { ...context.providerTurn!, status: "completed", completedAt: now },
        });
        yield* Queue.take(pulls);
        assert.isUndefined(confirmed.pollUnsafe());
        yield* ingest(2, {
          id: EventId.make("c:ac"),
          type: "run-attempt.updated",
          threadId,
          occurredAt: now,
          payload: { ...context.attempt!, status: "completed", completedAt: now },
        });
        yield* Fiber.join(confirmed);
      }).pipe(
        Effect.provide(
          Layer.merge(ProviderTurnControlService.layer, RuntimeRequestService.layer).pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.effect(
                  ProviderSessionManager.ProviderSessionManagerV2,
                  Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (manager) =>
                    ProviderSessionManager.ProviderSessionManagerV2.of({
                      ...manager,
                      get: () =>
                        Effect.succeedSome({
                          interruptTurn: () => Effect.sync(() => void calls.push("interrupt")),
                          steerTurn: (input: { message: { text: string } }) =>
                            Effect.sync(() => void calls.push(input.message.text)),
                          respondToRuntimeRequest: () =>
                            Effect.sync(() => void calls.push("reply")),
                        } as never),
                    }),
                  ),
                ),
                Layer.effect(
                  EventSink.EventSinkV2,
                  Effect.map(EventSink.EventSinkV2, (sink) =>
                    EventSink.EventSinkV2.of({
                      ...sink,
                      latestSequence: () => Effect.succeed(0),
                      stream: () =>
                        Stream.fromEffectRepeat(
                          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(committed))),
                        ),
                    }),
                  ),
                ),
                McpAppModelContext.layerEmpty,
              ).pipe(Layer.provide(layerHarness)),
            ),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.merge(storeLayer, SqlitePersistence.layerMemory))),
);
