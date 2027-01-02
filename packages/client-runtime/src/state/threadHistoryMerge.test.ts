import {
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";
import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
  resolveThreadHistoryPrefetchDistance,
  THREAD_HISTORY_LOAD_START_TIMEOUT_MS,
  THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS,
  THREAD_HISTORY_SETTLE_TIMEOUT_MS,
  transitionThreadHistoryAutoLoad,
  type ThreadHistoryAutoLoadBoundary,
  type ThreadHistoryAutoLoadState,
  type ThreadHistoryAutoLoadViewport,
} from "./threadHistoryAutoLoad.ts";
import {
  applyHistoryRangeMeta,
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  EMPTY_THREAD_HISTORY_META,
  historyGapSeamsByRow,
  MAX_AUTO_CONTINUE_HISTORY_BYTES,
  MAX_AUTO_CONTINUE_HISTORY_ITEMS,
  MAX_AUTO_CONTINUE_HISTORY_PAGES,
  mergeOlderHistoryIntoProjection,
  mergeOlderMessagesIntoProjection,
  mergeOlderSubagentsIntoProjection,
  mergeRestoredHistoryMessagesIntoProjection,
  nextEarlierHistoryContinuationBudget,
  type ThreadHistoryMeta,
} from "./threadHistoryMerge.ts";
import { derivePendingThreadRequests } from "./threadRequests.ts";

const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const atSeconds = (s: number) =>
  DateTime.makeUnsafe(`2026-06-20T00:00:${String(s).padStart(2, "0")}.000Z`);

const row = (index: number) => {
  const id = TurnItemId.make(`item-${index}`);
  return {
    position: index,
    visibility: "local" as const,
    sourceThreadId: v2ThreadId,
    sourceItemId: id,
    item: {
      id,
      type: "command_execution" as const,
      threadId: v2ThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: "completed" as const,
      title: `Command ${index}`,
      input: `cmd-${index}`,
      output: `out-${index}`,
      exitCode: 0,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    },
  };
};

const makeRun = (
  id: string,
  ordinal: number,
  userMessageId: string,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
): OrchestrationV2Run => ({
  id: id as never,
  threadId: v2ThreadId,
  ordinal,
  providerInstanceId: v2Projection.thread.providerInstanceId,
  modelSelection: v2Projection.thread.modelSelection,
  providerThreadId: null,
  userMessageId: userMessageId as never,
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: NOW,
  startedAt: status === "queued" ? null : NOW,
  completedAt: status === "queued" || status === "running" ? null : NOW,
  checkpointId: null,
  contextHandoffId: null,
  ...overrides,
});

const makeMsg = (
  id: string,
  role: "user" | "assistant",
  text: string,
  at: DateTime.Utc,
  runId: string,
  overrides: Partial<OrchestrationV2ConversationMessage> = {},
): OrchestrationV2ConversationMessage => ({
  id: id as never,
  threadId: v2ThreadId,
  runId: runId as never,
  nodeId: `node-${runId}` as never,
  role,
  text,
  attachments: [],
  streaming: false,
  createdBy: role === "user" ? "user" : "agent",
  creationSource: role === "user" ? "web" : "provider",
  createdAt: at,
  updatedAt: at,
  ...overrides,
});

const makeMsgRow = (
  ordinal: number,
  id: string,
  messageId: string,
  role: "user" | "assistant",
  text: string,
  runId: string,
  opts?: {
    readonly at?: DateTime.Utc;
    readonly textOmitted?: true;
    readonly inherited?: true;
    readonly createdBy?: "user" | "system";
    readonly creationSource?: "web" | "server";
  },
): OrchestrationV2ProjectedTurnItem => {
  const at = opts?.at ?? NOW;
  const base = row(ordinal).item;
  const item: OrchestrationV2TurnItem =
    role === "user"
      ? {
          ...base,
          id: id as never,
          runId: runId as never,
          type: "user_message",
          createdBy: opts?.createdBy ?? "user",
          creationSource: opts?.creationSource ?? "web",
          inputIntent: "turn_start",
          messageId: messageId as never,
          text,
          ...(opts?.textOmitted ? { textOmitted: true as const } : {}),
          attachments: [],
          ordinal,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        }
      : {
          ...base,
          id: id as never,
          runId: runId as never,
          type: "assistant_message",
          messageId: messageId as never,
          text,
          ...(opts?.textOmitted ? { textOmitted: true as const } : {}),
          streaming: false,
          ordinal,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
        };
  return {
    position: ordinal,
    visibility: opts?.inherited ? "inherited" : "local",
    sourceThreadId: opts?.inherited ? ("fork-source" as never) : v2ThreadId,
    sourceItemId: id as never,
    item,
  };
};

describe("threadHistoryMerge", () => {
  it("tracks gap seams at canonical ordinals and merges older rows, deferred work, subagents, and inherited identity safely", () => {
    const gaps = [10, 20, 30].map((i) => ({
      seamItemId: row(i).sourceItemId,
      cursor: row(i).sourceItemId,
      ordinal: row(i).item.ordinal,
    }));
    expect([
      ...historyGapSeamsByRow(
        gaps,
        [
          { id: "earlier", endOrdinal: 5 },
          { id: "folded", endOrdinal: 25 },
        ],
        (r) => r.endOrdinal,
      ),
    ]).toEqual([
      ["folded", ["item-10", "item-20"]],
      [null, ["item-30"]],
    ]);

    const initial = { ...v2Projection, turnItems: [row(4).item], visibleTurnItems: [row(4)] };
    const partial = mergeOlderHistoryIntoProjection(initial, [row(1), row(3)]);
    const updated = { ...row(1), item: { ...row(1).item, title: "live" } };
    const live = {
      ...partial,
      visibleTurnItems: partial.visibleTurnItems.map((e) =>
        e.sourceItemId === updated.sourceItemId ? updated : e,
      ),
      turnItems: partial.turnItems.map((x) => (x.id === updated.item.id ? updated.item : x)),
    };
    const complete = mergeOlderHistoryIntoProjection(live, [row(0), row(1), row(2), row(3)]);
    expect(complete.visibleTurnItems.map((e) => e.sourceItemId)).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
      "item-4",
    ]);
    expect(complete.visibleTurnItems[1]?.item).toBe(updated.item);
    expect(complete.visibleTurnItems.map((e) => e.position)).toEqual([0, 1, 2, 3, 4]);

    const anchorItem = {
      ...updated.item,
      deferredWork: { cursor: "work", itemCount: 4, lastOrdinal: 5 },
    };
    const deferred = {
      ...live,
      turnItems: live.turnItems.map((x) => (x.id === anchorItem.id ? anchorItem : x)),
      visibleTurnItems: live.visibleTurnItems.map((e) =>
        e.item.id === anchorItem.id ? { ...e, item: anchorItem } : e,
      ),
    };
    const expanded = mergeOlderHistoryIntoProjection(deferred, [row(1), row(2), row(3)], {
      anchorId: anchorItem.id,
      nextCursor: null,
    });
    expect(expanded.visibleTurnItems[0]?.item.deferredWork).toBeUndefined();

    const hidden = {
      ...partial,
      visibleTurnItems: partial.visibleTurnItems.filter((e) => e.sourceItemId !== "item-1"),
    };
    expect(
      mergeOlderHistoryIntoProjection(hidden, [
        row(0),
        row(1),
        row(2),
        row(3),
      ]).visibleTurnItems.map((e) => e.sourceItemId),
    ).toEqual(["item-0", "item-2", "item-3", "item-4"]);

    const sub = (id: string, model: string) =>
      ({ id, model, status: "completed" }) as unknown as OrchestrationV2Subagent;
    const subProj = { ...v2Projection, subagents: [sub("live", "sonnet-live")] };
    expect(
      mergeOlderSubagentsIntoProjection(subProj, [
        sub("old", "haiku"),
        sub("live", "stale"),
      ]).subagents.map((a) => [a.id, a.model]),
    ).toEqual([
      ["old", "haiku"],
      ["live", "sonnet-live"],
    ]);
    expect(mergeOlderSubagentsIntoProjection(subProj, undefined)).toBe(subProj);

    const inh = (i: number) => ({
      ...row(i),
      visibility: "inherited" as const,
      sourceThreadId: "fork-source" as never,
    });
    const inhProj = {
      ...v2Projection,
      turnItems: [row(1).item],
      visibleTurnItems: [inh(1), row(1)],
    };
    const inhMerged = mergeOlderHistoryIntoProjection(inhProj, [inh(0), inh(1)]);
    expect(inhMerged.visibleTurnItems.map((e) => [e.sourceThreadId, e.sourceItemId])).toEqual([
      ["fork-source", "item-0"],
      ["fork-source", "item-1"],
      [v2ThreadId, "item-1"],
    ]);
    expect(mergeOlderHistoryIntoProjection(inhMerged, [inh(0), inh(1)])).toBe(inhMerged);

    const liveNext = applyOrchestrationV2ProjectionEvent(complete, {
      id: "ev-1" as never,
      type: "turn-item.updated",
      threadId: v2ThreadId,
      occurredAt: NOW,
      payload: { ...row(3).item, output: "streamed" },
    } as never);
    expect(liveNext?.visibleTurnItems[3]?.item).toMatchObject({ output: "streamed" });
  });

  it("places detached pages beside gaps by ordinal, splits and closes gaps, and ignores stop requests", () => {
    const rows = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => row(a + i));
    let projection: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      turnItems: [],
      visibleTurnItems: rows(90, 99),
    };
    let history: ThreadHistoryMeta = {
      ...EMPTY_THREAD_HISTORY_META,
      historyCursor: "before-90",
      hasMoreHistory: true,
    };
    const page = (a: number, b: number, detached?: true) => ({
      items: rows(a, b),
      nextCursor: a === 0 ? null : `before-${a}`,
      hasMoreHistory: a > 0,
      ...(detached ? { detached } : {}),
    });
    const land = (p: Parameters<typeof applyHistoryRangeMeta>[2], cursor: string) => {
      history = applyHistoryRangeMeta(history, projection.visibleTurnItems, p, cursor);
      projection = mergeOlderHistoryIntoProjection(projection, p.items, undefined, true);
      return projection.visibleTurnItems.map((e) => e.item.ordinal - 1);
    };

    land(page(10, 19, true), "before-90");
    expect(history).toMatchObject({
      historyCursor: "before-10",
      gaps: [{ cursor: "before-90", seamItemId: "item-90", afterOrdinal: 20, ordinal: 91 }],
    });
    land(page(50, 59, true), "before-90");
    expect(history.gaps).toEqual([
      { cursor: "before-50", seamItemId: "item-50", ordinal: 51, afterOrdinal: 20 },
      { cursor: "before-90", seamItemId: "item-90", afterOrdinal: 60, ordinal: 91 },
    ]);
    land(page(70, 89), "before-90");
    land(page(58, 69), "before-70");
    expect(history.gaps).toEqual([
      { cursor: "before-50", seamItemId: "item-50", ordinal: 51, afterOrdinal: 20 },
    ]);
    expect(land(page(5, 49), "before-50")).toEqual(rows(5, 99).map((e) => e.position));
    expect(history.gaps).toBeUndefined();

    const stopReq = { ...row(2), item: { ...row(2).item, type: "run_interrupt_request" } };
    projection = { ...projection, visibleTurnItems: rows(90, 99) };
    history = { ...EMPTY_THREAD_HISTORY_META, historyCursor: "before-90", hasMoreHistory: true };
    land({ ...page(40, 49, true), items: [stopReq as never, ...rows(40, 49)] }, "before-90");
    expect(history).toMatchObject({
      historyCursor: "before-40",
      gaps: [{ cursor: "before-90", seamItemId: "item-90", afterOrdinal: 50, ordinal: 91 }],
    });
  });

  it.each(["completed", "rolled_back"] as const)(
    "keeps pending questions actionable when paging a %s run",
    (status) => {
      const recent = row(5);
      const runId = "question-run" as never;
      const nodeId = "question-node" as never;
      const card = {
        id: "item-question" as never,
        type: "user_input_request" as const,
        threadId: v2ThreadId,
        runId,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "running" as const,
        title: null,
        requestId: "request-question" as never,
        responseMode: "message" as const,
        questions: [{ id: "scope", header: "Scope", question: "Which scope?", options: [] }],
        startedAt: NOW,
        completedAt: null,
        updatedAt: NOW,
      };
      const cold = {
        ...v2Projection,
        runs: [makeRun(runId, 1, "q-msg", status, { rootNodeId: nodeId, completedAt: NOW })],
        runtimeRequests: [
          {
            id: card.requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input" as const,
            status: "pending" as const,
            responseCapability: { type: "message" as const },
            createdAt: NOW,
            resolvedAt: null,
          },
        ],
        turnItems: [card, recent.item],
        visibleTurnItems: [{ ...recent, position: 0 }],
      };
      const merged = mergeOlderHistoryIntoProjection(cold, [
        { ...row(0), position: 0 },
        { ...row(1), item: { ...row(1).item, runId } },
        {
          position: 1,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: card.id,
          item: card,
        },
      ]);
      expect(merged.visibleTurnItems.map((e) => String(e.sourceItemId))).toEqual(
        status === "rolled_back"
          ? ["item-0", "item-5"]
          : ["item-0", "item-1", "item-question", "item-5"],
      );
      expect(derivePendingThreadRequests(merged).userInputs).toEqual(
        derivePendingThreadRequests(cold).userInputs,
      );
    },
  );

  it("enforces auto-continue pagination budgets", () => {
    const notification = {
      ...row(1),
      item: {
        ...row(1).item,
        type: "notification" as const,
        source: { kind: "monitor" as const },
        outcome: "completed" as const,
        summary: "Done",
      },
    };
    const page = {
      items: [notification],
      hasMoreHistory: true,
      hasEarlierUserMessage: true as const,
    };
    expect(
      nextEarlierHistoryContinuationBudget(page, EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET),
    ).toEqual({ pages: 1, items: 1, bytes: JSON.stringify([notification]).length });
    expect(
      nextEarlierHistoryContinuationBudget(page, {
        pages: MAX_AUTO_CONTINUE_HISTORY_PAGES - 2,
        items: 1,
        bytes: 1,
      }),
    ).not.toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(page, {
        pages: MAX_AUTO_CONTINUE_HISTORY_PAGES - 1,
        items: 1,
        bytes: 1,
      }),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(page, {
        pages: 1,
        items: MAX_AUTO_CONTINUE_HISTORY_ITEMS - 1,
        bytes: 1,
      }),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(page, {
        pages: 1,
        items: 1,
        bytes: MAX_AUTO_CONTINUE_HISTORY_BYTES - 1,
      }),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        { items: [notification], hasMoreHistory: true },
        EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        { items: [row(1)], hasMoreHistory: true, detached: true, hasEarlierUserMessage: true },
        EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ),
    ).toBeNull();
    expect(
      nextEarlierHistoryContinuationBudget(
        { items: [row(1)], hasMoreHistory: false, hasEarlierUserMessage: true },
        EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
      ),
    ).toBeNull();
  });

  it("restores pruned messages in precedence order without dropping workflowScript, queued, or pending-task refs", () => {
    const [t0, t1, t2, t3, t4, t5] = [0, 1, 2, 3, 4, 5].map(atSeconds) as [
      DateTime.Utc,
      DateTime.Utc,
      DateTime.Utc,
      DateTime.Utc,
      DateTime.Utc,
      DateTime.Utc,
    ];
    const prompt = makeMsg("msg-prompt", "user", "Start", t0, "run-bg", {
      nodeId: null,
      workflowScript: true,
    });
    const bgA = makeMsg("msg-bg-a", "assistant", "Running", t1, "run-bg", { nodeId: null });
    const delegated = makeMsg("msg-del", "user", "Done", t2, "run-act", {
      nodeId: null,
      delegatedCompletion: {
        parentRunId: "run-bg" as never,
        generation: 1,
        taskIds: ["task-1" as never],
      },
      createdBy: "system",
      creationSource: "server",
    });
    const latest = makeMsg("msg-latest", "assistant", "Latest", t5, "run-act", { nodeId: null });
    const cold: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [
        makeRun("run-bg", 1, prompt.id, "completed", {
          requestedAt: t0,
          startedAt: t0,
          completedAt: t1,
        }),
        makeRun("run-act", 2, delegated.id, "running", { requestedAt: t2, startedAt: t2 }),
      ],
      providerThreads: [
        {
          id: "pt" as never,
          driver: "claudeAgent" as never,
          providerInstanceId: v2Projection.thread.providerInstanceId,
          providerSessionId: null,
          appThreadId: v2ThreadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 2,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [
            { kind: "command", taskId: "bg_task_1", runId: "run-bg" as never },
          ],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: t0,
          updatedAt: t5,
        },
      ],
      messages: [prompt, bgA, delegated, latest],
      turnItems: [row(10).item],
      visibleTurnItems: [{ ...row(10), position: 0 }],
    };
    const bgCmd: OrchestrationV2ProjectedTurnItem = {
      ...row(0),
      sourceItemId: "item-bg" as never,
      item: {
        ...row(0).item,
        id: "item-bg" as never,
        runId: "run-bg" as never,
        nativeItemRef: {
          driver: "claudeAgent" as never,
          nativeId: "bg_task_1",
          strength: "strong",
        },
        startedAt: t1,
        completedAt: t1,
        updatedAt: t1,
      },
    };
    expect(
      mergeRestoredHistoryMessagesIntoProjection(mergeOlderHistoryIntoProjection(cold, [bgCmd]), [
        bgCmd,
      ]).messages,
    ).toBe(cold.messages);

    const authEarly1 = makeMsg("msg-e1", "assistant", "Authoritative", t3, "run-act", {
      nodeId: null,
    });
    const page = [
      bgCmd,
      makeMsgRow(2, "i-del", delegated.id, "user", "Done", "run-act", {
        at: t2,
        createdBy: "system",
        creationSource: "server",
      }),
      makeMsgRow(3, "i-e1", "msg-e1", "assistant", "Fallback", "run-act", { at: t3 }),
      makeMsgRow(4, "i-e2", "msg-e2", "assistant", "Inferred", "run-act", { at: t4 }),
    ];
    const withAuth = {
      ...mergeOlderHistoryIntoProjection(cold, page),
      messages: [prompt, bgA, delegated, authEarly1, latest],
    };
    const merged = mergeRestoredHistoryMessagesIntoProjection(withAuth, page);
    expect(merged.messages.map((m) => m.id)).toEqual([
      "msg-prompt",
      "msg-bg-a",
      "msg-del",
      "msg-e1",
      "msg-e2",
      "msg-latest",
    ]);
    expect(merged.messages.find((m) => m.id === delegated.id)).toBe(delegated);
    expect(merged.messages.find((m) => m.id === "msg-e1")).toBe(authEarly1);
    expect(mergeRestoredHistoryMessagesIntoProjection(merged, page)).toBe(merged);
  });

  it("skips rolled-back/omitted/inherited rows, orders detached prompts before queued, and scales to 2,000 messages", () => {
    const wf = makeMsg("msg-wf", "user", "WF", atSeconds(1), "run-0", { workflowScript: true });
    const u1 = makeMsg("msg-u1", "user", "U1 live", atSeconds(10), "run-1");
    const q = makeMsg("msg-q", "user", "Queued", atSeconds(40), "run-q");
    const u1Row = makeMsgRow(10, "i-u1", "msg-u1", "user", "U1", "run-1", { at: atSeconds(10) });
    const u2Row = makeMsgRow(30, "i-u2", "msg-u2", "user", "U2", "run-2", { at: atSeconds(30) });
    const a2Row = makeMsgRow(31, "i-a2", "msg-a2", "assistant", "A2", "run-2", {
      at: atSeconds(55),
    });
    const rbRow = makeMsgRow(32, "i-rb", "msg-rb", "assistant", "RB", "run-rb", {
      at: atSeconds(32),
    });
    const omRow = makeMsgRow(33, "i-om", "msg-om", "assistant", "", "run-2", {
      at: atSeconds(33),
      textOmitted: true,
    });
    const inhRow = makeMsgRow(5, "i-in", "msg-in", "assistant", "Inh", "run-p", {
      at: atSeconds(5),
      inherited: true,
    });
    const proj: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [
        makeRun("run-rb", 3, "msg-u2", "rolled_back", { rootNodeId: "n-rb" as never }),
        makeRun("run-q", 4, q.id, "queued", {
          rootNodeId: "n-q" as never,
          requestedAt: q.createdAt,
        }),
      ],
      messages: [wf, u1, q],
      turnItems: [u1Row.item],
      visibleTurnItems: [u1Row],
    };
    expect(mergeRestoredHistoryMessagesIntoProjection(proj, [rbRow, omRow, inhRow, u1Row])).toBe(
      proj,
    );
    const page = [inhRow, a2Row, rbRow, omRow, u2Row, u1Row];
    const merged = mergeRestoredHistoryMessagesIntoProjection(
      mergeOlderHistoryIntoProjection(proj, page, undefined, true),
      page,
    );
    expect(merged.messages.map((m) => String(m.id))).toEqual([
      "msg-wf",
      "msg-u1",
      "msg-u2",
      "msg-a2",
      "msg-q",
    ]);

    const tied = {
      ...proj,
      runs: [],
      messages: [
        { ...wf, createdAt: u2Row.item.updatedAt, updatedAt: u2Row.item.updatedAt },
        u1,
        { ...q, createdAt: u2Row.item.updatedAt, updatedAt: u2Row.item.updatedAt },
      ],
    };
    expect(
      mergeRestoredHistoryMessagesIntoProjection(
        mergeOlderHistoryIntoProjection(tied, [u2Row], undefined, true),
        [u2Row],
      ).messages.map((m) => String(m.id)),
    ).toEqual(["msg-wf", "msg-u1", "msg-u2", "msg-q"]);

    // 2,000-message ordering & deduping
    const baseMs = DateTime.toEpochMillis(NOW);
    const bigWf = makeMsg("msg-wf", "user", "WF", DateTime.makeUnsafe(baseMs), "run-wf", {
      nodeId: null,
      workflowScript: true,
    });
    const bigQ = makeMsg("msg-q", "user", "Queued", DateTime.makeUnsafe(baseMs + 500), "run-q", {
      nodeId: null,
    });
    const existingMsgs: OrchestrationV2ConversationMessage[] = [bigWf];
    const existingRows: OrchestrationV2ProjectedTurnItem[] = [];
    const olderRows: OrchestrationV2ProjectedTurnItem[] = [];
    for (let ord = 1; ord <= 2_000; ord += 1) {
      const at = DateTime.makeUnsafe(baseMs + ord * 10);
      const id = `msg-${String(ord).padStart(4, "0")}`;
      const r = makeMsgRow(ord, `item-${ord}`, id, "assistant", `Step ${ord}`, "run-lg", { at });
      if (ord % 2 === 0) {
        existingRows.push(r);
        existingMsgs.push(makeMsg(id, "assistant", `Live ${ord}`, at, "run-lg", { nodeId: null }));
      } else olderRows.push(r);
    }
    existingMsgs.push(bigQ);
    const bigProj: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      runs: [makeRun("run-q", 2, bigQ.id, "queued", { requestedAt: bigQ.createdAt })],
      messages: existingMsgs,
      turnItems: existingRows.map((e) => e.item),
      visibleTurnItems: existingRows,
    };
    const bigPage = [...olderRows].reverse().concat(existingRows.slice(0, 50));
    const bigMerged = mergeRestoredHistoryMessagesIntoProjection(
      mergeOlderHistoryIntoProjection(bigProj, bigPage, undefined, true),
      bigPage,
    );
    expect(bigMerged.messages).toHaveLength(2_002);
    expect(bigMerged.messages[0]).toBe(bigWf);
    expect(bigMerged.messages[2_001]).toBe(bigQ);
    expect(bigMerged.messages[2]).toBe(existingMsgs[1]);
    expect(bigMerged.messages[1]?.text).toBe("Step 1");
  });

  it("merges deferred assistant messages in ordinal order and guards downgraded non-deferred anchors", () => {
    const userRow = makeMsgRow(1, "item-user", "msg-user", "user", "Go", "run-1");
    const anchor: OrchestrationV2ProjectedTurnItem = {
      ...row(1),
      sourceItemId: "item-work-1" as never,
      item: {
        ...row(1).item,
        id: "item-work-1" as never,
        ordinal: 2,
        deferredWork: { cursor: "work-v2", itemCount: 3, lastOrdinal: 4, deferredTurn: true },
      },
    };
    const mid1 = makeMsgRow(3, "item-mid-1", "msg-mid-1", "assistant", "M1", "run-1");
    const mid2 = makeMsgRow(4, "item-mid-2", "msg-mid-2", "assistant", "M2", "run-1");
    const finalRow = makeMsgRow(5, "item-final", "msg-final", "assistant", "Done", "run-1");
    const userMsg = makeMsg("msg-user", "user", "Go", atSeconds(1), "run-1");
    const finalMsg = makeMsg("msg-final", "assistant", "Held", atSeconds(5), "run-1");
    const initial: OrchestrationV2ThreadProjection = {
      ...v2Projection,
      messages: [userMsg, finalMsg],
      turnItems: [userRow.item, anchor.item, finalRow.item],
      visibleTurnItems: [userRow, anchor, finalRow],
    };
    expect(mergeOlderMessagesIntoProjection(initial, undefined)).toBe(initial);
    expect(
      mergeOlderHistoryIntoProjection(initial, [anchor], {
        anchorId: anchor.sourceItemId,
        nextCursor: null,
      }),
    ).toBe(initial);
    const dtAnchor: OrchestrationV2ProjectedTurnItem = {
      ...anchor,
      item: {
        ...anchor.item,
        deferredWork: {
          cursor: Buffer.from(JSON.stringify({ v: 1, dt: true }), "utf8").toString("base64url"),
          itemCount: 3,
          lastOrdinal: 4,
        },
      },
    };
    const dtInitial = {
      ...initial,
      turnItems: [userRow.item, dtAnchor.item, finalRow.item],
      visibleTurnItems: [userRow, dtAnchor, finalRow],
    };
    expect(
      mergeOlderHistoryIntoProjection(dtInitial, [dtAnchor], {
        anchorId: dtAnchor.sourceItemId,
        nextCursor: null,
      }),
    ).toBe(dtInitial);

    const expanded = mergeOlderMessagesIntoProjection(
      mergeOlderHistoryIntoProjection(initial, [anchor, mid1, mid2], {
        anchorId: anchor.sourceItemId,
        nextCursor: null,
        deferredTurn: true,
      }),
      [
        makeMsg("msg-mid-2", "assistant", "M2", atSeconds(4), "run-1"),
        makeMsg("msg-final", "assistant", "Stale", atSeconds(5), "run-1"),
        makeMsg("msg-mid-1", "assistant", "M1", atSeconds(3), "run-1"),
      ],
    );
    expect(expanded.messages.map((m) => String(m.id))).toEqual([
      "msg-user",
      "msg-mid-1",
      "msg-mid-2",
      "msg-final",
    ]);
    expect(expanded.messages[3]?.text).toBe("Held");
    expect(expanded.visibleTurnItems[1]?.item.deferredWork).toBeUndefined();

    const rbProj = {
      ...initial,
      runs: [makeRun("run-rb", 2, "msg-user", "rolled_back", { rootNodeId: "n-rb" as never })],
    };
    expect(
      mergeOlderMessagesIntoProjection(rbProj, [
        makeMsg("msg-rb", "assistant", "Hide", atSeconds(6), "run-rb"),
      ]),
    ).toBe(rbProj);
  });
});

describe("threadHistoryAutoLoad", () => {
  const send = (
    state: ThreadHistoryAutoLoadState,
    type: "scroll" | "intent-up" | "sync" | "layout-settled",
    vp: Partial<ThreadHistoryAutoLoadViewport> = {},
    b: Partial<ThreadHistoryAutoLoadBoundary> = {},
  ) =>
    transitionThreadHistoryAutoLoad(state, {
      type,
      viewport: {
        scrollOffset: 2_400,
        viewportSize: 800,
        contentSize: 3_200,
        timestampMs: 1_000,
        suppressed: false,
        ...vp,
      },
      boundary: {
        hasMoreHistory: true,
        loading: false,
        error: null,
        leadingItemId: "item-100",
        gaps: [],
        ...b,
      },
    });

  it("suppresses initial open and small nudges, scales lookahead for fast flings, and handles intent-up", () => {
    const vp = { viewportSize: 748, contentSize: 2_676 };
    let state = send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "sync", {
      ...vp,
      scrollOffset: 1_928,
      suppressed: true,
    }).state;
    state = send(state, "sync", { ...vp, scrollOffset: 1_928, timestampMs: 1_050 }).state;
    expect(
      send(state, "scroll", { ...vp, scrollOffset: 1_868, timestampMs: 1_200 }).effect,
    ).toBeNull();
    expect(send(state, "scroll", { ...vp, scrollOffset: 900, timestampMs: 1_700 }).effect).toEqual({
      type: "load",
      target: { kind: "top" },
    });

    expect(resolveThreadHistoryPrefetchDistance(800, 0)).toBe(1_000);
    expect(resolveThreadHistoryPrefetchDistance(748, 0, 600)).toBe(390);
    expect(resolveThreadHistoryPrefetchDistance(800, 3_000)).toBe(2_400);
    const slowBase = send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "scroll", {
      scrollOffset: 1_800,
      contentSize: 4_400,
    }).state;
    expect(
      send(slowBase, "scroll", { scrollOffset: 1_700, contentSize: 4_400, timestampMs: 1_350 })
        .effect,
    ).toBeNull();
    const fastBase = send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "scroll", {
      scrollOffset: 2_200,
      contentSize: 4_400,
    }).state;
    expect(
      send(fastBase, "scroll", { scrollOffset: 1_700, contentSize: 4_400, timestampMs: 1_100 })
        .effect,
    ).toEqual({ type: "load", target: { kind: "top" } });
    expect(
      send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "intent-up", {
        scrollOffset: 0,
        contentSize: 600,
      }).effect,
    ).toEqual({ type: "load", target: { kind: "top" } });
  });

  it("ignores MVCP prepend shifts, prioritizes top over lower gaps, and ignores NaN gap offsets", () => {
    const gaps = [{ seamItemId: "gap-below", offset: 8_300 }];
    const pre = send(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
      "scroll",
      { scrollOffset: 1_000, contentSize: 4_000 },
      { hasMoreHistory: false, gaps },
    ).state;
    expect(
      send(
        pre,
        "scroll",
        { scrollOffset: 7_000, contentSize: 10_000, timestampMs: 1_050 },
        { hasMoreHistory: false, leadingItemId: "item-40", gaps },
      ).effect,
    ).toBeNull();

    const mid = [{ seamItemId: "gap-middle", offset: 3_000 }];
    const down = send(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
      "scroll",
      { scrollOffset: 400, contentSize: 8_000 },
      { hasMoreHistory: false, gaps: mid },
    ).state;
    expect(
      send(
        down,
        "scroll",
        { scrollOffset: 800, contentSize: 8_000, timestampMs: 1_050 },
        { hasMoreHistory: false, gaps: mid },
      ).effect,
    ).toEqual({ type: "load", target: { kind: "gap", seamItemId: "gap-middle" } });
    const crossed = send(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
      "scroll",
      { scrollOffset: 200, contentSize: 8_000 },
      { hasMoreHistory: false, gaps: [{ seamItemId: "nan", offset: Number.NaN }, ...mid] },
    ).state;
    expect(
      send(
        crossed,
        "scroll",
        { scrollOffset: 4_500, contentSize: 8_000, timestampMs: 1_050 },
        { hasMoreHistory: false, gaps: [{ seamItemId: "nan", offset: Number.NaN }, ...mid] },
      ).effect,
    ).toEqual({ type: "load", target: { kind: "gap", seamItemId: "gap-middle" } });
    const nearTop = send(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
      "scroll",
      { scrollOffset: 260, contentSize: 4_000 },
      { hasMoreHistory: true, gaps: [{ seamItemId: "below", offset: 500 }] },
    ).state;
    expect(
      send(
        nearTop,
        "scroll",
        { scrollOffset: 180, contentSize: 4_000, timestampMs: 1_080 },
        { hasMoreHistory: true, gaps: [{ seamItemId: "below", offset: 500 }] },
      ).effect,
    ).toEqual({ type: "load", target: { kind: "top" } });
  });

  it("bounds consecutive gap loads, cancels on reversal, and recovers on timeouts, errors, and overscroll", () => {
    const g = (id: string) => ({
      hasMoreHistory: false,
      gaps: [{ seamItemId: id, offset: 2_500 }],
    });
    let state = send(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
      "scroll",
      { scrollOffset: 1_200, contentSize: 6_000 },
      g("gap-1"),
    ).state;
    state = send(
      state,
      "scroll",
      { scrollOffset: 1_400, contentSize: 6_000, timestampMs: 1_050 },
      g("gap-1"),
    ).state;
    for (let step = 2; step <= THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS + 1; step += 1) {
      const loading = send(
        state,
        "sync",
        { scrollOffset: 1_400, contentSize: 6_000, timestampMs: 1_100 + step },
        { ...g(`gap-${step - 1}`), loading: true },
      ).state;
      const done = send(
        loading,
        "sync",
        { scrollOffset: 1_400, contentSize: 6_000, timestampMs: 1_200 + step },
        g(`gap-${step}`),
      ).state;
      const settled = send(
        done,
        "layout-settled",
        { scrollOffset: 1_400, contentSize: 6_000 + step * 1_000, timestampMs: 1_250 + step },
        g(`gap-${step}`),
      );
      expect(settled.state.phase).toBe(
        step <= THREAD_HISTORY_MAX_CONSECUTIVE_AUTO_LOADS ? "requesting" : "idle",
      );
      state = settled.state;
    }

    // Reversal cancels; MVCP shift continues; timeouts and errors recover.
    let rev = send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "intent-up", {
      scrollOffset: 0,
      contentSize: 2_000,
    }).state;
    rev = send(rev, "scroll", { scrollOffset: 120, contentSize: 2_400, timestampMs: 1_050 }).state;
    rev = send(
      rev,
      "sync",
      { scrollOffset: 120, contentSize: 2_400, timestampMs: 1_080 },
      { loading: true },
    ).state;
    rev = send(
      rev,
      "sync",
      { scrollOffset: 120, contentSize: 2_400, timestampMs: 1_120 },
      { leadingItemId: "item-80" },
    ).state;
    expect(
      send(
        rev,
        "layout-settled",
        { scrollOffset: 120, contentSize: 2_600, timestampMs: 1_160 },
        { leadingItemId: "item-80" },
      ),
    ).toMatchObject({ effect: null, state: { phase: "idle" } });

    let mvcp = send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "intent-up", {
      scrollOffset: 0,
      contentSize: 2_000,
      timestampMs: 4_000,
    }).state;
    mvcp = send(
      mvcp,
      "sync",
      { scrollOffset: 0, contentSize: 2_000, timestampMs: 4_020 },
      { loading: true },
    ).state;
    mvcp = send(
      mvcp,
      "sync",
      { scrollOffset: 0, contentSize: 2_000, timestampMs: 4_060 },
      { leadingItemId: "item-80" },
    ).state;
    mvcp = send(
      mvcp,
      "scroll",
      { scrollOffset: 200, contentSize: 2_200, timestampMs: 4_080 },
      { leadingItemId: "item-80" },
    ).state;
    expect(
      send(
        mvcp,
        "layout-settled",
        { scrollOffset: 200, contentSize: 2_200, timestampMs: 4_100 },
        { leadingItemId: "item-80" },
      ).effect,
    ).toEqual({ type: "load", target: { kind: "top" } });

    const settling = send(
      send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "intent-up", {
        scrollOffset: 0,
        contentSize: 1_200,
      }).state,
      "sync",
      { scrollOffset: 0, contentSize: 1_200, timestampMs: 1_050 },
      { leadingItemId: "item-80" },
    ).state;
    expect(
      send(
        settling,
        "sync",
        {
          scrollOffset: 0,
          contentSize: 1_200,
          timestampMs: 1_050 + THREAD_HISTORY_SETTLE_TIMEOUT_MS,
        },
        { leadingItemId: "item-80" },
      ).state.phase,
    ).toBe("idle");
    expect(
      send(
        settling,
        "layout-settled",
        { scrollOffset: 2_400, contentSize: 3_200, timestampMs: 1_100, suppressed: true },
        { leadingItemId: "item-80" },
      ).state,
    ).toEqual({ phase: "idle", lastScroll: null });

    const errored = send(
      send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "intent-up", {
        scrollOffset: 0,
        contentSize: 600,
      }).state,
      "sync",
      { scrollOffset: 0, contentSize: 600, timestampMs: 1_100 },
      { error: "Offline" },
    ).state;
    expect(errored.phase).toBe("paused-error");
    const stuck = send(
      send(errored, "sync", { scrollOffset: 0, contentSize: 600, timestampMs: 1_300 }).state,
      "intent-up",
      { scrollOffset: 0, contentSize: 600, timestampMs: 1_400 },
    ).state;
    expect(
      send(stuck, "sync", {
        scrollOffset: 0,
        contentSize: 600,
        timestampMs: 1_400 + THREAD_HISTORY_LOAD_START_TIMEOUT_MS,
      }).state.phase,
    ).toBe("idle");
    expect(transitionThreadHistoryAutoLoad(stuck, { type: "reset" }).state).toEqual(
      INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE,
    );

    const topPull = send(INITIAL_THREAD_HISTORY_AUTO_LOAD_STATE, "intent-up", {
      scrollOffset: -40,
      viewportSize: 800,
      contentSize: 4_000,
      timestampMs: 2_000,
    }).state;
    expect(
      send(
        topPull,
        "scroll",
        { scrollOffset: 0, viewportSize: 800, contentSize: 4_000, timestampMs: 2_060 },
        { loading: true },
      ).state,
    ).toMatchObject({ phase: "loading", continueDirection: "up" });
  });
});
