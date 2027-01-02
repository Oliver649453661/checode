import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { planProjectCommand } from "./ProjectCommands.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layer = EventSink.layerFromStores.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      EffectOutbox.layer,
      EventStore.layer,
      ProjectStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
      ThreadViewers.layer,
      TurnItemPositionStore.layer,
    ),
  ),
  Layer.provideMerge(Sqlite.layerMemory),
);
const instanceId = ProviderInstanceId.make("codex");
const makeThread = (
  id: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  id,
  projectId: ProjectId.make("project"),
  title: id,
  createdBy: "user",
  creationSource: "web",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  lastVisitedAt: null,
  ...overrides,
});
const ev = (id: string, threadId: ThreadId, occurredAt: DateTime.Utc) => ({
  id: EventId.make(id),
  threadId,
  occurredAt,
});

it.effect.each(["no fork", "shown", "past cut", "deleted fork"] as const)(
  "commits a fork of a deleted source only for history still shown by a live fork (%s)",
  (scenario) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const sourceId = ThreadId.make("fork-source");
      const targetId = ThreadId.make("fork-target");
      const source = makeThread(sourceId, now);
      yield* sink.write({
        events: [{ ...ev("src:create", sourceId, now), type: "thread.created", payload: source }],
      });
      if (scenario !== "no fork") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('cut', ${sourceId}, 2, 'codex', 'completed', '2026-01-01', '{}'),
                 ('run', ${sourceId}, ${scenario === "past cut" ? 3 : 1}, 'codex', 'completed', '2026-01-01', '{}')`;
        const fork = ThreadId.make("existing-fork");
        yield* projections.apply({
          ...ev("existing-fork", fork, now),
          type: "thread.created",
          payload: makeThread(fork, now, {
            deletedAt: scenario === "deleted fork" ? now : null,
            forkedFrom: { type: "run", threadId: sourceId, runId: RunId.make("cut") },
          }),
        });
        yield* sql`INSERT INTO orchestration_v2_projection_context_transfers (context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at, payload_json)
          VALUES ('transfer', ${sourceId}, ${fork}, 'fork', 'consumed', '2026-01-01', '{}')`;
      }
      const plannedFork = {
        commandId: CommandId.make("fork"),
        commandType: "thread.fork",
        threadId: targetId,
        acceptedAt: now,
        effects: [],
        events: [
          {
            ...ev("fork-created", targetId, now),
            type: "thread.created" as const,
            payload: makeThread(targetId, now, {
              forkedFrom: { type: "run" as const, threadId: sourceId, runId: RunId.make("run") },
            }),
          },
        ],
      };
      yield* sink.write({
        events: [
          {
            ...ev("src:del", sourceId, now),
            type: "thread.deleted",
            payload: { ...source, deletedAt: now },
          },
        ],
      });
      if (scenario === "shown") {
        assert.isTrue((yield* sink.commitCommand(plannedFork)).committed);
        return;
      }
      const rejected = yield* sink.commitCommand(plannedFork);
      assert.equal(rejected.receipt.status, "rejected");
      assert.deepEqual((yield* sink.commitCommand(plannedFork)).receipt, rejected.receipt);
      assert.instanceOf(
        yield* projections.getThread(targetId).pipe(Effect.flip),
        ProjectionStore.ProjectionStoreThreadNotFoundError,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "blocks project pre-commit writes on shared command ids and drops stale approval cancellations",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const commandId = CommandId.make("shared-command");
      yield* sink.commitRejectedCommand({
        commandId,
        threadId: ThreadId.make("thread"),
        commandType: "thread.archive",
        rejectedAt: now,
        error: "rejected",
      });
      const planned = planProjectCommand({
        command: {
          type: "project.create",
          commandId,
          projectId: ProjectId.make("project"),
          title: "P",
          workspaceRoot: "/p",
        },
        state: { project: undefined, workspaceOwner: undefined },
        eventId: EventId.make("project-created"),
        now,
      });
      assert.isTrue(Result.isSuccess(planned));
      if (Result.isSuccess(planned)) {
        let wrote = false;
        yield* sink
          .commitProjectCommand({
            commandId,
            projectId: ProjectId.make("project"),
            commandType: "project.create",
            acceptedAt: now,
            event: planned.success,
            beforeCommit: Effect.sync(() => void (wrote = true)),
          })
          .pipe(Effect.flip);
        assert.isFalse(wrote);
      }

      const threadId = ThreadId.make("approval-race");
      const pt = ProviderThreadId.make("pt:ar");
      const turnId = ProviderTurnId.make("turn:ar");
      const nodeId = NodeId.make("node:ar");
      const reqId = RuntimeRequestId.make("req:ar");
      let seq = 0;
      const approval = (
        reqStatus: "pending" | "resolved" | "cancelled",
        state: "waiting" | "completed" | "cancelled",
      ) => [
        {
          ...ev(`ar:${++seq}`, threadId, now),
          type: "runtime-request.updated" as const,
          payload: {
            id: reqId,
            nodeId,
            providerTurnId: turnId,
            nativeRequestRef: null,
            kind: "command" as const,
            status: reqStatus,
            responseCapability: {
              type: "live" as const,
              providerSessionId: ProviderSessionId.make("ps:ar"),
            },
            createdAt: now,
            resolvedAt: reqStatus === "pending" ? null : now,
          },
        },
        {
          ...ev(`ar:${++seq}`, threadId, now),
          type: "node.updated" as const,
          payload: {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "approval_request" as const,
            status: state,
            countsForRun: false,
            providerThreadId: pt,
            providerTurnId: turnId,
            nativeItemRef: null,
            runtimeRequestId: reqId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: state === "waiting" ? null : now,
          },
        },
        {
          ...ev(`ar:${++seq}`, threadId, now),
          type: "turn-item.updated" as const,
          payload: {
            id: TurnItemId.make("item:ar"),
            threadId,
            runId: null,
            nodeId,
            providerThreadId: pt,
            providerTurnId: turnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: state,
            title: "Run?",
            startedAt: now,
            completedAt: state === "waiting" ? null : now,
            updatedAt: now,
            type: "approval_request" as const,
            requestId: reqId,
            requestKind: "command" as const,
          },
        },
      ];
      yield* sink.write({
        events: [
          {
            ...ev("ar:t", threadId, now),
            type: "thread.created",
            payload: makeThread(threadId, now),
          },
          ...approval("pending", "waiting"),
        ],
      });
      const stale = approval("cancelled", "cancelled");
      yield* sink.write({ events: approval("resolved", "completed") });
      assert.deepEqual(
        yield* sink.write({ guardPendingRequestCancellations: true, events: stale }),
        [],
      );
      assert.equal(
        (yield* projections.getThreadProjection(threadId)).runtimeRequests[0]?.status,
        "resolved",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("scopes steer cancellation, cascades delete cancellation, and routes live events", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const now = yield* DateTime.now;
    const rootId = ThreadId.make("cascade-root");
    const childId = ThreadId.make("cascade-child");
    const oldTurnId = ProviderTurnId.make("turn:old");
    yield* outbox.enqueue(
      [oldTurnId, ProviderTurnId.make("turn:new")].map((providerTurnId, i) => ({
        id: `effect:steer:${i}`,
        commandId: CommandId.make(`cmd:steer:${i}`),
        threadId: rootId,
        request: {
          type: "provider-turn.steer" as const,
          providerSessionId: ProviderSessionId.make("ps"),
          providerThreadId: ProviderThreadId.make("pt"),
          providerTurnId,
          messageId: MessageId.make(`m:${i}`),
        },
      })),
    );
    assert.deepEqual(
      yield* outbox.cancelUnsettled({
        threadId: rootId,
        effectTypes: ["provider-turn.steer"],
        providerTurnId: oldTurnId,
        reason: "settled",
      }),
      ["effect:steer:0"],
    );
    assert.equal(Option.getOrThrow(yield* outbox.get("effect:steer:1")).status, "pending");

    const root = makeThread(rootId, now);
    const child = makeThread(childId, now, {
      lineage: { rootThreadId: rootId, parentThreadId: rootId, relationshipToParent: "subagent" },
    });
    const initial = yield* sink.writeWithEffects({
      events: [
        { ...ev("cr", rootId, now), type: "thread.created", payload: root },
        { ...ev("cc", childId, now), type: "thread.created", payload: child },
      ],
      effects: [rootId, childId].map((threadId, i) => ({
        id: `effect:start:${i}`,
        commandId: CommandId.make(`cmd:start:${i}`),
        threadId,
        request: { type: "provider-turn.start" as const, runId: RunId.make(`r:${i}`) },
      })),
    });
    const afterSeq = initial.at(-1)!.sequence;
    const readyA = yield* Deferred.make<void>();
    const seenA = yield* Ref.make<ReadonlyArray<string>>([]);
    const fiberA = yield* sink.streamThreadEvents!(rootId, {
      afterSequence: afterSeq,
      bounded: true,
    }).pipe(
      Stream.onStart(Deferred.succeed(readyA, undefined)),
      Stream.tap((s) => Ref.update(seenA, (ids) => [...ids, s.event.id])),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkChild,
    );
    const readyT = yield* Deferred.make<void>();
    const seenT = yield* Ref.make<ReadonlyArray<string>>([]);
    const fiberT = yield* sink
      .stream({ afterSequence: afterSeq, eventType: "thread.metadata-updated", bounded: true })
      .pipe(
        Stream.onStart(Deferred.succeed(readyT, undefined)),
        Stream.tap((s) => Ref.update(seenT, (ids) => [...ids, s.event.id])),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkChild,
      );
    yield* Deferred.await(readyA);
    yield* Deferred.await(readyT);
    yield* sink.write({
      events: [
        {
          ...ev("up:child", childId, now),
          type: "thread.metadata-updated",
          payload: { ...child, title: "C" },
        },
        {
          ...ev("up:root", rootId, now),
          type: "thread.metadata-updated",
          payload: { ...root, title: "R" },
        },
      ],
    });
    yield* Fiber.join(fiberA);
    yield* Fiber.join(fiberT);
    assert.deepEqual(yield* Ref.get(seenA), ["up:root"]);
    assert.deepEqual(yield* Ref.get(seenT), ["up:child"]);

    const deleted = yield* sink.commitCommand({
      commandId: CommandId.make("cmd:del"),
      threadId: rootId,
      commandType: "thread.delete",
      acceptedAt: now,
      events: [
        { ...ev("dr", rootId, now), type: "thread.deleted", payload: { ...root, deletedAt: now } },
        {
          ...ev("dc", childId, now),
          type: "thread.deleted",
          payload: { ...child, deletedAt: now },
        },
      ],
      effects: [],
      cancelUnsettledEffects: { effectTypes: ["provider-turn.start"], reason: "deleted" },
    });
    assert.equal(deleted.cancelledEffectCount, 2);
  }).pipe(Effect.provide(layer)),
);
