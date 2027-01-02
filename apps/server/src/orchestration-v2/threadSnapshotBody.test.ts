import { assert, it } from "@effect/vitest";
import {
  EnvironmentHttpApi,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ThreadDetailSnapshot,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { encodeThreadSnapshotBody } from "./threadSnapshotBody.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";

const provider = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: provider, model: "gpt-5.4" };
const PARENT = ThreadId.make("thread:snapshot-body:parent");
const FORK = ThreadId.make("thread:snapshot-body:fork");
const parentRun = RunId.make("run:snapshot-body:parent");
const ITEMS = 1_200;
const TEXT = 'quote " slash \\ tab \t nl \n nul \u0000 lone \ud800 astral 𝄞 界';

const encodeAsEndpoint = Schema.encodeUnknownSync(
  [...EnvironmentHttpApi.groups.orchestration.endpoints.threadSnapshot.success][0] as Schema.Codec<
    unknown,
    unknown
  >,
);
const referenceBody = (snapshot: OrchestrationV2ThreadDetailSnapshot) =>
  Buffer.from(JSON.stringify(encodeAsEndpoint(snapshot)), "utf8");

const streamedBody = (snapshot: OrchestrationV2ThreadDetailSnapshot) =>
  encodeThreadSnapshotBody(snapshot).pipe(
    Effect.flatMap(Stream.runCollect),
    Effect.map((chunks) => ({
      largestChunk: Math.max(...chunks.map((chunk) => chunk.byteLength)),
      bytes: Buffer.concat([...chunks]),
    })),
  );

const threadCreated = (
  id: ThreadId,
  at: DateTime.Utc,
  forkOf?: RunId,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`event:${id}:created`),
  type: "thread.created",
  threadId: id,
  occurredAt: at,
  payload: {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make("project:snapshot-body"),
    title: `${id} ${TEXT}`,
    providerInstanceId: provider,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage:
      forkOf === undefined
        ? { parentThreadId: null, relationshipToParent: null, rootThreadId: id }
        : { parentThreadId: PARENT, relationshipToParent: "fork", rootThreadId: PARENT },
    forkedFrom: forkOf === undefined ? null : { type: "run", threadId: PARENT, runId: forkOf },
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
});

const item = (
  threadId: ThreadId,
  runId: RunId | null,
  ordinal: number,
  at: DateTime.Utc,
): OrchestrationV2DomainEvent => {
  const base = {
    id: TurnItemId.make(`turn-item:${threadId}:${ordinal}`),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: `${ordinal} ${TEXT}`,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
  };
  const payloads: ReadonlyArray<OrchestrationV2TurnItem> = [
    {
      ...base,
      type: "command_execution",
      input: `echo ${ordinal} ${TEXT}`,
      output: `${TEXT}\n`.repeat(40),
      exitCode: ordinal % 7 === 0 ? 1 : 0,
    },
    {
      ...base,
      type: "dynamic_tool",
      toolName: "search",
      input: { query: TEXT, pages: Array.from({ length: 900 }, (_, page) => page) },
      output: [{ type: "text", text: TEXT }],
    },
    {
      ...base,
      status: "failed",
      type: "file_change",
      fileName: `src/${ordinal}.ts`,
      diffStr: `@@ ${TEXT}\n`.repeat(20),
    },
    {
      ...base,
      type: "assistant_message",
      messageId: MessageId.make(`message:${threadId}:${ordinal}`),
      text: TEXT.repeat(3),
      streaming: false,
    },
    {
      ...base,
      type: "subagent",
      subagentId: NodeId.make(`node:${threadId}:task:${ordinal}`),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: provider,
      childThreadId: null,
      prompt: `Look into ${TEXT}`,
      result: ordinal % 2 === 0 ? null : TEXT,
    },
  ];
  return {
    id: EventId.make(`event:${threadId}:item:${ordinal}`),
    type: "turn-item.updated",
    threadId,
    ...(runId === null ? {} : { runId }),
    occurredAt: at,
    payload: payloads[ordinal % payloads.length]!,
  };
};

const TestLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const at = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
    const rootNodeId = NodeId.make(`node:${parentRun}`);
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      threadCreated(PARENT, at),
      {
        id: EventId.make(`event:${parentRun}:created`),
        type: "run.created",
        threadId: PARENT,
        runId: parentRun,
        nodeId: rootNodeId,
        driver: ProviderDriverKind.make("codex"),
        occurredAt: at,
        payload: {
          id: parentRun,
          threadId: PARENT,
          ordinal: 1,
          providerInstanceId: provider,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`message:${parentRun}`),
          rootNodeId,
          activeAttemptId: null,
          status: "completed",
          requestedAt: at,
          startedAt: at,
          completedAt: at,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
      ...Array.from({ length: ITEMS }, (_, index) => item(PARENT, parentRun, index + 1, at)),
      ...["", "x"].map((prefix, index) => {
        const event = item(PARENT, parentRun, 1_000 * ITEMS + index * 5, at) as Extract<
          OrchestrationV2DomainEvent,
          { type: "turn-item.updated" }
        >;
        return { ...event, payload: { ...event.payload, input: prefix + "𝄞".repeat(600_000) } };
      }),
      threadCreated(FORK, at, parentRun),
      ...Array.from({ length: 40 }, (_, index) => item(FORK, null, index + 1, at)),
    ];
    for (const event of events) yield* projections.apply(event);
  }),
).pipe(
  Layer.provideMerge(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.layer(TestLayer)("thread snapshot body", (it) => {
  it.effect("streams a long thread and its fork as the endpoint encodes them", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      for (const threadId of [PARENT, FORK]) {
        const { snapshotSequence, projection } = yield* projections.getThreadSnapshot(threadId);
        const snapshot = {
          snapshotSequence,
          projection: projectThreadProjectionForWire(projection),
        };
        const streamed = yield* streamedBody(snapshot);
        assert.isTrue(streamed.bytes.equals(referenceBody(snapshot)));
        if (threadId === PARENT) {
          assert.strictEqual(snapshot.projection.turnItems.length, ITEMS + 2);
          assert.isTrue(
            snapshot.projection.turnItems.some(
              (entry) =>
                entry.type === "subagent" && "progress" in entry && entry.progress === undefined,
            ),
          );
          assert.isAtMost(streamed.largestChunk, 1024 * 1024);
        } else {
          assert.isTrue(
            snapshot.projection.visibleTurnItems.some((row) => row.visibility === "inherited"),
          );
        }
      }
    }),
  );
});
