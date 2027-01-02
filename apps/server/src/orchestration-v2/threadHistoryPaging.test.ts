import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  boundedTimelineEncodedBytes,
  buildBoundedThreadProjection,
  computeLatestLocalTurnOrdinal,
  decodeThreadHistoryCursor,
  deferWorkHistoryRows,
  encodeThreadHistoryCursor,
  OLDER_THREAD_HISTORY_PAGE_POLICY,
  projectedRowBoundedSnapshotEncodedBytes,
  projectedRowEncodedBytes,
  selectDeferredWorkPage,
  selectHistoryPageFromCursor,
  selectRecentTimelineWindow,
  selectTurnFoldCandidateRuns,
  THREAD_HISTORY_PAGE_POLICY,
  type SelectTimelinePageResult,
} from "./threadHistoryPaging.ts";
import { projectThreadProjectionForWire } from "./WireProjection.ts";

const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const THREAD = ThreadId.make("thread-1");
const RUN = RunId.make("run-interrupt-1");
const NODE = NodeId.make("node-interrupt-1");
const CODEX_ID = ProviderInstanceId.make("codex");
const CODEX_DRIVER = ProviderDriverKind.make("codex");

const makeRow = (
  index: number,
  options?: {
    readonly outputBytes?: number;
    readonly runId?: RunId | null;
    readonly runStatus?: string;
    readonly input?: string;
  },
): OrchestrationV2ProjectedTurnItem & {
  readonly item: Extract<OrchestrationV2TurnItem, { readonly type: "command_execution" }> & {
    readonly runStatus?: string;
  };
} => {
  const id = TurnItemId.make(`item-${index}`);
  return {
    position: index,
    visibility: "local" as const,
    sourceThreadId: THREAD,
    sourceItemId: id,
    item: {
      id,
      type: "command_execution" as const,
      threadId: THREAD,
      runId: options?.runId === undefined ? null : options.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: "completed" as const,
      title: `Command ${index}`,
      input: options?.input ?? `cmd-${index}`,
      output:
        options?.outputBytes !== undefined ? "x".repeat(options.outputBytes) : `output-${index}`,
      exitCode: 0,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
      ...(options?.runStatus === undefined ? {} : { runStatus: options.runStatus }),
    },
  };
};

const makeWork = (index: number, input?: string) =>
  makeRow(index, { runId: RUN, runStatus: "completed", ...(input === undefined ? {} : { input }) });

const makeUser = (
  index: number,
  options: {
    readonly createdBy?: "user" | "agent";
    readonly inputIntent?: "turn_start" | "steer";
    readonly runId?: RunId | null;
    readonly runStatus?: string;
    readonly messageId?: string;
    readonly text?: string;
  } = {},
) => {
  const base = makeRow(index, {
    ...(options.runId === undefined ? {} : { runId: options.runId }),
    ...(options.runStatus === undefined ? {} : { runStatus: options.runStatus }),
  });
  return {
    ...base,
    item: {
      ...base.item,
      type: "user_message" as const,
      createdBy: options.createdBy ?? "user",
      creationSource: options.createdBy === "agent" ? ("provider" as const) : ("web" as const),
      inputIntent: options.inputIntent ?? "turn_start",
      messageId: MessageId.make(options.messageId ?? `prompt-${index}`),
      text: options.text ?? `Prompt ${index}`,
      attachments: [],
    },
  };
};

const makeAssistant = (
  index: number,
  text: string,
  extra: {
    readonly messageId?: string;
    readonly phase?: "commentary" | "final_answer";
    readonly delivery?: "async";
    readonly hasAttachments?: boolean;
    readonly attachments?: ReadonlyArray<{ readonly id: string }>;
  } = {},
) => {
  const base = makeWork(index);
  return {
    ...base,
    item: {
      id: base.item.id,
      threadId: base.item.threadId,
      runId: base.item.runId,
      nodeId: base.item.nodeId,
      providerThreadId: base.item.providerThreadId,
      providerTurnId: base.item.providerTurnId,
      nativeItemRef: base.item.nativeItemRef,
      parentItemId: base.item.parentItemId,
      ordinal: base.item.ordinal,
      status: base.item.status,
      title: base.item.title,
      startedAt: base.item.startedAt,
      completedAt: base.item.completedAt,
      updatedAt: base.item.updatedAt,
      ...(base.item.runStatus === undefined ? {} : { runStatus: base.item.runStatus }),
      type: "assistant_message" as const,
      messageId: MessageId.make(extra.messageId ?? `msg-assistant-${index}`),
      text,
      streaming: false,
      ...(extra.phase === undefined ? {} : { phase: extra.phase }),
      ...(extra.delivery === undefined ? {} : { delivery: extra.delivery }),
      ...(extra.hasAttachments === undefined ? {} : { hasAttachments: extra.hasAttachments }),
      ...(extra.attachments === undefined ? {} : { attachments: extra.attachments }),
    },
  } as unknown as OrchestrationV2ProjectedTurnItem & {
    readonly item: Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> & {
      readonly runStatus?: string;
    };
  };
};

const makeSubagent = (
  index: number,
  status: "completed" | "running" = "completed",
  isWorkflowSubagent = false,
) => {
  const base = makeWork(index);
  return {
    ...base,
    item: {
      ...base.item,
      type: "subagent" as const,
      status,
      subagentId: NodeId.make(`subagent-${index}`),
      ...(isWorkflowSubagent ? { isWorkflowSubagent: true } : {}),
    },
  };
};

const makeTyped = (
  index: number,
  type: "system_notice" | "todo_list" | "checkpoint" | "proposed_plan",
) => {
  const base = makeWork(index);
  return { ...base, item: { ...base.item, type } };
};

const makeMessage = (
  id: MessageId,
  role: "user" | "assistant",
  runId: RunId | null,
  createdAt: DateTime.Utc,
  extra?: Record<string, unknown>,
) => ({
  id,
  threadId: THREAD,
  runId,
  nodeId: null,
  role,
  text: `body:${id}`,
  attachments: [],
  streaming: false,
  createdBy: role === "user" ? "user" : "agent",
  creationSource: role === "user" ? "web" : "provider",
  createdAt,
  updatedAt: createdAt,
  ...extra,
});

const makeProjection = (
  visibleTurnItems: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: THREAD,
      projectId: ProjectId.make("project-1"),
      title: "Thread",
      providerInstanceId: CODEX_ID,
      modelSelection: { instanceId: CODEX_ID, model: "gpt-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: THREAD },
      forkedFrom: null,
      createdBy: "user",
      creationSource: "web",
      createdAt: NOW,
      updatedAt: NOW,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    },
    runs: [{ id: "run-1" }],
    attempts: [{ id: "attempt-1" }],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [{ id: "req-1" }],
    messages: [],
    plans: [],
    turnItems: visibleTurnItems.map((row) => row.item),
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [...visibleTurnItems],
    updatedAt: NOW,
  }) as unknown as OrchestrationV2ThreadProjection;

const expandCursor = <T extends Parameters<typeof selectDeferredWorkPage>[0]["items"][number]>(
  items: ReadonlyArray<T>,
  initialCursor: string,
  throughEntryId: string,
  snapshotSequence: number,
) => {
  const expanded: string[] = [];
  const seen = new Set<string>();
  const cursors: string[] = [];
  let cursor: string | null = initialCursor;
  let pages = 0;
  while (cursor !== null) {
    expect(seen.has(cursor)).toBe(false);
    seen.add(cursor);
    pages += 1;
    const page: SelectTimelinePageResult<T> = selectDeferredWorkPage({
      items,
      cursor,
      throughEntryId,
      snapshotSequence,
    });
    expanded.unshift(...page.items.map((row) => String(row.sourceItemId)));
    if (page.nextCursor !== null) cursors.push(page.nextCursor);
    cursor = page.nextCursor;
  }
  return { expanded, pages, cursors };
};

describe("threadHistoryPaging", () => {
  it("defers completed work above 150 items while keeping persistent, terminal, and active-attempt rows", () => {
    const work = Array.from({ length: 151 }, (_, i) => makeWork(i));
    expect(deferWorkHistoryRows(work.slice(0, 150))).toHaveLength(150);
    const folded = deferWorkHistoryRows(work.slice(0, 2), 1);
    expect(folded.map((r) => r.item.deferredWork?.itemCount)).toEqual([2]);
    expect(deferWorkHistoryRows(work.slice(0, 2), 1, work[1]!.sourceItemId)).toEqual([
      ...folded,
      work[1]!,
    ]);
    expect(deferWorkHistoryRows(work.slice(0, 1), 1)[0]!.item.deferredWork).toBeUndefined();
    const deferredWork = deferWorkHistoryRows(work)[0]!.item.deferredWork!;
    expect(deferredWork.itemCount).toBe(151);
    expect(decodeThreadHistoryCursor(deferredWork.cursor).p).toBe(151);

    const superseded = work.map((r) => ({
      ...r,
      item: { ...r.item, runStatus: "running", attemptId: "old", attemptStatus: "superseded" },
    }));
    const active = work.map((r, i) => ({
      ...r,
      sourceItemId: TurnItemId.make(`active-${i}`),
      position: r.position + work.length,
      item: { ...r.item, runStatus: "running", attemptId: "active", attemptStatus: "running" },
    }));
    const attempts = deferWorkHistoryRows([...superseded, ...active]);
    expect(attempts[0]?.item.deferredWork?.itemCount).toBe(151);
    expect(attempts.slice(1)).toEqual(active);

    const compaction = {
      ...work[0]!,
      sourceItemId: TurnItemId.make("compaction"),
      item: { ...work[0]!.item, type: "compaction" as const },
    };
    const persistent = {
      ...work[0]!,
      sourceItemId: TurnItemId.make("render"),
      item: { ...work[0]!.item, type: "dynamic_tool" as const, persistentOutput: true },
    };
    const kept = deferWorkHistoryRows([
      ...work.slice(0, 30),
      compaction,
      persistent,
      ...work.slice(30),
    ]);
    expect(kept.map((r) => r.sourceItemId)).toEqual(["item-0", "compaction", "render"]);
    for (const runStatus of ["running", "failed", "interrupted", "cancelled"]) {
      expect(
        deferWorkHistoryRows(work.map((r) => ({ ...r, item: { ...r.item, runStatus } }))),
      ).toHaveLength(151);
    }
    expect(
      deferWorkHistoryRows([
        ...work,
        { ...compaction, item: { ...compaction.item, type: "run_interrupt_result" as const } },
      ]),
    ).toHaveLength(152);
    expect(
      deferWorkHistoryRows([
        ...work,
        {
          ...compaction,
          item: {
            ...compaction.item,
            type: "error" as const,
            status: "failed" as const,
            nodeId: "root-node",
            parentItemId: null,
          },
        },
      ]),
    ).toHaveLength(152);
  });

  it("keeps a human turn whole up to budget, pages longer turns, and enforces byte budgets", () => {
    const humanTurn = (len: number) => [
      makeUser(0, { messageId: "long-human-turn", text: "Continue" }),
      ...Array.from({ length: len - 1 }, (_, i) => makeRow(i + 1)),
    ];
    const whole = selectRecentTimelineWindow({ items: humanTurn(180), snapshotSequence: 1 });
    expect(whole.items).toHaveLength(180);
    expect(whole.hasMoreHistory).toBe(false);

    const items = humanTurn(OLDER_THREAD_HISTORY_PAGE_POLICY.maxTurnItems + 100);
    const recent = selectRecentTimelineWindow({ items, snapshotSequence: 1 });
    expect(recent.items).toHaveLength(THREAD_HISTORY_PAGE_POLICY.maxItems);
    const loaded = [...recent.items];
    let cursor = recent.nextCursor;
    for (let pages = 0; cursor !== null; pages += 1) {
      expect(pages).toBeLessThan(items.length);
      const page = selectHistoryPageFromCursor({ items, cursor, snapshotSequence: 1 });
      expect(page.items.length).toBeGreaterThan(0);
      expect(page.items.length).toBeLessThanOrEqual(OLDER_THREAD_HISTORY_PAGE_POLICY.maxTurnItems);
      expect(page.hasEarlierUserMessage).toBe(
        page.items[0]?.item.type === "user_message" ? undefined : true,
      );
      loaded.unshift(...page.items);
      cursor = page.nextCursor;
    }
    expect(loaded.map((r) => r.sourceItemId)).toEqual(items.map((r) => r.sourceItemId));

    const large = Array.from({ length: 12 }, (_, i) => makeRow(i, { outputBytes: 200_000 }));
    const bounded = buildBoundedThreadProjection({
      projection: makeProjection(large),
      snapshotSequence: 1,
    });
    expect(bounded.projection.visibleTurnItems.length).toBeLessThan(large.length);
    expect(boundedTimelineEncodedBytes(bounded.projection)).toBeLessThanOrEqual(
      THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
    );
  });

  it("caps background turn fan-out at 150 turns and pages agent-only child transcripts", () => {
    const turns = Array.from({ length: 161 }, (_, turn) => [
      makeUser(turn * 2, { createdBy: turn === 0 ? "user" : "agent", messageId: `prompt-${turn}` }),
      makeRow(turn * 2 + 1),
    ]).flat();
    const policy = { ...THREAD_HISTORY_PAGE_POLICY, maxItems: 1_000, maxEncodedBytes: 10_000_000 };
    const first = selectRecentTimelineWindow({ items: turns, snapshotSequence: 1, policy });
    expect(first.items).toHaveLength(300);
    expect(first.items[0]?.sourceItemId).toBe("item-22");
    const older = selectHistoryPageFromCursor({
      items: turns,
      cursor: first.nextCursor!,
      snapshotSequence: 1,
      policy,
    });
    expect(older.items).toHaveLength(22);
    expect([...older.items, ...first.items].map((r) => r.sourceItemId)).toEqual(
      turns.map((r) => r.sourceItemId),
    );

    const child = [
      makeUser(0, { createdBy: "agent", messageId: "child-prompt" }),
      ...Array.from({ length: 90 }, (_, i) => makeRow(i + 1)),
    ];
    const childRecent = selectRecentTimelineWindow({ items: child, snapshotSequence: 1 });
    expect(childRecent.items).toHaveLength(THREAD_HISTORY_PAGE_POLICY.maxItems);
    const childOlder = selectHistoryPageFromCursor({
      items: child,
      cursor: childRecent.nextCursor!,
      snapshotSequence: 1,
    });
    expect(childOlder.items[0]?.item.type).toBe("user_message");
    expect([...childOlder.items, ...childRecent.items]).toHaveLength(child.length);
  });

  it("always admits an oversized item and stays stable when newer items append", () => {
    for (const humanTurn of [false, true]) {
      const oversized = humanTurn
        ? makeUser(0, { messageId: "oversized", text: "x".repeat(2_000_000) })
        : makeRow(0, { outputBytes: 2_000_000 });
      const items = [oversized, makeRow(1, { outputBytes: 10 })];
      const policy = { ...THREAD_HISTORY_PAGE_POLICY, maxItems: 50, maxEncodedBytes: 1_024 };
      const page = selectRecentTimelineWindow({ items, snapshotSequence: 1, policy });
      expect(page.items.map((r) => r.sourceItemId)).toEqual(["item-1"]);
      const older = selectHistoryPageFromCursor({
        items,
        cursor: page.nextCursor!,
        snapshotSequence: 1,
        policy,
      });
      expect(older.items.map((r) => r.sourceItemId)).toEqual(["item-0"]);
      expect(older.nextCursor).toBeNull();
    }
    const initial = Array.from({ length: 20 }, (_, i) => makeRow(i));
    const recent = selectRecentTimelineWindow({
      items: initial,
      snapshotSequence: 2,
      policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
    });
    const older = selectHistoryPageFromCursor({
      items: [...initial, makeRow(20), makeRow(21)],
      cursor: recent.nextCursor!,
      snapshotSequence: 5,
      policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
    });
    expect(older.items.map((r) => r.sourceItemId)).toEqual([
      "item-10",
      "item-11",
      "item-12",
      "item-13",
      "item-14",
    ]);
  });

  it.each([
    {
      name: "item ceiling",
      items: Array.from({ length: 5 }, (_, i) => makeRow(i)),
      policy: { maxItems: 3, maxEncodedBytes: 1_000 },
      admitted: 3,
      measured: 3,
    },
    {
      name: "user turn ceiling",
      items: [makeRow(0), makeUser(1), makeRow(2)],
      policy: { maxUserTurns: 1, maxItems: 100, maxEncodedBytes: 1_000 },
      admitted: 2,
      measured: 2,
    },
    {
      name: "byte budget (exact fit)",
      items: Array.from({ length: 5 }, (_, i) => makeRow(i)),
      policy: { maxItems: 100, maxEncodedBytes: 20 },
      admitted: 2,
      measured: 3,
    },
  ])("measures only rows needed to stop at the $name", ({ items, policy, admitted, measured }) => {
    const seen: OrchestrationV2ProjectedTurnItem[] = [];
    const page = selectRecentTimelineWindow({
      items,
      snapshotSequence: 1,
      policy,
      rowEncodedBytes: (row) => {
        seen.push(row);
        return 10;
      },
    });
    expect(page.items.map((r) => r.sourceItemId)).toEqual(
      items.slice(-admitted).map((r) => r.sourceItemId),
    );
    expect(seen).toHaveLength(measured);
    expect(decodeThreadHistoryCursor(page.nextCursor!).si).toBe(page.items[0]?.sourceItemId);
  });

  it("measures exact snapshot bytes for local, same-thread and inherited items", () => {
    const local = makeRow(0);
    const item = { ...local.item, title: '中文 "quoted"\n😀' };
    const other = ThreadId.make("parent");
    for (const [visibility, sourceThreadId, copies] of [
      ["local", THREAD, 2],
      ["local", other, 2],
      ["synthetic", THREAD, 2],
      ["inherited", THREAD, 2],
      ["inherited", other, 1],
    ] as const) {
      const row = { ...local, item, visibility, sourceThreadId };
      const bytes = Buffer.byteLength(JSON.stringify(row));
      expect(projectedRowBoundedSnapshotEncodedBytes(row, THREAD)).toBe(
        copies === 2 ? bytes + Buffer.byteLength(JSON.stringify(item)) : bytes,
      );
    }
  });

  it("builds bounded projections preserving control state, charging duplication, and dropping historical bodies", () => {
    const fullControl = makeProjection(Array.from({ length: 40 }, (_, i) => makeRow(i)));
    const boundedControl = buildBoundedThreadProjection({
      projection: fullControl,
      snapshotSequence: 7,
      policy: { maxItems: 5, maxEncodedBytes: 10_000_000 },
    });
    expect(boundedControl.projection.runs).toEqual(fullControl.runs);
    expect(boundedControl.projection.runtimeRequests).toEqual(fullControl.runtimeRequests);
    expect(boundedControl.projection.visibleTurnItems.map((r) => r.position)).toEqual([
      0, 1, 2, 3, 4,
    ]);
    expect(boundedControl.latestLocalTurnOrdinal).toBe(40);
    expect(computeLatestLocalTurnOrdinal(fullControl.turnItems)).toBe(40);

    const dupRows = Array.from({ length: 8 }, (_, i) => makeRow(i, { outputBytes: 2_000 }));
    const boundedDup = buildBoundedThreadProjection({
      projection: makeProjection(dupRows),
      snapshotSequence: 1,
      policy: { maxItems: 50, maxEncodedBytes: 12_000 },
    });
    expect(boundedTimelineEncodedBytes(boundedDup.projection)).toBeLessThanOrEqual(12_000);
    const historyDup = selectRecentTimelineWindow({
      items: dupRows,
      snapshotSequence: 1,
      policy: { maxItems: 50, maxEncodedBytes: 12_000 },
    });
    expect(
      historyDup.items.reduce((sum, row) => sum + projectedRowEncodedBytes(row), 0),
    ).toBeLessThanOrEqual(12_000);
    expect(historyDup.items.length).toBeGreaterThan(boundedDup.projection.visibleTurnItems.length);
    expect(projectedRowBoundedSnapshotEncodedBytes(dupRows[0]!, THREAD)).toBeGreaterThan(
      projectedRowEncodedBytes(dupRows[0]!),
    );

    const heavy = {
      ...makeProjection(Array.from({ length: 200 }, (_, i) => makeRow(i))),
      messages: Array.from({ length: 2_000 }, (_, i) =>
        makeMessage(MessageId.make(`m-${i}`), "assistant", RunId.make(`r-${i}`), NOW, {
          text: "x".repeat(1_000),
        }),
      ),
      plans: Array.from({ length: 20 }, (_, i) => ({
        id: `plan-${i}`,
        threadId: THREAD,
        runId: null,
        nodeId: `node-${i}`,
        status: "completed",
        kind: "proposed_plan",
        markdown: "p".repeat(500_000),
      })),
      contextHandoffs: Array.from({ length: 20 }, (_, i) => ({
        id: `h-${i}`,
        threadId: THREAD,
        targetRunId: "run-1",
        fromProviderThreadIds: [],
        toProviderThreadId: "pt-1",
        coveredRunOrdinals: { from: 1, to: 1 },
        strategy: "manual_context",
        status: "superseded",
        summaryMessageId: null,
        summaryText: "h".repeat(500_000),
        createdByProviderInstanceId: null,
        createdAt: NOW,
        updatedAt: NOW,
      })),
    } as unknown as OrchestrationV2ThreadProjection;
    const boundedHeavy = buildBoundedThreadProjection({
      projection: projectThreadProjectionForWire(heavy),
      snapshotSequence: 9,
    });
    expect(boundedHeavy.projection.messages).toEqual([]);
    expect(boundedHeavy.projection.plans).toEqual([]);
    expect(boundedHeavy.projection.contextHandoffs).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify(boundedHeavy.projection), "utf8")).toBeLessThanOrEqual(
      THREAD_HISTORY_PAGE_POLICY.maxEncodedBytes,
    );
  });

  it("reserves pending questions, oversized actionable plans, and historical plan turn-item detail", () => {
    const requestId = RuntimeRequestId.make("pending-question");
    const card: OrchestrationV2TurnItem = {
      id: TurnItemId.make("pending-question-card"),
      type: "user_input_request",
      threadId: THREAD,
      runId: null,
      nodeId: NODE,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: null,
      requestId,
      responseMode: "message",
      questions: [{ id: "scope", header: "Scope", question: "q".repeat(40_000), options: [] }],
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    };
    const rows = Array.from({ length: 20 }, (_, i) => makeRow(i + 1, { outputBytes: 1_500 }));
    const boundedQuestion = buildBoundedThreadProjection({
      projection: {
        ...makeProjection(rows),
        turnItems: [card, ...rows.map((r) => r.item)],
        runtimeRequests: [
          {
            id: requestId,
            nodeId: NODE,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: NOW,
            resolvedAt: null,
          },
        ],
      },
      snapshotSequence: 9,
      policy: { ...THREAD_HISTORY_PAGE_POLICY, maxEncodedBytes: 64_000 },
    });
    expect(boundedQuestion.projection.turnItems).toContain(card);
    expect(
      Buffer.byteLength(JSON.stringify(boundedQuestion.projection), "utf8"),
    ).toBeLessThanOrEqual(64_000);

    const actionable = {
      ...makeProjection([makeRow(0)]),
      plans: [
        {
          id: "plan-actionable",
          threadId: THREAD,
          runId: null,
          nodeId: "node-actionable",
          status: "active",
          kind: "proposed_plan",
          markdown: "a".repeat(2_097_152),
        },
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    expect(
      buildBoundedThreadProjection({ projection: actionable, snapshotSequence: 9 }).projection
        .plans[0],
    ).toEqual(actionable.plans[0]);

    const detail = "Implement the historical plan exactly.\n".repeat(1_000);
    const planRow = {
      ...makeRow(0),
      item: {
        ...makeRow(0).item,
        type: "proposed_plan",
        planId: "plan-hist",
        markdown: detail,
        streaming: false,
      },
    } as unknown as OrchestrationV2ProjectedTurnItem;
    const boundedPlan = buildBoundedThreadProjection({
      projection: {
        ...makeProjection([planRow]),
        plans: [
          {
            id: "plan-hist",
            threadId: THREAD,
            runId: null,
            nodeId: "n",
            status: "completed",
            kind: "proposed_plan",
            markdown: detail,
          },
        ],
      } as unknown as OrchestrationV2ThreadProjection,
      snapshotSequence: 9,
    });
    expect(boundedPlan.projection.visibleTurnItems[0]?.item).toMatchObject({
      type: "proposed_plan",
      markdown: detail,
    });
    expect(boundedPlan.projection.plans[0]).toMatchObject({
      status: "completed",
      markdown: "",
      detailInTurnItem: true,
    });
  });

  it("prunes off-window completed assistant messages while retaining active, streaming, referenced, and latest-by-createdAt messages", () => {
    let seq = 0;
    const nextAt = () => DateTime.add(NOW, { seconds: (seq += 1) });
    const activeRunId = RunId.make("run-running");
    const settledBgRunId = RunId.make("run-bg-task");
    const cpRunId = RunId.make("run-checkpoint");
    const queuedRunId = RunId.make("run-queued");
    const bgUserId = MessageId.make("msg-bg-user");
    const bgLatestId = MessageId.make("msg-bg-latest");
    const cpUserId = MessageId.make("msg-cp-user");
    const cpLatestId = MessageId.make("msg-cp-latest");
    const handoffId = MessageId.make("msg-handoff-summary");
    const activeUserId = MessageId.make("msg-active-user");
    const activeDeliveryId = MessageId.make("msg-active-delivery");
    const visibleId = MessageId.make("msg-visible");
    const streamingId = MessageId.make("msg-streaming");
    const scriptId = MessageId.make("msg-workflow-script");
    const latestId = MessageId.make("msg-latest");
    const queuedUserId = MessageId.make("msg-queued-user");
    const pendingRequestId = RuntimeRequestId.make("req-pending-input");
    const pendingQuestionItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-pending-question"),
      type: "user_input_request",
      threadId: THREAD,
      runId: activeRunId,
      nodeId: NODE,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "running",
      title: null,
      requestId: pendingRequestId,
      responseMode: "message",
      questions: [{ id: "q1", header: "Check", question: "Proceed?", options: [] }],
      startedAt: NOW,
      completedAt: null,
      updatedAt: NOW,
    };
    const rows: OrchestrationV2ProjectedTurnItem[] = [
      {
        ...makeRow(0, { runId: settledBgRunId }),
        item: {
          ...makeRow(0, { runId: settledBgRunId }).item,
          nativeItemRef: { driver: CODEX_DRIVER, nativeId: "bg_task_1", strength: "strong" },
        },
      },
      {
        position: 1,
        visibility: "local",
        sourceThreadId: THREAD,
        sourceItemId: pendingQuestionItem.id,
        item: pendingQuestionItem,
      },
      ...Array.from({ length: 10 }, (_, i) => makeRow(i + 3)),
      makeAssistant(13, "Visible prose", { messageId: visibleId }),
    ];
    const full = {
      ...makeProjection(rows),
      runs: [
        { id: settledBgRunId, ordinal: 1, status: "completed", userMessageId: bgUserId },
        { id: cpRunId, ordinal: 2, status: "completed", userMessageId: cpUserId },
        {
          id: activeRunId,
          ordinal: 3,
          status: "running",
          userMessageId: activeUserId,
          delegatedCompletion: {
            disposition: "open",
            nextGeneration: 2,
            delivery: { generation: 1, messageId: activeDeliveryId, taskIds: [NODE] },
          },
        },
        { id: queuedRunId, ordinal: 4, status: "queued", userMessageId: queuedUserId },
      ],
      providerThreads: [
        {
          id: "pt-active",
          pendingBackgroundTasks: [{ kind: "command", taskId: "bg_task_1", runId: settledBgRunId }],
        },
      ],
      checkpoints: [
        { id: "cp-settled", runId: cpRunId, appRunOrdinal: 2, status: "ready", files: [] },
      ],
      contextHandoffs: [
        { id: "handoff-ready", status: "ready", summaryMessageId: handoffId, summaryText: "" },
      ],
      runtimeRequests: [{ id: pendingRequestId, status: "pending", kind: "user_input" }],
      messages: [
        makeMessage(bgUserId, "user", settledBgRunId, nextAt()),
        makeMessage(MessageId.make("msg-bg-older"), "assistant", settledBgRunId, nextAt()),
        makeMessage(bgLatestId, "assistant", settledBgRunId, nextAt()),
        makeMessage(cpUserId, "user", cpRunId, nextAt()),
        makeMessage(cpLatestId, "assistant", cpRunId, nextAt()),
        makeMessage(handoffId, "assistant", null, nextAt()),
        makeMessage(activeUserId, "user", activeRunId, nextAt()),
        makeMessage(activeDeliveryId, "user", null, nextAt()),
        ...Array.from({ length: 15 }, (_, i) =>
          makeMessage(MessageId.make(`off-${i}`), "assistant", activeRunId, nextAt()),
        ),
        makeMessage(visibleId, "assistant", activeRunId, nextAt()),
        makeMessage(streamingId, "assistant", activeRunId, nextAt(), { streaming: true }),
        makeMessage(scriptId, "user", null, nextAt(), { workflowScript: true }),
        // Newer completed message placed before an older streaming message (turn-item order).
        makeMessage(latestId, "assistant", activeRunId, DateTime.add(NOW, { seconds: 90 })),
        makeMessage(
          MessageId.make("msg-older-stream"),
          "assistant",
          activeRunId,
          DateTime.add(NOW, { seconds: 80 }),
          { streaming: true },
        ),
        makeMessage(queuedUserId, "user", queuedRunId, nextAt()),
      ],
    } as unknown as OrchestrationV2ThreadProjection;
    const policy = { maxItems: 2, maxEncodedBytes: 10_000_000 };
    const legacyMessages = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 9,
      policy,
    }).projection.messages;
    expect(legacyMessages.map((m) => m.id)).toContain(MessageId.make("off-0"));
    expect(legacyMessages.map((m) => m.id)).toContain(MessageId.make("off-14"));
    const pruned = buildBoundedThreadProjection({
      projection: full,
      snapshotSequence: 9,
      policy,
      pruneOffWindowMessages: true,
    });
    expect(pruned.projection.messages.map((m) => m.id)).toEqual([
      bgUserId,
      bgLatestId,
      cpUserId,
      cpLatestId,
      handoffId,
      activeUserId,
      activeDeliveryId,
      visibleId,
      streamingId,
      scriptId,
      latestId,
      MessageId.make("msg-older-stream"),
      queuedUserId,
    ]);
    expect(pruned.projection.turnItems.some((item) => item.id === pendingQuestionItem.id)).toBe(
      true,
    );
  });

  it("defers folded turns under mode=turn, keeps mode=work legacy behavior, and retains required rows", () => {
    const timeline = [
      makeUser(0, { runId: RUN, runStatus: "completed", text: "Implement refactor" }),
      makeAssistant(1, "Pre-anchor narration"),
      ...Array.from({ length: 80 }, (_, i) => makeWork(2 + i)),
      makeAssistant(82, "Intermediate progress 1"),
      makeSubagent(83, "completed"),
      makeTyped(84, "checkpoint"),
      ...Array.from({ length: 80 }, (_, i) => makeWork(85 + i)),
      makeAssistant(
        165,
        "Completed the initial refactor across all shared adapters and verified that legacy snapshot contracts keep their exact response shapes before moving on.",
      ),
      makeUser(166, {
        runId: RUN,
        runStatus: "completed",
        inputIntent: "steer",
        text: "Check edge B",
      }),
      makeAssistant(167, "Explicit final answer", { phase: "final_answer" }),
      makeAssistant(168, "Post-steer pre-anchor"),
      ...Array.from({ length: 155 }, (_, i) => makeWork(169 + i)),
      makeAssistant(
        324,
        "Final summary with full verification details across server, contracts, client-runtime, web, and mobile surfaces after verifying edge case B.",
      ),
    ];
    const legacy = deferWorkHistoryRows(timeline, undefined, undefined, "work");
    const legacyIds = new Set(legacy.map((r) => String(r.sourceItemId)));
    for (const id of ["item-82", "item-83", "item-84", "item-168"])
      expect(legacyIds.has(id)).toBe(true);
    for (const anchor of legacy.filter((r) => r.item.deferredWork !== undefined)) {
      expect(decodeThreadHistoryCursor(anchor.item.deferredWork!.cursor).dt).toBeUndefined();
      expect(anchor.item.deferredWork!.deferredTurn).toBeUndefined();
    }

    const folded = deferWorkHistoryRows(timeline, undefined, undefined, "turn");
    const foldedIds = new Set(folded.map((r) => String(r.sourceItemId)));
    for (const kept of [
      "item-0",
      "item-1",
      "item-2",
      "item-165",
      "item-166",
      "item-167",
      "item-168",
      "item-169",
      "item-324",
    ]) {
      expect(foldedIds.has(kept)).toBe(true);
    }
    for (const hidden of ["item-82", "item-83", "item-84"])
      expect(foldedIds.has(hidden)).toBe(false);
    const firstAnchor = folded.find((r) => r.sourceItemId === "item-2")!;
    expect(firstAnchor.item.deferredWork!.deferredTurn).toBe(true);
    expect(decodeThreadHistoryCursor(firstAnchor.item.deferredWork!.cursor).dt).toBe(true);
    expect(firstAnchor.item.deferredWork!.itemCount).toBe(163);
    expect(
      deferWorkHistoryRows(timeline, undefined, "msg-assistant-82", "turn").some(
        (r) => r.sourceItemId === "item-82",
      ),
    ).toBe(true);

    const { expanded, pages, cursors } = expandCursor(
      timeline,
      firstAnchor.item.deferredWork!.cursor,
      firstAnchor.sourceItemId,
      9,
    );
    expect(pages).toBeGreaterThan(1);
    expect(expanded).toHaveLength(163);
    for (const c of cursors) expect(decodeThreadHistoryCursor(c).dt).toBe(true);
    for (const id of ["item-2", "item-82", "item-83", "item-84"]) expect(expanded).toContain(id);
    for (const id of ["item-165", "item-324"]) expect(expanded).not.toContain(id);

    const runningSibling = {
      ...makeSubagent(84, "running"),
      sourceItemId: TurnItemId.make("item-83b"),
      item: {
        ...makeSubagent(84, "running").item,
        id: TurnItemId.make("item-83b"),
        subagentId: NodeId.make("sub-83b"),
      },
    };
    const liveFolded = deferWorkHistoryRows(
      [...timeline.slice(0, 84), runningSibling, ...timeline.slice(84)],
      undefined,
      undefined,
      "turn",
    );
    expect(liveFolded.some((r) => r.sourceItemId === "item-83")).toBe(true);
    expect(liveFolded.some((r) => r.sourceItemId === "item-82")).toBe(false);
    expect(
      deferWorkHistoryRows(
        timeline.map((r) => ({ ...r, item: { ...r.item, runStatus: "running" } })),
        undefined,
        undefined,
        "turn",
      ),
    ).toHaveLength(timeline.length);
  });

  it("retains zen steer answers, attachments, workflow/latest subagents, and async/no-reply boundaries", () => {
    const parity = [
      makeUser(0, { runId: RUN, runStatus: "completed", messageId: "msg-u0" }),
      ...Array.from({ length: 155 }, (_, i) => makeWork(1 + i)),
      makeAssistant(
        156,
        "Finished the full implementation across server, contracts, and client-runtime layers and verified that legacy wire behavior remains completely unchanged.",
        { messageId: "msg-pre-steer" },
      ),
      makeTyped(157, "system_notice"),
      makeTyped(158, "todo_list"),
      makeWork(159, "Preparing workspace"),
      makeUser(160, {
        runId: RUN,
        runStatus: "completed",
        inputIntent: "steer",
        messageId: "msg-steer",
      }),
      makeWork(161),
      makeAssistant(162, "Yes, checking that now.", { messageId: "msg-zen-steer" }),
      makeAssistant(163, "Running remaining checks.", { messageId: "msg-after-zen" }),
      makeTyped(164, "proposed_plan"),
      ...Array.from({ length: 80 }, (_, i) => makeWork(165 + i)),
      makeAssistant(245, "Still checking.", { messageId: "msg-mid-deferred" }),
      ...Array.from({ length: 80 }, (_, i) => makeWork(246 + i)),
      makeAssistant(326, "Everything is complete.", { messageId: "msg-terminal" }),
    ];
    const parityIds = new Set(
      deferWorkHistoryRows(parity, undefined, undefined, "turn").map((r) => String(r.sourceItemId)),
    );
    for (const id of ["item-156", "item-162", "item-163", "item-164", "item-326"])
      expect(parityIds.has(id)).toBe(true);
    expect(parityIds.has("item-245")).toBe(false);

    const cpOnly = deferWorkHistoryRows(
      [
        makeUser(0, { runId: RUN, runStatus: "completed" }),
        ...Array.from({ length: 80 }, (_, i) => makeWork(1 + i)),
        makeTyped(81, "checkpoint"),
        ...Array.from({ length: 80 }, (_, i) => makeWork(82 + i)),
        makeAssistant(162, "Done."),
      ],
      undefined,
      undefined,
      "turn",
    );
    const cpAnchor = cpOnly.find((r) => r.item.deferredWork !== undefined)!;
    expect(decodeThreadHistoryCursor(cpAnchor.item.deferredWork!.cursor).dt).toBe(true);
    expect(cpAnchor.item.deferredWork!.deferredTurn).toBeUndefined();

    const withAttachments = [
      makeUser(0, { runId: RUN, runStatus: "completed" }),
      ...Array.from({ length: 80 }, (_, i) => makeWork(1 + i)),
      makeAssistant(81, "Plain update"),
      makeAssistant(82, "Chart", { attachments: [{ id: "att-1" }] }),
      makeAssistant(83, "Report", { hasAttachments: true }),
      ...Array.from({ length: 80 }, (_, i) => makeWork(84 + i)),
      makeAssistant(164, "All done."),
    ];
    const attIds = new Set(
      deferWorkHistoryRows(withAttachments, undefined, undefined, "turn").map((r) =>
        String(r.sourceItemId),
      ),
    );
    expect(attIds.has("item-81")).toBe(false);
    expect(attIds.has("item-82")).toBe(true);
    expect(attIds.has("item-83")).toBe(true);

    const withSubagents = [
      makeUser(0, { runId: RUN, runStatus: "completed" }),
      ...Array.from({ length: 80 }, (_, i) => makeWork(1 + i)),
      makeSubagent(81, "completed", false),
      makeSubagent(82, "completed", true),
      ...Array.from({ length: 80 }, (_, i) => makeWork(83 + i)),
      makeAssistant(163, "All done."),
    ];
    const olderSub = deferWorkHistoryRows(
      withSubagents,
      undefined,
      undefined,
      "turn",
      RunId.make("run:newer"),
    );
    expect(olderSub.some((r) => r.sourceItemId === "item-81")).toBe(false);
    expect(olderSub.some((r) => r.sourceItemId === "item-82")).toBe(true);
    const subAnchor = olderSub.find((r) => r.item.deferredWork !== undefined)!;
    expect(decodeThreadHistoryCursor(subAnchor.item.deferredWork!.cursor).ds).toBe(true);
    const subExpanded = expandCursor(
      withSubagents,
      subAnchor.item.deferredWork!.cursor,
      subAnchor.sourceItemId,
      10,
    );
    expect(subExpanded.expanded).toContain("item-81");
    expect(subExpanded.expanded).not.toContain("item-82");
    expect(
      deferWorkHistoryRows(withSubagents, undefined, undefined, "turn", RUN).some(
        (r) => r.sourceItemId === "item-81",
      ),
    ).toBe(true);

    const asyncOnly = [
      makeUser(0, { runId: RUN, runStatus: "completed" }),
      ...Array.from({ length: 80 }, (_, i) => makeWork(1 + i)),
      makeTyped(81, "checkpoint"),
      makeAssistant(82, "Async note", { delivery: "async" }),
      ...Array.from({ length: 80 }, (_, i) => makeWork(83 + i)),
      makeTyped(163, "checkpoint"),
    ];
    const asyncIds = new Set(
      deferWorkHistoryRows(asyncOnly, undefined, undefined, "turn").map((r) =>
        String(r.sourceItemId),
      ),
    );
    for (const id of ["item-81", "item-82", "item-163"]) expect(asyncIds.has(id)).toBe(true);
  });

  it("selects only foldable runs reachable in page and validates v1 cursors and deleted-anchor fallbacks", () => {
    let ord = 0;
    const lite = (
      runId: RunId,
      type: "user_message" | "command_execution" | "assistant_message",
    ) => {
      const i = ord++;
      return {
        position: i,
        visibility: "local" as const,
        sourceThreadId: THREAD,
        sourceItemId: TurnItemId.make(`item-${i}`),
        item: {
          id: `item-${i}`,
          type,
          runId,
          status: "completed" as const,
          ordinal: i,
          runStatus: "completed",
          ...(type === "user_message"
            ? { inputIntent: "turn_start" as const, createdBy: "user" as const }
            : {}),
          ...(type === "command_execution" ? { persistentOutput: false } : {}),
        },
      };
    };
    const [runOlder, runInPage, runReplyOnly, runLatest] = [
      "older",
      "in-page",
      "reply-only",
      "latest",
    ].map((k) => RunId.make(`run:${k}`));
    const rows = [
      lite(runOlder!, "user_message"),
      ...Array.from({ length: 160 }, () => lite(runOlder!, "command_execution")),
      lite(runOlder!, "assistant_message"),
      lite(runInPage!, "user_message"),
      ...Array.from({ length: 160 }, () => lite(runInPage!, "command_execution")),
      lite(runInPage!, "assistant_message"),
      lite(runReplyOnly!, "user_message"),
      ...Array.from({ length: 5 }, () => lite(runReplyOnly!, "assistant_message")),
      lite(runLatest!, "user_message"),
      lite(runLatest!, "assistant_message"),
    ];
    const latestUser = rows.find((r) => r.item.runId === runLatest)!;
    const pageCursor = encodeThreadHistoryCursor({
      snapshotSequence: 0,
      sourceThreadId: THREAD,
      sourceItemId: latestUser.sourceItemId,
      position: latestUser.position,
      ordinal: latestUser.item.ordinal,
    });
    expect(
      selectTurnFoldCandidateRuns({
        items: rows,
        cursor: pageCursor,
        policy: { ...OLDER_THREAD_HISTORY_PAGE_POLICY, maxUserTurns: 2 },
      }).map((r) => r.runId),
    ).toEqual([runInPage]);

    expect(
      decodeThreadHistoryCursor(
        encodeThreadHistoryCursor({
          snapshotSequence: 5,
          sourceThreadId: THREAD,
          sourceItemId: TurnItemId.make("item-1"),
          position: 0,
          ordinal: 1,
        }),
      ),
    ).toEqual({ v: 1, seq: 5, st: THREAD, si: "item-1", p: 0, o: 1 });
    expect(
      decodeThreadHistoryCursor(
        encodeThreadHistoryCursor({
          snapshotSequence: 5,
          sourceThreadId: THREAD,
          sourceItemId: TurnItemId.make("item-1"),
          position: 0,
          inclusive: true,
          deferredTurn: true,
        }),
      ),
    ).toMatchObject({ v: 1, inclusive: true, dt: true });
    const raw = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    for (const bad of [
      "",
      "a".repeat(5_000),
      "not-json",
      raw({ v: 2, seq: 1, st: "t", si: "i", p: 0 }),
      raw({ v: 1, seq: -1, st: "t", si: "i", p: 0 }),
      raw({ v: 1, seq: 1, st: "t", si: "i", p: 0, dt: "yes" }),
      raw({ v: 1, seq: 1, st: "t", si: "i", p: 0, o: -5 }),
    ]) {
      expect(() => decodeThreadHistoryCursor(bad)).toThrow("Invalid thread history cursor.");
    }

    const anchor = makeWork(0);
    const tail = [makeWork(50), makeWork(51), makeWork(52)];
    const legacyCursor = encodeThreadHistoryCursor({
      snapshotSequence: 9,
      sourceThreadId: THREAD,
      sourceItemId: tail[2]!.sourceItemId,
      position: 52,
      inclusive: true,
    });
    expect(
      selectDeferredWorkPage({
        items: tail,
        cursor: legacyCursor,
        throughEntryId: anchor.sourceItemId,
        anchor,
        snapshotSequence: 9,
      }).items.map((r) => r.sourceItemId),
    ).toEqual(tail.map((r) => r.sourceItemId));
    const turnCursor = encodeThreadHistoryCursor({
      snapshotSequence: 9,
      sourceThreadId: THREAD,
      sourceItemId: tail[2]!.sourceItemId,
      position: 52,
      inclusive: true,
      deferredTurn: true,
    });
    expect(() =>
      selectDeferredWorkPage({
        items: tail,
        cursor: turnCursor,
        throughEntryId: anchor.sourceItemId,
        anchor,
        snapshotSequence: 9,
      }),
    ).toThrow("Invalid thread history cursor.");
    expect(
      selectDeferredWorkPage({
        items: [makeRow(1), ...tail],
        cursor: turnCursor,
        throughEntryId: anchor.sourceItemId,
        snapshotSequence: 9,
      }).items.map((r) => r.sourceItemId),
    ).toEqual(tail.map((r) => r.sourceItemId));

    const nullTimeline = [makeRow(1), makeRow(2), makeUser(3), makeRow(4), makeRow(5)];
    const nullCursor = encodeThreadHistoryCursor({
      snapshotSequence: 10,
      sourceThreadId: THREAD,
      sourceItemId: nullTimeline[4]!.sourceItemId,
      position: 5,
      inclusive: true,
    });
    expect(
      selectDeferredWorkPage({
        items: nullTimeline,
        cursor: nullCursor,
        throughEntryId: TurnItemId.make("deleted-anchor"),
        snapshotSequence: 10,
      }).items.map((r) => r.sourceItemId),
    ).toEqual(["item-4", "item-5"]);

    const runRows = [makeWork(10), makeSubagent(11), makeWork(12)];
    const noSubCursor = encodeThreadHistoryCursor({
      snapshotSequence: 11,
      sourceThreadId: THREAD,
      sourceItemId: runRows[2]!.sourceItemId,
      position: 12,
      inclusive: true,
      deferredTurn: true,
      deferredSubagents: false,
    });
    expect(
      selectDeferredWorkPage({
        items: runRows,
        cursor: noSubCursor,
        throughEntryId: TurnItemId.make("deleted-anchor"),
        snapshotSequence: 11,
      }).items.map((r) => r.sourceItemId),
    ).toEqual(["item-10", "item-12"]);
  });
});
