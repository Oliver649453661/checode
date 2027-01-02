import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { historicalMessage, limitCommandOutput } from "@cheche/provider-core/server/handoffBudget";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeDynamicToolItem } from "./testkit/toolItemFixture.ts";

const database = SqlitePersistence.layerMemory;
const stores = Layer.mergeAll(
  database,
  EventStore.layer.pipe(Layer.provideMerge(database)),
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provideMerge(database)),
);
const layerTest = Layer.mergeAll(
  stores,
  OrchestrationEventStore.layer.pipe(Layer.provide(database)),
  EventSink.layer.pipe(Layer.provide(stores)),
  ProjectionMaintenance.layer.pipe(Layer.provide(stores)),
);

const providerInstanceId = ProviderInstanceId.make("codex");
const providerDriver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

const makeThread = (
  threadId: ThreadId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2AppThread> = {},
): OrchestrationV2AppThread => ({
  id: threadId,
  projectId: ProjectId.make(`project:${threadId}`),
  title: "Turn item compaction",
  providerInstanceId,
  modelSelection,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
  ...overrides,
});

const threadCreated = (
  thread: OrchestrationV2AppThread,
  eventId = "event:turn-item-compaction:thread",
): OrchestrationV2DomainEvent => ({
  id: EventId.make(eventId),
  type: "thread.created",
  threadId: thread.id,
  providerInstanceId,
  occurredAt: thread.createdAt,
  payload: thread,
});

const makeItemBase = (threadId: ThreadId, id: string, now: DateTime.Utc, ordinal: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

const makeCommandItem = (
  threadId: ThreadId,
  id: string,
  now: DateTime.Utc,
  ordinal: number,
  output: string,
  input = "make",
): OrchestrationV2TurnItem => ({
  ...makeItemBase(threadId, id, now, ordinal),
  type: "command_execution",
  input,
  output,
});

const makeCompactionItem = (
  threadId: ThreadId,
  id: string,
  now: DateTime.Utc,
  ordinal: number,
  providerThreadId: ProviderThreadId | null = null,
): OrchestrationV2TurnItem => ({
  ...makeItemBase(threadId, id, now, ordinal),
  providerThreadId,
  type: "compaction",
  driver: providerDriver,
});

const itemEvent = (
  threadId: ThreadId,
  now: DateTime.Utc,
  key: "command" | "reasoning",
  revision: number,
  eventId = `event:turn-item-compaction:${key}:${revision}`,
): OrchestrationV2DomainEvent => {
  const growing = `${key}:${revision}:${"x".repeat((revision + 1) * 192)}`;
  const base = {
    ...makeItemBase(threadId, `turn-item:compaction:${key}`, now, key === "command" ? 10 : 20),
    status: "running" as const,
    title: key,
    completedAt: null,
  };
  return {
    id: EventId.make(eventId),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload:
      key === "command"
        ? { ...base, type: "command_execution", input: `run ${key}`, output: growing }
        : { ...base, type: "reasoning", text: growing, streaming: true },
  };
};

const subagentEvents = (
  threadId: ThreadId,
  now: DateTime.Utc,
  suffix: string,
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const id = NodeId.make("subagent:turn-item-compaction");
  const prompt = "Review prompt A. ".repeat(40);
  const shared = {
    threadId,
    runId: null,
    origin: "provider_native" as const,
    driver: providerDriver,
    providerInstanceId,
    childThreadId: null,
    prompt,
    progress: "Review progress 0",
    title: "Review",
    status: "running" as const,
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  };
  return [
    {
      id: EventId.make(`event:turn-item-compaction:subagent:${suffix}`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...shared,
        id,
        parentNodeId: NodeId.make("node:turn-item-compaction-parent"),
        createdBy: "agent",
        providerThreadId: null,
        nativeTaskRef: {
          driver: providerDriver,
          nativeId: "compaction-review",
          strength: "strong",
        },
        model: null,
      },
    },
    {
      id: EventId.make(`event:turn-item-compaction:subagent-item:${suffix}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...shared,
        id: TurnItemId.make("turn-item:compaction:subagent"),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 50,
        type: "subagent",
        subagentId: id,
      },
    },
  ];
};

const makeRun = (
  threadId: ThreadId,
  runId: RunId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${runId}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  queuePosition: null,
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeNode = (
  threadId: ThreadId,
  nodeId: NodeId,
  now: DateTime.Utc,
  overrides: Partial<OrchestrationV2ThreadProjection["nodes"][number]> = {},
): OrchestrationV2ThreadProjection["nodes"][number] => {
  const status = overrides.status ?? "running";
  return {
    id: nodeId,
    threadId,
    runId: null,
    parentNodeId: null,
    rootNodeId: nodeId,
    kind: "assistant_message",
    status,
    countsForRun: false,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: now,
    completedAt: status === "running" ? null : now,
    ...overrides,
  };
};

const nodeEvent = (
  eventId: string,
  node: OrchestrationV2ThreadProjection["nodes"][number],
): OrchestrationV2DomainEvent => ({
  id: EventId.make(eventId),
  type: "node.updated",
  threadId: node.threadId,
  ...(node.runId === null ? {} : { runId: node.runId }),
  nodeId: node.id,
  occurredAt: node.startedAt ?? DateTime.makeUnsafe(0),
  payload: node,
});

const turnItemEvent = (
  eventId: string,
  item: OrchestrationV2TurnItem,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(eventId),
  type: "turn-item.updated",
  threadId: item.threadId,
  ...(item.runId === null ? {} : { runId: item.runId }),
  ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
  occurredAt: item.updatedAt,
  payload: item,
});

const ingest = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) => sink.write({ events }));

const pruneSteps = Effect.flatMap(ProjectionMaintenance.ProjectionMaintenanceV2, (m) =>
  m.pruneSteps(),
);

const itemIds = (threadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (p) => p.getThreadProjection(threadId)).pipe(
    Effect.map((projection) => projection.turnItems.map((item) => String(item.id))),
  );

const remainingEventIds = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `,
  ).pipe(Effect.map((rows) => rows.map((row) => row.event_id)));

const writeThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  ingest([
    threadCreated(thread, `event:purge:${thread.id}`),
    {
      id: EventId.make(`event:purge:${thread.id}:message`),
      type: "message.updated",
      threadId: thread.id,
      occurredAt: now,
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: MessageId.make(`message:${thread.id}`),
        threadId: thread.id,
        runId: null,
        nodeId: null,
        role: "user",
        text: `secret in ${thread.id}`,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      },
    },
    itemEvent(thread.id, now, "command", 0, `event:purge:${thread.id}:item`),
  ]);

const deleteThread = (thread: OrchestrationV2AppThread, now: DateTime.Utc) =>
  ingest([
    {
      id: EventId.make(`event:purge:${thread.id}:deleted`),
      type: "thread.deleted",
      threadId: thread.id,
      providerInstanceId,
      occurredAt: now,
      payload: { ...thread, deletedAt: now, updatedAt: now },
    },
  ]);

const contentRowCount = (threadId: ThreadId) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.forEach(ProjectionMaintenance.DELETED_THREAD_CONTENT_TABLES, (table) =>
      sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM ${sql(table)} WHERE thread_id = ${threadId}
      `.pipe(Effect.map((rows) => rows[0]?.count ?? 0)),
    ),
  ).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

const searchMatches = (text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_message_search
      WHERE orchestration_v2_message_search MATCH ${`"${text}"`}
    `,
  ).pipe(Effect.map((rows) => rows[0]?.count ?? 0));

it.effect("prunes events covered by projections after 24h while keeping borrowed anchors", () =>
  Effect.gen(function* () {
    const eventStore = yield* EventStore.EventStoreV2;
    const events = yield* OrchestrationEventStore.OrchestrationEventStore;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:prune");
    yield* ingest([
      threadCreated(makeThread(threadId, now)),
      ...[0, 1, 2].map((rev) => itemEvent(threadId, now, "command", rev)),
      ...subagentEvents(threadId, now, "0"),
    ]);
    yield* sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        'event:prune:run-running', 'thread', ${threadId},
        (SELECT MAX(stream_version) + 1 FROM orchestration_events WHERE stream_id = ${threadId}),
        'run.updated', '2026-11-01T00:00:00.000Z', 'server', '{"status":"running"}', '{}', 2
      )
    `;
    yield* ingest([itemEvent(threadId, now, "reasoning", 0)]);

    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    const markedThrough = yield* eventStore.latestSequence();
    yield* ingest([
      ...subagentEvents(threadId, now, "repeat"),
      itemEvent(threadId, now, "command", 3),
    ]);
    const highWater = yield* eventStore.latestSequence();
    const projection = yield* projections.getThreadProjection(threadId);

    yield* TestClock.adjust("23 hours");
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    yield* TestClock.adjust("1 hour");
    assert.equal((yield* maintenance.pruneEventStore()).deletedEventCount, 4);
    assert.deepEqual(yield* remainingEventIds(threadId), [
      "event:turn-item-compaction:thread",
      "event:turn-item-compaction:subagent:0",
      "event:turn-item-compaction:subagent-item:0",
      "event:prune:run-running",
      "event:turn-item-compaction:subagent:repeat",
      "event:turn-item-compaction:subagent-item:repeat",
      "event:turn-item-compaction:command:3",
    ]);
    assert.equal(yield* events.prunedThroughSequence, markedThrough);
    assert.equal(yield* eventStore.latestSequence(), highWater);
    assert.deepEqual(yield* projections.getThreadProjection(threadId), projection);
    const repeated = yield* eventStore
      .read({ threadId, eventType: "subagent.updated", afterSequence: markedThrough })
      .pipe(Stream.runCollect);
    assert.deepEqual(
      Array.from(repeated, (s) =>
        s.event.type === "subagent.updated" ? s.event.payload.prompt : null,
      ),
      ["Review prompt A. ".repeat(40)],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the anchor a retained stream head borrows from", () =>
  Effect.gen(function* () {
    const eventStore = yield* EventStore.EventStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:prune-head");
    yield* ingest([
      threadCreated(makeThread(threadId, now)),
      ...subagentEvents(threadId, now, "0"),
      ...subagentEvents(threadId, now, "repeat"),
    ]);
    yield* maintenance.pruneEventStore();
    yield* TestClock.adjust("1 day");
    assert.isAbove((yield* maintenance.pruneEventStore()).deletedEventCount, 0);
    assert.include(
      yield* remainingEventIds(threadId),
      "event:turn-item-compaction:subagent-item:0",
    );
    const head = Array.from(yield* eventStore.read({ threadId }).pipe(Stream.runCollect)).at(
      -1,
    )?.event;
    assert.deepEqual(
      head?.type === "turn-item.updated" && head.payload.type === "subagent"
        ? head.payload.prompt
        : null,
      "Review prompt A. ".repeat(40),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "prunes steps of idle threads while keeping readable, side-chat, working, and forked steps",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const start = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) => {
        const threadId = ThreadId.make(`thread:${id}`);
        const step = (name: string, ordinal: number, more: object = {}) =>
          turnItemEvent(
            `event:${id}:${name}`,
            makeDynamicToolItem(threadId, TurnItemId.make(`${id}/${name}`), now, {
              ordinal,
              ...more,
            }),
          );
        return ingest([
          threadCreated(makeThread(threadId, now, overrides), `event:${id}`),
          step("read", 1),
          step("unnamed", 2, { toolName: null }),
          step("failed", 3, { status: "failed" }),
          step("page", 4, { output: { htmlRender: { attachmentId: "page" } } }),
          step("recording", 5, { toolName: "mcp__che-code__preview_recording_stop" }),
          turnItemEvent(`event:${id}:answer`, {
            ...makeDynamicToolItem(threadId, TurnItemId.make(`${id}/answer`), now, { ordinal: 6 }),
            type: "assistant_message",
            messageId: MessageId.make(`message:${id}`),
            text: "Done",
            attachments: [],
            streaming: false,
          } as OrchestrationV2TurnItem),
        ]);
      };
      const lineage = (sideChat: boolean): OrchestrationV2AppThread["lineage"] => ({
        parentThreadId: ThreadId.make("thread:main"),
        rootThreadId: ThreadId.make("thread:main"),
        relationshipToParent: sideChat ? "fork" : "subagent",
        ...(sideChat ? { sideChat: true } : {}),
      });
      yield* start("main");
      yield* start("child", { lineage: lineage(false) });
      yield* start("side", { lineage: lineage(true) });
      yield* start("working", { lineage: lineage(false) });
      yield* start("forked");
      const forkOf = (source: string, id: string, deletedAt: DateTime.Utc | null) =>
        threadCreated(
          makeThread(ThreadId.make(`thread:${id}`), now, {
            deletedAt,
            forkedFrom: {
              type: "run",
              threadId: ThreadId.make(`thread:${source}`),
              runId: RunId.make(`run:${source}`),
            },
          }),
          `event:${id}`,
        );
      yield* ingest([forkOf("forked", "fork", now), forkOf("fork", "fork-of-fork", null)]);
      yield* start("native", { lineage: lineage(false) });
      yield* ingest([
        nodeEvent(
          "event:native:root",
          makeNode(ThreadId.make("thread:native"), NodeId.make("node:native"), now, {
            kind: "root_turn",
            status: "running",
          }),
        ),
        {
          id: EventId.make("event:working:run"),
          type: "run.created",
          threadId: ThreadId.make("thread:working"),
          runId: RunId.make("run:working"),
          providerInstanceId,
          occurredAt: now,
          payload: makeRun(ThreadId.make("thread:working"), RunId.make("run:working"), now, {
            status: "running",
            completedAt: null,
          }),
        },
      ]);
      const all = ["read", "unnamed", "failed", "page", "recording", "answer"];
      const kept = all.slice(2);
      const remaining = Effect.forEach(
        ["child", "main", "side", "working", "forked", "native"],
        (id) =>
          Effect.map(itemIds(ThreadId.make(`thread:${id}`)), (ids) =>
            ids.map((itemId) => itemId.slice(id.length + 1)),
          ),
      );
      yield* TestClock.adjust("47 hours");
      yield* pruneSteps;
      assert.deepEqual(yield* remaining, [all, all, all, all, all, all]);
      yield* TestClock.adjust("1 hour");
      assert.equal((yield* pruneSteps).deletedStepCount, 2);
      assert.deepEqual(yield* remaining, [kept, all, all, all, all, all]);
      yield* TestClock.adjust("28 days");
      yield* pruneSteps;
      assert.deepEqual(yield* remaining, [kept, kept, all, all, all, all]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "expires compacted output once after 48h without affecting side chats or other provider threads",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const log = `${"line\n".repeat(4_000)}exited with exit code 2`;
      const threadId = ThreadId.make("thread:compacted");
      const items: ReadonlyArray<OrchestrationV2TurnItem> = [
        makeCommandItem(threadId, "command", now, 1, log),
        makeDynamicToolItem(threadId, TurnItemId.make("tool"), now, {
          ordinal: 2,
          input: { path: "a.ts", content: "x".repeat(20_000) },
          output: { threadId: "thread:linked", text: log },
        }),
        makeDynamicToolItem(threadId, TurnItemId.make("recording"), now, {
          ordinal: 3,
          toolName: "mcp__che-code__preview_recording_stop",
          output: { id: "recording", note: log },
        }),
        makeDynamicToolItem(threadId, TurnItemId.make("other-conversation"), now, {
          ordinal: 4,
          providerThreadId: ProviderThreadId.make("provider-thread:other"),
          output: log,
        }),
        makeCommandItem(threadId, "finished-after", DateTime.add(now, { minutes: 1 }), 5, log),
        makeCompactionItem(threadId, "compaction", now, 6),
        makeCommandItem(threadId, "later", now, 7, log),
      ];
      const side = ThreadId.make("thread:compacted-side");
      yield* ingest([
        threadCreated(makeThread(threadId, now), "event:compacted"),
        ...items.map((item) => turnItemEvent(`event:${item.id}`, item)),
        threadCreated(
          makeThread(side, now, {
            lineage: {
              parentThreadId: threadId,
              rootThreadId: threadId,
              relationshipToParent: "fork",
              sideChat: true,
            },
          }),
          "event:compacted-side",
        ),
        ...items.map((item) =>
          turnItemEvent(`event:side:${item.id}`, {
            ...item,
            id: TurnItemId.make(`side:${item.id}`),
            threadId: side,
          }),
        ),
      ]);
      const before = (yield* projections.getThreadProjection(threadId)).turnItems;
      const sideBefore = (yield* projections.getThreadProjection(side)).turnItems;
      const handoff = (item: OrchestrationV2TurnItem) =>
        historicalMessage(limitCommandOutput(item));

      yield* TestClock.adjust("47 hours");
      assert.equal((yield* pruneSteps).expiredOutputCount, 0);
      yield* TestClock.adjust("1 hour");
      assert.equal((yield* pruneSteps).expiredOutputCount, 2);
      const [command, tool, ...rest] = (yield* projections.getThreadProjection(threadId)).turnItems;
      assert.deepEqual(rest, before.slice(2));
      assert.deepEqual((yield* projections.getThreadProjection(side)).turnItems, sideBefore);
      assert.deepEqual(handoff(command!), handoff(before[0]!));
      assert.deepInclude(command, { outputIndicatesFailure: true });
      assert.deepInclude(tool, { output: { threadId: "thread:linked" }, outputExpired: true });
      assert.isBelow(JSON.stringify(tool).length, 6_000);
      assert.equal((yield* pruneSteps).expiredOutputCount, 0);

      // Compacting provider thread B must not skip provider thread A's earlier output.
      const multi = ThreadId.make("thread:multi-provider-compaction");
      const ptA = ProviderThreadId.make("provider-thread:a");
      const ptB = ProviderThreadId.make("provider-thread:b");
      const t0 = yield* DateTime.now;
      yield* ingest([
        threadCreated(makeThread(multi, t0), "event:mp:thread"),
        turnItemEvent(
          "event:mp:a-tool",
          makeDynamicToolItem(multi, TurnItemId.make("a-tool"), t0, {
            ordinal: 1,
            providerThreadId: ptA,
            output: log,
          }),
        ),
        turnItemEvent(
          "event:mp:b-tool",
          makeDynamicToolItem(multi, TurnItemId.make("b-tool"), t0, {
            ordinal: 2,
            providerThreadId: ptB,
            output: log,
          }),
        ),
        turnItemEvent("event:mp:b-compact", makeCompactionItem(multi, "b-compact", t0, 3, ptB)),
        turnItemEvent(
          "event:mp:a-compact",
          makeCompactionItem(multi, "a-compact", DateTime.add(t0, { days: 1 }), 4, ptA),
        ),
      ]);
      const readMulti = (id: string) =>
        projections
          .getThreadProjection(multi)
          .pipe(Effect.map((p) => p.turnItems.find((e) => e.id === id)));
      yield* TestClock.adjust("48 hours");
      assert.equal((yield* pruneSteps).expiredOutputCount, 1);
      assert.deepInclude(yield* readMulti("b-tool"), { outputExpired: true });
      const aAfterB = yield* readMulti("a-tool");
      assert.isUndefined(aAfterB?.type === "dynamic_tool" ? aAfterB.outputExpired : undefined);
      yield* TestClock.adjust("24 hours");
      assert.equal((yield* pruneSteps).expiredOutputCount, 1);
      assert.deepInclude(yield* readMulti("a-tool"), { outputExpired: true });
    }).pipe(Effect.provide(layerTest)),
);

it.effect("expireCompactedOutput revisits late-finishing commands and skips no-op rewrites", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = ThreadId.make("thread:late-finish-watermark");
    const log = `${"line\n".repeat(4_000)}done`;
    yield* ingest([
      threadCreated(makeThread(threadId, now), "event:lfw:thread"),
      turnItemEvent(
        "event:lfw:early",
        makeCommandItem(threadId, "early", now, 1, log, "x".repeat(4_096)),
      ),
      turnItemEvent(
        "event:lfw:late",
        makeCommandItem(threadId, "late", DateTime.add(now, { minutes: 5 }), 2, log, "echo late"),
      ),
      turnItemEvent("event:lfw:compact-1", makeCompactionItem(threadId, "compact-1", now, 3)),
      turnItemEvent(
        "event:lfw:compact-2",
        makeCompactionItem(threadId, "compact-2", DateTime.add(now, { hours: 1 }), 4),
      ),
    ]);
    const readLate = projections
      .getThreadProjection(threadId)
      .pipe(Effect.map((p) => p.turnItems.find((e) => e.id === "late")));

    yield* TestClock.adjust("48 hours");
    assert.equal((yield* pruneSteps).expiredOutputCount, 1);
    yield* sql`DELETE FROM orchestration_v2_projection_metadata WHERE projection_name LIKE ${`expired-output:${threadId}%`}`;
    assert.equal((yield* pruneSteps).expiredOutputCount, 0);
    const lateBefore = yield* readLate;
    assert.equal(lateBefore?.type === "command_execution" ? lateBefore.output : undefined, log);

    yield* TestClock.adjust("1 hour");
    assert.equal((yield* pruneSteps).expiredOutputCount, 1);
    const lateAfter = yield* readLate;
    assert.notEqual(lateAfter?.type === "command_execution" ? lateAfter.output : undefined, log);
    assert.equal((yield* pruneSteps).expiredOutputCount, 0);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("step retention ignores malformed payload JSON instead of aborting", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const goodId = ThreadId.make("thread:retention-good");
    const badId = ThreadId.make("thread:retention-bad-json");
    yield* ingest([
      threadCreated(makeThread(goodId, now), "event:good:thread"),
      turnItemEvent(
        "event:good:step",
        makeDynamicToolItem(goodId, TurnItemId.make("good-step"), now, { ordinal: 1 }),
      ),
      threadCreated(makeThread(badId, now), "event:bad:thread"),
      turnItemEvent(
        "event:bad:step",
        makeDynamicToolItem(badId, TurnItemId.make("bad-step"), now, { ordinal: 1 }),
      ),
    ]);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{' WHERE thread_id = ${badId}`;
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{' WHERE thread_id = ${badId}`;
    yield* TestClock.adjust("31 days");
    assert.isAtLeast((yield* pruneSteps).deletedStepCount, 1);
    assert.deepEqual(yield* itemIds(goodId), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "drops only unreferenced leaf step nodes and preserves projection parity and child status",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:nodes");
      const runId = RunId.make("run:nodes");
      const root = (attempt: number) => NodeId.make(`node:root:${attempt}`);
      const step = (name: string, attempt: number, ordinal: number) => {
        const nodeId = NodeId.make(`node:${name}`);
        return [
          nodeEvent(
            `event:node:${name}`,
            makeNode(threadId, nodeId, now, {
              runId,
              parentNodeId: root(attempt),
              rootNodeId: root(attempt),
              kind: "tool_call",
              status: "completed",
            }),
          ),
          turnItemEvent(
            `event:item:${name}`,
            makeDynamicToolItem(threadId, TurnItemId.make(name), now, { runId, nodeId, ordinal }),
          ),
        ];
      };
      yield* ingest([
        threadCreated(makeThread(threadId, now), "event:nodes"),
        {
          id: EventId.make("event:run"),
          type: "run.created",
          threadId,
          runId,
          providerInstanceId,
          occurredAt: now,
          payload: makeRun(threadId, runId, now),
        },
        ...[1, 2].map((attemptOrdinal): OrchestrationV2DomainEvent => ({
          id: EventId.make(`event:attempt:${attemptOrdinal}`),
          type: "run-attempt.created",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: RunAttemptId.make(`attempt:${attemptOrdinal}`),
            runId,
            attemptOrdinal,
            providerInstanceId,
            providerThreadId: ProviderThreadId.make("provider-thread:nodes"),
            providerTurnId: null,
            rootNodeId: root(attemptOrdinal),
            reason: attemptOrdinal === 1 ? "initial" : "steering_restart",
            status: attemptOrdinal === 1 ? "superseded" : "completed",
            startedAt: now,
            completedAt: now,
          },
        })),
        ...[1, 2].map((a) =>
          nodeEvent(
            `event:root:${a}`,
            makeNode(threadId, root(a), now, { runId, kind: "root_turn", status: "completed" }),
          ),
        ),
        ...step("superseded", 1, 1),
        ...step("current", 2, 2),
      ]);
      const readSorted = Effect.map(projections.getThreadProjection(threadId), (p) => ({
        ...p,
        nodes: p.nodes.toSorted((l, r) => l.id.localeCompare(r.id)),
      }));
      const before = yield* readSorted;
      assert.equal((yield* pruneSteps).deletedNodeCount, 1);
      assert.deepEqual(yield* readSorted, before);
      assert.equal((yield* pruneSteps).deletedNodeCount, 0);

      // Guards against deleting nested, countsForRun, scoped, or referenced nodes.
      const guardThread = ThreadId.make("thread:step-node-guards");
      const guardRun = RunId.make("run:step-node-guards");
      const guardRoot = NodeId.make("node:guards:root");
      const pair = (
        id: string,
        ordinal: number,
        overrides: Partial<OrchestrationV2ThreadProjection["nodes"][number]> = {},
      ) => {
        const nodeId = NodeId.make(`node:guards:${id}`);
        return [
          nodeEvent(
            `event:node:${nodeId}`,
            makeNode(guardThread, nodeId, now, {
              runId: guardRun,
              parentNodeId: guardRoot,
              rootNodeId: guardRoot,
              kind: "tool_call",
              status: "completed",
              ...overrides,
            }),
          ),
          turnItemEvent(
            `event:item:${nodeId}`,
            makeDynamicToolItem(guardThread, TurnItemId.make(`item:${nodeId}`), now, {
              runId: guardRun,
              nodeId,
              ordinal,
            }),
          ),
        ];
      };
      const subOwner = NodeId.make("node:guards:subagent-owner");
      const ptOwner = NodeId.make("node:guards:provider-thread-owner");
      const reqOwner = NodeId.make("node:guards:runtime-req-owner");
      yield* ingest([
        threadCreated(makeThread(guardThread, now), "event:guards:thread"),
        {
          id: EventId.make("event:guards:run"),
          type: "run.created",
          threadId: guardThread,
          runId: guardRun,
          providerInstanceId,
          occurredAt: now,
          payload: makeRun(guardThread, guardRun, now),
        },
        {
          id: EventId.make("event:guards:attempt"),
          type: "run-attempt.created",
          threadId: guardThread,
          runId: guardRun,
          occurredAt: now,
          payload: {
            id: RunAttemptId.make("attempt:guards:1"),
            runId: guardRun,
            attemptOrdinal: 1,
            providerInstanceId,
            providerThreadId: ProviderThreadId.make("provider-thread:guards"),
            providerTurnId: null,
            rootNodeId: guardRoot,
            reason: "initial",
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
        nodeEvent(
          "event:guards:root",
          makeNode(guardThread, guardRoot, now, {
            runId: guardRun,
            kind: "root_turn",
            status: "completed",
          }),
        ),
        ...pair("leaf", 1),
        ...pair("nested-parent", 2),
        ...pair("nested-child", 3, { parentNodeId: NodeId.make("node:guards:nested-parent") }),
        ...pair("counts-for-run", 4, { countsForRun: true }),
        ...pair("with-request", 5, { runtimeRequestId: RuntimeRequestId.make("req:guards:self") }),
        ...pair("with-scope", 6, {
          checkpointScopeId: CheckpointScopeId.make("scope:guards:self"),
        }),
        ...pair("subagent-owner", 7),
        ...pair("provider-thread-owner", 8),
        ...pair("runtime-req-owner", 9),
      ]);
      const iso = DateTime.formatIso(now);
      yield* sql`INSERT INTO orchestration_v2_projection_subagents (subagent_id, thread_id, parent_node_id, provider, origin, driver, provider_instance_id, status, updated_at, payload_json) VALUES ('sub:guards:1', ${guardThread}, ${subOwner}, 'codex', 'provider_native', 'codex', 'codex', 'completed', ${iso}, '{}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, owner_node_id, provider, status, updated_at, payload_json, driver, provider_instance_id) VALUES ('pt:guards:owner', ${guardThread}, ${ptOwner}, 'codex', 'idle', ${iso}, '{}', 'codex', 'codex')`;
      yield* sql`INSERT INTO orchestration_v2_projection_runtime_requests (runtime_request_id, thread_id, node_id, kind, status, created_at, payload_json) VALUES ('req:guards:incoming', ${guardThread}, ${reqOwner}, 'approval', 'resolved', ${iso}, '{}')`;
      assert.equal((yield* pruneSteps).deletedNodeCount, 1);
      const guardNodes = yield* sql<{
        readonly node_id: string;
      }>`SELECT node_id FROM orchestration_v2_projection_nodes WHERE thread_id = ${guardThread} ORDER BY node_id`;
      assert.deepEqual(
        guardNodes.map((r) => r.node_id),
        [
          "node:guards:counts-for-run",
          "node:guards:nested-child",
          "node:guards:nested-parent",
          ptOwner,
          guardRoot,
          reqOwner,
          subOwner,
          "node:guards:with-request",
          "node:guards:with-scope",
        ].toSorted(),
      );

      // Cancelled child without run/turn keeps root status after its step node is pruned.
      const childThread = ThreadId.make("thread:cancelled-child");
      const childRoot = NodeId.make("node:child-root");
      const childStep = NodeId.make("node:child-step");
      yield* ingest([
        threadCreated(makeThread(childThread, now), "event:child"),
        nodeEvent(
          "event:child:root",
          makeNode(childThread, childRoot, now, {
            rootNodeId: childRoot,
            kind: "root_turn",
            status: "cancelled",
          }),
        ),
        nodeEvent(
          "event:child:step",
          makeNode(childThread, childStep, now, {
            rootNodeId: childRoot,
            kind: "tool_call",
            status: "cancelled",
          }),
        ),
        turnItemEvent(
          "event:child-item",
          makeDynamicToolItem(childThread, TurnItemId.make("child-step"), now, {
            nodeId: childStep,
            status: "cancelled",
          }),
        ),
      ]);
      const rootStatus = Effect.map(
        projections.getThreadSnapshotWindow(childThread, { rowLimit: 75 }),
        ({ projection }) => projection.nodes.find((e) => e.id === childRoot)?.status,
      );
      assert.equal(yield* rootStatus, "cancelled");
      assert.equal((yield* pruneSteps).deletedNodeCount, 1);
      assert.equal(yield* rootStatus, "cancelled");
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "deleteIdleSteps keeps step nodes still referenced by surviving items or child rows",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:idle-node-guards");
      const shared = NodeId.make("node:idle:shared");
      const parent = NodeId.make("node:idle:parent");
      const child = NodeId.make("node:idle:child");
      const plain = NodeId.make("node:idle:plain");
      yield* ingest([
        threadCreated(makeThread(threadId, now), "event:idle-guards:thread"),
        nodeEvent(
          "event:idle:shared",
          makeNode(threadId, shared, now, { kind: "tool_call", status: "completed" }),
        ),
        nodeEvent(
          "event:idle:parent",
          makeNode(threadId, parent, now, { kind: "tool_call", status: "completed" }),
        ),
        nodeEvent(
          "event:idle:child",
          makeNode(threadId, child, now, {
            kind: "root_turn",
            parentNodeId: parent,
            status: "completed",
          }),
        ),
        nodeEvent(
          "event:idle:plain",
          makeNode(threadId, plain, now, { kind: "tool_call", status: "completed" }),
        ),
        turnItemEvent(
          "event:idle:d1",
          makeDynamicToolItem(threadId, TurnItemId.make("idle:d1"), now, {
            ordinal: 1,
            nodeId: shared,
          }),
        ),
        turnItemEvent(
          "event:idle:s1",
          makeDynamicToolItem(threadId, TurnItemId.make("idle:s1"), now, {
            ordinal: 2,
            nodeId: shared,
            status: "failed",
          }),
        ),
        turnItemEvent(
          "event:idle:d2",
          makeDynamicToolItem(threadId, TurnItemId.make("idle:d2"), now, {
            ordinal: 3,
            nodeId: parent,
          }),
        ),
        turnItemEvent(
          "event:idle:d3",
          makeDynamicToolItem(threadId, TurnItemId.make("idle:d3"), now, {
            ordinal: 4,
            nodeId: plain,
          }),
        ),
      ]);
      yield* TestClock.adjust("31 days");
      assert.equal((yield* pruneSteps).deletedStepCount, 3);
      const remainingNodes = yield* sql<{
        readonly node_id: string;
      }>`SELECT node_id FROM orchestration_v2_projection_nodes WHERE thread_id = ${threadId} ORDER BY node_id`;
      assert.deepEqual(
        remainingNodes.map((r) => r.node_id),
        [child, parent, shared].toSorted(),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "purges deleted threads down to tombstones while guarding live forks and pending effects",
  () =>
    Effect.gen(function* () {
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const deleted = makeThread(ThreadId.make("thread:purge-deleted"), now);
      const live = makeThread(ThreadId.make("thread:purge-live"), now);
      yield* writeThread(deleted, now);
      yield* writeThread(live, now);
      const liveProjection = yield* projections.getThreadProjection(live.id);
      assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 1);

      yield* deleteThread(deleted, now);
      assert.isAbove(yield* maintenance.purgeDeletedThread(deleted.id), 0);
      assert.equal(yield* contentRowCount(deleted.id), 0);
      assert.equal(yield* searchMatches("secret in thread:purge-deleted"), 0);
      assert.deepEqual(yield* remainingEventIds(deleted.id), [
        "event:purge:thread:purge-deleted",
        "event:purge:thread:purge-deleted:deleted",
      ]);
      const [tombstone] = yield* sql<{
        readonly deleted_at: string | null;
        readonly title: string;
      }>`
      SELECT deleted_at, title FROM orchestration_v2_projection_threads WHERE thread_id = ${deleted.id}
    `;
      assert.isNotNull(tombstone?.deleted_at ?? null);
      assert.equal(tombstone?.title, ProjectionMaintenance.DELETED_THREAD_TITLE);
      const [leaked] = yield* sql<{ readonly count: number }>`
      SELECT (SELECT COUNT(*) FROM orchestration_events WHERE stream_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`})
           + (SELECT COUNT(*) FROM orchestration_v2_projection_threads WHERE thread_id = ${deleted.id} AND payload_json LIKE ${`%${deleted.title}%`}) AS count
    `;
      assert.equal(leaked?.count, 0);
      assert.deepEqual(yield* projections.getThreadProjection(live.id), liveProjection);
      assert.equal(yield* maintenance.purgeDeletedThread(deleted.id), 0);

      // Deleted run-fork source stays until its last live fork is deleted.
      const source = makeThread(ThreadId.make("thread:purge-source"), now);
      const fork = makeThread(ThreadId.make("thread:purge-fork"), now, {
        forkedFrom: { type: "run", threadId: source.id, runId: RunId.make("run:purge-source") },
      });
      yield* writeThread(source, now);
      yield* writeThread(fork, now);
      yield* deleteThread(source, now);
      assert.equal(yield* maintenance.purgeDeletedThread(source.id), 0);
      assert.isAbove(yield* contentRowCount(source.id), 0);
      yield* deleteThread(fork, now);
      yield* maintenance.purgeDeletedThread(fork.id);
      assert.equal(yield* contentRowCount(source.id), 0);
      assert.equal(yield* contentRowCount(fork.id), 0);

      // Maintenance pass backfills pre-purge deletions after pending outbox effects finish.
      const backfill = makeThread(ThreadId.make("thread:purge-backfill"), now);
      const renamed = makeThread(ThreadId.make("thread:purge-renamed"), now);
      yield* ingest([threadCreated(renamed, "event:purge:renamed")]);
      yield* deleteThread({ ...renamed, title: ProjectionMaintenance.DELETED_THREAD_TITLE }, now);
      yield* writeThread(backfill, now);
      yield* deleteThread(backfill, now);
      yield* ingest([itemEvent(backfill.id, now, "reasoning", 0, "event:purge:late-item")]);
      yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status, available_at, created_at, updated_at
      ) VALUES (
        'effect:purge-backfill', 'command:purge-backfill', ${backfill.id}, 'terminal.cleanup',
        '{"type":"terminal.cleanup"}', 'pending', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z'
      )
    `;
      yield* maintenance.pruneEventStore();
      assert.isAbove(yield* contentRowCount(backfill.id), 0);
      yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
      assert.isAbove((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
      assert.equal(yield* contentRowCount(backfill.id), 0);
      assert.deepEqual(yield* sql`SELECT effect_id FROM orchestration_v2_effect_outbox`, []);
      const stream = yield* EventStore.EventStoreV2.pipe(
        Effect.flatMap((store) => store.read({ threadId: backfill.id }).pipe(Stream.runCollect)),
      );
      assert.deepEqual(
        Array.from(stream, (s) => s.event.type),
        ["thread.created", "thread.deleted", "thread.deleted"],
      );
      const [renamedLeaks] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_events WHERE stream_id = ${renamed.id} AND payload_json LIKE ${`%${renamed.title}%`}
    `;
      assert.equal(renamedLeaks?.count, 0);
      assert.equal((yield* maintenance.pruneEventStore()).purgedRowCount, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("an interrupted purge leaves a stream that still decodes", () =>
  Effect.gen(function* () {
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const eventStore = yield* EventStore.EventStoreV2;
    const now = yield* DateTime.now;
    const thread = makeThread(ThreadId.make("thread:purge-interrupted"), now);
    yield* ingest([threadCreated(thread, "event:i"), ...subagentEvents(thread.id, now, "anchor")]);
    yield* deleteThread(thread, now);
    yield* ingest(subagentEvents(thread.id, now, "borrower"));
    const failAfterEvents: Statement.Transformer = (statement) =>
      statement.compile()[0].includes("DELETE FROM orchestration_v2_effect_outbox")
        ? Effect.die(new Error("interrupted"))
        : Effect.succeed(statement);
    const exit = yield* maintenance
      .purgeDeletedThread(thread.id)
      .pipe(Effect.provideService(Statement.CurrentTransformer, failAfterEvents), Effect.exit);
    assert.equal(exit._tag, "Failure");
    const stream = yield* eventStore.read({ threadId: thread.id }).pipe(Stream.runCollect);
    assert.equal(Array.from(stream).at(-1)?.event.type, "thread.deleted");
  }).pipe(Effect.provide(layerTest)),
);
