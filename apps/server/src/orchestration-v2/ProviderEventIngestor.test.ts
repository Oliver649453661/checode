import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  type ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import { toolOutputImages } from "@cheche/shared/toolOutput";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const layerDb = SqlitePersistence.layerMemory;
const layerStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provide(layerDb));
const layerSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(layerStores, layerDb)));
const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ingestor-git-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerInstances = ProviderInstanceRegistry.layer<never>({ drivers: [], configMap: {} }).pipe(
  Layer.provide(
    SecretResolver.layer.pipe(
      Layer.provide(
        Layer.mergeAll(ServerSettings.layerTest(), NodeServices.layer, NodeCrypto.layer),
      ),
    ),
  ),
);
const makeLayer = <E>(sink: Layer.Layer<EventSink.EventSinkV2, E>) =>
  Layer.mergeAll(
    layerInstances,
    layerDb,
    layerStores,
    layerSink,
    IdAllocator.layer,
    ThreadCommandExecutor.layer,
    layerGit,
    ProviderEventIngestor.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerInstances,
          layerStores,
          sink,
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
          layerGit,
        ),
      ),
    ),
  );
const lockTimeout = new EventSink.EventSinkWriteError({
  eventCount: 1,
  cause: new SqlError.SqlError({ reason: new SqlError.LockTimeoutError({ cause: null }) }),
});
const layerFailingWrites = (errors: ReadonlyArray<EventSink.EventSinkWriteError>) =>
  makeLayer(
    Layer.effect(
      EventSink.EventSinkV2,
      Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const pending = [...errors];
        const gate = <A, R>(write: Effect.Effect<A, EventSink.EventSinkV2Error, R>) =>
          Effect.suspend(() => pending.shift() ?? write);
        return EventSink.EventSinkV2.of({
          ...sink,
          write: (input) => gate(sink.write(input)),
          writeIfRunCurrent: (input) => gate(sink.writeIfRunCurrent(input)),
          writeIfProviderThreadOwner: (input) => gate(sink.writeIfProviderThreadOwner(input)),
        });
      }),
    ).pipe(Layer.provide(layerSink)),
  );

const CODEX = ProviderDriverKind.make("codex");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const seedFixture = Effect.fnUntraced(function* (overrides?: Partial<OrchestrationV2AppThread>) {
  const now = yield* DateTime.now;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const sink = yield* EventSink.EventSinkV2;
  const projectId = yield* ids.allocate.project({ fixtureName: "ingestor" });
  const threadId = yield* ids.allocate.thread({ fixtureName: "ingestor", projectId });
  const providerThreadId = ids.derive.providerThread({ driver: CODEX, nativeThreadId: threadId });
  const providerSessionId = yield* ids.allocate.providerSession({
    providerInstanceId: modelSelection.instanceId,
    threadId,
  });
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Ingestor",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    branchPullRequest: null,
    activeOrderKey: null,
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
    ...overrides,
  };
  const threadEvent: OrchestrationV2DomainEvent = {
    id: yield* ids.allocate.event({ threadId }),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: thread,
  };
  yield* sink.write({ events: [threadEvent] });
  const ingest = (
    ingestor: ProviderEventIngestor.ProviderEventIngestorV2Shape,
    event: ProviderEventIngestor.ProviderEventIngestInput["event"],
    extra?: Pick<
      Parameters<ProviderEventIngestor.ProviderEventIngestorV2Shape["ingestNormalized"]>[0],
      "runId" | "writeIfRunCurrent" | "writeIfProviderThreadOwner"
    >,
  ) =>
    ingestor.ingestNormalized({
      providerSessionId,
      providerInstanceId: modelSelection.instanceId,
      threadId,
      event,
      ...extra,
    });
  return { now, threadId, thread, providerThreadId, providerSessionId, threadEvent, ingest };
});

const itemBase = (id: string, threadId: ThreadId, now: DateTime.Utc, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const nodeBase = (
  id: NodeId,
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides?: Partial<OrchestrationV2ExecutionNode>,
): OrchestrationV2ExecutionNode => ({
  id,
  threadId,
  runId: null,
  parentNodeId: null,
  rootNodeId: id,
  kind: "approval_request",
  status: "waiting",
  countsForRun: false,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  runtimeRequestId: null,
  checkpointScopeId: null,
  startedAt: now,
  completedAt: null,
  ...overrides,
});

const makeRequestTriple = (input: {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly providerSessionId: ProviderEventIngestor.ProviderEventIngestInput["providerSessionId"];
  readonly kind: "command" | "user_input";
  readonly ordinal: number;
  readonly now: DateTime.Utc;
  readonly resolved?: boolean;
  readonly responseCapability?: OrchestrationV2RuntimeRequest["responseCapability"];
  readonly responseMode?: "message";
}) => {
  const nodeId = NodeId.make(input.id);
  const requestId = RuntimeRequestId.make(input.id);
  const resolved = input.resolved === true;
  const status = resolved ? ("completed" as const) : ("waiting" as const);
  const completedAt = resolved ? input.now : null;
  const request: OrchestrationV2RuntimeRequest = {
    id: requestId,
    nodeId,
    providerTurnId: input.providerTurnId,
    nativeRequestRef: null,
    kind: input.kind,
    status: resolved ? "resolved" : "pending",
    responseCapability: input.responseCapability ?? {
      type: "live",
      providerSessionId: input.providerSessionId,
    },
    createdAt: input.now,
    resolvedAt: completedAt,
  };
  const node = nodeBase(nodeId, input.threadId, input.now, {
    kind: input.kind === "command" ? "approval_request" : "user_input_request",
    status,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    runtimeRequestId: requestId,
    completedAt,
  });
  const item: OrchestrationV2TurnItem = {
    ...itemBase(input.id, input.threadId, input.now, input.ordinal),
    nodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    status,
    completedAt,
    title: input.kind === "command" ? "Approve command" : "Which option?",
    ...(input.kind === "command"
      ? { type: "approval_request", requestId, requestKind: "command" }
      : {
          type: "user_input_request",
          requestId,
          questions: [],
          ...(input.responseMode === undefined ? {} : { responseMode: input.responseMode }),
        }),
  };
  return { request, node, item };
};

const writeTriple = Effect.fnUntraced(function* (
  threadId: ThreadId,
  now: DateTime.Utc,
  triple: ReturnType<typeof makeRequestTriple>,
  requestOverrides?: Partial<OrchestrationV2RuntimeRequest>,
) {
  const ids = yield* IdAllocator.IdAllocatorV2;
  const sink = yield* EventSink.EventSinkV2;
  const done = requestOverrides !== undefined;
  yield* sink.write({
    events: [
      {
        id: yield* ids.allocate.event({ threadId }),
        threadId,
        occurredAt: now,
        type: "runtime-request.updated",
        payload: { ...triple.request, ...requestOverrides },
      },
      {
        id: yield* ids.allocate.event({ threadId }),
        threadId,
        occurredAt: now,
        type: "node.updated",
        payload: done ? { ...triple.node, status: "completed", completedAt: now } : triple.node,
      },
      {
        id: yield* ids.allocate.event({ threadId }),
        threadId,
        occurredAt: now,
        type: "turn-item.updated",
        payload: done ? { ...triple.item, status: "completed", completedAt: now } : triple.item,
      },
    ],
  });
});

const layer = it.layer(makeLayer(layerSink));

layer("ProviderEventIngestorV2", (it) => {
  it.effect("normalizes provider events through the real event log and projection store", () =>
    Effect.gen(function* () {
      const fx = yield* seedFixture();
      const eventStore = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const providerThread: OrchestrationV2ProviderThread = {
        id: fx.providerThreadId,
        driver: CODEX,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: fx.providerSessionId,
        appThreadId: fx.threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver: CODEX, nativeId: fx.threadId, strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: fx.now,
        updatedAt: fx.now,
      };
      const stored = yield* fx.ingest(ingestor, {
        type: "provider_thread.updated",
        driver: CODEX,
        providerThread,
      });
      const events = yield* eventStore.read({ threadId: fx.threadId }).pipe(Stream.runCollect);
      assert.equal(stored[0]?.event.type, "provider-thread.updated");
      assert.deepEqual(
        (yield* projections.getThreadProjection(fx.threadId)).providerThreads.map((t) => t.id),
        [providerThread.id],
      );
      assert.deepEqual(
        events.map((e) => e.event.type),
        ["thread.created", "provider-thread.updated"],
      );
      const afterFirst = yield* eventStore
        .read({ afterSequence: events[0]!.sequence, threadId: fx.threadId })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        afterFirst.map((e) => e.event.type),
        ["provider-thread.updated"],
      );
      assert.equal(
        yield* eventStore.latestSequence({ threadId: fx.threadId }),
        events[1]!.sequence,
      );
    }),
  );

  it.effect("skips a node update only when it matches the stored node", () =>
    Effect.gen(function* () {
      const fx = yield* seedFixture();
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const node = nodeBase(NodeId.make(`${fx.threadId}:approval`), fx.threadId, fx.now);
      const send = () => fx.ingest(ingestor, { type: "node.updated", driver: CODEX, node });
      yield* sink.withProviderBatch(
        Effect.gen(function* () {
          assert.lengthOf(yield* send(), 1);
          assert.isEmpty(yield* send());
        }),
      );
      yield* sink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId: fx.threadId }),
            type: "node.updated",
            threadId: fx.threadId,
            occurredAt: fx.now,
            payload: { ...node, status: "completed", completedAt: fx.now },
          },
        ],
      });
      assert.lengthOf(yield* send(), 1);
      assert.equal(
        (yield* projections.getThreadProjection(fx.threadId)).nodes.find((n) => n.id === node.id)
          ?.status,
        "waiting",
      );
    }),
  );

  it.effect("rolls back runs a provider rewound off its active branch", () =>
    Effect.gen(function* () {
      const fx = yield* seedFixture();
      const { now, threadId, providerSessionId } = fx;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const rewoundId = ids.derive.providerThread({
        driver: CODEX,
        nativeThreadId: `${threadId}:rewound`,
      });
      const otherId = ids.derive.providerThread({
        driver: CODEX,
        nativeThreadId: `${threadId}:other`,
      });
      const scopeId = CheckpointScopeId.make(`scope:${threadId}`);
      const seedRun = Effect.fnUntraced(function* (
        ordinal: number,
        providerThreadId: ProviderThreadId,
        status: "completed" | "interrupted" | "running",
        nativeTurnId: string | null,
      ) {
        const runId = RunId.make(`run:${threadId}:${ordinal}`);
        const attemptId = RunAttemptId.make(`att:${threadId}:${ordinal}`);
        const nodeId = NodeId.make(`node:${threadId}:${ordinal}`);
        const turnId = ProviderTurnId.make(`turn:${threadId}:${ordinal}`);
        const completedAt = status === "running" ? null : now;
        const ev = () => ids.allocate.event({ threadId });
        const events: Array<OrchestrationV2DomainEvent> = [
          {
            id: yield* ev(),
            type: "run.created",
            threadId,
            occurredAt: now,
            payload: {
              id: runId,
              threadId,
              ordinal,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId,
              userMessageId: MessageId.make(`m:${threadId}:${ordinal}`),
              rootNodeId: nodeId,
              activeAttemptId: attemptId,
              status,
              requestedAt: now,
              startedAt: now,
              completedAt,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
          {
            id: yield* ev(),
            type: "run-attempt.created",
            threadId,
            occurredAt: now,
            payload: {
              id: attemptId,
              runId,
              attemptOrdinal: 1,
              rootNodeId: nodeId,
              providerInstanceId: modelSelection.instanceId,
              providerThreadId,
              providerTurnId: turnId,
              reason: "initial",
              status,
              startedAt: now,
              completedAt,
            },
          },
          {
            id: yield* ev(),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: turnId,
              providerThreadId,
              nodeId,
              runAttemptId: attemptId,
              nativeTurnRef: {
                driver: CODEX,
                nativeId: nativeTurnId ?? `syn:${ordinal}`,
                strength: nativeTurnId === null ? "weak" : "strong",
              },
              ordinal,
              status,
              startedAt: now,
              completedAt,
            },
          },
          {
            id: yield* ev(),
            type: "node.updated",
            threadId,
            occurredAt: now,
            payload: nodeBase(nodeId, threadId, now, {
              runId,
              kind: "root_turn",
              status,
              countsForRun: true,
              providerThreadId,
              providerTurnId: turnId,
              checkpointScopeId: scopeId,
              completedAt,
            }),
          },
        ];
        if (status === "completed") {
          events.push({
            id: yield* ev(),
            type: "checkpoint.captured",
            threadId,
            occurredAt: now,
            payload: {
              id: CheckpointId.make(`cp:${threadId}:${ordinal}`),
              threadId,
              scopeId,
              runId,
              nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: ordinal,
              appRunOrdinal: ordinal,
              ref: CheckpointRef.make(`refs/che/checkpoints/${ordinal}`),
              status: "ready",
              files: [],
              capturedAt: now,
            },
          });
        }
        yield* sink.write({ events });
        return runId;
      });
      const other = yield* seedRun(1, otherId, "completed", "other-turn");
      const kept = yield* seedRun(2, rewoundId, "completed", "kept-turn");
      const abandoned = yield* seedRun(3, rewoundId, "completed", "abandoned-turn");
      const unlocated = yield* seedRun(4, rewoundId, "interrupted", null);
      const rewinding = yield* seedRun(5, rewoundId, "running", null);
      yield* fx.ingest(
        ingestor,
        {
          type: "provider_thread.updated",
          driver: CODEX,
          providerThread: {
            id: rewoundId,
            driver: CODEX,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: {
              driver: CODEX,
              nativeId: `${threadId}:rewound`,
              strength: "strong",
            },
            nativeConversationHeadRef: {
              driver: CODEX,
              nativeId: "kept-turn-reply",
              strength: "strong",
            },
            status: "idle",
            firstRunOrdinal: 2,
            lastRunOrdinal: 5,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
          retainedNativeTurnIds: ["turn-started-outside-che", "kept-turn"],
        },
        { runId: rewinding },
      );
      const proj = yield* projections.getThreadProjection(threadId);
      const all = [other, kept, abandoned, unlocated, rewinding];
      assert.deepEqual(
        all.map((id) => proj.runs.find((r) => r.id === id)?.status),
        ["completed", "completed", "rolled_back", "rolled_back", "running"],
      );
      assert.deepEqual(
        all.map((id) => proj.nodes.find((n) => n.runId === id)?.status),
        ["completed", "completed", "rolled_back", "rolled_back", "running"],
      );
      assert.deepEqual(
        [other, kept, abandoned].map((id) => proj.checkpoints.find((c) => c.runId === id)?.status),
        ["ready", "ready", "stale"],
      );
      assert.equal(proj.providerThreads.find((t) => t.id === rewoundId)?.lastRunOrdinal, 5);
    }),
  );

  it.effect.each(["interrupted", "control"] as const)(
    "dismisses native questions and approvals when a provider turn ends with %s",
    (terminal) =>
      Effect.gen(function* () {
        const fx = yield* seedFixture();
        const { now, threadId, providerSessionId, providerThreadId } = fx;
        const eventStore = yield* EventStore.EventStoreV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const turnId = ProviderTurnId.make(`${threadId}:questions`);
        const specs = [
          { key: "native", closed: true },
          { key: "message", closed: false, responseCapability: { type: "message" as const } },
          { key: "answered", closed: false, resolved: true },
          {
            key: "other-turn",
            closed: false,
            providerTurnId: ProviderTurnId.make(`${threadId}:other`),
          },
          { key: "approval", closed: true, kind: "command" as const },
          { key: "retained", closed: false },
        ];
        const triples = specs.map((spec, ordinal) => ({
          closed: spec.closed,
          ...makeRequestTriple({
            id: `${threadId}:${spec.key}`,
            threadId,
            providerThreadId,
            providerTurnId: spec.providerTurnId ?? turnId,
            providerSessionId,
            kind: spec.kind ?? "user_input",
            ordinal,
            now,
            ...(spec.resolved === undefined ? {} : { resolved: spec.resolved }),
            ...(spec.responseCapability === undefined
              ? {}
              : { responseCapability: spec.responseCapability }),
            ...(spec.key === "message" ? { responseMode: "message" as const } : {}),
          }),
        }));
        yield* Effect.forEach(triples, (triple) => writeTriple(threadId, now, triple));
        const retainedIds = [RuntimeRequestId.make(`${threadId}:retained`)];
        const event: ProviderEventIngestor.ProviderEventIngestInput["event"] =
          terminal === "control"
            ? {
                type: "turn.terminal",
                driver: CODEX,
                providerThreadId,
                providerTurnId: turnId,
                runOrdinal: 1,
                status: "completed",
                failure: null,
                threadDisposition: "reusable",
                retainedRuntimeRequestIds: retainedIds,
              }
            : {
                type: "provider_turn.updated",
                driver: CODEX,
                retainedRuntimeRequestIds: retainedIds,
                providerTurn: {
                  id: turnId,
                  providerThreadId,
                  nodeId: NodeId.make(`${threadId}:root`),
                  runAttemptId: null,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: terminal,
                  startedAt: now,
                  completedAt: now,
                },
              };
        const stored = yield* fx.ingest(ingestor, event);
        const proj = yield* projections.getThreadProjection(threadId);
        for (const t of triples) {
          assert.equal(
            proj.runtimeRequests.find((r) => r.id === t.request.id)!.status,
            t.closed ? "cancelled" : t.request.status,
          );
          assert.equal(
            proj.nodes.find((n) => n.id === t.node.id)!.status,
            t.closed ? "cancelled" : t.node.status,
          );
          assert.equal(
            proj.turnItems.find((i) => i.id === t.item.id)!.status,
            t.closed ? "cancelled" : t.item.status,
          );
        }
        assert.equal(stored.filter((e) => e.event.type === "runtime-request.updated").length, 2);
        assert.deepEqual(
          (yield* projections.getPendingNativeRequests(threadId, turnId, [])).runtimeRequests.map(
            (r) => r.id,
          ),
          retainedIds,
        );
        const replayed = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
        assert.equal(
          replayed.filter(
            (e) =>
              e.event.type === "runtime-request.updated" && e.event.payload.status === "cancelled",
          ).length,
          2,
        );
        assert.isFalse(
          (yield* fx.ingest(ingestor, event)).some(
            (e) => e.event.type === "runtime-request.updated",
          ),
        );
      }),
  );

  it.effect(
    "preserves an answer committed after terminal normalization reads a pending question",
    () =>
      Effect.gen(function* () {
        const fx = yield* seedFixture();
        const { now, threadId, providerSessionId, providerThreadId } = fx;
        const sink = yield* EventSink.EventSinkV2;
        const eventStore = yield* EventStore.EventStoreV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const turnId = ProviderTurnId.make(`${threadId}:race`);
        const triple = makeRequestTriple({
          id: `${threadId}:q`,
          threadId,
          providerThreadId,
          providerTurnId: turnId,
          providerSessionId,
          kind: "user_input",
          ordinal: 1,
          now,
        });
        yield* writeTriple(threadId, now, triple);
        const normalized = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gatedSink = EventSink.EventSinkV2.of({
          ...sink,
          write: (input) =>
            Deferred.succeed(normalized, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(sink.write(input)),
            ),
        });
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
          Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
          Effect.provideService(EventSink.EventSinkV2, gatedSink),
        );
        const terminal = yield* fx
          .ingest(ingestor, {
            type: "provider_turn.updated",
            driver: CODEX,
            providerTurn: {
              id: turnId,
              providerThreadId,
              nodeId: triple.node.id,
              runAttemptId: null,
              nativeTurnRef: null,
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(normalized);
        const answers = { decision: "Use the existing workspace" };
        yield* writeTriple(threadId, now, triple, { status: "resolved", answers, resolvedAt: now });
        yield* Deferred.succeed(release, undefined);
        assert.deepEqual(
          (yield* Fiber.join(terminal)).map((e) => e.event.type),
          ["provider-turn.updated"],
        );
        const answered = (yield* projections.getThreadProjection(threadId)).runtimeRequests.find(
          (r) => r.id === triple.request.id,
        )!;
        assert.equal(answered.status, "resolved");
        assert.deepEqual(answered.answers, answers);
        const history = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
        assert.isFalse(
          history.some(
            (e) =>
              e.event.type === "runtime-request.updated" && e.event.payload.status === "cancelled",
          ),
        );
      }),
  );

  it.effect("drops a late runtime_request cancellation when an approval was resolved", () =>
    Effect.gen(function* () {
      const fx = yield* seedFixture();
      const { now, threadId, providerSessionId, providerThreadId } = fx;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const triple = makeRequestTriple({
        id: `${threadId}:a`,
        threadId,
        providerThreadId,
        providerTurnId: ProviderTurnId.make(`${threadId}:t`),
        providerSessionId,
        kind: "command",
        ordinal: 1,
        now,
      });
      yield* writeTriple(threadId, now, triple);
      yield* writeTriple(threadId, now, triple, {
        status: "resolved",
        decision: "accept",
        resolvedAt: now,
      });
      assert.deepEqual(
        yield* fx.ingest(ingestor, {
          type: "runtime_request.updated",
          driver: CODEX,
          runtimeRequest: { ...triple.request, status: "cancelled", resolvedAt: now },
        }),
        [],
      );
      const current = (yield* projections.getThreadProjection(threadId)).runtimeRequests.find(
        (r) => r.id === triple.request.id,
      )!;
      assert.equal(current.status, "resolved");
      assert.equal(current.decision, "accept");
    }),
  );

  it.effect("stores tool image bytes only where a tool-output-image asset serves them", () =>
    Effect.gen(function* () {
      const fx = yield* seedFixture();
      const eventStore = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const readB64 = Buffer.alloc(30_000, 7).toString("base64");
      const shotB64 = Buffer.alloc(20_000, 9).toString("base64");
      const read: OrchestrationV2TurnItem = {
        ...itemBase(`read:${fx.threadId}`, fx.threadId, fx.now, 1),
        status: "completed",
        type: "dynamic_tool",
        toolName: "Read",
        input: {},
        output: {
          type: "image",
          file: { base64: readB64, type: "image/png", originalSize: 30_000 },
        },
      };
      const shot: OrchestrationV2TurnItem = {
        ...itemBase(`shot:${fx.threadId}`, fx.threadId, fx.now, 2),
        status: "completed",
        type: "dynamic_tool",
        toolName: "mcp__che-code__device_screenshot",
        input: {},
        output: {
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/png", data: shotB64 },
            },
          ],
        },
      };
      for (const turnItem of [read, shot]) {
        yield* fx.ingest(ingestor, { type: "turn_item.updated", driver: CODEX, turnItem });
      }
      const json = JSON.stringify(
        (yield* eventStore
          .read({ threadId: fx.threadId, eventType: "turn-item.updated" })
          .pipe(Stream.runCollect)).map((e) => e.event),
      );
      assert.isFalse(json.includes(readB64));
      assert.isTrue(json.includes(shotB64));
      const pRead = yield* projections.getTurnItem({ threadId: fx.threadId, itemId: read.id });
      const pShot = yield* projections.getTurnItem({ threadId: fx.threadId, itemId: shot.id });
      assert.deepEqual(pRead?.type === "dynamic_tool" ? pRead.output : null, {
        type: "image",
        file: { type: "image/png", originalSize: 30_000, sizeBytes: 30_000 },
      });
      assert.deepEqual(toolOutputImages(pShot?.type === "dynamic_tool" ? pShot.output : null), [
        { mimeType: "image/png", data: shotB64 },
      ]);
    }),
  );

  it.effect.each([false, true])("orders a pending steer when read (%s)", (atPromptStart) =>
    Effect.gen(function* () {
      const fx = yield* seedFixture();
      const ids = yield* IdAllocator.IdAllocatorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const runId = RunId.make(`run:${fx.threadId}:steer`);
      const messageId = MessageId.make(`msg:${fx.threadId}:steer`);
      const steer: OrchestrationV2TurnItem = {
        ...itemBase(ids.derive.userTurnItem({ messageId }), fx.threadId, fx.now, 1),
        createdBy: "user",
        creationSource: "web",
        runId,
        status: "completed",
        type: "user_message",
        messageId,
        inputIntent: "steer",
        text: "steer",
        attachments: [],
      };
      const get = projections.getTurnItem({ threadId: fx.threadId, itemId: steer.id });
      const setStatus = (status: "pending" | "completed") =>
        fx.ingest(ingestor, {
          type: "steer.updated",
          driver: CODEX,
          threadId: fx.threadId,
          runId,
          messageId,
          status,
          ...(atPromptStart && status === "completed" ? { atPromptStart: true } : {}),
        });
      yield* fx.ingest(ingestor, { type: "turn_item.updated", driver: CODEX, turnItem: steer });
      yield* setStatus("pending");
      assert.deepInclude(yield* get, { status: "pending", completedAt: null });
      const firstPos = (yield* get)!.ordinal;
      const answer: OrchestrationV2TurnItem = {
        ...itemBase(`ans:${fx.threadId}`, fx.threadId, fx.now, 0),
        runId,
        status: "completed",
        type: "assistant_message",
        messageId: MessageId.make(`amsg:${fx.threadId}`),
        text: "Answer.",
        streaming: false,
        phase: "final_answer",
      };
      yield* fx.ingest(ingestor, { type: "turn_item.updated", driver: CODEX, turnItem: answer });
      const ansPos = (yield* projections.getTurnItem({ threadId: fx.threadId, itemId: answer.id }))!
        .ordinal;
      yield* setStatus("completed");
      const read = yield* get;
      assert.equal(read?.status, "completed");
      assert.equal(read?.ordinal, atPromptStart ? ansPos + 1 : firstPos);
      yield* setStatus("completed");
      assert.equal((yield* get)?.ordinal, read?.ordinal);
    }),
  );

  it.effect("stores a bounded copy of a large file-change diff in both SQLite tables", () =>
    Effect.gen(function* () {
      const fx = yield* seedFixture();
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const sql = yield* SqlClient.SqlClient;
      const largeDiff = `@@ -0,0 +1 @@\n${"+generated line\n".repeat(150_000)}`;
      const large: OrchestrationV2TurnItem = {
        ...itemBase(`large:${fx.threadId}`, fx.threadId, fx.now, 1),
        status: "completed",
        type: "file_change",
        fileName: "src/generated.ts",
        diffStr: largeDiff,
      };
      const small: OrchestrationV2TurnItem = {
        ...itemBase(`small:${fx.threadId}`, fx.threadId, fx.now, 2),
        status: "completed",
        type: "file_change",
        fileName: "src/small.ts",
        diffStr: "@@ -1 +1 @@\n-old\n+new\n",
      };
      for (const turnItem of [large, small]) {
        yield* fx.ingest(ingestor, { type: "turn_item.updated", driver: CODEX, turnItem });
      }
      const rows = yield* sql<{ readonly events: number; readonly projection: number }>`
        SELECT
          (SELECT SUM(LENGTH(payload_json)) FROM orchestration_events WHERE stream_id = ${fx.threadId} AND event_type = 'turn-item.updated') AS events,
          (SELECT SUM(LENGTH(payload_json)) FROM orchestration_v2_projection_turn_items WHERE thread_id = ${fx.threadId}) AS projection
      `;
      const pLarge = yield* projections.getTurnItem({ threadId: fx.threadId, itemId: large.id });
      assert.isBelow(rows[0]!.events, 100_000);
      assert.isBelow(rows[0]!.projection, 100_000);
      assert.isTrue(
        pLarge?.type === "file_change" &&
          (pLarge.diffStr?.length ?? 0) < 40_000 &&
          largeDiff.startsWith(pLarge.diffStr?.split("\n…")[0] ?? "-"),
      );
      assert.deepEqual(
        yield* projections.getTurnItem({ threadId: fx.threadId, itemId: small.id }),
        small,
      );
    }),
  );

  it.effect("rechecks a pending native child's branch after a concurrent rename scan", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "ingestor-worktree-" });
      const repo = `${dir}/repo`;
      const worktreePath = `${dir}/shared`;
      yield* fs.makeDirectory(repo);
      const cmd = (cwd: string, args: string[]) =>
        git.execute({ operation: "ingestor-test", cwd, args });
      yield* cmd(repo, ["init", "-b", "main"]);
      yield* cmd(repo, [
        "-c",
        "user.name=T",
        "-c",
        "user.email=t@t",
        "commit",
        "--allow-empty",
        "-m",
        "i",
      ]);
      yield* cmd(repo, ["worktree", "add", "-b", "che/abcd1234", worktreePath]);
      const fx = yield* seedFixture({ branch: "che/abcd1234", worktreePath });
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const childId = ids.derive.threadFromProviderThread({
        driver: CODEX,
        nativeThreadId: `${fx.threadId}:child`,
      });
      const beforeCommit = yield* Deferred.make<
        void,
        ProviderEventIngestor.ProviderEventIngestorV2Error
      >();
      const allowCommit = yield* Deferred.make<void>();
      const gatedSink = EventSink.EventSinkV2.of({
        ...sink,
        write: (input) =>
          input.events.some((e) => e.type === "thread.created" && e.threadId === childId)
            ? Deferred.succeed(beforeCommit, undefined).pipe(
                Effect.andThen(Deferred.await(allowCommit)),
                Effect.andThen(sink.write(input)),
              )
            : sink.write(input),
      });
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2.pipe(
        Effect.provide(Layer.fresh(ProviderEventIngestor.layer)),
        Effect.provideService(EventSink.EventSinkV2, gatedSink),
      );
      const creationEvent: ProviderEventIngestor.ProviderEventIngestInput["event"] = {
        type: "app_thread.created",
        driver: CODEX,
        appThread: {
          ...fx.thread,
          id: childId,
          lineage: {
            parentThreadId: fx.threadId,
            rootThreadId: fx.threadId,
            relationshipToParent: "subagent",
          },
        },
      };
      const creation = yield* fx.ingest(ingestor, creationEvent).pipe(
        Effect.tapCause((c) => Deferred.failCause(beforeCommit, c)),
        Effect.forkScoped,
      );
      yield* Deferred.await(beforeCommit);
      yield* cmd(worktreePath, ["branch", "-m", "generated-branch"]);
      yield* sink.write({
        events: [
          {
            ...fx.threadEvent,
            id: yield* ids.allocate.event({ threadId: fx.threadId }),
            type: "thread.metadata-updated",
            payload: { ...fx.thread, branch: "generated-branch" },
          },
        ],
      });
      yield* Deferred.succeed(allowCommit, undefined);
      assert.equal((yield* Fiber.join(creation))[0]?.event.type, "thread.created");
      const child = yield* projections.getThread(childId);
      assert.equal(child.branch, "generated-branch");
      assert.equal(child.worktreePath, worktreePath);
      assert.deepEqual(yield* fx.ingest(ingestor, creationEvent), []);
    }),
  );

  it.effect("updates provider child metadata without recreating its saved thread", () =>
    Effect.gen(function* () {
      const fx = yield* seedFixture();
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const ids = yield* IdAllocator.IdAllocatorV2;
      const childId = ids.derive.threadFromProviderThread({
        driver: CODEX,
        nativeThreadId: `${fx.threadId}:member`,
      });
      const offered: OrchestrationV2AppThread = {
        ...fx.thread,
        id: childId,
        title: "Inspect checkout",
        activeProviderThreadId: null,
        lineage: {
          parentThreadId: fx.threadId,
          relationshipToParent: "subagent",
          rootThreadId: fx.threadId,
        },
      };
      const ingestChild = (appThread: OrchestrationV2AppThread) =>
        fx.ingest(ingestor, { type: "app_thread.created", driver: CODEX, appThread });
      const created = yield* Effect.all([ingestChild(offered), ingestChild(offered)], {
        concurrency: "unbounded",
      });
      assert.deepEqual(
        created.flat().map((e) => e.event.type),
        ["thread.created"],
      );
      const saved: OrchestrationV2AppThread = {
        ...offered,
        archivedAt: fx.now,
        deletedAt: fx.now,
        activeProviderThreadId: fx.thread.activeProviderThreadId,
        branch: "user/checkout",
      };
      yield* sink.write({
        events: [
          {
            ...fx.threadEvent,
            id: yield* ids.allocate.event({ threadId: childId }),
            threadId: childId,
            type: "thread.deleted",
            payload: saved,
          },
        ],
      });
      const nextSel = { ...modelSelection, model: "gpt-6.1-sol" };
      assert.deepEqual(
        (yield* ingestChild({ ...offered, title: "Review checkout", modelSelection: nextSel })).map(
          (e) => e.event.type,
        ),
        ["thread.metadata-updated"],
      );
      const child = yield* projections.getThread(childId);
      assert.deepEqual(child, {
        ...saved,
        title: "Review checkout",
        modelSelection: nextSel,
        updatedAt: child.updatedAt,
      });
      assert.deepEqual(
        yield* ingestChild({ ...offered, title: "Review checkout", modelSelection: nextSel }),
        [],
      );
    }),
  );

  it.effect("applies an agent's mode change without undoing newer thread settings", () =>
    Effect.gen(function* () {
      const saved = {
        ...modelSelection,
        model: "gpt-6.1-sol",
        options: [
          { id: "effort", value: "high" },
          { id: "mode", value: "plan" },
        ],
      };
      const fx = yield* seedFixture({ modelSelection: saved });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const mode = (instanceId: ProviderInstanceId, from: string) =>
        fx.ingest(ingestor, {
          type: "thread_model_selection.updated",
          driver: CODEX,
          threadId: fx.threadId,
          instanceId,
          changes: [{ id: "mode", from, to: "default" }],
        });
      assert.deepEqual(
        (yield* mode(modelSelection.instanceId, "plan")).map((e) => e.event.type),
        ["thread.model-selection-updated"],
      );
      assert.deepEqual((yield* projections.getThread(fx.threadId)).modelSelection, {
        ...saved,
        options: [
          { id: "effort", value: "high" },
          { id: "mode", value: "default" },
        ],
      });
      assert.deepEqual(yield* mode(modelSelection.instanceId, "plan"), []);
      assert.deepEqual(yield* mode(ProviderInstanceId.make("other-instance"), "default"), []);
    }),
  );
});

const runId = RunId.make("run:locked");
const activeAttemptId = RunAttemptId.make("attempt:locked");
it.effect.each([
  { route: "write", guard: {} },
  {
    route: "writeIfRunCurrent",
    guard: { writeIfRunCurrent: { runId, activeAttemptId, expectedStatus: "running" as const } },
  },
  {
    route: "writeIfProviderThreadOwner",
    guard: {
      writeIfProviderThreadOwner: {
        providerThreadId: ProviderThreadId.make("provider-thread:locked"),
        runId,
        activeAttemptId,
        expectedLastRunOrdinal: 1,
      },
    },
  },
] as const)("a provider event $route outlasts a brief database lock", ({ route, guard }) =>
  Effect.gen(function* () {
    const fx = yield* seedFixture();
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const turnId = ProviderTurnId.make(`provider-turn:${fx.threadId}:locked`);
    const exit = yield* fx
      .ingest(
        ingestor,
        {
          type: "provider_turn.updated",
          driver: CODEX,
          providerTurn: {
            id: turnId,
            providerThreadId: ProviderThreadId.make("provider-thread:locked"),
            nodeId: NodeId.make("node:locked-turn"),
            runAttemptId: null,
            nativeTurnRef: null,
            ordinal: 1,
            status: "completed",
            startedAt: fx.now,
            completedAt: fx.now,
          },
        },
        guard,
      )
      .pipe(Effect.exit);
    assert.isTrue(Exit.isSuccess(exit));
    assert.deepEqual(
      (yield* projections.getThreadProjection(fx.threadId)).providerTurns.map((t) => t.id),
      route === "write" ? [turnId] : [],
    );
  }).pipe(Effect.provide(layerFailingWrites([lockTimeout, lockTimeout]))),
);
