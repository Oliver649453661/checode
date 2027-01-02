import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ContextHandoffId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2ThreadStreamItem,
  PlanId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import { boundedSnapshotProjection } from "@cheche/shared/orchestrationV2BoundedSnapshot";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
} from "../../../../packages/client-runtime/src/state/orchestrationV2Projection.ts";
import {
  buildBoundedThreadStreamSnapshot,
  decideThreadResume,
  THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
  THREAD_RESUME_MAX_REPLAY_EVENTS,
  withLiveTextDeltas,
} from "./ThreadStream.ts";
import { makeLiveBodyDeduper } from "./WireProjection.ts";

const NOW = DateTime.makeUnsafe("2026-09-08T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-stream-test");
const PROVIDER_ID = ProviderInstanceId.make("codex");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const RUN_ID = RunId.make("run-delta-test");
const NODE_ID = NodeId.make("node-delta-test");
const MESSAGE_ID = MessageId.make("msg-delta-test");
const REPLY_ITEM_ID = TurnItemId.make("item-reply-delta-test");
const REASONING_ITEM_ID = TurnItemId.make("item-reasoning-delta-test");
const PLAN_ID = PlanId.make("plan-delta-test");
const PLAN_ITEM_ID = TurnItemId.make("item-plan-delta-test");

const streamCodec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
const encodeStreamItem = Schema.encodeSync(streamCodec);
const decodeStreamItem = Schema.decodeUnknownSync(streamCodec);
const atMs = (offsetMs: number) => DateTime.makeUnsafe(DateTime.toEpochMillis(NOW) + offsetMs);

const ITEM_BASE = {
  threadId: THREAD_ID,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  status: "completed" as const,
  title: null,
  startedAt: NOW,
  completedAt: NOW,
  updatedAt: NOW,
};

function makeProjection(itemCount: number): OrchestrationV2ThreadProjection {
  const visibleTurnItems: OrchestrationV2ProjectedTurnItem[] = Array.from(
    { length: itemCount },
    (_, index) => {
      const id = TurnItemId.make(`item-${index}`);
      const item: OrchestrationV2TurnItem = {
        ...ITEM_BASE,
        id,
        type: "command_execution",
        ordinal: index + 1,
        title: `Command ${index}`,
        input: `command-${index}`,
        output: `output-${index}`,
        exitCode: 0,
      };
      return {
        position: index,
        visibility: "local",
        sourceThreadId: THREAD_ID,
        sourceItemId: id,
        item,
      };
    },
  );
  return {
    thread: {
      id: THREAD_ID,
      projectId: ProjectId.make("project-stream-test"),
      title: "Thread stream test",
      providerInstanceId: PROVIDER_ID,
      modelSelection: { instanceId: PROVIDER_ID, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD_ID },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: visibleTurnItems.map((row) => row.item),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems,
    updatedAt: NOW,
  };
}

const messagePayload = (
  text: string,
  options: { readonly streaming?: boolean; readonly updatedAt?: DateTime.Utc } = {},
): OrchestrationV2ConversationMessage => ({
  id: MESSAGE_ID,
  threadId: THREAD_ID,
  runId: RUN_ID,
  nodeId: NODE_ID,
  role: "assistant",
  text,
  attachments: [],
  streaming: options.streaming ?? true,
  createdBy: "agent",
  creationSource: "provider",
  createdAt: NOW,
  updatedAt: options.updatedAt ?? NOW,
});

const replyItem = (
  text: string,
  options: {
    readonly streaming?: boolean;
    readonly status?: OrchestrationV2TurnItem["status"];
    readonly updatedAt?: DateTime.Utc;
    readonly completedAt?: DateTime.Utc | null;
    readonly phase?: "commentary" | "partial_answer" | "final_answer";
    readonly ordinal?: number;
  } = {},
): OrchestrationV2TurnItem => ({
  ...ITEM_BASE,
  id: REPLY_ITEM_ID,
  type: "assistant_message",
  runId: RUN_ID,
  nodeId: NODE_ID,
  ordinal: options.ordinal ?? 3,
  status: options.status ?? "running",
  completedAt: options.completedAt ?? null,
  updatedAt: options.updatedAt ?? NOW,
  messageId: MESSAGE_ID,
  text,
  streaming: options.streaming ?? true,
  ...(options.phase === undefined ? {} : { phase: options.phase }),
});

const reasoningItem = (
  text: string,
  options: {
    readonly id?: TurnItemId;
    readonly streaming?: boolean;
    readonly status?: OrchestrationV2TurnItem["status"];
    readonly updatedAt?: DateTime.Utc;
    readonly completedAt?: DateTime.Utc | null;
    readonly ordinal?: number;
  } = {},
): OrchestrationV2TurnItem => ({
  ...ITEM_BASE,
  id: options.id ?? REASONING_ITEM_ID,
  type: "reasoning",
  runId: RUN_ID,
  nodeId: NODE_ID,
  ordinal: options.ordinal ?? 1,
  status: options.status ?? "running",
  completedAt: options.completedAt ?? null,
  updatedAt: options.updatedAt ?? NOW,
  text,
  streaming: options.streaming ?? true,
});

const planPayload = (
  markdown: string,
  status: OrchestrationV2PlanArtifact["status"] = "draft",
): OrchestrationV2PlanArtifact => ({
  id: PLAN_ID,
  threadId: THREAD_ID,
  runId: RUN_ID,
  nodeId: NODE_ID,
  status,
  kind: "proposed_plan",
  markdown,
});

const eventItem = (
  sequence: number,
  event: Omit<OrchestrationV2DomainEvent, "id" | "threadId" | "occurredAt"> & {
    readonly occurredAt?: DateTime.Utc;
  },
): Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }> => ({
  kind: "event",
  sequence,
  event: {
    id: EventId.make(`event-${sequence}`),
    threadId: THREAD_ID,
    occurredAt: event.occurredAt ?? NOW,
    ...event,
  } as OrchestrationV2DomainEvent,
});

const chunkedStream = (
  batches: ReadonlyArray<ReadonlyArray<OrchestrationV2ThreadStreamItem>>,
): Stream.Stream<OrchestrationV2ThreadStreamItem> =>
  batches.reduce<Stream.Stream<OrchestrationV2ThreadStreamItem>>(
    (acc, batch) => Stream.concat(acc, Stream.fromIterable(batch)),
    Stream.empty,
  );

const wireRoundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) => {
  let bytes = 0;
  const decoded: Array<OrchestrationV2ThreadStreamItem> = [];
  for (const item of items) {
    const json = JSON.stringify(encodeStreamItem(item));
    bytes += Buffer.byteLength(json, "utf8");
    decoded.push(decodeStreamItem(JSON.parse(json)));
  }
  return { decoded, bytes };
};

const applyWireStream = (
  initial: OrchestrationV2ThreadProjection,
  items: ReadonlyArray<OrchestrationV2ThreadStreamItem>,
): OrchestrationV2ThreadProjection => {
  let projection = initial;
  for (const item of items) {
    if (item.kind === "snapshot") {
      projection = boundedSnapshotProjection(item);
    } else if (item.kind === "event") {
      const next = applyOrchestrationV2ProjectionEvent(projection, item.event);
      if (next === null) throw new Error("Unexpected null event projection");
      projection = next;
    } else if (item.kind === "text-delta") {
      const next = applyOrchestrationV2ThreadTextDelta(projection, item);
      if (next === null) throw new Error(`Unexpected text-delta mismatch at ${item.sequence}`);
      projection = next;
    }
  }
  return projection;
};

const compareStreams = (batches: ReadonlyArray<ReadonlyArray<OrchestrationV2ThreadStreamItem>>) =>
  Effect.all([
    Stream.runCollect(chunkedStream(batches).pipe(Stream.map(makeLiveBodyDeduper()))),
    Stream.runCollect(
      chunkedStream(batches).pipe(withLiveTextDeltas, Stream.map(makeLiveBodyDeduper())),
    ),
  ]).pipe(
    Effect.map(([legacyItems, deltaItems]) => ({
      legacyItems,
      deltaItems,
      legacyWire: wireRoundTrip(legacyItems),
      deltaWire: wireRoundTrip(deltaItems),
    })),
  );

describe("decideThreadResume", () => {
  it("replays within bounds and falls back to snapshot when encoded bytes exceed the limit", () => {
    expect(
      decideThreadResume({
        afterSequence: 10,
        highWater: 20_000,
        replayEventCount: THREAD_RESUME_MAX_REPLAY_EVENTS,
        replayEncodedBytes: THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES,
      }),
    ).toEqual({ mode: "replay", afterSequence: 10, throughSequence: 20_000 });
    expect(
      decideThreadResume({
        afterSequence: 10,
        highWater: 11,
        replayEventCount: 1,
        replayEncodedBytes: THREAD_RESUME_MAX_REPLAY_ENCODED_BYTES + 1,
      }),
    ).toEqual({ mode: "snapshot" });
  });

  it("builds bounded fallback snapshots and clears ready side-chat handoff digests", () => {
    const sideChatHandoff: OrchestrationV2ContextHandoff = {
      id: ContextHandoffId.make("side-chat-handoff"),
      transferId: ContextTransferId.make("side-chat-transfer"),
      threadId: THREAD_ID,
      targetRunId: RunId.make("side-chat-run"),
      fromProviderThreadIds: [],
      toProviderThreadId: ProviderThreadId.make("side-chat-provider-thread"),
      coveredRunOrdinals: { from: 1, to: 1 },
      strategy: "manual_context",
      status: "ready",
      summaryMessageId: null,
      summaryText: "x".repeat(8_000),
      delivery: { nativeThreadId: "native", status: "inline", itemIds: [] },
      createdByProviderInstanceId: null,
      createdAt: NOW,
      updatedAt: NOW,
    };
    const snapshot = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 44,
      projection: { ...makeProjection(80), contextHandoffs: [sideChatHandoff] },
    });
    expect(snapshot.projection.contextHandoffs.map((h) => h.summaryText)).toEqual([""]);
    expect(snapshot.kind).toBe("snapshot");
    expect(snapshot.snapshotSequence).toBe(44);
    expect(snapshot.projection.visibleTurnItems).toHaveLength(75);
    expect(snapshot.projection.turnItems).toHaveLength(75);
    expect(snapshot.historyCursor).not.toBeNull();
    expect(snapshot.hasMoreHistory).toBe(true);
    expect(snapshot.latestLocalTurnOrdinal).toBe(80);
  });
});

describe("compact bounded snapshots", () => {
  function forkProjection(): OrchestrationV2ThreadProjection {
    const forkParent = ThreadId.make("thread-stream-parent");
    const base = makeProjection(6);
    const local = base.visibleTurnItems.slice(3).map((row, index) => ({ ...row, position: index }));
    const inherited = base.visibleTurnItems.slice(0, 3).map((row, index) => {
      const item = { ...row.item, id: TurnItemId.make(`parent-${index}`), threadId: forkParent };
      return {
        position: index,
        visibility: "inherited" as const,
        sourceThreadId: forkParent,
        sourceItemId: item.id,
        item,
      };
    });
    const request = {
      ...base.turnItems[0]!,
      id: TurnItemId.make("interrupt-request"),
      type: "run_interrupt_request",
      ordinal: 0,
      message: "Stop",
    } as OrchestrationV2TurnItem;
    return {
      ...base,
      turnItems: [request, ...local.map((row) => row.item)],
      visibleTurnItems: [...inherited, ...local].map((row, position) => ({ ...row, position })),
    };
  }

  it.each([
    ["linear", () => makeProjection(80)],
    ["fork with retained interrupt request", forkProjection],
  ])("restores exact opted-out snapshot for %s threads", (_, build) => {
    const projection = build();
    const full = buildBoundedThreadStreamSnapshot({ snapshotSequence: 44, projection });
    const compact = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 44,
      projection,
      compactTurnItems: true,
    });
    expect("turnItemsOmitLocalVisible" in full).toBe(false);
    expect(compact.turnItemsOmitLocalVisible).toBe(true);
    expect(compact.projection.turnItems.length).toBeLessThan(full.projection.turnItems.length);
    const { turnItemsOmitLocalVisible: _marker, ...compactFields } = compact;
    expect({ ...compactFields, projection: full.projection }).toEqual(full);
    const decodedFull = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(full))));
    const decodedCompact = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(compact))));
    if (decodedFull.kind !== "snapshot" || decodedCompact.kind !== "snapshot") {
      throw new Error("Expected snapshots");
    }
    expect(boundedSnapshotProjection(decodedCompact)).toEqual(decodedFull.projection);
  });

  it("compacts reasoning, subagent, and checkpoint items while restoring full checkpoints", () => {
    const base = makeProjection(4);
    const checkpointId = CheckpointId.make("checkpoint-stream");
    const scopeId = CheckpointScopeId.make("scope-stream");
    const subagentId = NodeId.make("node:stream-subagent");
    const files = [
      { path: "src/index.ts", kind: "modified", additions: 8, deletions: 2 },
      { path: "src/util.ts", kind: "added", additions: 15, deletions: 0 },
    ];
    const reasoning: OrchestrationV2TurnItem = {
      ...ITEM_BASE,
      id: TurnItemId.make("reasoning-stream"),
      ordinal: 5,
      type: "reasoning",
      text: "Long settled reasoning trace for bounded snapshot. ".repeat(15),
      streaming: false,
    };
    const subagent: OrchestrationV2TurnItem = {
      ...ITEM_BASE,
      id: TurnItemId.make("subagent-stream"),
      ordinal: 6,
      type: "subagent",
      subagentId,
      origin: "app_owned",
      driver: CODEX_DRIVER,
      providerInstanceId: PROVIDER_ID,
      childThreadId: null,
      title: "Inspect stream",
      prompt: "Long subagent prompt. ".repeat(30),
      result: "Long subagent result. ".repeat(30),
    };
    const checkpoint: OrchestrationV2TurnItem = {
      ...ITEM_BASE,
      id: TurnItemId.make("checkpoint-stream-item"),
      ordinal: 7,
      type: "checkpoint",
      checkpointId,
      scopeId,
      files,
    };
    const added = [reasoning, subagent, checkpoint];
    const compact = buildBoundedThreadStreamSnapshot({
      snapshotSequence: 55,
      projection: {
        ...base,
        subagents: [
          {
            id: subagentId,
            threadId: THREAD_ID,
            runId: null,
            parentNodeId: NodeId.make("node:root"),
            origin: "app_owned",
            createdBy: "agent",
            driver: CODEX_DRIVER,
            providerInstanceId: PROVIDER_ID,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: subagent.prompt,
            title: subagent.title,
            model: null,
            status: "completed",
            result: subagent.result,
            startedAt: NOW,
            completedAt: NOW,
            updatedAt: NOW,
          },
        ],
        checkpoints: [
          {
            id: checkpointId,
            threadId: THREAD_ID,
            scopeId,
            runId: null,
            nodeId: NodeId.make("node:root"),
            parentCheckpointId: null,
            ordinalWithinScope: 1,
            appRunOrdinal: 1,
            ref: CheckpointRef.make("refs/che/checkpoints/stream"),
            status: "ready",
            files,
            capturedAt: NOW,
          },
        ],
        turnItems: [...base.turnItems, ...added],
        visibleTurnItems: [
          ...base.visibleTurnItems,
          ...added.map((item, offset) => ({
            position: base.visibleTurnItems.length + offset,
            visibility: "local" as const,
            sourceThreadId: THREAD_ID,
            sourceItemId: item.id,
            item,
          })),
        ],
      },
      compactTurnItems: true,
      dedupeBodies: true,
      compactIds: true,
      compactItemBodies: true,
    });
    expect(compact.turnItemsOmitLocalVisible).toBe(true);
    expect(compact.projection.turnItems).toEqual([]);
    const decoded = decodeStreamItem(JSON.parse(JSON.stringify(encodeStreamItem(compact))));
    if (decoded.kind !== "snapshot") throw new Error("Expected snapshot");
    const restored = boundedSnapshotProjection(decoded);
    const find = (id: TurnItemId) => restored.visibleTurnItems.find((r) => r.item.id === id)?.item;
    const restoredReasoning = find(reasoning.id);
    const restoredSubagent = find(subagent.id);
    const restoredCheckpoint = find(checkpoint.id);
    expect(restoredReasoning).toMatchObject({ type: "reasoning", textOmitted: true });
    if (restoredReasoning?.type === "reasoning") {
      expect(restoredReasoning.text.length).toBeLessThanOrEqual(200);
    }
    expect(restoredSubagent).toMatchObject({
      type: "subagent",
      prompt: "",
      promptOmitted: true,
      resultOmitted: true,
    });
    if (restoredSubagent?.type === "subagent") {
      expect(restoredSubagent.result?.length).toBeGreaterThan(0);
      expect(restoredSubagent.result?.length).toBeLessThanOrEqual(320);
    }
    expect(restoredCheckpoint).toMatchObject({ type: "checkpoint", files });
    expect("filesTotal" in (restoredCheckpoint ?? {})).toBe(false);
    expect("filesOmitted" in (restoredCheckpoint ?? {})).toBe(false);
  });
});

describe("withLiveTextDeltas", () => {
  it.effect("cuts streaming turn bytes by >=80% while matching full-event client state", () =>
    Effect.gen(function* () {
      const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = [];
      let sequence = 1;
      let reasoningText = "";
      for (let i = 0; i < 15; i += 1) {
        reasoningText += `Reasoning step ${i}: inspecting module boundaries and streaming delta invariants.\n`;
        const done = i === 14;
        const at = atMs(i * 50);
        batches.push([
          eventItem(sequence++, {
            type: "turn-item.updated",
            occurredAt: at,
            payload: reasoningItem(reasoningText, {
              streaming: !done,
              status: done ? "completed" : "running",
              completedAt: done ? at : null,
              updatedAt: at,
            }),
          }),
        ]);
      }
      const toolAt = atMs(800);
      batches.push([
        eventItem(sequence++, {
          type: "turn-item.updated",
          occurredAt: toolAt,
          payload: {
            ...ITEM_BASE,
            id: TurnItemId.make("item-tool-delta-test"),
            type: "command_execution",
            runId: RUN_ID,
            nodeId: NODE_ID,
            ordinal: 2,
            title: "Check tests",
            input: "vp test run",
            exitCode: 0,
            startedAt: toolAt,
            completedAt: toolAt,
            updatedAt: toolAt,
          },
        }),
      ]);
      let replyText = "";
      for (let i = 0; i < 50; i += 1) {
        replyText +=
          `Paragraph ${i}: streaming incremental text deltas eliminates quadratic prefix ` +
          `retransmissions and fuses mirrored assistant records into one compact wire update.\n`;
        const done = i === 49;
        const at = atMs(1_000 + i * 50);
        batches.push([
          eventItem(sequence++, {
            type: "message.updated",
            occurredAt: at,
            payload: messagePayload(replyText, { streaming: !done, updatedAt: at }),
          }),
          eventItem(sequence++, {
            type: "turn-item.updated",
            occurredAt: at,
            payload: replyItem(replyText, {
              streaming: !done,
              status: done ? "completed" : "running",
              completedAt: done ? at : null,
              updatedAt: at,
            }),
          }),
        ]);
      }
      let planText = "";
      for (let i = 0; i < 10; i += 1) {
        planText += `- Step ${i}: verify contract codec, server encoder, and client reducer alignment.\n`;
        const done = i === 9;
        const at = atMs(4_000 + i * 50);
        batches.push([
          eventItem(sequence++, {
            type: "plan.updated",
            occurredAt: at,
            payload: planPayload(planText, done ? "active" : "draft"),
          }),
          eventItem(sequence++, {
            type: "turn-item.updated",
            occurredAt: at,
            payload: {
              ...ITEM_BASE,
              id: PLAN_ITEM_ID,
              type: "proposed_plan",
              runId: RUN_ID,
              nodeId: NODE_ID,
              ordinal: 4,
              status: done ? "completed" : "running",
              completedAt: done ? at : null,
              updatedAt: at,
              planId: PLAN_ID,
              markdown: planText,
              streaming: !done,
            },
          }),
        ]);
      }
      const initial = makeProjection(0);
      const { legacyItems, deltaItems, legacyWire, deltaWire } = yield* compareStreams(batches);
      expect(applyWireStream(initial, deltaWire.decoded)).toEqual(
        applyWireStream(initial, legacyWire.decoded),
      );
      expect(deltaWire.decoded.some((item) => item.kind === "text-delta")).toBe(true);
      expect(legacyWire.decoded.every((item) => item.kind === "event")).toBe(true);
      expect(deltaItems.length).toBeLessThan(legacyItems.length);
      expect(1 - deltaWire.bytes / legacyWire.bytes).toBeGreaterThanOrEqual(0.8);
    }),
  );

  it.effect(
    "falls back on non-prefix edits, metadata changes, equal clones, and non-completed endings",
    () =>
      Effect.gen(function* () {
        const [t1, t2, t3, t4, t5] = [50, 100, 150, 200, 250].map(atMs);
        const nowClone = DateTime.makeUnsafe(DateTime.toEpochMillis(NOW));
        const nativeRef = (nativeId: string) => ({
          driver: CODEX_DRIVER,
          nativeId,
          strength: "strong" as const,
        });
        const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = [
          [
            eventItem(1, { type: "message.updated", payload: messagePayload("Hello") }),
            eventItem(2, {
              type: "turn-item.updated",
              payload: {
                ...replyItem("Hello", { phase: "commentary" }),
                nativeItemRef: nativeRef("n1"),
              },
            }),
            eventItem(3, { type: "plan.updated", payload: planPayload("Plan A") }),
          ],
          // Fresh equal nativeItemRef and cloned DateTime still emit fused text-delta + plan delta.
          [
            eventItem(4, {
              type: "message.updated",
              occurredAt: t1!,
              payload: {
                ...messagePayload("Hello world", { updatedAt: t1! }),
                createdAt: nowClone,
              },
            }),
            eventItem(5, {
              type: "turn-item.updated",
              occurredAt: t1!,
              payload: {
                ...replyItem("Hello world", { phase: "commentary", updatedAt: t1! }),
                startedAt: nowClone,
                nativeItemRef: nativeRef("n1"),
              },
            }),
            eventItem(6, {
              type: "plan.updated",
              occurredAt: t1!,
              payload: planPayload("Plan A+"),
            }),
          ],
          // Same-length rewrite, phase/nativeRef change, and new plan field all fall back.
          [
            eventItem(7, {
              type: "message.updated",
              occurredAt: t2!,
              payload: {
                ...messagePayload("HELLO WORLD", { updatedAt: t2! }),
                createdAt: nowClone,
              },
            }),
            eventItem(8, {
              type: "turn-item.updated",
              occurredAt: t2!,
              payload: {
                ...replyItem("HELLO WORLD", { phase: "final_answer", updatedAt: t2! }),
                startedAt: nowClone,
                nativeItemRef: nativeRef("n2"),
              },
            }),
            eventItem(9, {
              type: "plan.updated",
              occurredAt: t2!,
              payload: { ...planPayload("Plan A+!"), detailInTurnItem: true },
            }),
          ],
          // Added optional field forces fallback; matching follow-up resumes delta encoding.
          [
            eventItem(10, {
              type: "message.updated",
              occurredAt: t3!,
              payload: {
                ...messagePayload("HELLO WORLD!", { updatedAt: t3! }),
                workflowScript: true,
              },
            }),
          ],
          [
            eventItem(11, {
              type: "message.updated",
              occurredAt: t4!,
              payload: {
                ...messagePayload("HELLO WORLD!!", { updatedAt: t4! }),
                workflowScript: true,
              },
            }),
          ],
          // Terminal interrupted status completes message via delta and falls back turn-item deduped.
          [
            eventItem(12, {
              type: "message.updated",
              occurredAt: t5!,
              payload: {
                ...messagePayload("HELLO WORLD!!", { streaming: false, updatedAt: t5! }),
                workflowScript: true,
              },
            }),
            eventItem(13, {
              type: "turn-item.updated",
              occurredAt: t5!,
              payload: {
                ...replyItem("HELLO WORLD!!", {
                  phase: "final_answer",
                  streaming: false,
                  status: "interrupted",
                  completedAt: t5!,
                  updatedAt: t5!,
                }),
                startedAt: nowClone,
                nativeItemRef: nativeRef("n2"),
              },
            }),
          ],
        ];
        const { deltaItems, legacyWire, deltaWire } = yield* compareStreams(batches);
        expect(applyWireStream(makeProjection(0), deltaWire.decoded)).toEqual(
          applyWireStream(makeProjection(0), legacyWire.decoded),
        );
        expect(
          deltaItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
        ).toEqual([
          ["event", 1],
          ["event", 2],
          ["event", 3],
          ["text-delta", 5],
          ["text-delta", 6],
          ["event", 7],
          ["event", 8],
          ["event", 9],
          ["event", 10],
          ["text-delta", 11],
          ["text-delta", 12],
          ["event", 13],
        ]);
        const finalItem = deltaItems.at(-1);
        expect(
          finalItem?.kind === "event" &&
            finalItem.event.type === "turn-item.updated" &&
            finalItem.event.payload.type === "assistant_message"
            ? finalItem.event.payload.textOmitted
            : undefined,
        ).toBe(true);
      }),
  );

  it.effect(
    "seeds from snapshots, resets across replacements, and keeps synchronized chunk boundaries",
    () =>
      Effect.gen(function* () {
        const initialMessage = messagePayload("Start");
        const initialReply = replyItem("Start", { ordinal: 1 });
        const initialReasoning = reasoningItem("Step 1", { ordinal: 2 });
        const firstSnapshot = buildBoundedThreadStreamSnapshot({
          snapshotSequence: 10,
          projection: {
            ...makeProjection(0),
            messages: [initialMessage],
            turnItems: [initialReply, initialReasoning],
            visibleTurnItems: [initialReply, initialReasoning].map((item, position) => ({
              position,
              visibility: "local" as const,
              sourceThreadId: THREAD_ID,
              sourceItemId: item.id,
              item,
            })),
          },
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
        });
        const resetSnapshot = buildBoundedThreadStreamSnapshot({
          snapshotSequence: 20,
          projection: makeProjection(0),
          compactTurnItems: true,
          dedupeBodies: true,
          compactIds: true,
        });
        const [t1, t2] = [50, 100].map(atMs);
        const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = [
          [firstSnapshot, { kind: "synchronized" }],
          [
            eventItem(11, {
              type: "message.updated",
              occurredAt: t1!,
              payload: messagePayload("Start + more", { updatedAt: t1! }),
            }),
            eventItem(12, {
              type: "turn-item.updated",
              occurredAt: t1!,
              payload: replyItem("Start + more", { ordinal: 1, updatedAt: t1! }),
            }),
            eventItem(13, {
              type: "turn-item.updated",
              occurredAt: t1!,
              payload: reasoningItem("Step 1 -> Step 2", { ordinal: 2, updatedAt: t1! }),
            }),
            { kind: "synchronized" },
          ],
          [resetSnapshot],
          [
            eventItem(21, {
              type: "message.updated",
              occurredAt: t2!,
              payload: messagePayload("Start + more + after reset", { updatedAt: t2! }),
            }),
          ],
        ];
        const { deltaItems, legacyWire, deltaWire } = yield* compareStreams(batches);
        const legacyReset = legacyWire.decoded.findIndex(
          (i) => i.kind === "snapshot" && i.snapshotSequence === 20,
        );
        const deltaReset = deltaWire.decoded.findIndex(
          (i) => i.kind === "snapshot" && i.snapshotSequence === 20,
        );
        expect(applyWireStream(makeProjection(0), deltaWire.decoded.slice(0, deltaReset))).toEqual(
          applyWireStream(makeProjection(0), legacyWire.decoded.slice(0, legacyReset)),
        );
        expect(applyWireStream(makeProjection(0), deltaWire.decoded)).toEqual(
          applyWireStream(makeProjection(0), legacyWire.decoded),
        );
        expect(deltaItems.map((item) => item.kind)).toEqual([
          "snapshot",
          "synchronized",
          "text-delta",
          "text-delta",
          "synchronized",
          "snapshot",
          "event",
        ]);

        const chunks = yield* Stream.runCollect(
          chunkedStream(batches.slice(0, 2)).pipe(
            withLiveTextDeltas,
            Stream.map(makeLiveBodyDeduper()),
            Stream.chunks,
          ),
        );
        expect(chunks.map((chunk) => chunk.map((item) => item.kind))).toEqual([
          ["snapshot", "synchronized"],
          ["text-delta", "text-delta", "synchronized"],
        ]);
      }),
  );

  it.effect("evicts old streaming entries once bounded memory is exceeded", () =>
    Effect.gen(function* () {
      const batches: Array<ReadonlyArray<OrchestrationV2ThreadStreamItem>> = Array.from(
        { length: 36 },
        (_, i) => [
          eventItem(i + 1, {
            type: "turn-item.updated",
            payload: reasoningItem(`item-${i}`, {
              id: TurnItemId.make(`reasoning-${i}`),
              ordinal: i + 1,
            }),
          }),
        ],
      );
      batches.push([
        eventItem(37, {
          type: "turn-item.updated",
          payload: reasoningItem("item-0 appended", {
            id: TurnItemId.make("reasoning-0"),
            ordinal: 1,
          }),
        }),
        eventItem(38, {
          type: "turn-item.updated",
          payload: reasoningItem("item-35 appended", {
            id: TurnItemId.make("reasoning-35"),
            ordinal: 36,
          }),
        }),
      ]);
      const items = yield* Stream.runCollect(chunkedStream(batches).pipe(withLiveTextDeltas));
      expect(items.slice(-2).map((item) => item.kind)).toEqual(["event", "text-delta"]);
    }),
  );
});
