import { describe, expect, it } from "vite-plus/test";
import {
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";

import {
  applyOrchestrationV2ProjectionEvent,
  applyOrchestrationV2ThreadTextDelta,
  getProjectionArrayReplacementIndex,
  restoreCachedProjectionVisibility,
} from "./orchestrationV2Projection.ts";
import { v2Now, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";

const now = v2Now;
const later = DateTime.makeUnsafe("2026-06-20T00:00:01.000Z");
const laterStill = DateTime.makeUnsafe("2026-06-20T01:00:00.000Z");
const threadId = v2ThreadId;
const runId = RunId.make("run-reducer");
const run = {
  id: runId,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make("message-reducer"),
  rootNodeId: null,
  activeAttemptId: null,
  status: "completed",
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
} satisfies OrchestrationV2Run;
const baseItem = {
  threadId,
  runId,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
};
const commandItem = (id: string, output = "done", ordinal = 1): OrchestrationV2TurnItem => ({
  ...baseItem,
  id: TurnItemId.make(id),
  ordinal,
  type: "command_execution",
  input: "pwd",
  output,
  exitCode: 0,
});
const localRow = (item: OrchestrationV2TurnItem, position: number) => ({
  position,
  visibility: "local" as const,
  sourceThreadId: threadId,
  sourceItemId: item.id,
  item,
});
const withVisible = (
  p: OrchestrationV2ThreadProjection,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  runs: ReadonlyArray<OrchestrationV2Run> = p.runs,
): OrchestrationV2ThreadProjection => ({
  ...p,
  runs,
  turnItems: items,
  visibleTurnItems: items.map(localRow),
});
const makeEvent = (
  type: OrchestrationV2DomainEvent["type"],
  payload: unknown,
  id = `event-${type}`,
  occurredAt = now,
) => ({ id, type, threadId, occurredAt, payload }) as OrchestrationV2DomainEvent;
const makeMessage = (
  id: MessageId,
  text: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id,
  threadId,
  runId,
  nodeId: null,
  role: "assistant",
  text,
  attachments: [],
  streaming: false,
  createdBy: "agent",
  creationSource: "provider",
  createdAt: now,
  updatedAt: now,
  ...overrides,
});

describe("applyOrchestrationV2ProjectionEvent", () => {
  it("keeps updatedAt stable for PR syncs and provider-session lifecycle events, and updates on archive", () => {
    const link = (n: number) => ({
      host: "github.com",
      repository: "org/repo",
      number: n,
      url: `https://github.com/org/repo/pull/${n}`,
      source: "manual" as const,
      linkedAt: DateTime.formatIso(now),
      snapshot: null,
      stack: null,
    });
    const links = [link(1), link(2)];
    const withLinks = { ...v2Projection, thread: { ...v2Projection.thread, pullRequests: links } };
    const updated = { ...links[1]!, source: "agent" as const };
    const prNext = applyOrchestrationV2ProjectionEvent(
      withLinks,
      makeEvent("thread.pull-request-link-updated", updated, "compact", laterStill),
    );
    expect(prNext?.thread.pullRequests).toEqual([links[0], updated]);
    expect(prNext?.thread.pullRequests?.[0]).toBe(links[0]);
    expect(prNext?.updatedAt).toEqual(withLinks.updatedAt);

    expect(
      applyOrchestrationV2ProjectionEvent(
        v2Projection,
        makeEvent("thread.pull-request-synced", v2Projection.thread, "bg", laterStill),
      )?.updatedAt,
    ).toEqual(v2Projection.thread.updatedAt);

    const attached = applyOrchestrationV2ProjectionEvent(
      v2Projection,
      makeEvent(
        "provider-session.attached",
        {
          id: "ps-1",
          driver: "codex",
          providerInstanceId: v2Projection.thread.providerInstanceId,
          status: "ready",
          cwd: "/repo",
          model: null,
          capabilities: {},
        },
        "att",
        laterStill,
      ),
    );
    expect([attached?.updatedAt, attached?.providerSessions.length]).toEqual([
      v2Projection.updatedAt,
      1,
    ]);
    const detached = applyOrchestrationV2ProjectionEvent(
      attached,
      makeEvent("provider-session.detached", { providerSessionId: "ps-1" }, "det", laterStill),
    );
    expect([detached?.updatedAt, detached?.providerSessions.length]).toEqual([
      v2Projection.updatedAt,
      0,
    ]);

    const archived = applyOrchestrationV2ProjectionEvent(
      v2Projection,
      makeEvent(
        "thread.archived",
        { ...v2Projection.thread, archivedAt: laterStill, updatedAt: laterStill },
        "arch",
        laterStill,
      ),
    );
    expect([archived?.thread.archivedAt, archived?.updatedAt]).toEqual([laterStill, laterStill]);
  });

  it("replaces, inserts, and moves visible turn items by ordinal while keeping deferredWork and inherited rows", () => {
    const deferredWork = { cursor: "remaining", itemCount: 100, lastOrdinal: 101 };
    const first = { ...commandItem("item-first", "first"), deferredWork };
    const second = commandItem("item-second", "second");
    const updated = commandItem("item-first", "streamed");
    const p1 = withVisible(v2Projection, [first, second], [run]);
    const r1 = applyOrchestrationV2ProjectionEvent(
      p1,
      makeEvent("turn-item.updated", updated, "upd"),
    );
    expect(r1?.visibleTurnItems[0]?.item).toEqual({ ...updated, deferredWork });
    expect(r1?.visibleTurnItems[1]).toBe(p1.visibleTurnItems[1]);

    const inherited = {
      ...commandItem("item-inherited", "parent", 0),
      threadId: ThreadId.make("parent"),
    };
    const items = [
      commandItem("item-a", "a", 1),
      commandItem("item-b", "b", 2),
      commandItem("item-c", "c", 2),
    ];
    const rows = [
      {
        position: 0,
        visibility: "inherited" as const,
        sourceThreadId: inherited.threadId,
        sourceItemId: inherited.id,
        item: inherited,
      },
      ...items.map((item, i) => localRow(item, i + 1)),
    ];
    const moved = commandItem("item-a", "moved", 2);
    const r2 = applyOrchestrationV2ProjectionEvent(
      { ...v2Projection, runs: [run], turnItems: items, visibleTurnItems: rows },
      makeEvent("turn-item.updated", moved, "move"),
    );
    expect(r2?.visibleTurnItems.map((r) => [r.item.id, r.position])).toEqual([
      ["item-inherited", 0],
      ["item-a", 1],
      ["item-b", 2],
      ["item-c", 3],
    ]);
    expect(r2?.visibleTurnItems[0]).toBe(rows[0]);
    const r3 = applyOrchestrationV2ProjectionEvent(
      r2,
      makeEvent("turn-item.updated", commandItem("item-a", "later", 3), "later"),
    );
    expect(r3?.visibleTurnItems.map((r) => [r.item.id, r.position])).toEqual([
      ["item-inherited", 0],
      ["item-b", 1],
      ["item-c", 2],
      ["item-a", 3],
    ]);

    const rolled = applyOrchestrationV2ProjectionEvent(
      {
        ...v2Projection,
        runs: [run],
        turnItems: [second],
        visibleTurnItems: [rows[0]!, localRow(second, 1)],
      },
      makeEvent("run.updated", { ...run, status: "rolled_back" }, "rb"),
    );
    expect(rolled?.visibleTurnItems).toEqual([rows[0]]);
  });

  it("handles partial timelines and requeued steer visibility across server orderings", () => {
    const queuedRunId = RunId.make("run-queued");
    const steerRunId = RunId.make("run-steer");
    const queuedRun = { ...run, id: queuedRunId, ordinal: 2, status: "queued" } as const;
    const steerRun = { ...run, id: steerRunId, ordinal: 3, status: "completed" } as const;
    const ri = (id: string, rid: RunId, ord: number) => ({
      ...commandItem(id, id, ord),
      runId: rid,
    });
    const steerItems = [ri("s1", steerRunId, 3_000_001), ri("s2", steerRunId, 3_000_002)];
    let p: OrchestrationV2ThreadProjection | null = withVisible(v2Projection, steerItems, [
      run,
      queuedRun,
      steerRun,
    ]);
    let watermark = 3_000_002;
    for (const ev of [
      makeEvent("turn-item.updated", ri("q1", queuedRunId, 2_000_001), "e1"),
      makeEvent("run.updated", { ...queuedRun, status: "running" }, "e2"),
      makeEvent("turn-item.updated", ri("q2", queuedRunId, 2_000_002), "e3"),
      makeEvent("run.updated", { ...queuedRun, status: "completed" }, "e4"),
    ]) {
      p = applyOrchestrationV2ProjectionEvent(p, ev, {
        partialTimeline: true,
        latestLocalTurnOrdinal: watermark,
      });
      if (ev.type === "turn-item.updated") watermark = Math.max(watermark, ev.payload.ordinal);
    }
    expect(p?.visibleTurnItems.map((r) => r.item.id)).toEqual(["q1", "q2", "s1", "s2"]);

    const basePartial = withVisible(
      v2Projection,
      [ri("f", steerRunId, 3_000_001), ri("l", steerRunId, 3_000_003)],
      [run, steerRun],
    );
    expect(
      applyOrchestrationV2ProjectionEvent(
        basePartial,
        makeEvent("turn-item.updated", ri("in", steerRunId, 3_000_002), "in"),
        { partialTimeline: true, latestLocalTurnOrdinal: 3_000_003 },
      )?.visibleTurnItems.map((r) => r.item.id),
    ).toEqual(["f", "in", "l"]);
    expect(
      applyOrchestrationV2ProjectionEvent(
        basePartial,
        makeEvent("turn-item.updated", ri("out", runId, 3_000_002), "out"),
        { partialTimeline: true, latestLocalTurnOrdinal: 3_000_003 },
      ),
    ).toBe(basePartial);

    const steer: OrchestrationV2TurnItem = {
      ...baseItem,
      id: TurnItemId.make("steer"),
      ordinal: 101,
      type: "user_message",
      messageId: MessageId.make("m-steer"),
      inputIntent: "steer",
      text: "steer",
      attachments: [],
      createdBy: "user",
      creationSource: "web",
    };
    const reply = commandItem("reply", "reply", 102);
    const applyAll = (
      proj: OrchestrationV2ThreadProjection | null,
      evs: ReadonlyArray<OrchestrationV2DomainEvent>,
      opts?: Parameters<typeof applyOrchestrationV2ProjectionEvent>[2],
    ) => evs.reduce((acc, ev) => applyOrchestrationV2ProjectionEvent(acc, ev, opts), proj);
    const ids = (proj: OrchestrationV2ThreadProjection | null) =>
      proj?.visibleTurnItems.map((r) => r.item.id);
    const accepted = applyAll(v2Projection, [
      makeEvent("run.updated", { ...run, status: "running" }),
      makeEvent("turn-item.updated", steer),
      makeEvent("turn-item.updated", reply),
    ]);
    const requeued = applyAll(accepted, [
      makeEvent("run.updated", { ...queuedRun, startedAt: null }),
      makeEvent("turn-item.updated", {
        ...steer,
        runId: queuedRunId,
        inputIntent: "queued_turn",
        status: "pending",
        startedAt: null,
        completedAt: null,
      }),
    ]);
    expect(ids(requeued)).toEqual([reply.id]);
    const starting = makeEvent("run.updated", {
      ...queuedRun,
      startedAt: null,
      status: "starting",
    });
    const dispatched = makeEvent("turn-item.updated", {
      ...steer,
      runId: queuedRunId,
      inputIntent: "queued_turn",
    });
    expect(ids(applyAll(requeued, [dispatched, starting]))).toEqual([steer.id, reply.id]);
    expect(ids(applyAll(requeued, [starting, dispatched]))).toEqual([steer.id, reply.id]);
    const delivered = applyAll(requeued, [dispatched, starting])!;
    expect(restoreCachedProjectionVisibility(delivered)).toBe(delivered);
    expect(
      restoreCachedProjectionVisibility({
        ...delivered,
        visibleTurnItems: requeued!.visibleTurnItems,
      }),
    ).toEqual(delivered);
    const bounded = {
      ...requeued!,
      turnItems: requeued!.turnItems.filter((i) => i.id !== steer.id),
    };
    const partial = { partialTimeline: true, latestLocalTurnOrdinal: reply.ordinal };
    const failed = makeEvent("run.updated", { ...queuedRun, startedAt: null, status: "failed" });
    const retained = applyAll(
      bounded,
      [
        makeEvent("turn-item.updated", {
          ...steer,
          runId: queuedRunId,
          inputIntent: "queued_turn",
          status: "failed",
          startedAt: null,
        }),
      ],
      partial,
    );
    expect(ids(applyAll(retained, [failed], partial))).toEqual([steer.id, reply.id]);
    expect(ids(applyAll(bounded, [failed], partial))).toEqual([reply.id]);
  });

  it("avoids O(n) scans for streaming replacements, restores deduped bodies, and tracks active providerThread", () => {
    let runReads = 0;
    let ordinalReads = 0;
    let positionReads = 0;
    const runs = Array.from({ length: 100 }, (_, i) => ({
      ...run,
      get id() {
        runReads++;
        return RunId.make(`run-${i}`);
      },
    }));
    const items = Array.from({ length: 100 }, (_, i) => ({
      ...commandItem(`item-${i}`, "before", i),
      get ordinal() {
        ordinalReads++;
        return i;
      },
    }));
    const rows = items.map((item, i) => ({
      item,
      get position() {
        positionReads++;
        return i;
      },
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
    }));
    const replacement = commandItem("item-99", "after", 99);
    const next = applyOrchestrationV2ProjectionEvent(
      { ...v2Projection, runs, turnItems: items, visibleTurnItems: rows },
      makeEvent("turn-item.updated", replacement, "stream"),
    );
    expect([next?.visibleTurnItems.at(-1)?.item, next?.visibleTurnItems[0]]).toEqual([
      replacement,
      rows[0],
    ]);
    expect(runReads).toBeLessThanOrEqual(100);
    expect(ordinalReads).toBeLessThanOrEqual(2);
    expect(positionReads).toBeLessThanOrEqual(2);

    const msgId = MessageId.make("m-dedup");
    const subId = NodeId.make("n-sub");
    const reply = {
      ...commandItem("r-dedup", "", 400),
      type: "assistant_message",
      messageId: msgId,
      text: "the full reply",
      streaming: false,
    } as unknown as OrchestrationV2TurnItem;
    const subagent = {
      id: subId,
      threadId,
      runId,
      parentNodeId: NodeId.make("root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: "codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "the task brief",
      title: null,
      model: null,
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as OrchestrationV2ThreadProjection["subagents"][number];
    const dedupProj = {
      ...v2Projection,
      runs: [run],
      messages: [makeMessage(msgId, "the full reply")],
      subagents: [subagent],
    };
    expect(
      applyOrchestrationV2ProjectionEvent(
        dedupProj,
        makeEvent("turn-item.updated", { ...reply, text: "", textOmitted: true }),
        { partialTimeline: true, latestLocalTurnOrdinal: 300 },
      )?.turnItems,
    ).toEqual([reply]);
    expect(
      applyOrchestrationV2ProjectionEvent(
        dedupProj,
        makeEvent("subagent.updated", {
          ...subagent,
          prompt: "",
          promptOmitted: true,
          progress: "step 2",
        }),
      )?.subagents,
    ).toEqual([{ ...subagent, progress: "step 2" }]);

    const pt = (id: string, over: Partial<OrchestrationV2ProviderThread> = {}) =>
      ({
        id: ProviderThreadId.make(id),
        driver: "codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        ...over,
      }) as OrchestrationV2ProviderThread;
    const p1 = applyOrchestrationV2ProjectionEvent(
      v2Projection,
      makeEvent("provider-thread.updated", pt("pt-1")),
    );
    expect(
      applyOrchestrationV2ProjectionEvent(p1, makeEvent("provider-thread.updated", pt("pt-2")))
        ?.thread.activeProviderThreadId,
    ).toBe(ProviderThreadId.make("pt-2"));
    expect(
      applyOrchestrationV2ProjectionEvent(
        v2Projection,
        makeEvent(
          "provider-thread.updated",
          pt("pt-q", { status: "not_loaded", firstRunOrdinal: null }),
        ),
      )?.thread.activeProviderThreadId,
    ).toBeNull();
    expect(
      applyOrchestrationV2ProjectionEvent(
        v2Projection,
        makeEvent("provider-thread.updated", pt("pt-f", { appThreadId: ThreadId.make("other") })),
      )?.thread.activeProviderThreadId,
    ).toBeNull();
  });
});

describe("applyOrchestrationV2ThreadTextDelta and compacted reasoning", () => {
  const messageId = MessageId.make("msg-delta");
  const replyId = TurnItemId.make("item-reply-delta");
  const reasoningId = TurnItemId.make("item-reasoning-delta");
  const planId = PlanId.make("plan-delta");
  const planItemId = TurnItemId.make("item-plan-delta");
  const sBase = { ...baseItem, status: "running" as const, completedAt: null };
  const sReply: OrchestrationV2TurnItem = {
    ...sBase,
    id: replyId,
    type: "assistant_message",
    ordinal: 1,
    messageId,
    text: "Hel",
    streaming: true,
  };
  const sReason: OrchestrationV2TurnItem = {
    ...sBase,
    id: reasoningId,
    type: "reasoning",
    ordinal: 2,
    text: "Think",
    streaming: true,
    deferredWork: { cursor: "w1", itemCount: 5, lastOrdinal: 2 },
  };
  const sPlanItem: OrchestrationV2TurnItem = {
    ...sBase,
    id: planItemId,
    type: "proposed_plan",
    nodeId: NodeId.make("np"),
    ordinal: 3,
    planId,
    markdown: "# Plan",
    streaming: true,
  };
  const base = withVisible(
    {
      ...v2Projection,
      messages: [makeMessage(messageId, "Hel", { streaming: true })],
      plans: [
        {
          id: planId,
          threadId,
          runId,
          nodeId: NodeId.make("np"),
          status: "draft",
          kind: "proposed_plan",
          markdown: "# Plan",
        },
      ],
    },
    [sReply, sReason, sPlanItem],
    [{ ...run, status: "running", completedAt: null }],
  );

  it("applies fused message/reasoning/plan deltas with O(1) hints and rejects mismatches safely", () => {
    const mid = applyOrchestrationV2ThreadTextDelta(base, {
      kind: "text-delta",
      sequence: 10,
      target: "message",
      id: messageId,
      mirrorItemId: replyId,
      offset: 3,
      chunk: "lo",
      occurredAt: later,
      updatedAt: now,
      mirrorUpdatedAt: later,
    })!;
    expect(mid.messages[0]).toMatchObject({ text: "Hello", streaming: true, updatedAt: now });
    expect(mid.turnItems[0]).toMatchObject({ text: "Hello", status: "running", updatedAt: later });
    expect(getProjectionArrayReplacementIndex(base.messages, mid.messages)).toBe(0);
    expect(getProjectionArrayReplacementIndex(base.visibleTurnItems, mid.visibleTurnItems)).toBe(0);
    const done = applyOrchestrationV2ThreadTextDelta(mid, {
      kind: "text-delta",
      sequence: 11,
      target: "message",
      id: messageId,
      mirrorItemId: replyId,
      offset: 5,
      chunk: "!",
      occurredAt: laterStill,
      done: true,
    })!;
    expect([done.messages[0]?.streaming, done.turnItems[0]?.status]).toEqual([false, "completed"]);

    const rDone = applyOrchestrationV2ThreadTextDelta(base, {
      kind: "text-delta",
      sequence: 12,
      target: "turn-item",
      id: reasoningId,
      offset: 5,
      chunk: "ing...",
      occurredAt: later,
      done: true,
    })!;
    expect(rDone.turnItems[1]).toMatchObject({
      text: "Thinking...",
      status: "completed",
      deferredWork: sReason.deferredWork,
    });
    const pDone = applyOrchestrationV2ThreadTextDelta(rDone, {
      kind: "text-delta",
      sequence: 13,
      target: "plan",
      id: planId,
      mirrorItemId: planItemId,
      offset: 6,
      chunk: "\n1. Ship",
      occurredAt: laterStill,
    })!;
    expect(
      pDone.plans[0] && "markdown" in pDone.plans[0] ? pDone.plans[0].markdown : undefined,
    ).toBe("# Plan\n1. Ship");

    const bad = {
      ...base,
      turnItems: [sReply, { ...sReason, text: "Thi" }, sPlanItem],
      visibleTurnItems: base.visibleTurnItems.map((r) =>
        r.sourceItemId === reasoningId ? { ...r, item: { ...sReason, text: "Thi" } } : r,
      ),
    };
    expect(
      applyOrchestrationV2ThreadTextDelta(null, {
        kind: "text-delta",
        sequence: 1,
        target: "message",
        id: messageId,
        offset: 0,
        chunk: "x",
        occurredAt: later,
      }),
    ).toBeNull();
    expect(
      applyOrchestrationV2ThreadTextDelta(base, {
        kind: "text-delta",
        sequence: 2,
        target: "message",
        id: messageId,
        offset: 99,
        chunk: "!",
        occurredAt: later,
      }),
    ).toBeNull();
    expect(
      applyOrchestrationV2ThreadTextDelta(bad, {
        kind: "text-delta",
        sequence: 3,
        target: "message",
        id: messageId,
        mirrorItemId: reasoningId,
        offset: 3,
        chunk: "!",
        occurredAt: later,
      }),
    ).toBeNull();
    expect(
      applyOrchestrationV2ThreadTextDelta(
        { ...base, messages: [makeMessage(messageId, "Hel")] },
        {
          kind: "text-delta",
          sequence: 4,
          target: "message",
          id: messageId,
          offset: 3,
          chunk: "!",
          occurredAt: later,
        },
      ),
    ).toBeNull();
  });

  it("preserves pending background task refs across partial updates and settles compacted reasoning", () => {
    const bgRunId = RunId.make("run-bg");
    const activeRunId = RunId.make("run-active");
    const bgMsgId = MessageId.make("msg-bg");
    const streamMsgId = MessageId.make("msg-stream");
    const bgCmd: OrchestrationV2TurnItem = {
      ...sBase,
      id: TurnItemId.make("bg-cmd"),
      runId: bgRunId,
      nativeItemRef: {
        driver: ProviderDriverKind.make("claudeAgent"),
        nativeId: "bg_task_1",
        strength: "strong",
      },
      ordinal: 1,
      title: "tail",
      type: "command_execution",
      input: "tail",
    };
    const sItem: OrchestrationV2TurnItem = {
      ...sBase,
      id: TurnItemId.make("stream-item"),
      runId: activeRunId,
      ordinal: 2,
      type: "assistant_message",
      messageId: streamMsgId,
      text: "Working",
      streaming: true,
    };
    const proj = withVisible(
      {
        ...base,
        providerThreads: [
          {
            id: ProviderThreadId.make("pt-bg"),
            driver: ProviderDriverKind.make("claudeAgent"),
            providerInstanceId: base.thread.providerInstanceId,
            providerSessionId: null,
            appThreadId: threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 2,
            handoffIds: [],
            forkedFrom: null,
            pendingBackgroundTasks: [{ kind: "command", taskId: "bg_task_1", runId: bgRunId }],
            contextUsage: null,
            nativeMetadata: null,
            goal: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        messages: [
          makeMessage(bgMsgId, "Started", { runId: bgRunId }),
          makeMessage(streamMsgId, "Working", { runId: activeRunId, streaming: true }),
        ],
      },
      [bgCmd, sItem],
    );
    const settled = applyOrchestrationV2ProjectionEvent(
      proj,
      {
        id: EventId.make("ev-bg"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: { ...bgCmd, status: "completed", exitCode: 0, completedAt: now },
      },
      { partialTimeline: true, latestLocalTurnOrdinal: 2 },
    )!;
    const afterDelta = applyOrchestrationV2ThreadTextDelta(
      settled,
      {
        kind: "text-delta",
        sequence: 10,
        target: "message",
        id: streamMsgId,
        mirrorItemId: sItem.id,
        offset: 7,
        chunk: " on it",
        occurredAt: now,
        done: true,
      },
      { partialTimeline: true, latestLocalTurnOrdinal: 2 },
    )!;
    expect(afterDelta.messages.map((m) => [m.id, m.text])).toEqual([
      [bgMsgId, "Started"],
      [streamMsgId, "Working on it"],
    ]);
    expect(afterDelta.turnItems.find((i) => i.id === bgCmd.id)?.nativeItemRef?.nativeId).toBe(
      "bg_task_1",
    );

    const streamed = `**Old heading**\n\n${"Trace. ".repeat(10)}`;
    for (const [preview, expected] of [
      ["**Old heading**\nTrace…", streamed],
      ["**New heading**\nTrace…", "**New heading**\nTrace…"],
    ] as const) {
      const sr: OrchestrationV2TurnItem = {
        ...sBase,
        id: reasoningId,
        ordinal: 10,
        type: "reasoning",
        text: streamed,
        streaming: true,
      };
      const p1 = applyOrchestrationV2ProjectionEvent(
        v2Projection,
        makeEvent("turn-item.updated", sr, "rs"),
      );
      const p2 = applyOrchestrationV2ProjectionEvent(
        p1,
        makeEvent(
          "turn-item.updated",
          {
            ...sr,
            status: "completed",
            completedAt: now,
            text: preview,
            textOmitted: true,
            streaming: false,
          },
          "rd",
        ),
      );
      const item = p2?.turnItems.find((i) => i.id === reasoningId);
      expect(item?.type === "reasoning" ? item.text : undefined).toBe(expected);
    }
  });
});
