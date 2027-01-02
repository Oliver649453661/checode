import {
  EventId,
  MessageId,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import {
  encodeThreadHistoryCursor,
  OLDER_THREAD_HISTORY_PAGE_POLICY,
  selectHistoryPageFromCursor,
} from "./threadHistoryPaging.ts";
import { projectTurnItemForWire } from "./WireProjection.ts";

const layerTest = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const threadId = ThreadId.make("thread:find");
const projectId = ProjectId.make("project:find");
const runId = RunId.make("run:find");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

const createProject = (id: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${id}`),
      aggregateKind: "project",
      aggregateId: id,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: id,
        title: id,
        workspaceRoot: `/work/${id}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const makeThreadEvent = (
  id: ThreadId,
  ownerProject: ProjectId,
  overrides: { readonly deletedAt?: DateTime.Utc } = {},
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${id}`),
  type: "thread.created",
  threadId: id,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ownerProject,
    title: id,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: overrides.deletedAt ?? null,
  },
});

const makeItem = (
  id: string,
  ordinal: number,
  text: string,
  kind: "user_message" | "assistant_message" | "proposed_plan" = "assistant_message",
  owner = threadId,
): Extract<
  OrchestrationV2TurnItem,
  { type: "user_message" | "assistant_message" | "proposed_plan" }
> => {
  const base = {
    id: TurnItemId.make(id),
    threadId: owner,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: at(100 - ordinal),
    completedAt: at(100 - ordinal),
    updatedAt: at(1),
  };
  if (kind === "proposed_plan") {
    return { ...base, type: kind, planId: PlanId.make(id), markdown: text, streaming: false };
  }
  if (kind === "user_message") {
    return {
      ...base,
      type: kind,
      messageId: MessageId.make(id),
      text,
      inputIntent: "turn_start",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
  }
  return { ...base, type: kind, messageId: MessageId.make(id), text, streaming: false };
};

const makeRunEvent = (
  owner = threadId,
  id = runId,
  ordinal = 1,
  status: OrchestrationV2Run["status"] = "completed",
): Extract<OrchestrationV2DomainEvent, { type: "run.created" }> => ({
  id: EventId.make(`run:${owner}:${id}:${status}`),
  threadId: owner,
  occurredAt: at(1),
  type: "run.created",
  payload: {
    id,
    threadId: owner,
    ordinal,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-6" },
    providerThreadId: null,
    userMessageId: MessageId.make("prompt"),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: at(1),
    startedAt: at(1),
    completedAt: at(2),
    checkpointId: null,
    contextHandoffId: null,
  },
});

const commit = Effect.fn("ThreadFindTest.commit")(function* (
  events: readonly OrchestrationV2DomainEvent[],
) {
  const store = yield* EventStore.EventStoreV2;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  yield* store.append({ events });
  yield* Effect.forEach(events, projection.apply, { discard: true });
});

const putItems = (items: readonly OrchestrationV2TurnItem[], version = "initial") =>
  commit(
    items.map((payload) => ({
      id: EventId.make(`${payload.threadId}:${payload.id}:${version}`),
      threadId: payload.threadId,
      occurredAt: at(1),
      type: "turn-item.updated" as const,
      payload,
    })),
  );

const setup = Effect.gen(function* () {
  yield* createProject(projectId);
  yield* commit([makeThreadEvent(threadId, projectId), makeRunEvent()]);
  return yield* ProjectionStore.ProjectionStoreV2;
});

const traceSpan = (name: string) => {
  let count = 0;
  const tracer = Tracer.make({
    span(options) {
      if (options.name === name) count++;
      return new Tracer.NativeSpan(options);
    },
  });
  return { tracer, count: () => count };
};

describe("V2 thread find", () => {
  it.effect("revisits skipped rows for a new query without rereading the snapshot", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        makeItem("first", 1, "检查**结果**与检查结果"),
        makeItem("other", 2, "Use `client.ts` for **deployment**\n\n```ts\ncheckRelease()\n```"),
        makeItem("last", 3, "检查结果"),
      ]);
      const trace = traceSpan("ThreadFind.load");
      const search = (query: string) =>
        projection
          .searchThreadStream({ threadId, query })
          .pipe(Stream.runCollect, Effect.withTracer(trace.tracer));
      assert.equal((yield* search("absent")).at(-1)?.totalMatches, 0);
      const frames = yield* search("检查结果");
      assert.deepEqual(
        frames.map((frame) => [frame.complete, frame.match?.entryId, frame.totalMatches]),
        [
          [false, "first", 1],
          [undefined, "first", 3],
        ],
      );
      assert.equal((yield* search("DEPLOYMENT")).at(-1)?.match?.entryId, "other");
      assert.equal((yield* search("checkRelease")).at(-1)?.match?.entryId, "other");
      const previous = yield* projection.searchThread({ threadId, query: "检查结果", offset: -1 });
      assert.equal(previous.match?.entryId, "last");
      assert.equal(trace.count(), 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("returns bounded navigation counts around selection and wraps cleanly", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems(
        Array.from({ length: 30 }, (_, i) =>
          makeItem(`message:${i}`, i, "needle ".repeat((i % 3) + 1)),
        ),
      );
      const current = yield* projection.searchThread({
        threadId,
        query: "needle",
        start: { entryId: "message:14", occurrence: 1 },
      });
      assert.equal(current.totalMatches, 60);
      assert.equal(current.activeIndex, 28);
      assert.equal(current.navigation?.length, 17);
      assert.deepEqual(
        current.navigation?.find((entry) => entry.entryId === "message:14"),
        { entryId: "message:14", runId, startIndex: 27, count: 3 },
      );
      const first = yield* projection.searchThread({ threadId, query: "needle" });
      assert.include(first.navigation?.map((entry) => entry.entryId) ?? [], "message:29");
      assert.deepEqual(
        (yield* projection.searchThread({ threadId, query: "absent" })).navigation,
        [],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cycles relative to the current match across insertions and wraps at edges", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      yield* putItems([
        makeItem("first", 10, "needle"),
        makeItem("current", 20, "needle"),
        makeItem("last", 30, "needle"),
      ]);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "needle", index: 1 })).match?.entryId,
        "current",
      );
      yield* putItems([makeItem("new-before", 15, "needle"), makeItem("new-after", 25, "needle")]);
      const start = { entryId: "current", occurrence: 0 };
      const refreshed = yield* projection.searchThread({ threadId, query: "needle", start });
      assert.equal(refreshed.totalMatches, 5);
      assert.equal(refreshed.activeIndex, 2);
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "needle", start, offset: 1 })).match
          ?.entryId,
        "new-after",
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "needle", start, offset: -1 })).match
          ?.entryId,
        "new-before",
      );
      assert.equal(
        (yield* projection.searchThread({
          threadId,
          query: "needle",
          start: { entryId: "first", occurrence: 0 },
          offset: -1,
        })).match?.entryId,
        "last",
      );
      assert.equal(
        (yield* projection.searchThread({
          threadId,
          query: "needle",
          start: { entryId: "missing", occurrence: 0 },
        })).activeIndex,
        0,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches visible rendered messages, plans, and answered questions only", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const card: OrchestrationV2TurnItem = {
        ...makeItem("question", 4, ""),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("question"),
        questions: [
          {
            id: "q",
            header: "Pick",
            question: "Which zorblatt?",
            options: [{ value: "internal-prod-id", label: "生产环境", description: "Primary" }],
          },
        ],
        questionAnswer: {
          requestId: "question",
          answers: { q: "quixmorn please" },
          attachmentsByQuestionId: {},
        },
      };
      const resumeQuestion =
        "This session is 2h 5m old and uses 250,000 tokens. Compact it before continuing?";
      const resume: OrchestrationV2TurnItem = {
        ...makeItem("resume", 6, ""),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("resume"),
        questions: [{ id: "q", header: "Compact", question: resumeQuestion, options: [] }],
        questionAnswer: {
          requestId: "resume",
          answers: { q: "Compact and continue" },
          attachmentsByQuestionId: {},
          questionTextById: { q: resumeQuestion },
        },
      };
      yield* putItems([
        makeItem("user", 1, "Check **the build**", "user_message"),
        makeItem("assistant", 2, "check the build twice: check the build"),
        makeItem("plan-item", 3, "# Check the build\nShip it", "proposed_plan"),
        card,
        makeItem("async-answer:question", 5, "quixmorn please", "user_message"),
        resume,
        {
          ...makeItem("compaction", 7, ""),
          type: "compaction",
          driver: ProviderDriverKind.make("claudeAgent"),
        },
        makeItem("url", 8, "[docs](https://hidden.example/needle)"),
      ]);
      const result = yield* projection.searchThread({ threadId, query: "CHECK THE BUILD" });
      assert.equal(result.totalMatches, 4);
      assert.deepEqual(result.match, { entryId: "user", runId, occurrence: 0 });
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "zorblatt" })).match?.entryId,
        card.id,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "quixmorn" })).totalMatches,
        1,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "internal-prod-id" })).totalMatches,
        0,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "hidden.example" })).totalMatches,
        0,
      );
      assert.equal(
        (yield* projection.searchThread({ threadId, query: "Compact it before continuing" }))
          .totalMatches,
        0,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "caches scanned payloads across queries and invalidates on stream, rollback, or prune",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const sql = yield* SqlClient.SqlClient;
        const items = Array.from({ length: 520 }, (_, i) =>
          makeItem(`message:${i}`, i + 1, i === 8 || i === 510 ? "sentinel" : "other message"),
        );
        yield* putItems(items);
        const trace = traceSpan("ThreadFind.load");
        const first = yield* projection
          .searchThread({ threadId, query: "sentinel" })
          .pipe(Effect.withTracer(trace.tracer));
        assert.equal(first.totalMatches, 2);
        assert.equal(first.match?.entryId, "message:8");
        const cached = yield* projection
          .searchThread({ threadId, query: "other message" })
          .pipe(Effect.withTracer(trace.tracer));
        assert.equal(cached.totalMatches, 518);
        assert.equal(trace.count(), 5);

        const updated = { ...items[8]!, text: "sentinel sentinel", streaming: true };
        yield* putItems([updated], "streaming");
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "sentinel" })).totalMatches,
          3,
        );

        yield* sql`DELETE FROM orchestration_v2_projection_turn_items
        WHERE thread_id = ${threadId} AND turn_item_id = 'message:510'`;
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "sentinel" })).totalMatches,
          2,
        );

        yield* commit([
          { ...makeRunEvent(threadId, runId, 1, "rolled_back"), type: "run.updated" },
        ]);
        assert.equal(
          (yield* projection.searchThread({ threadId, query: "sentinel" })).totalMatches,
          0,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("searches inherited fork history through the fork boundary and scopes by thread", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const parent = ThreadId.make("thread:parent");
      const other = ThreadId.make("thread:other");
      const parentRun = RunId.make("run:parent");
      const laterRun = RunId.make("run:later");
      yield* commit([
        makeThreadEvent(parent, projectId),
        makeThreadEvent(other, projectId),
        makeRunEvent(parent, parentRun),
        makeRunEvent(parent, laterRun, 2),
        makeRunEvent(other, RunId.make("run:other")),
      ]);
      yield* putItems([
        { ...makeItem("inherited", 1, "needle", "assistant_message", parent), runId: parentRun },
        { ...makeItem("after-fork", 2, "needle", "assistant_message", parent), runId: laterRun },
        makeItem("other-id", 1, "other text", "assistant_message", other),
      ]);
      const child = makeThreadEvent(threadId, projectId);
      if (child.type !== "thread.created") return;
      yield* commit([
        {
          ...child,
          id: EventId.make("child:fork"),
          type: "thread.metadata-updated",
          payload: {
            ...child.payload,
            forkedFrom: { type: "run", threadId: parent, runId: parentRun },
          },
        },
      ]);
      yield* putItems([makeItem("local", 1, "needle")]);

      const inherited = yield* projection.searchThread({ threadId, query: "needle" });
      assert.equal(inherited.totalMatches, 2);
      assert.equal(inherited.match?.entryId, "inherited");
      assert.equal(
        (yield* projection.searchThread({ threadId: other, query: "needle" })).totalMatches,
        0,
      );

      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const history = yield* projection.getThreadHistoryPage(
        threadId,
        encodeThreadHistoryCursor({
          snapshotSequence: snapshot.snapshotSequence,
          sourceThreadId: threadId,
          sourceItemId: "local",
          position: 2,
        }),
      );
      assert.equal(history.items[0]?.sourceThreadId, parent);
      assert.equal(history.items.at(-1)?.item.type, "fork");

      yield* putItems(
        [{ ...makeItem("inherited", 1, "gone", "assistant_message", parent), runId: parentRun }],
        "parent-update",
      );
      assert.equal((yield* projection.searchThread({ threadId, query: "needle" })).totalMatches, 1);

      const deleted = makeThreadEvent(threadId, projectId, { deletedAt: at(3) });
      if (deleted.type !== "thread.created") return;
      yield* commit([{ ...deleted, id: EventId.make("deleted"), type: "thread.deleted" }]);
      assert.equal(
        (yield* Effect.flip(projection.searchThread({ threadId, query: "needle" })))._tag,
        "ProjectionStoreThreadNotFoundError",
      );
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("V2 history materialization", () => {
  it.effect(
    "combines targeted history pages and serves detached pages without full index reads",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const items = Array.from({ length: 65 }, (_, turn) => [
          makeItem(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
          {
            ...makeItem(`answer:${turn}`, turn * 3 + 1, `answer ${turn}`),
            messageId: MessageId.make(`message:${turn}`),
          },
          {
            ...makeItem(`tool:${turn}`, turn * 3 + 2, ""),
            type: "command_execution" as const,
            input: "pwd",
            output: "huge output".repeat(1000),
            exitCode: 0,
          },
        ]).flat();
        yield* putItems(items);
        const snapshot = yield* projection.getThreadSnapshot(threadId);
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: snapshot.snapshotSequence,
          sourceThreadId: threadId,
          sourceItemId: "absent",
          position: items.length,
        });
        const targeted = yield* projection.getThreadHistoryPage(threadId, cursor, "message:10");
        assert.equal(targeted.items[0]?.sourceItemId, "user:10");
        assert.equal(targeted.items.length, 165);
        const conversation = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
          "message:10",
          true,
        );
        assert.equal(conversation.items.length, 110);
        const earlier = yield* projection.getThreadHistoryPage(threadId, targeted.nextCursor!);
        assert.equal(earlier.items.length, 30);
        assert.isFalse(earlier.hasMoreHistory);
        const absent = yield* projection.getThreadHistoryPage(threadId, cursor, "missing-message");
        assert.equal(absent.items[0]?.sourceItemId, "user:25");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "takes a detached page around a far match without reading the full timeline index",
    () =>
      Effect.gen(function* () {
        const projection = yield* setup;
        const items = Array.from({ length: 600 }, (_, turn) => [
          makeItem(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
          {
            ...makeItem(`answer:${turn}`, turn * 3 + 1, `answer ${turn}`),
            messageId: MessageId.make(`message:${turn}`),
          },
          {
            ...makeItem(`note:${turn}`, turn * 3 + 2, `note ${turn}`),
            type: "command_execution" as const,
            input: "echo note",
            output: "note",
            exitCode: 0,
          },
        ]).flat();
        yield* putItems(items);
        const cursor = encodeThreadHistoryCursor({
          snapshotSequence: 0,
          sourceThreadId: threadId,
          sourceItemId: TurnItemId.make("note:599"),
          position: 0,
        });
        const trace = traceSpan("ProjectionStore.readTimelineIndex");
        const around = yield* projection
          .getThreadHistoryPage(threadId, cursor, "message:100", false, "detached")
          .pipe(Effect.withTracer(trace.tracer));
        assert.isTrue(around.detached);
        assert.deepEqual(
          [around.items[0]?.sourceItemId, around.items.at(-1)?.sourceItemId],
          ["user:97", "note:116"],
        );
        assert.equal(trace.count(), 0);
        const above = yield* projection.getThreadHistoryPage(threadId, around.nextCursor!);
        assert.equal(above.items.at(-1)?.sourceItemId, "note:96");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("bounds targeted and detached history payload reads by UTF-8 bytes", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const text = "漢".repeat(1_000_000);
      const items = Array.from({ length: 4 }, (_, ordinal) =>
        makeItem(`wide:${ordinal}`, ordinal, text),
      );
      yield* putItems(items);
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const cursor = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: items.length,
      });
      const fullPayloadReads: number[] = [];
      const page = yield* projection.getThreadHistoryPage(threadId, cursor, "wide:0").pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          const [query, params] = statement.compile();
          if (query.includes("SELECT item.thread_id, item.turn_item_id, item.payload_json")) {
            fullPayloadReads.push((JSON.parse(String(params[0])) as unknown[]).length);
          }
          return Effect.succeed(statement);
        }),
      );
      assert.deepEqual(
        page.items.map((row) => row.sourceItemId),
        ["wide:2", "wide:3"],
      );
      assert.deepEqual(fullPayloadReads, [2, 1]);
      assert.isAtMost(Buffer.byteLength(JSON.stringify(page.items)), 8 * 1_048_576);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("pages long turns without duplicating or skipping messages", () =>
    Effect.gen(function* () {
      const projection = yield* setup;
      const items = Array.from({ length: 45 }, (_, turn) => [
        makeItem(`user:${turn}`, turn * 3, `turn ${turn}`, "user_message"),
        {
          ...makeItem(`steer:${turn}`, turn * 3 + 1, "steer", "user_message"),
          inputIntent: "steer" as const,
        },
        makeItem(
          `answer:${turn}`,
          turn * 3 + 2,
          turn === 40 ? "large ".repeat(400_000) : `answer ${turn}`,
        ),
      ]).flat();
      yield* putItems(items);
      const snapshot = yield* projection.getThreadSnapshot(threadId);
      const rows = snapshot.projection.visibleTurnItems.map((row) => ({
        ...row,
        item: projectTurnItemForWire(row.item),
      }));
      let cursor: string | null = encodeThreadHistoryCursor({
        snapshotSequence: snapshot.snapshotSequence,
        sourceThreadId: threadId,
        sourceItemId: "absent",
        position: rows.length,
      });
      const collected: string[] = [];
      while (cursor !== null) {
        const page: OrchestrationV2ThreadHistoryPage = yield* projection.getThreadHistoryPage(
          threadId,
          cursor,
        );
        assert.deepEqual(page, {
          snapshotSequence: snapshot.snapshotSequence,
          ...selectHistoryPageFromCursor({
            items: rows,
            cursor,
            snapshotSequence: snapshot.snapshotSequence,
          }),
        });
        assert.isTrue(
          page.items.length === 1 ||
            Buffer.byteLength(JSON.stringify(page.items), "utf8") <=
              OLDER_THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
        );
        collected.unshift(...page.items.map((row) => String(row.sourceItemId)));
        cursor = page.nextCursor;
      }
      assert.deepEqual(
        collected,
        items.map((entry) => String(entry.id)),
      );
    }).pipe(Effect.provide(layerTest)),
  );
});
