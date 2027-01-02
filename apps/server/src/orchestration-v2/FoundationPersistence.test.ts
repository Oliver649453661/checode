import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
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
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { LIVE_STREAM_MAX_ITEMS, LiveStreamBufferError } from "./LiveStreamBudget.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProjectionReplay from "./testkit/ProjectionReplay.ts";
import * as ThreadViewers from "./ThreadViewers.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const isLiveStreamBufferError = Schema.is(LiveStreamBufferError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const layerDatabase = SqlitePersistence.layerMemory;
const layerStores = Layer.mergeAll(
  layerDatabase,
  EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(layerDatabase),
  ),
);
const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
const layerTest = Layer.mergeAll(
  layerStores,
  EventSink.layer.pipe(Layer.provide(layerStores)),
  layerOutbox,
  layerReceipts,
  IdAllocator.layer,
  ProjectionMaintenance.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionReplay.layer.pipe(Layer.provide(layerStores)),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection: ModelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

const makeThread = (threadId: ThreadId, now: DateTime.Utc): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId: ProjectId.make(`project:${threadId}`),
  title: `Thread ${threadId}`,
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
});

const createdEvent = (
  id: string,
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(id),
  type: "thread.created",
  threadId: thread.id,
  providerInstanceId,
  occurredAt: now,
  payload: thread,
});

const makeRun = (
  threadId: ThreadId,
  id: RunId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id,
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "starting",
  queuePosition: null,
  requestedAt: now,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeProviderThread = (
  threadId: ThreadId,
  id: ProviderThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread => ({
  id,
  driver: providerDriver,
  providerInstanceId,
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
});

const makeNode = (
  threadId: ThreadId,
  id: NodeId,
  now: DateTime.Utc,
  kind: "root_turn" | "assistant_message" | "subagent" = "assistant_message",
  runId: RunId | null = null,
) => ({
  id,
  threadId,
  runId,
  parentNodeId: null,
  rootNodeId: id,
  kind,
  status: "running" as const,
  countsForRun: false,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: now,
  completedAt: null,
});

const nodeEvent = (
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
): Extract<OrchestrationV2DomainEvent, { readonly type: "node.updated" }> => ({
  id: EventId.make(`node-cache:${thread.id}`),
  type: "node.updated",
  threadId: thread.id,
  occurredAt: now,
  payload: makeNode(thread.id, NodeId.make(`node:${thread.id}`), now),
});

const makeWorkerLayer = (
  outbox: EffectOutbox.EffectOutboxV2Shape,
  workerId: string,
  execute: EffectWorker.OrchestrationEffectExecutorV2["Service"]["execute"],
) =>
  EffectWorker.layerWithOptions({ workerId }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(EffectOutbox.EffectOutboxV2, outbox),
        Layer.succeed(
          EffectWorker.OrchestrationEffectExecutorV2,
          EffectWorker.OrchestrationEffectExecutorV2.of({ execute }),
        ),
      ),
    ),
  );

const makeRecoveryWithIdleWorker = (outbox: EffectOutbox.EffectOutboxV2Shape) =>
  ProviderRuntimeRecovery.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
        makeWorkerLayer(outbox, "recovery-idle", () => Effect.void),
      ),
    ),
  );

const makeEventSinkWithOutbox = <E>(outboxLayer: Layer.Layer<EffectOutbox.EffectOutboxV2, E>) =>
  EventSink.layerFromStores.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerStores,
        outboxLayer,
        layerReceipts,
        ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
        TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadViewers.layer,
      ),
    ),
  );

it.effect("commits ordered provider batch atomically and publishes only after outer commit", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const store = yield* EventStore.EventStoreV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:single-stream-batch"), now);
    yield* sink.write({ events: [createdEvent("batch-created", thread, now)] });
    const message = (id: string): OrchestrationV2DomainEvent => ({
      id: EventId.make(id),
      type: "message.updated",
      threadId: thread.id,
      occurredAt: now,
      payload: {
        id: MessageId.make("batch-message"),
        threadId: thread.id,
        runId: null,
        nodeId: null,
        createdBy: "agent",
        creationSource: "provider",
        role: "assistant",
        text: id,
        streaming: true,
        attachments: [],
        createdAt: now,
        updatedAt: now,
      },
    });
    const highWater = yield* sink.latestSequence();
    const callerError = { _tag: "CallerError" } as const;
    assert.strictEqual(
      yield* sink.withProviderBatch(Effect.fail(callerError)).pipe(Effect.flip),
      callerError,
    );
    assert.isTrue(
      Exit.isFailure(
        yield* sink
          .withProviderBatch(
            sink
              .write({ events: [message("batch-dup")] })
              .pipe(Effect.andThen(sink.write({ events: [message("batch-dup")] }))),
          )
          .pipe(Effect.exit),
      ),
    );
    assert.equal(yield* sink.latestSequence(), highWater);
    assert.isEmpty((yield* projections.getThreadRecords(thread.id, ["messages"])).messages);

    const firstPublished = yield* Deferred.make<void>();
    const writesApplied = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const live = yield* sink.stream({ afterSequence: highWater }).pipe(
      Stream.tap(() => Deferred.succeed(firstPublished, undefined)),
      Stream.take(2),
      Stream.runCollect,
      Effect.forkScoped({ startImmediately: true }),
    );
    const batch = yield* sink
      .withProviderBatch(
        Effect.gen(function* () {
          yield* sink.write({ events: [message("batch-first"), message("batch-second")] });
          assert.equal(
            (yield* projections.getThreadRecords(thread.id, ["messages"])).messages[0]?.text,
            "batch-second",
          );
          yield* Deferred.succeed(writesApplied, undefined);
          yield* Deferred.await(release);
        }),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(writesApplied);
    yield* TestClock.adjust(0);
    assert.isFalse(yield* Deferred.isDone(firstPublished));
    assert.isUndefined(batch.pollUnsafe());
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(batch);
    const published = yield* Fiber.join(live);
    assert.deepEqual(
      published.map((s) => s.event.id),
      ["batch-first", "batch-second"],
    );
    assert.deepEqual(
      yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect),
      published,
    );
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect("commits other threads' writes ahead of a thread's queued provider snapshots", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const store = yield* EventStore.EventStoreV2;
    const now = yield* DateTime.now;
    const busy = makeThread(ThreadId.make("busy"), now);
    const independent = makeThread(ThreadId.make("independent"), now);
    yield* sink.write({
      events: [
        createdEvent("created:busy", busy, now),
        createdEvent("created:ind", independent, now),
      ],
    });
    const highWater = yield* sink.latestSequence();
    const busyNode = nodeEvent(busy, now);
    const snapshot = {
      type: "node.updated" as const,
      driver: providerDriver,
      node: busyNode.payload,
    };
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const pulled = yield* Deferred.make<void>();
    let writes = 0;
    let pulls = 0;
    const input = yield* Queue.unbounded<typeof snapshot>();
    const provider = yield* sink
      .consumeProviderEvents(
        Stream.fromQueue(input).pipe(
          Stream.take(3),
          Stream.tap(() => (++pulls === 3 ? Deferred.succeed(pulled, undefined) : Effect.void)),
        ),
        () =>
          Effect.gen(function* () {
            yield* sink.write({
              events: [{ ...busyNode, id: EventId.make(`busy-provider-${++writes}`) }],
            });
            if (writes > 1) return;
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          }),
        Effect.succeed(false),
        Effect.succeed(true),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Queue.offer(input, snapshot);
    yield* Deferred.await(started);
    yield* Queue.offerAll(
      input,
      [2, 3].map((n) => ({
        ...snapshot,
        node: { ...busyNode.payload, id: NodeId.make(`node:busy:${n}`) },
      })),
    );
    yield* Deferred.await(pulled);
    yield* TestClock.adjust(0);
    const forkWrite = (event: OrchestrationV2DomainEvent, id: string) =>
      sink
        .write({ events: [{ ...event, id: EventId.make(id) }] })
        .pipe(Effect.forkScoped({ startImmediately: true }));
    const sameThread = yield* forkWrite(busyNode, "busy-command");
    const otherThread = yield* forkWrite(nodeEvent(independent, now), "independent");
    const childOfBusy = yield* forkWrite(
      {
        id: EventId.make("unused"),
        type: "provider-thread.updated",
        threadId: independent.id,
        driver: providerDriver,
        providerInstanceId,
        occurredAt: now,
        payload: makeProviderThread(busy.id, ProviderThreadId.make("pt:busy-child"), now),
      },
      "busy-child",
    );
    yield* TestClock.adjust(0);
    yield* Deferred.succeed(release, undefined);
    yield* Effect.all(
      [
        Fiber.join(provider),
        Fiber.join(sameThread),
        Fiber.join(otherThread),
        Fiber.join(childOfBusy),
      ],
      { discard: true },
    );
    assert.deepEqual(
      (yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect)).map(
        (s) => s.event.id,
      ),
      [
        "busy-provider-1",
        "independent",
        "busy-provider-2",
        "busy-provider-3",
        "busy-command",
        "busy-child",
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.fresh(layerTest))),
);

it.effect.each([
  { failure: "none", streams: 10 },
  { failure: "duplicate", streams: 1 },
  { failure: "duplicate", streams: 10 },
  { failure: "after-write", streams: 10 },
] as const)(
  "shares the writer and isolates failure=$failure across $streams consumers",
  ({ failure, streams }) => {
    const rollback = failure !== "none";
    const failedIndex = failure === "after-write" ? 0 : streams - 1;
    const jobError = { _tag: "InvalidUpdate" } as const;
    const writes: number[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (span.name === "orchestrationV2.EventSink.providerBatch" && Exit.isSuccess(exit)) {
            writes.push(Number(span.attributes.get("orchestration_v2.batch_writes")));
          }
        };
        return span;
      },
    });
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const store = yield* EventStore.EventStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threads = Array.from({ length: streams }, (_, i) =>
        makeThread(ThreadId.make(`shared:${i}`), now),
      );
      yield* sink.write({ events: threads.map((t, i) => createdEvent(`created:${i}`, t, now)) });
      const node = nodeEvent(threads[0]!, now);
      yield* sink.write({ events: [node] });
      const highWater = yield* sink.latestSequence();
      const publications = yield* Queue.unbounded<EventId>();
      yield* sink.stream({ afterSequence: highWater }).pipe(
        Stream.runForEach((s) => Queue.offer(publications, s.event.id)),
        Effect.forkScoped({ startImmediately: true }),
      );
      const pulled = yield* Deferred.make<void>();
      let arrivals = 0;
      const inputs = yield* Effect.forEach(threads, () =>
        Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>(),
      );
      const consumers = yield* Effect.forEach(inputs, (input, index) =>
        sink
          .consumeProviderEvents(
            Stream.fromQueue(input).pipe(
              Stream.tap(() =>
                ++arrivals === streams ? Deferred.succeed(pulled, undefined) : Effect.void,
              ),
            ),
            (raw) =>
              raw.type === "message.updated"
                ? Effect.gen(function* () {
                    if (failure === "after-write" && index !== failedIndex)
                      assert.isTrue(yield* projections.isNodeStored(node.payload));
                    yield* sink.write({
                      events: [
                        {
                          id: EventId.make(
                            failure === "duplicate" && index === failedIndex
                              ? "created:0"
                              : `shared-event:${index}`,
                          ),
                          threadId: raw.message.threadId,
                          occurredAt: DateTime.add(now, { minutes: index + 1 }),
                          type: "message.updated",
                          payload: raw.message,
                        },
                        ...(failure === "after-write" && index === failedIndex
                          ? [
                              {
                                ...node,
                                id: EventId.make("rolled-back-node"),
                                occurredAt: DateTime.add(now, { hours: 1 }),
                                payload: {
                                  ...node.payload,
                                  status: "completed" as const,
                                  completedAt: now,
                                },
                              },
                            ]
                          : []),
                      ],
                    });
                    if (failure === "after-write" && index === failedIndex)
                      return yield* Effect.fail(jobError);
                  })
                : Effect.void,
            Effect.succeed(false),
            Effect.succeed(true),
          )
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
      );
      for (let i = 0; i < threads.length; i++) {
        yield* Queue.offer(inputs[i]!, {
          type: "message.updated",
          driver: providerDriver,
          message: {
            id: MessageId.make(`message:${i}`),
            threadId: threads[i]!.id,
            runId: null,
            nodeId: null,
            createdBy: "agent",
            creationSource: "provider",
            role: "assistant",
            text: `stream:${i}`,
            streaming: true,
            attachments: [],
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      yield* Deferred.await(pulled);
      yield* Effect.forEach(inputs, Queue.end, { discard: true });
      const exits = yield* Effect.forEach(consumers, Fiber.join);
      if (rollback) {
        assert.isTrue(Exit.isFailure(exits[failedIndex]!));
        if (failure === "after-write" && Exit.isFailure(exits[failedIndex]!))
          assert.strictEqual(Cause.squash(exits[failedIndex]!.cause), jobError);
      }
      yield* TestClock.adjust(0);
      const replay = yield* store.read({ afterSequence: highWater }).pipe(Stream.runCollect);
      assert.deepEqual(
        replay.length === 0 ? [] : yield* Queue.takeN(publications, replay.length),
        replay.map((s) => s.event.id),
      );
      assert.equal(yield* Queue.size(publications), 0);
      assert.deepEqual(writes, rollback && streams === 1 ? [] : [streams - (rollback ? 1 : 0)]);
      assert.deepEqual(
        yield* sql`SELECT last_sequence FROM orchestration_v2_projection_metadata WHERE projection_name = 'thread-projections'`,
        [{ last_sequence: yield* sink.latestSequence() }],
      );
      for (let i = 0; i < threads.length; i++) {
        const failed = rollback && i === failedIndex;
        assert.lengthOf(
          (yield* projections.getThreadRecords(threads[i]!.id, ["messages"])).messages,
          failed ? 0 : 1,
        );
        assert.equal(
          DateTime.toEpochMillis((yield* projections.getThread(threads[i]!.id)).updatedAt),
          DateTime.toEpochMillis(failed ? now : DateTime.add(now, { minutes: i + 1 })),
        );
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.fresh(layerTest)),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({ CHECODE_PROVIDER_COMMIT_BATCHING: true }),
      ),
    );
  },
);

it.effect(
  "groups shutdown commits into bounded transactions and deduplicates shared sessions",
  () => {
    let commits = 0;
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          if (span.name === "COMMIT") commits++;
        };
        return span;
      },
    });
    return Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const threads = Array.from({ length: 65 }, (_, i) =>
        ThreadId.make(`shutdown-group:${String(i).padStart(2, "0")}`),
      );
      const sharedSession = {
        id: ProviderSessionId.make("shutdown-shared"),
        driver: providerDriver,
        providerInstanceId,
        status: "ready" as const,
        cwd: process.cwd(),
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      yield* sink.write({
        events: threads.flatMap((threadId, i): OrchestrationV2DomainEvent[] => [
          createdEvent(`shutdown-create:${i}`, makeThread(threadId, now), now),
          ...(i < 2
            ? [
                {
                  id: EventId.make(`shutdown-session:${i}`),
                  type: "provider-session.attached" as const,
                  threadId,
                  occurredAt: now,
                  payload: sharedSession,
                },
              ]
            : []),
          {
            id: EventId.make(`shutdown-pt:${i}`),
            type: "provider-thread.updated",
            threadId,
            occurredAt: now,
            payload: makeProviderThread(threadId, ProviderThreadId.make(`shutdown-pt:${i}`), now, {
              providerSessionId: i < 2 ? sharedSession.id : null,
              status: i === 1 || i === 32 ? "idle" : "active",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
            }),
          },
        ]),
      });
      yield* outbox.enqueue(
        threads.map((threadId, i) => ({
          id: `shutdown-effect:${i}`,
          commandId: CommandId.make(`shutdown-cmd:${i}`),
          threadId,
          request: { type: "provider-turn.start" as const, runId: RunId.make(`shutdown-run:${i}`) },
        })),
      );
      let eventlessNotifications = 0;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSettings.layerTest(),
            makeWorkerLayer(outbox, "shutdown-idle", () => Effect.void),
            Layer.succeed(EffectOutbox.EffectOutboxV2, {
              ...outbox,
              signalCancellations: (ids) =>
                Effect.gen(function* () {
                  assert.isTrue(Option.isNone(yield* Effect.serviceOption(sql.transactionService)));
                  eventlessNotifications += ids.length;
                  yield* outbox.signalCancellations(ids);
                }),
            }),
          ),
        ),
      );
      commits = 0;
      yield* recovery.reconcile("shutdown");
      assert.equal(commits, 3);
      const receipts =
        yield* sql`SELECT aggregate_id FROM orchestration_command_receipts WHERE command_type = 'provider-runtime.reconcile' ORDER BY aggregate_id`;
      assert.deepEqual(
        receipts.map((r) => r.aggregate_id),
        threads.filter((_, i) => i !== 1 && i !== 32),
      );
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
      assert.equal(eventlessNotifications, 2);
      assert.equal(
        (yield* events.read({ afterSequence: 0 }).pipe(Stream.runCollect)).filter(
          (e) =>
            e.event.type === "provider-session.updated" && e.event.payload.id === sharedSession.id,
        ).length,
        1,
      );
      const highWater = yield* sink.latestSequence();
      yield* recovery.reconcile("shutdown");
      assert.equal(yield* sink.latestSequence(), highWater);
    }).pipe(
      Effect.provide(Layer.fresh(layerTest)),
      Effect.withTracer(tracer),
      Effect.withTracerEnabled(true),
      Effect.provideService(Statement.SpanPropagationEnabled, true),
    );
  },
);

it.layer(layerTest)("orchestration V2 foundation persistence", (it) => {
  it.effect("projects oversized tool bodies once before replay and live RPC retention", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const store = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:large-stream-body"), now);
      const output = {
        content: [{ type: "text", text: "first line\n" + "x".repeat(9 * 1024 * 1024) }],
      };
      const tool: OrchestrationV2TurnItem = {
        id: TurnItemId.make("tool:large-stream-body"),
        type: "dynamic_tool",
        threadId: thread.id,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running",
        title: "Large tool",
        toolName: "mcp__large_tool",
        input: { query: "details" },
        output,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const [created] = yield* sink.write({
        events: [
          createdEvent("large:created", thread, now),
          {
            id: EventId.make("large:replay"),
            type: "turn-item.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: tool,
          },
        ],
      });
      const subscribe = () =>
        Stream.toPull(
          sink.stream({ threadId: thread.id, afterSequence: created!.sequence, bounded: true }),
        );
      const pull = yield* subscribe();
      const other = yield* subscribe();
      const replay = yield* pull;
      assert.lengthOf(replay, 1);
      assert.lengthOf(yield* other, 1);
      assert.isBelow(Buffer.byteLength(yield* encodeJson(replay)), 4_000);
      const [completed] = yield* sink.write({
        events: [
          {
            id: EventId.make("large:live"),
            type: "turn-item.updated",
            threadId: thread.id,
            occurredAt: now,
            payload: { ...tool, status: "completed", completedAt: now },
          },
        ],
      });
      const live = yield* pull;
      const otherLive = yield* other;
      assert.deepEqual(
        live.map((s) => s.sequence),
        [completed!.sequence],
      );
      assert.strictEqual(otherLive[0], live[0]);
      assert.isBelow(Buffer.byteLength(yield* encodeJson(live)), 4_000);
      for (const stored of [...replay, ...live]) {
        assert.isTrue(
          stored.event.type === "turn-item.updated" &&
            stored.event.payload.type === "dynamic_tool" &&
            !("output" in stored.event.payload),
        );
      }
      const fullEvent = (yield* store.read({ threadId: thread.id }).pipe(Stream.runCollect)).find(
        (s) => s.sequence === completed!.sequence,
      )!.event;
      assert.isTrue(
        fullEvent.type === "turn-item.updated" && fullEvent.payload.type === "dynamic_tool",
      );
      if (fullEvent.type === "turn-item.updated" && fullEvent.payload.type === "dynamic_tool")
        assert.deepEqual(fullEvent.payload.output, output);
      const detail = (yield* projections.getThreadProjection(thread.id)).turnItems.find(
        (i) => i.id === tool.id,
      )!;
      if (detail.type === "dynamic_tool") assert.deepEqual(detail.output, output);
    }),
  );

  it.effect(
    "bounds live events during blocked high-water query while internal streams stay subscribed",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make("thread:blocked-hw"), now);
        const [created] = yield* sink.write({
          events: [createdEvent("blocked:created", thread, now)],
        });
        const started = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const blockHighWater: Statement.Transformer = (statement) => {
          const [q] = statement.compile();
          return q.includes("FROM orchestration_events") && q.includes("MAX(sequence)")
            ? Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Deferred.succeed(closed, undefined)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };
        const burst = Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, i) => ({
          id: EventId.make(`blocked:${i}`),
          type: "thread.metadata-updated" as const,
          threadId: thread.id,
          occurredAt: now,
          payload: { ...thread, title: `Updated ${i}` },
        }));
        const bounded = yield* sink
          .stream({ threadId: thread.id, afterSequence: created!.sequence, bounded: true })
          .pipe(
            Stream.provideService(Statement.CurrentTransformer, blockHighWater),
            Stream.runDrain,
            Effect.result,
            Effect.forkScoped,
          );
        yield* Deferred.await(started);
        yield* sink.write({ events: burst });
        yield* Deferred.await(closed);
        const boundedRes = yield* Fiber.join(bounded);
        assert.equal(boundedRes._tag, "Failure");
        if (boundedRes._tag === "Failure") {
          assert.equal(boundedRes.failure._tag, "EventSinkStreamError");
          assert.isTrue(isLiveStreamBufferError(boundedRes.failure.cause));
        }

        const internalThread = makeThread(ThreadId.make("thread:internal-hw"), now);
        const [ic] = yield* sink.write({
          events: [createdEvent("int:created", internalThread, now)],
        });
        const internalStarted = yield* Deferred.make<void>();
        const internalRelease = yield* Deferred.make<void>();
        const internal = yield* sink
          .stream({ threadId: internalThread.id, afterSequence: ic!.sequence })
          .pipe(
            Stream.provideService(Statement.CurrentTransformer, (statement) => {
              const [q] = statement.compile();
              return q.includes("FROM orchestration_events") && q.includes("MAX(sequence)")
                ? Deferred.succeed(internalStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(internalRelease)),
                    Effect.as(statement),
                  )
                : Effect.succeed(statement);
            }),
            Stream.take(burst.length),
            Stream.runCollect,
            Effect.forkScoped,
          );
        yield* Deferred.await(internalStarted);
        const internalBurst = burst.map((e, i) => ({
          ...e,
          id: EventId.make(`int:${i}`),
          threadId: internalThread.id,
          payload: { ...internalThread, title: `Updated ${i}` },
        }));
        const written = yield* sink.write({ events: internalBurst });
        yield* Deferred.succeed(internalRelease, undefined);
        assert.deepEqual(
          (yield* Fiber.join(internal)).map((e) => e.sequence),
          written.map((e) => e.sequence),
        );
      }),
  );

  it.effect(
    "filters worker replay/live queues, paginates catch-up, and hands off to live without gaps",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const thread = makeThread(ThreadId.make("thread:filtered-worker"), now);
        const other = makeThread(ThreadId.make("thread:filtered-worker-other"), now);
        const run = makeRun(thread.id, RunId.make("run:fw"), now, {
          status: "completed",
          startedAt: now,
          completedAt: now,
        });
        const runEv = (id: string, payload: OrchestrationV2Run): OrchestrationV2DomainEvent => ({
          id: EventId.make(id),
          type: "run.updated",
          threadId: payload.threadId,
          runId: payload.id,
          occurredAt: now,
          payload,
        });
        const history = yield* sink.write({
          events: [
            createdEvent("fw:c", thread, now),
            createdEvent("fw:o", other, now),
            runEv("fw:h", run),
            runEv("fw:oh", { ...run, id: RunId.make("run:fw-o"), threadId: other.id }),
          ],
        });
        const [row] = yield* sql<{
          readonly payload_json: string;
        }>`SELECT payload_json FROM orchestration_events WHERE sequence = ${history[0]!.sequence}`;
        const orig = row!.payload_json;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* Effect.acquireRelease(
              sql`UPDATE orchestration_events SET payload_json = 'unreadable' WHERE sequence = ${history[0]!.sequence}`,
              () =>
                sql`UPDATE orchestration_events SET payload_json = ${orig} WHERE sequence = ${history[0]!.sequence}`.pipe(
                  Effect.orDie,
                ),
            );
            const pull = yield* Stream.toPull(
              sink.stream({ threadId: thread.id, eventType: "run.updated" }),
            );
            assert.deepEqual(
              (yield* pull).map((s) => s.sequence),
              [history[2]!.sequence],
            );
            yield* sink.write({
              events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, i) => ({
                id: EventId.make(`fw:noise:${i}`),
                type: "thread.metadata-updated" as const,
                threadId: thread.id,
                occurredAt: now,
                payload: { ...thread, title: `Output ${i}` },
              })),
            });
            const live = yield* sink.write({
              events: [
                runEv("fw:l1", { ...run, status: "interrupted" }),
                runEv("fw:l2", { ...run, status: "failed" }),
              ],
            });
            assert.deepEqual(
              (yield* pull).map((s) => s.sequence),
              live.map((s) => s.sequence),
            );
          }),
        );

        // Catch-up pagination beyond read limit + live transition handoff.
        const raceThread = makeThread(ThreadId.make("thread:stream-race"), now);
        const [rc] = yield* sink.write({ events: [createdEvent("race:0", raceThread, now)] });
        let after = rc!.sequence;
        const replayed = yield* sink
          .stream({ threadId: thread.id, afterSequence: 0 })
          .pipe(Stream.take(1_005), Stream.runCollect);
        assert.lengthOf(replayed, 1_005);
        // oxlint-disable-next-line checode/no-polling-loop-in-tests -- Fixed-count writes exercise the catch-up/live handoff; each iteration awaits its event rather than polling.
        for (let i = 1; i <= 16; i += 1) {
          const reader = yield* sink
            .stream({ threadId: raceThread.id, afterSequence: after })
            .pipe(Stream.runHead, Effect.forkChild);
          yield* Effect.yieldNow;
          const [written] = yield* sink.write({
            events: [
              {
                id: EventId.make(`race:${i}`),
                type: "thread.metadata-updated",
                threadId: raceThread.id,
                providerInstanceId,
                occurredAt: now,
                payload: { ...raceThread, title: `Race ${i}` },
              },
            ],
          });
          const received = yield* Fiber.join(reader);
          if (Option.isNone(received)) return yield* Effect.die(new Error("Stream ended early"));
          assert.equal(received.value.sequence, written!.sequence);
          after = received.value.sequence;
        }
      }),
  );

  it.effect(
    "prunes covered history, imported v1 events, and legacy receipts without drifting projections",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const iso = DateTime.formatIso(now);
        const threadId = ThreadId.make("thread:foundation-compact");
        const thread = makeThread(threadId, now);
        const messageId = MessageId.make("message:foundation-compact");
        const stateEv = (
          suffix: string,
          type: "thread.visited" | "thread.metadata-updated" | "thread.tags-updated",
        ): OrchestrationV2DomainEvent => ({
          id: EventId.make(`fc:${suffix}`),
          type,
          threadId,
          providerInstanceId,
          occurredAt: now,
          payload: { ...thread, lastVisitedAt: now },
        });
        yield* sink.write({
          events: [
            createdEvent("fc:create", thread, now),
            stateEv("meta", "thread.metadata-updated"),
            {
              id: EventId.make("fc:m1"),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: messageId,
                threadId,
                runId: null,
                nodeId: null,
                role: "user",
                text: "streaming",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("fc:n1"),
              type: "node.updated",
              threadId,
              occurredAt: now,
              payload: makeNode(threadId, NodeId.make("node:fc"), now),
            },
            ...Array.from({ length: 501 }, (_, i) => stateEv(`h-${i}`, "thread.visited")),
            stateEv("tags-1", "thread.tags-updated"),
            {
              id: EventId.make("fc:m2"),
              type: "message.updated",
              threadId,
              occurredAt: now,
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: messageId,
                threadId,
                runId: null,
                nodeId: null,
                role: "user",
                text: "final",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("fc:n2"),
              type: "node.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...makeNode(threadId, NodeId.make("node:fc"), now),
                status: "completed",
                completedAt: now,
              },
            },
            stateEv("tags-2", "thread.tags-updated"),
          ],
        });
        const before = yield* projections.getThreadProjection(threadId);
        const insertV1 = (id: string, version: number) =>
          sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version) VALUES (${`v1:${id}:${version}`}, 'thread', ${id}, ${version}, 'thread.message-appended', ${iso}, 'user', '{}', '{}', 1)`;
        yield* insertV1("v1-imp", 1);
        yield* insertV1("v1-imp", 2);
        yield* insertV1("v1-pend", 1);
        yield* sql`INSERT INTO orchestration_v2_legacy_imports (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count, last_error) VALUES ('v1-imp', ${iso}, ${iso}, ${iso}, 2, NULL), ('v1-pend', ${iso}, ${iso}, NULL, 0, NULL) ON CONFLICT(thread_id) DO NOTHING`;
        yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES ('cmd:legacy', 'thread', 'v1-imp', ${iso}, 1, 'accepted', 'legacy'), ('cmd:pending', 'thread', 'v1-pend', ${iso}, 1, 'accepted', 'legacy') ON CONFLICT(command_id) DO NOTHING`;

        const marked = yield* maintenance.pruneEventStore();
        yield* TestClock.adjust("1 day");
        const summary = yield* maintenance.pruneEventStore();
        assert.isAtLeast(summary.deletedEventCount, 504);
        assert.equal(marked.deletedReceiptCount + summary.deletedReceiptCount, 1);
        assert.deepEqual(
          (yield* sql<{
            readonly event_id: string;
          }>`SELECT event_id FROM orchestration_events WHERE aggregate_kind = 'thread' AND stream_id = ${threadId} ORDER BY sequence`).map(
            (r) => r.event_id,
          ),
          ["fc:create", "fc:tags-2"],
        );
        assert.deepEqual(
          (yield* sql<{
            readonly stream_id: string;
          }>`SELECT stream_id FROM orchestration_events WHERE application_event_version = 1 AND stream_id IN ('v1-imp', 'v1-pend')`).map(
            (r) => r.stream_id,
          ),
          ["v1-pend"],
        );
        yield* sql`UPDATE orchestration_v2_legacy_imports SET transcript_imported_at = ${iso} WHERE thread_id = 'v1-pend'`;
        assert.equal((yield* maintenance.pruneEventStore()).deletedReceiptCount, 1);
        assert.deepEqual(yield* projections.getThreadProjection(threadId), before);
      }),
  );

  it.effect(
    "verifies and rebuilds cross-thread subagent relations and rolls back failed transactions",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const store = yield* EventStore.EventStoreV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const replay = yield* ProjectionReplay.ProjectionReplay;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const parentId = ThreadId.make("thread:ct:parent");
        const childId = ThreadId.make("thread:ct:child");
        const childPtId = ProviderThreadId.make("pt:ct:child");
        const subId = NodeId.make("sub:ct");
        const spawnId = ContextTransferId.make("xfer:ct:spawn");
        const resultId = ContextTransferId.make("xfer:ct:result");
        yield* sink.write({
          events: [
            createdEvent("ct:p", makeThread(parentId, now), now),
            createdEvent(
              "ct:c",
              {
                ...makeThread(childId, now),
                createdBy: "agent",
                creationSource: "provider",
                lineage: {
                  parentThreadId: parentId,
                  relationshipToParent: "subagent",
                  rootThreadId: parentId,
                },
              },
              now,
            ),
            {
              id: EventId.make("ct:sub"),
              type: "subagent.updated",
              threadId: parentId,
              nodeId: subId,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: subId,
                threadId: parentId,
                runId: null,
                parentNodeId: NodeId.make("node:ct:p"),
                origin: "app_owned",
                createdBy: "agent",
                driver: providerDriver,
                providerInstanceId,
                providerThreadId: childPtId,
                childThreadId: childId,
                nativeTaskRef: null,
                prompt: "Inspect",
                title: "Child",
                model: modelSelection.model,
                status: "completed",
                result: "done",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("ct:spawn"),
              type: "context-transfer.created",
              threadId: childId,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: spawnId,
                type: "subagent_spawn",
                sourceThreadId: parentId,
                targetThreadId: childId,
                sourcePoint: { threadId: parentId },
                basePoint: null,
                sourceProviderInstanceId: providerInstanceId,
                targetProviderInstanceId: providerInstanceId,
                targetRunId: null,
                status: "consumed",
                resolution: null,
                createdBy: "agent",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: now,
              },
            },
            {
              id: EventId.make("ct:pt"),
              type: "provider-thread.updated",
              threadId: parentId,
              driver: providerDriver,
              providerInstanceId,
              occurredAt: now,
              payload: makeProviderThread(childId, childPtId, now),
            },
            {
              id: EventId.make("ct:res"),
              type: "context-transfer.created",
              threadId: parentId,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: resultId,
                type: "subagent_result",
                sourceThreadId: childId,
                targetThreadId: parentId,
                sourcePoint: { threadId: childId },
                basePoint: null,
                sourceProviderInstanceId: providerInstanceId,
                targetProviderInstanceId: providerInstanceId,
                targetRunId: null,
                status: "consumed",
                resolution: null,
                createdBy: "system",
                error: null,
                createdAt: now,
                updatedAt: now,
                consumedAt: now,
              },
            },
          ],
        });
        const verifyRelations = Effect.gen(function* () {
          const parent = yield* projections.getThreadProjection(parentId);
          const child = yield* projections.getThreadProjection(childId);
          const expected = [spawnId, resultId].toSorted();
          assert.deepEqual(parent.contextTransfers.map((t) => t.id).toSorted(), expected);
          assert.deepEqual(child.contextTransfers.map((t) => t.id).toSorted(), expected);
          assert.equal(child.thread.activeProviderThreadId, childPtId);
        });
        yield* verifyRelations;
        assert.isTrue((yield* replay.verify).valid);
        yield* sql`UPDATE orchestration_v2_projection_provider_threads SET payload_json = '{}' WHERE provider_thread_id = ${childPtId}`;
        assert.deepEqual(
          new Set((yield* replay.verify).unreadableThreadIds),
          new Set([parentId, childId]),
        );
        assert.isTrue((yield* replay.rebuild).valid);
        yield* verifyRelations;

        // Duplicate checkpoint in one command rolls back events, projections, receipts, and effects.
        const failCmd = CommandId.make("cmd:atomic-fail");
        const failThread = ThreadId.make("thread:atomic-fail");
        const cp = (i: number): OrchestrationV2DomainEvent => ({
          id: EventId.make(`atomic-cp:${i}`),
          type: "checkpoint.captured",
          threadId: failThread,
          occurredAt: now,
          payload: {
            id: CheckpointId.make(`cp:${i}`),
            threadId: failThread,
            scopeId: CheckpointScopeId.make("scope:af"),
            runId: null,
            nodeId: NodeId.make("node:af"),
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: null,
            ref: CheckpointRef.make(`ref:${i}`),
            status: "ready",
            files: [],
            capturedAt: now,
          },
        });
        assert.equal(
          (yield* Effect.exit(
            sink.commitCommand({
              commandId: failCmd,
              threadId: failThread,
              commandType: "checkpoint.atomicity-test",
              acceptedAt: now,
              events: [cp(1), cp(2)],
              effects: [
                {
                  id: "effect:atomic-fail",
                  commandId: failCmd,
                  threadId: failThread,
                  request: { type: "provider-turn.start", runId: RunId.make("run:af") },
                },
              ],
            }),
          ))._tag,
          "Failure",
        );
        assert.isTrue(Option.isNone(yield* receipts.getByCommandId(failCmd)));
        assert.deepEqual(yield* outbox.listByCommandId(failCmd), []);
        assert.deepEqual(
          yield* store.readByCommandId({ commandId: failCmd }).pipe(Stream.runCollect),
          [],
        );
        assert.equal(
          (yield* sql<{
            readonly count: number;
          }>`SELECT COUNT(*) AS count FROM orchestration_v2_projection_checkpoints WHERE thread_id = ${failThread}`)[0]
            ?.count,
          0,
        );
      }),
  );

  it.effect("deduplicates retried command effects and executes them once", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const now = yield* DateTime.now;
      const commandId = CommandId.make("command:effect-recovery");
      const threadId = ThreadId.make("thread:effect-recovery");
      const event = createdEvent("event:effect-recovery", makeThread(threadId, now), now);
      const effect = {
        id: "effect:effect-recovery",
        commandId,
        threadId,
        request: { type: "provider-turn.start" as const, runId: RunId.make("run:er") },
      };
      const first = yield* sink.commitCommand({
        commandId,
        threadId,
        commandType: "foundation.effect-recovery",
        acceptedAt: now,
        events: [event],
        effects: [effect],
      });
      const retry = yield* sink.commitCommand({
        commandId,
        threadId,
        commandType: "foundation.effect-recovery",
        acceptedAt: now,
        events: [event],
        effects: [effect],
      });
      assert.isTrue(first.committed);
      assert.isFalse(retry.committed);
      assert.equal(retry.receipt.resultSequence, first.receipt.resultSequence);
      assert.lengthOf(yield* outbox.listByCommandId(commandId), 1);

      const count = yield* Ref.make(0);
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        assert.isTrue(yield* worker.runOnce());
        assert.isFalse(yield* worker.runOnce());
      }).pipe(
        Effect.provide(
          makeWorkerLayer(outbox, "recovery-worker", () => Ref.update(count, (n) => n + 1)),
        ),
      );
      assert.equal(yield* Ref.get(count), 1);
      assert.equal(Option.getOrThrow(yield* outbox.get(effect.id)).status, "succeeded");
    }),
  );

  it.effect(
    "guards stale provider starts, unpaired interrupts, and post-terminal provider-thread owners",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:guards");
        const runId = RunId.make("run:guards");
        const attemptId = RunAttemptId.make("attempt:guards");
        const ptId = ProviderThreadId.make("pt:guards");
        const run = makeRun(threadId, runId, now, {
          providerThreadId: ptId,
          activeAttemptId: attemptId,
        });
        const pt = makeProviderThread(threadId, ptId, now, {
          pendingBackgroundTasks: [
            { taskId: "bg-owner", description: "sleep 20", kind: "command" },
          ],
        });
        yield* sink.write({
          events: [
            createdEvent("guards:t", makeThread(threadId, now), now),
            {
              id: EventId.make("guards:r"),
              type: "run.created",
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: run,
            },
            {
              id: EventId.make("guards:pt"),
              type: "provider-thread.updated",
              threadId,
              driver: providerDriver,
              providerInstanceId,
              occurredAt: now,
              payload: pt,
            },
          ],
        });
        const capture = {
          id: "effect:stale-cap",
          commandId: CommandId.make("cmd:cap"),
          threadId,
          request: {
            type: "checkpoint.capture" as const,
            runId,
            scopeId: CheckpointScopeId.make("scope:cap"),
          },
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make("guards:cancel"),
              type: "run.updated",
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: { ...run, status: "cancelled", completedAt: now },
            },
          ],
        });
        const stale = yield* sink.writeIfRunCurrent({
          threadId,
          runId,
          activeAttemptId: attemptId,
          expectedStatus: "starting",
          effects: [capture],
          events: [
            {
              id: EventId.make("guards:running"),
              type: "run.updated",
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
          ],
        });
        assert.isFalse(stale.committed);
        assert.isTrue(Option.isNone(yield* outbox.get(capture.id)));

        // Unpaired interrupt request blocks writeIfRunCurrent until paired with result.
        const reqId = TurnItemId.make("ti:int-req");
        const resId = TurnItemId.make("ti:int-res");
        const signal = (
          id: TurnItemId,
          type: "run_interrupt_request" | "run_interrupt_result",
        ): OrchestrationV2DomainEvent => ({
          id: EventId.make(`sig:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: "Interrupt",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type,
            message: "Stopped",
          },
        });
        yield* sink.write({
          events: [
            {
              id: EventId.make("guards:reopen"),
              type: "run.updated",
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            signal(reqId, "run_interrupt_request"),
          ],
        });
        assert.isFalse(
          (yield* sink.writeIfRunCurrent({
            threadId,
            runId,
            activeAttemptId: attemptId,
            expectedStatus: "running",
            unlessInterruptRequested: { requestId: reqId, resultId: resId },
            events: [],
          })).committed,
        );
        yield* sink.write({ events: [signal(resId, "run_interrupt_result")] });
        assert.isTrue(
          (yield* sink.writeIfRunCurrent({
            threadId,
            runId,
            activeAttemptId: attemptId,
            expectedStatus: "running",
            unlessInterruptRequested: { requestId: reqId, resultId: resId },
            events: [],
          })).committed,
        );

        // Post-terminal provider-thread write requires matching attempt and run ordinal.
        yield* sink.write({
          events: [
            {
              id: EventId.make("guards:done"),
              type: "run.updated",
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
        assert.isTrue(
          (yield* sink.writeIfProviderThreadOwner({
            providerThreadId: ptId,
            runId,
            activeAttemptId: attemptId,
            expectedLastRunOrdinal: 1,
            events: [
              {
                id: EventId.make("guards:clear"),
                type: "provider-thread.updated",
                threadId,
                driver: providerDriver,
                providerInstanceId,
                occurredAt: now,
                payload: { ...pt, pendingBackgroundTasks: [] },
              },
            ],
          })).committed,
        );
        const nextAttempt = RunAttemptId.make("attempt:guards:2");
        yield* sink.write({
          events: [
            {
              id: EventId.make("guards:swap"),
              type: "run.updated",
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: { ...run, activeAttemptId: nextAttempt, status: "running" },
            },
          ],
        });
        assert.isFalse(
          (yield* sink.writeIfProviderThreadOwner({
            providerThreadId: ptId,
            runId,
            activeAttemptId: attemptId,
            expectedLastRunOrdinal: 1,
            events: [
              {
                id: EventId.make("guards:stale-att"),
                type: "provider-thread.updated",
                threadId,
                driver: providerDriver,
                providerInstanceId,
                occurredAt: now,
                payload: pt,
              },
            ],
          })).committed,
        );
        yield* sink.write({
          events: [
            {
              id: EventId.make("guards:done-2"),
              type: "run.updated",
              threadId,
              runId,
              providerInstanceId,
              occurredAt: now,
              payload: {
                ...run,
                activeAttemptId: nextAttempt,
                status: "completed",
                completedAt: now,
              },
            },
            {
              id: EventId.make("guards:ord-2"),
              type: "provider-thread.updated",
              threadId,
              driver: providerDriver,
              providerInstanceId,
              occurredAt: now,
              payload: { ...pt, lastRunOrdinal: 2, status: "active", pendingBackgroundTasks: [] },
            },
          ],
        });
        assert.isFalse(
          (yield* sink.writeIfProviderThreadOwner({
            providerThreadId: ptId,
            runId,
            activeAttemptId: nextAttempt,
            expectedLastRunOrdinal: 1,
            events: [
              {
                id: EventId.make("guards:stale-ord"),
                type: "provider-thread.updated",
                threadId,
                driver: providerDriver,
                providerInstanceId,
                occurredAt: now,
                payload: pt,
              },
            ],
          })).committed,
        );
        const saved = (yield* projections.getThreadProjection(threadId)).providerThreads.find(
          (p) => p.id === ptId,
        )!;
        assert.equal(saved.lastRunOrdinal, 2);
        assert.deepEqual(saved.pendingBackgroundTasks, []);
      }),
  );

  it.effect("interrupts cancelled running effects and skips effects cancelled during claim", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("thread:cancel-fx");
      const effectId = "effect:cancel-running";
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      yield* outbox.enqueue([
        {
          id: effectId,
          commandId: CommandId.make("cmd:cancel-fx"),
          threadId,
          request: { type: "provider-turn.start", runId: RunId.make("run:cancel-fx") },
        },
      ]);
      yield* Effect.gen(function* () {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const fiber = yield* worker.runOnce().pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const ids = yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-turn.start"],
          reason: "interrupted",
        });
        assert.deepEqual(ids, [effectId]);
        yield* outbox.signalCancellations(ids);
        assert.isTrue(yield* Fiber.join(fiber));
        yield* Deferred.await(interrupted);
      }).pipe(
        Effect.provide(
          makeWorkerLayer(outbox, "cancel-worker", () =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Deferred.succeed(interrupted, undefined).pipe(Effect.ignore),
              ),
            ),
          ),
        ),
      );
      assert.equal(Option.getOrThrow(yield* outbox.get(effectId)).status, "cancelled");

      // Real outbox cancels right after claiming -> worker must not invoke executor.
      const claimCancelId = "effect:cancelled-during-claim";
      const claimThread = ThreadId.make("thread:claim-cancel");
      yield* outbox.enqueue([
        {
          id: claimCancelId,
          commandId: CommandId.make("cmd:cc"),
          threadId: claimThread,
          request: { type: "terminal.cleanup" },
        },
      ]);
      const execCount = yield* Ref.make(0);
      const cancelOnClaim: EffectOutbox.EffectOutboxV2Shape = {
        ...outbox,
        claimNext: (input) =>
          outbox.claimNext(input).pipe(
            Effect.tap((claimed) =>
              Option.isSome(claimed) && claimed.value.id === claimCancelId
                ? outbox.cancelUnsettled({
                    threadId: claimThread,
                    effectTypes: ["terminal.cleanup"],
                    reason: "race",
                  })
                : Effect.void,
            ),
          ),
      };
      assert.isTrue(
        yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
          Effect.flatMap((w) => w.runOnce()),
          Effect.provide(
            makeWorkerLayer(cancelOnClaim, "cc-worker", () => Ref.update(execCount, (n) => n + 1)),
          ),
        ),
      );
      assert.equal(yield* Ref.get(execCount), 0);
    }),
  );

  it.effect(
    "enforces exclusive claims, settle waiters, retention pruning, cancellation wakeups, and retry ordering",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        const threadId = ThreadId.make("thread:outbox-core");
        yield* outbox.enqueue([
          {
            id: "fx:excl",
            commandId: CommandId.make("cmd:excl"),
            threadId,
            request: { type: "provider-turn.start", runId: RunId.make("run:excl") },
          },
        ]);
        const claims = yield* Effect.all(
          [outbox.claimNext({ workerId: "w-a" }), outbox.claimNext({ workerId: "w-b" })],
          { concurrency: "unbounded" },
        );
        assert.equal(claims.filter(Option.isSome).length, 1);
        const winner = claims.findIndex(Option.isSome);
        const waiter = yield* outbox.awaitSettled("fx:excl").pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.isUndefined(waiter.pollUnsafe());
        yield* outbox.succeed({ effectId: "fx:excl", workerId: winner === 0 ? "w-a" : "w-b" });
        yield* Fiber.join(waiter);

        // Retry backoff blocks later same-thread turn start until cancelled; unrelated title runs.
        const rbId = "fx:rb";
        yield* outbox.enqueue([
          {
            id: rbId,
            commandId: CommandId.make("cmd:rb"),
            threadId,
            request: {
              type: "provider-thread.rollback",
              providerThreadId: ProviderThreadId.make("pt:rb"),
              checkpointId: CheckpointId.make("cp:rb"),
              scopeId: CheckpointScopeId.make("s:rb"),
            },
          },
        ]);
        const rb = Option.getOrThrow(yield* outbox.claimNext({ workerId: "rw" }));
        yield* outbox.retry({
          effectId: rb.id,
          workerId: "rw",
          error: "fail once",
          delayMs: 60_000,
        });
        yield* outbox.enqueue([
          {
            id: "fx:start",
            commandId: CommandId.make("cmd:st"),
            threadId,
            request: { type: "provider-turn.start", runId: RunId.make("run:st") },
          },
          {
            id: "fx:title",
            commandId: CommandId.make("cmd:ti"),
            threadId,
            request: { type: "thread-title.generate", kind: { type: "regenerate" } },
          },
        ]);
        assert.equal(
          Option.getOrUndefined(yield* outbox.claimNext({ workerId: "rw" }))?.id,
          "fx:title",
        );
        assert.isTrue(Option.isNone(yield* outbox.claimNext({ workerId: "rw" })));
        assert.equal(
          DateTime.formatIso(Option.getOrThrow(yield* outbox.nextClaimableAt())),
          Option.getOrThrow(yield* outbox.get(rbId)).availableAt,
        );
        yield* outbox.signalCancellations(
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-thread.rollback"],
            reason: "cleanup",
          }),
        );
        assert.equal(
          Option.getOrUndefined(yield* outbox.claimNext({ workerId: "rw" }))?.id,
          "fx:start",
        );
        yield* outbox.succeed({ effectId: "fx:start", workerId: "rw" });
        yield* outbox.succeed({ effectId: "fx:title", workerId: "rw" });

        // Settled pruning deletes old succeeded/cancelled in batches while keeping recent/failed/pending/running.
        yield* sql`DELETE FROM orchestration_v2_effect_outbox`;
        const now = yield* DateTime.now;
        const isoNow = DateTime.formatIso(now);
        const oldIso = DateTime.formatIso(
          DateTime.subtractDuration(
            now,
            Duration.sum(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.minutes(1)),
          ),
        );
        const recentIso = DateTime.formatIso(
          DateTime.subtractDuration(
            now,
            Duration.subtract(EffectOutbox.SETTLED_EFFECT_RETENTION, Duration.minutes(1)),
          ),
        );
        const ins = (
          prefix: string,
          count: number,
          status: EffectOutbox.OrchestrationEffectStatusV2,
          completedAt: string | null,
        ) =>
          sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count}) INSERT INTO orchestration_v2_effect_outbox (effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at, completed_at) SELECT ${prefix} || i, 'c', 't', 'terminal.cleanup', '{"type":"terminal.cleanup"}', ${status}, ${isoNow}, ${isoNow}, ${isoNow}, ${completedAt} FROM n`;
        yield* ins("s-old:", 1_201, "succeeded", oldIso);
        yield* ins("c-old:", 2, "cancelled", oldIso);
        yield* ins("s-new:", 1, "succeeded", recentIso);
        yield* ins("f-old:", 1, "failed", oldIso);
        yield* ins("p:", 1, "pending", null);
        assert.equal(yield* outbox.pruneSettled, 1_203);
        assert.deepEqual(
          (yield* sql<{
            readonly effect_id: string;
          }>`SELECT effect_id FROM orchestration_v2_effect_outbox ORDER BY effect_id`).map(
            (r) => r.effect_id,
          ),
          ["f-old:1", "p:1", "s-new:1"],
        );
        assert.equal(yield* outbox.pruneSettled, 0);
      }).pipe(Effect.provide(Layer.fresh(layerOutbox.pipe(Layer.provideMerge(layerDatabase))))),
  );

  it.effect(
    "serializes same-thread effects, runs distinct threads concurrently, and avoids title starvation",
    () =>
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const tA = ThreadId.make("thread:conc:a");
        const tB = ThreadId.make("thread:conc:b");
        const startedA1 = yield* Deferred.make<void>();
        const startedA2 = yield* Deferred.make<void>();
        const startedB1 = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const settled = yield* Deferred.make<void>();
        const done = yield* Ref.make(0);
        const gates = new Map([
          ["a1", startedA1],
          ["a2", startedA2],
          ["b1", startedB1],
        ]);
        const wrappedOutbox: EffectOutbox.EffectOutboxV2Shape = {
          ...outbox,
          succeed: (input) =>
            outbox
              .succeed(input)
              .pipe(
                Effect.tap(() =>
                  Ref.updateAndGet(done, (n) => n + 1).pipe(
                    Effect.flatMap((n) =>
                      n === 3 ? Deferred.succeed(settled, undefined) : Effect.void,
                    ),
                  ),
                ),
              ),
        };
        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({ concurrency: 2 }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* outbox.enqueue([
            {
              id: "a1",
              commandId: CommandId.make("c:conc"),
              threadId: tA,
              request: { type: "provider-turn.start", runId: RunId.make("r:a1") },
            },
            {
              id: "a2",
              commandId: CommandId.make("c:conc"),
              threadId: tA,
              request: { type: "provider-turn.start", runId: RunId.make("r:a2") },
            },
            {
              id: "b1",
              commandId: CommandId.make("c:conc"),
              threadId: tB,
              request: { type: "provider-turn.start", runId: RunId.make("r:b1") },
            },
          ]);
          yield* outbox.notifyAvailable(3);
          yield* Effect.all([Deferred.await(startedA1), Deferred.await(startedB1)]);
          assert.isFalse(yield* Deferred.isDone(startedA2));
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(startedA2);
          yield* Deferred.await(settled);
        }).pipe(
          Effect.provide(
            makeWorkerLayer(wrappedOutbox, "conc-w", (fx) =>
              Deferred.succeed(gates.get(fx.id)!, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
              ),
            ),
          ),
          Effect.scoped,
        );

        // Title generation must not starve provider-turn.start.
        const titleThreads = ["a", "b", "c"].map((s) => ThreadId.make(`thread:starve:${s}`));
        const titleStarted = yield* Deferred.make<void>();
        const turnStarted = yield* Deferred.make<void>();
        const releaseTitles = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          yield* EffectWorker.runDaemonWithOptions({ concurrency: 2 }).pipe(Effect.forkScoped);
          yield* Effect.yieldNow;
          yield* outbox.enqueue([
            ...titleThreads.map((threadId, i) => ({
              id: `title:${i}`,
              commandId: CommandId.make("c:st"),
              threadId,
              request: {
                type: "thread-title.generate" as const,
                kind: { type: "regenerate" as const },
              },
            })),
            {
              id: "turn:st",
              commandId: CommandId.make("c:st"),
              threadId: titleThreads[0]!,
              request: { type: "provider-turn.start", runId: RunId.make("r:st") },
            },
          ]);
          yield* outbox.notifyAvailable(titleThreads.length + 1);
          const started = yield* Effect.all([
            Deferred.await(titleStarted),
            Deferred.await(turnStarted),
          ]).pipe(Effect.timeoutOption(Duration.seconds(1)), Effect.forkScoped);
          yield* TestClock.adjust(Duration.seconds(1));
          assert.isTrue(Option.isSome(yield* Fiber.join(started)));
          assert.isFalse(yield* Deferred.isDone(releaseTitles));
          yield* Deferred.succeed(releaseTitles, undefined);
          yield* Effect.forEach(titleThreads, (_, i) => outbox.awaitSettled(`title:${i}`));
        }).pipe(
          Effect.provide(
            makeWorkerLayer(outbox, "starve-w", (fx) =>
              fx.request.type === "thread-title.generate"
                ? Deferred.succeed(titleStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseTitles)),
                  )
                : Deferred.succeed(turnStarted, undefined).pipe(Effect.asVoid),
            ),
          ),
          Effect.scoped,
        );
      }).pipe(Effect.provide(Layer.fresh(layerOutbox.pipe(Layer.provideMerge(layerDatabase))))),
  );

  it.effect("times out hung delegated-task stops and hung starts without wedging other work", () =>
    Effect.gen(function* () {
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const stopThread = ThreadId.make("thread:hung-stop");
      const wedged = [0, 1].map((i) => ThreadId.make(`thread:wedged:${i}`));
      const otherThread = ThreadId.make("thread:wedged-other");
      const stopStarted = yield* Deferred.make<void>();
      const turnStarted = yield* Deferred.make<void>();
      const otherStarted = yield* Deferred.make<void>();
      const wedgedCount = yield* Ref.make(0);
      const wedgedStarted = yield* Deferred.make<void>();
      yield* outbox.enqueue([
        {
          id: "fx:hung-stop",
          commandId: CommandId.make("c:hs"),
          threadId: stopThread,
          request: { type: "delegated-tasks.stop" },
        },
        ...wedged.map((threadId, i) => ({
          id: `fx:wedged:${i}`,
          commandId: CommandId.make(`c:w:${i}`),
          threadId,
          request: { type: "provider-turn.start" as const, runId: RunId.make(`r:w:${i}`) },
        })),
      ]);
      yield* Effect.gen(function* () {
        yield* EffectWorker.runDaemonWithOptions({ concurrency: 2 }).pipe(Effect.forkScoped);
        yield* Deferred.await(stopStarted);
        yield* Deferred.await(wedgedStarted);
        yield* outbox.enqueue([
          {
            id: "fx:after-stop",
            commandId: CommandId.make("c:as"),
            threadId: stopThread,
            request: { type: "provider-turn.start", runId: RunId.make("r:as") },
          },
          {
            id: "fx:other",
            commandId: CommandId.make("c:o"),
            threadId: otherThread,
            request: { type: "provider-turn.start", runId: RunId.make("r:o") },
          },
        ]);
        yield* outbox.notifyAvailable(2);
        const turn = yield* Deferred.await(turnStarted).pipe(
          Effect.timeoutOption("1 hour"),
          Effect.forkChild,
        );
        const other = yield* Deferred.await(otherStarted).pipe(
          Effect.timeoutOption("1 hour"),
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 hour");
        assert.isTrue(Option.isSome(yield* Fiber.join(turn)));
        assert.isTrue(Option.isSome(yield* Fiber.join(other)));
        const stop = Option.getOrThrow(yield* outbox.get("fx:hung-stop"));
        assert.equal(stop.status, "failed");
        assert.include(stop.lastError ?? "", "Timed out");
      }).pipe(
        Effect.provide(
          makeWorkerLayer(outbox, "hung-w", (fx) =>
            fx.request.type === "delegated-tasks.stop"
              ? Deferred.succeed(stopStarted, undefined).pipe(Effect.andThen(Effect.never))
              : fx.threadId === stopThread
                ? Deferred.succeed(turnStarted, undefined)
                : fx.threadId === otherThread
                  ? Deferred.succeed(otherStarted, undefined)
                  : Ref.updateAndGet(wedgedCount, (n) => n + 1).pipe(
                      Effect.flatMap((n) =>
                        n === 2 ? Deferred.succeed(wedgedStarted, undefined) : Effect.void,
                      ),
                      Effect.andThen(Effect.never),
                    ),
          ),
        ),
        Effect.scoped,
        Effect.ensuring(
          Effect.forEach(
            [stopThread, ...wedged, otherThread],
            (t) =>
              outbox.cancelUnsettled({
                threadId: t,
                effectTypes: ["delegated-tasks.stop", "provider-turn.start"],
                reason: "cleanup",
              }),
            { discard: true },
          ).pipe(Effect.orDie),
        ),
      );
    }),
  );

  it.effect(
    "persists shutdown continuation, holds restarts until enabled, recovers process loss, and settles native subagents",
    () =>
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const now = yield* DateTime.now;
        const recovery = yield* makeRecoveryWithIdleWorker(outbox);

        // Prepare shutdown continuation over real SQLite projection state.
        const prepThread = ThreadId.make("thread:shutdown-prepare");
        const prepRun = RunId.make("run:shutdown-prepare");
        const prepPt = ProviderThreadId.make("pt:shutdown-prepare");
        const prepSession = ProviderSessionId.make("session:shutdown-prepare");
        const prepAttempt = RunAttemptId.make("attempt:shutdown-prepare");
        yield* sink.write({
          events: [
            createdEvent("prep:t", makeThread(prepThread, now), now),
            {
              id: EventId.make("prep:s"),
              type: "provider-session.attached",
              threadId: prepThread,
              occurredAt: now,
              payload: {
                id: prepSession,
                driver: providerDriver,
                providerInstanceId,
                status: "running",
                cwd: "/repo",
                model: modelSelection.model,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
            },
            {
              id: EventId.make("prep:pt"),
              type: "provider-thread.updated",
              threadId: prepThread,
              driver: providerDriver,
              providerInstanceId,
              occurredAt: now,
              payload: makeProviderThread(prepThread, prepPt, now, {
                providerSessionId: prepSession,
                status: "active",
                nativeThreadRef: {
                  driver: providerDriver,
                  nativeId: "saved-native-thread",
                  strength: "strong",
                },
              }),
            },
            {
              id: EventId.make("prep:r"),
              type: "run.created",
              threadId: prepThread,
              runId: prepRun,
              providerInstanceId,
              occurredAt: now,
              payload: makeRun(prepThread, prepRun, now, {
                status: "running",
                startedAt: now,
                providerThreadId: prepPt,
                activeAttemptId: prepAttempt,
              }),
            },
            {
              id: EventId.make("prep:attempt"),
              type: "run-attempt.created",
              threadId: prepThread,
              runId: prepRun,
              occurredAt: now,
              payload: {
                id: prepAttempt,
                runId: prepRun,
                attemptOrdinal: 1,
                rootNodeId: NodeId.make("node:prep"),
                providerInstanceId,
                providerThreadId: prepPt,
                providerTurnId: ProviderTurnId.make("turn:prep"),
                reason: "initial",
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make("prep:turn"),
              type: "provider-turn.updated",
              threadId: prepThread,
              runId: prepRun,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make("turn:prep"),
                providerThreadId: prepPt,
                nodeId: NodeId.make("node:prep"),
                runAttemptId: prepAttempt,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        yield* recovery.prepareForShutdown;
        yield* recovery.prepareForShutdown;
        const prepEffects = yield* outbox.listByCommandId(
          CommandId.make(`command:restart-prepare:${prepRun}`),
        );
        assert.lengthOf(prepEffects, 1);
        assert.deepEqual(prepEffects[0]?.request, {
          type: "provider-runtime.continue",
          sourceRunId: prepRun,
          processLossCount: 0,
        });
        yield* outbox.cancelUnsettled({
          threadId: prepThread,
          effectTypes: ["provider-runtime.continue"],
          reason: "done",
        });

        // Restart continuations stay pending while excluded, then claim normally.
        const actThread = ThreadId.make("thread:activation-restart");
        yield* outbox.enqueue([
          {
            id: "act:restart",
            commandId: CommandId.make("c:act"),
            threadId: actThread,
            request: { type: "provider-runtime.continue", sourceRunId: RunId.make("r:act") },
          },
          {
            id: "act:cleanup",
            commandId: CommandId.make("c:act"),
            threadId: actThread,
            request: { type: "terminal.cleanup" },
          },
        ]);
        assert.equal(
          Option.getOrThrow(
            yield* outbox.claimNext({ workerId: "rec", excludeRestartContinuations: true }),
          ).id,
          "act:cleanup",
        );
        yield* outbox.succeed({ effectId: "act:cleanup", workerId: "rec" });
        assert.isTrue(
          Option.isNone(
            yield* outbox.claimNext({ workerId: "rec", excludeRestartContinuations: true }),
          ),
        );
        assert.equal(
          Option.getOrThrow(yield* outbox.claimNext({ workerId: "act" })).id,
          "act:restart",
        );
        yield* outbox.succeed({ effectId: "act:restart", workerId: "act" });

        // Process loss cancels provider-turn.start and requeues terminal.cleanup.
        const lossThread = ThreadId.make("thread:process-loss");
        const lossRun = RunId.make("run:process-loss");
        yield* sink.commitCommand({
          commandId: CommandId.make("cmd:loss"),
          threadId: lossThread,
          commandType: "foundation.process-loss",
          acceptedAt: now,
          events: [
            createdEvent("loss:t", makeThread(lossThread, now), now),
            {
              id: EventId.make("loss:r"),
              type: "run.created",
              threadId: lossThread,
              runId: lossRun,
              providerInstanceId,
              occurredAt: now,
              payload: makeRun(lossThread, lossRun, now),
            },
          ],
          effects: [
            {
              id: "loss:turn",
              commandId: CommandId.make("cmd:loss"),
              threadId: lossThread,
              request: { type: "provider-turn.start", runId: lossRun },
            },
            {
              id: "loss:clean",
              commandId: CommandId.make("cmd:loss"),
              threadId: ThreadId.make("thread:loss-clean"),
              request: { type: "terminal.cleanup" },
            },
          ],
        });
        assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "dead" })));
        assert.isTrue(Option.isSome(yield* outbox.claimNext({ workerId: "dead" })));
        assert.deepEqual(yield* outbox.reconcileAfterProcessLoss, { cancelled: 1, requeued: 1 });
        assert.equal(Option.getOrThrow(yield* outbox.get("loss:turn")).status, "cancelled");
        const reclaimed = Option.getOrThrow(yield* outbox.claimNext({ workerId: "alive" }));
        assert.equal(reclaimed.request.type, "terminal.cleanup");
        assert.equal(reclaimed.attemptCount, 2);
        yield* outbox.succeed({ effectId: reclaimed.id, workerId: "alive" });
        assert.equal((yield* recovery.recover).terminalizedRuns, 2);
        assert.equal(
          (yield* projections.getThreadProjection(lossThread)).runs[0]?.status,
          "cancelled",
        );

        // Native subagent child thread settles to cancelled when provider process is gone.
        const parentId = ThreadId.make("thread:ns-parent");
        const childId = ThreadId.make("thread:ns-child");
        const subId = NodeId.make("node:ns-sub");
        const childRootId = NodeId.make("node:ns-child-root");
        yield* sink.write({
          events: [
            createdEvent("ns:p", makeThread(parentId, now), now),
            createdEvent(
              "ns:c",
              {
                ...makeThread(childId, now),
                createdBy: "agent",
                creationSource: "provider",
                lineage: {
                  parentThreadId: parentId,
                  relationshipToParent: "subagent",
                  rootThreadId: parentId,
                },
                forkedFrom: { type: "node", nodeId: subId },
              },
              now,
            ),
            {
              id: EventId.make("ns:sub-node"),
              type: "node.updated",
              threadId: parentId,
              nodeId: subId,
              occurredAt: now,
              payload: makeNode(parentId, subId, now, "subagent"),
            },
            {
              id: EventId.make("ns:child-root"),
              type: "node.updated",
              threadId: childId,
              nodeId: childRootId,
              occurredAt: now,
              payload: makeNode(childId, childRootId, now, "root_turn"),
            },
            {
              id: EventId.make("ns:sub"),
              type: "subagent.updated",
              threadId: parentId,
              nodeId: subId,
              driver: providerDriver,
              providerInstanceId,
              occurredAt: now,
              payload: {
                id: subId,
                threadId: parentId,
                runId: null,
                parentNodeId: subId,
                origin: "provider_native",
                createdBy: "agent",
                driver: providerDriver,
                providerInstanceId,
                providerThreadId: null,
                childThreadId: childId,
                nativeTaskRef: null,
                prompt: "Audit",
                title: null,
                model: null,
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("ns:prog"),
              type: "turn-item.updated",
              threadId: childId,
              nodeId: childRootId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("ti:ns-prog"),
                threadId: childId,
                runId: null,
                nodeId: childRootId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 101,
                type: "reasoning",
                status: "running",
                title: "Thinking",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                text: "Checking",
                streaming: true,
              },
            },
          ],
        });
        assert.include(yield* projections.getRecoveryThreadIds("runtime"), childId);
        yield* recovery.recover;
        assert.equal(
          (yield* projections.getThreadProjection(parentId)).subagents[0]?.status,
          "cancelled",
        );
        assert.equal(
          (yield* projections.getThreadProjection(childId)).nodes.find((n) => n.id === childRootId)
            ?.status,
          "cancelled",
        );
        assert.notInclude(yield* projections.getRecoveryThreadIds("runtime"), childId);
      }),
  );

  it.effect("allocates collision-free positions beyond 100 items and rebuilds equivalently", () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* ProjectionReplay.ProjectionReplay;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:many-items");
      const runId = RunId.make("run:many-items");
      const ptId = ProviderThreadId.make("pt:many-items");
      const items = Array.from({ length: 151 }, (_, i): OrchestrationV2TurnItem => ({
        id: TurnItemId.make(`ti:mi:${i}`),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: i % 3,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "dynamic_tool",
        toolName: `tool-${i}`,
        input: { index: i },
        output: { completed: true },
      }));
      yield* sink.write({
        events: [
          createdEvent("mi:t", makeThread(threadId, now), now),
          {
            id: EventId.make("mi:pt"),
            type: "provider-thread.updated",
            threadId,
            providerInstanceId,
            occurredAt: now,
            payload: makeProviderThread(threadId, ptId, now, { status: "active" }),
          },
          {
            id: EventId.make("mi:r"),
            type: "run.created",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: makeRun(threadId, runId, now, {
              status: "completed",
              startedAt: now,
              completedAt: now,
            }),
          },
          ...items.map((payload, i): OrchestrationV2DomainEvent => ({
            id: EventId.make(`mi:${i}`),
            type: "turn-item.updated",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload,
          })),
        ],
      });
      const ordinals = (yield* projections.getThreadProjection(threadId)).turnItems.map(
        (i) => i.ordinal,
      );
      assert.lengthOf(ordinals, 151);
      assert.equal(new Set(ordinals).size, 151);
      assert.isTrue(ordinals.every((o, i) => o > 1_000_000 && (i === 0 || o > ordinals[i - 1]!)));
      yield* sink.write({
        events: [
          {
            id: EventId.make("mi:upd"),
            type: "turn-item.updated",
            threadId,
            runId,
            providerInstanceId,
            occurredAt: now,
            payload: { ...items[0]!, ordinal: 99_999_999, title: "Updated" },
          },
        ],
      });
      assert.equal(
        (yield* projections.getThreadProjection(threadId)).turnItems[0]?.ordinal,
        ordinals[0],
      );
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{}' WHERE turn_item_id = ${items[75]!.id}`;
      assert.deepEqual((yield* replay.verify).unreadableThreadIds, [threadId]);
      assert.isTrue((yield* replay.rebuild).valid);
      assert.equal((yield* projections.getThreadShell(threadId))?.itemCount, 151);
    }),
  );
});

it.effect.each(["direct", "provider-batch", "cancel-provider-batch"] as const)(
  "publishes live events in commit order across concurrent writers (%s)",
  (mode) =>
    Effect.gen(function* () {
      const committed = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const pausingOutbox = Layer.effect(
        EffectOutbox.EffectOutboxV2,
        Effect.map(EffectOutbox.EffectOutboxV2, (delegate) => ({
          ...delegate,
          notifyAvailable: (count) =>
            Deferred.succeed(committed, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(delegate.notifyAvailable(count)),
            ),
        })),
      ).pipe(Layer.provide(layerOutbox));
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const first = makeThread(ThreadId.make("thread:po:1"), now);
        const second = makeThread(ThreadId.make("thread:po:2"), now);
        const published = yield* sink
          .stream({ afterSequence: yield* sink.latestSequence() })
          .pipe(Stream.take(2), Stream.runCollect, Effect.forkScoped({ startImmediately: true }));
        const firstWrite = yield* sink
          .writeWithEffects({
            events: [createdEvent("po:1", first, now)],
            effects: [
              {
                id: "po:fx:1",
                commandId: CommandId.make("po:c:1"),
                threadId: first.id,
                request: { type: "terminal.cleanup" },
              },
            ],
          })
          .pipe((w) => (mode === "direct" ? w : sink.withProviderBatch(w)), Effect.forkScoped);
        yield* Deferred.await(committed);
        const secondWrite = yield* sink
          .write({ events: [createdEvent("po:2", second, now)] })
          .pipe(
            Effect.provideService(Scheduler.MaxOpsBeforeYield, Number.POSITIVE_INFINITY),
            Effect.forkScoped,
          );
        yield* Effect.yieldNow;
        const interrupted =
          mode === "cancel-provider-batch"
            ? yield* Fiber.interrupt(firstWrite).pipe(Effect.forkScoped({ startImmediately: true }))
            : undefined;
        yield* Deferred.succeed(release, undefined);
        yield* interrupted !== undefined ? Fiber.join(interrupted) : Fiber.join(firstWrite);
        yield* Fiber.join(secondWrite);
        const seqs = Array.from(yield* Fiber.join(published), (s) => s.sequence);
        assert.deepEqual(
          seqs,
          [...seqs].sort((a, b) => a - b),
        );
      }).pipe(Effect.provide(makeEventSinkWithOutbox(pausingOutbox)));
    }).pipe(Effect.provide(layerDatabase)),
);

it.effect.each(["events", "receipts"] as const)(
  "allows writes while compaction waits on the reader discovering obsolete %s",
  (kind) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "compaction-reader-" });
      const database = SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const now = DateTime.formatIso(yield* DateTime.now);
        yield* sql`INSERT INTO orchestration_v2_legacy_imports (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count, last_error) VALUES ('imported', ${now}, ${now}, ${now}, 1, NULL)`;
        for (const id of ["imported", "pending"]) {
          if (kind === "events") {
            yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version) VALUES (${id}, 'thread', ${id}, 1, 'thread.message-appended', ${now}, 'user', '{}', '{}', 1)`;
          } else {
            yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES (${id}, 'thread', ${id}, ${now}, 1, 'accepted', 'legacy')`;
          }
        }
        yield* sql`CREATE TABLE concurrent_writes (value TEXT)`;
        const held = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const discovery = yield* Deferred.make<Tracer.Span>();
        const observe: Statement.Transformer = (statement, _s, _f, span) => {
          const pattern =
            kind === "events" ? /^\s*SELECT\s+event\.sequence/ : /^\s*SELECT\s+receipt\.rowid/;
          return pattern.test(statement.compile()[0])
            ? Deferred.succeed(discovery, span).pipe(
                Effect.andThen(Deferred.await(held)),
                Effect.as(statement),
              )
            : Effect.succeed(statement);
        };
        const compaction = yield* maintenance
          .pruneEventStore()
          .pipe(
            Effect.provideService(Statement.CurrentTransformer, observe),
            Effect.provideService(Statement.SpanPropagationEnabled, true),
            Effect.forkChild,
          );
        const span = yield* Deferred.await(discovery);
        const reader = yield* sql
          .withTransaction(
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
          )
          .pipe(NodeSqliteClient.readOnly, Effect.forkChild);
        yield* Deferred.await(held);
        yield* sql`INSERT INTO concurrent_writes VALUES ('committed')`;
        assert.deepEqual(yield* sql`SELECT value FROM concurrent_writes`, [{ value: "committed" }]);
        if (kind === "events") {
          yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version) VALUES ('after-bound', 'thread', 'imported', 2, 'thread.message-appended', ${now}, 'user', '{}', '{}', 1)`;
        } else {
          yield* sql`INSERT INTO orchestration_command_receipts (command_id, aggregate_kind, aggregate_id, accepted_at, result_sequence, status, command_type) VALUES ('after-bound', 'thread', 'imported', ${now}, 1, 'accepted', 'legacy')`;
        }
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(reader);
        const result = yield* Fiber.join(compaction);
        assert.equal(span.attributes.get("db.connection"), "reader");
        assert.equal(result.deletedEventCount, kind === "events" ? 1 : 0);
        assert.equal(result.deletedReceiptCount, kind === "receipts" ? 1 : 0);
      }).pipe(Effect.provide(ProjectionMaintenance.layer.pipe(Layer.provideMerge(database))));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("loads a shell snapshot while the writer connection is occupied", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "shell-reader-" });
    const layer = ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"))),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = yield* sql
        .withTransaction(
          sql`SELECT 1`.pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(held);
      const snapshot = yield* projections.getShellSnapshot();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
      assert.deepEqual(snapshot.threads, []);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["cancel transaction", "fail transaction", "cancel publication"] as const)(
  "preserves event consistency and allows later writes after %s",
  (scenario) =>
    Effect.gen(function* () {
      const paused = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const committed = scenario === "cancel publication";
      const pause = Deferred.succeed(paused, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
      );
      const pausingOutbox = Layer.effect(
        EffectOutbox.EffectOutboxV2,
        Effect.map(EffectOutbox.EffectOutboxV2, (delegate) => ({
          ...delegate,
          enqueue: (effects) =>
            delegate
              .enqueue(effects)
              .pipe(
                Effect.andThen(!committed && effects.length > 0 ? pause : Effect.void),
                Effect.andThen(
                  scenario === "fail transaction" && effects.length > 0
                    ? Effect.die(new Error("Injected failure"))
                    : Effect.void,
                ),
              ),
          notifyAvailable: (count) =>
            (committed ? pause : Effect.void).pipe(Effect.andThen(delegate.notifyAvailable(count))),
        })),
      ).pipe(Layer.provide(layerOutbox));
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const first = makeThread(ThreadId.make("thread:ip:1"), now);
        const marker = makeThread(ThreadId.make("thread:ip:m"), now);
        const published = yield* sink.stream({ afterSequence: yield* sink.latestSequence() }).pipe(
          Stream.takeUntil((s) => s.event.threadId === marker.id),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        const writer = yield* sink
          .writeWithEffects({
            events: [createdEvent("ip:1", first, now)],
            effects: [
              {
                id: "ip:fx:1",
                commandId: CommandId.make("ip:c:1"),
                threadId: first.id,
                request: { type: "terminal.cleanup" },
              },
            ],
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(paused);
        if (scenario !== "fail transaction") writer.interruptUnsafe();
        if (scenario !== "cancel transaction") yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.await(writer))._tag, "Failure");
        assert.equal(
          (yield* projections.getThreadShell(first.id))?.id ?? null,
          committed ? first.id : null,
        );
        assert.equal(Option.isSome(yield* outbox.get("ip:fx:1")), committed);
        yield* sink.write({ events: [createdEvent("ip:m", marker, now)] });
        assert.deepEqual(
          Array.from(yield* Fiber.join(published), (s) => s.event.threadId),
          committed ? [first.id, marker.id] : [marker.id],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(makeEventSinkWithOutbox(pausingOutbox), layerStores, layerOutbox),
        ),
      );
    }).pipe(Effect.provide(layerDatabase)),
);
