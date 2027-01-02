import {
  CheckpointId,
  CheckpointScopeId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";

import { linkProjectionArrayReplacement } from "../state/orchestrationV2Projection.ts";
import { summarizeToolGroup } from "./presentation.ts";
import {
  buildThreadFeed,
  createThreadFeedCache,
  createWorkRowCopyCoordinator,
  deriveThreadFeedPresentation,
  formatItemCopyText,
  messageFoldRunId,
  resolveWorkRowCopyText,
  threadFeedCompactionLabels,
  threadFeedEntryMatchesSource,
  workEntryRowLabel,
  type ThreadFeedCache,
  type ThreadFeedEntry,
  type ThreadFeedLatestRun,
} from "./threadFeed.ts";

const threadId = ThreadId.make("thread-1");
const sourceThreadId = ThreadId.make("thread-source");
const runId = RunId.make("run-1");

const atSecond = (seconds: number) =>
  `2026-06-20T00:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}.000Z`;
const activitiesOf = (entries: ReadonlyArray<ThreadFeedEntry>) =>
  entries.flatMap((e) => (e.type === "activity-group" ? e.activities : []));
const feedValues = (rows: ReadonlyArray<ThreadFeedEntry>) => JSON.parse(JSON.stringify(rows));
const createDeferred = <T>() => {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((r) => {
      resolve = r;
    }),
    resolve,
  };
};

const base = (id: string, updatedAt: string, ordinal: number) => {
  const timestamp = DateTime.makeUnsafe(updatedAt);
  return {
    id: TurnItemId.make(id),
    threadId,
    runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: timestamp,
    completedAt: timestamp,
    updatedAt: timestamp,
  };
};
const projected = (
  item: OrchestrationV2TurnItem,
  position: number,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"] = "local",
): OrchestrationV2ProjectedTurnItem => ({
  position,
  visibility,
  sourceThreadId: visibility === "local" ? threadId : sourceThreadId,
  sourceItemId: item.id,
  item,
});
const userMessage = (updatedAt = "2026-06-20T00:00:01.000Z") => ({
  ...base("item-user", updatedAt, 0),
  type: "user_message" as const,
  messageId: MessageId.make("message-user"),
  createdBy: "user" as const,
  creationSource: "mobile" as const,
  inputIntent: "turn_start" as const,
  text: "Run checks",
  attachments: [],
});
const command = (updatedAt = "2026-06-20T00:00:02.000Z") => ({
  ...base("item-command", updatedAt, 1),
  type: "command_execution" as const,
  input: "vp check",
  output: "ok",
  exitCode: 0,
});
const assistantMessage = (updatedAt = "2026-06-20T00:00:03.000Z") => ({
  ...base("item-assistant", updatedAt, 2),
  type: "assistant_message" as const,
  messageId: MessageId.make("message-assistant"),
  text: "Done",
  streaming: false,
});
const compactionItem = (
  id: string,
  updatedAt: string,
  ordinal: number,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "compaction" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "compaction" }> => ({
  ...base(id, updatedAt, ordinal),
  type: "compaction",
  driver: ProviderDriverKind.make("claude"),
  ...overrides,
});
const subagentItem = (
  id: string,
  updatedAt: string,
  ordinal: number,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "subagent" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
  ...base(id, updatedAt, ordinal),
  type: "subagent",
  subagentId: NodeId.make(id),
  origin: "app_owned",
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  childThreadId: sourceThreadId,
  prompt: `Inspect ${id}`,
  result: "Done",
  ...overrides,
});
const reasoningItem = (
  id: string,
  updatedAt: string,
  ordinal: number,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "reasoning" }>> = {},
): Extract<OrchestrationV2TurnItem, { type: "reasoning" }> => ({
  ...base(id, updatedAt, ordinal),
  type: "reasoning",
  text: id,
  streaming: false,
  ...overrides,
});
const errorItem = (
  id: string,
  updatedAt: string,
  ordinal: number,
  failureClass: "provider_error" | "usage_limit" = "provider_error",
  message = "The provider stopped this turn.",
): Extract<OrchestrationV2TurnItem, { type: "error" }> => ({
  ...base(id, updatedAt, ordinal),
  type: "error",
  status: "failed",
  failure: { class: failureClass, message, code: null, retryable: true },
});
const feedOf = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  buildThreadFeed(items.map((item, i) => projected(item, i)));

it("keeps MCP app cards beside tool activity and renders historical plans from paged items", () => {
  const mcpApp = {
    attachmentId: "app-html",
    server: "repro",
    tool: "agg",
    resourceUri: "ui://repro/viz",
  };
  const appItem: OrchestrationV2TurnItem = {
    ...base("app", "2026-08-29T00:00:00.000Z", 1),
    type: "dynamic_tool",
    toolName: "repro.agg",
    status: "failed",
    input: { query: "@type:view" },
    output: { cheMcpApp: mcpApp, result: { content: [], isError: true } },
  };
  const mcpFeed = feedOf([appItem]);
  expect(mcpFeed).toContainEqual(expect.objectContaining({ type: "mcp-app", app: mcpApp }));
  expect(activitiesOf(mcpFeed)[0]?.getFullDetail()).toContain("@type:view");

  const plan = {
    ...base("historical-plan", "2026-08-29T00:00:00.000Z", 1),
    type: "proposed_plan",
    planId: "p",
    markdown: "Full plan",
    streaming: false,
  } as OrchestrationV2TurnItem;
  const entries = feedOf([userMessage(), command(), plan, assistantMessage()]);
  const presented = deriveThreadFeedPresentation(entries, null, new Set());
  expect(presented.map((e) => e.type)).toEqual([
    "message",
    "run-fold",
    "activity-group",
    "message",
  ]);
  expect(presented.findIndex((e) => threadFeedEntryMatchesSource(e, plan.id))).toBe(2);
  expect(presented.some((e) => threadFeedEntryMatchesSource(e, "missing"))).toBe(false);
  expect(messageFoldRunId(entries, plan.id, presented)).toBe(runId);
});

it("handles compact dividers, skipped compactions, double-compact folds, and resume labels", () => {
  const prompt = projected({ ...userMessage(), text: "/compact", idleCompaction: "onReturn" }, 0);
  const startedAt = "2026-06-20T00:00:01.000Z";
  const latestRun = { runId, status: "running" as const, startedAt, completedAt: null };
  expect(
    deriveThreadFeedPresentation(
      buildThreadFeed([prompt]),
      latestRun,
      new Set(),
      new Set(),
      startedAt,
    )[0]?.type,
  ).toBe("message");
  for (const status of ["running", "completed", "failed"] as const) {
    const rows = deriveThreadFeedPresentation(
      buildThreadFeed([
        prompt,
        projected(compactionItem("cmp", atSecond(2), 1, { status, beforeTokenCount: 100_000 }), 1),
      ]),
      latestRun,
      new Set(),
      new Set(),
      startedAt,
    );
    expect(rows.map((e) => e.type)).toEqual(["activity-group"]);
  }
  const skipped = deriveThreadFeedPresentation(
    buildThreadFeed([
      prompt,
      projected(compactionItem("cmp", atSecond(2), 1, { status: "interrupted" }), 1),
      projected(
        {
          ...base("int", atSecond(3), 2),
          type: "run_interrupt_result",
          status: "interrupted",
          message: "Skipped compaction",
        },
        2,
      ),
    ]),
    { runId, status: "interrupted", startedAt, completedAt: atSecond(3) },
    new Set(),
  );
  expect(activitiesOf(skipped).map((a) => a.projectedItem.item.type)).toEqual(["compaction"]);

  const beforeStart = deriveThreadFeedPresentation(
    feedOf([
      { ...userMessage(), text: "/compact" },
      {
        ...base("int", atSecond(3), 1),
        type: "run_interrupt_result",
        status: "interrupted",
        message: "Before start",
      },
    ]),
    { runId, status: "interrupted", startedAt, completedAt: atSecond(3) },
    new Set(),
  );
  expect(activitiesOf(beforeStart).map((a) => a.projectedItem.item.type)).toContain(
    "run_interrupt_result",
  );

  const doubled = feedOf([
    userMessage(),
    compactionItem("c1", atSecond(3), 1, {
      status: "completed",
      beforeTokenCount: 100_000,
      afterTokenCount: 20_000,
    }),
    command(),
    compactionItem("c2", atSecond(3), 3, {
      status: "completed",
      beforeTokenCount: 90_000,
      afterTokenCount: 20_000,
    }),
  ]);
  const doneRun = { runId, status: "completed" as const, startedAt, completedAt: atSecond(3) };
  const counts = (rows: ReadonlyArray<ThreadFeedEntry>) =>
    activitiesOf(rows).flatMap(({ projectedItem: { item } }) =>
      item.type === "compaction" ? [item.beforeTokenCount] : [],
    );
  expect(counts(deriveThreadFeedPresentation(doubled, doneRun, new Set()))).toEqual([90_000]);
  expect(counts(deriveThreadFeedPresentation(doubled, doneRun, new Set([runId])))).toEqual([
    100_000, 90_000,
  ]);

  const requestId = RuntimeRequestId.make("resume-compaction");
  const resumeFeed = feedOf([
    userMessage(),
    {
      ...base("rq", atSecond(2), 1),
      type: "user_input_request",
      requestId,
      questions: [],
      questionAnswer: {
        requestId,
        questionTextById: {
          resume:
            "This session is 2h 10m old and uses 200,000 tokens. Compact it before continuing?",
        },
        answers: { resume: "Compact and continue" },
        attachmentsByQuestionId: {},
      },
    },
    compactionItem("resume-compact", atSecond(3), 2, {
      status: "completed",
      beforeTokenCount: 200_000,
    }),
    compactionItem("auto-compact", atSecond(4), 3, {
      status: "completed",
      beforeTokenCount: 200_000,
    }),
  ]);
  const labels = threadFeedCompactionLabels(resumeFeed);
  const compactRows = resumeFeed.filter(
    (e) => e.type === "activity-group" && e.activities[0]?.projectedItem.item.type === "compaction",
  );
  expect(labels.get(compactRows[0]!.id)).toEqual({
    title: "Context compacted after 2h 10m idle",
    compacting: "Compacting…",
  });
  expect(labels.get(compactRows[1]!.id)).toBeUndefined();
});

describe("buildThreadFeed", () => {
  it("hides withdrawn replies, times runs from their own rows, and caches identical row arrays", () => {
    const reply = assistantMessage();
    const withdrawn: OrchestrationV2TurnItem = {
      ...reply,
      ...base("draft", atSecond(2), 1),
      messageId: MessageId.make("draft"),
      status: "cancelled",
      text: "",
    };
    expect(feedOf([withdrawn, reply])).toMatchObject([
      { type: "message", message: { text: "Done" } },
    ]);

    const later = RunId.make("run-2");
    const timed = feedOf([
      userMessage("2026-05-20T00:00:01.000Z"),
      { ...command(), runId: later },
      { ...assistantMessage(), runId: later },
    ]);
    expect(
      deriveThreadFeedPresentation(timed, null, new Set()).find((e) => e.type === "run-fold"),
    ).toMatchObject({ label: "Worked for 1s", createdAt: "2026-06-20T00:00:02.000Z" });

    const rows = [projected(userMessage(), 0), projected(reply, 1)];
    const cache = createThreadFeedCache();
    const first = buildThreadFeed(rows, { cache });
    expect(buildThreadFeed(rows, { cache })).toBe(first);
    expect(buildThreadFeed([...rows], { cache })).not.toBe(first);
  });

  it("keeps async answers in question history unless starting a later run, and keeps answered questions visible", () => {
    const requestId = RuntimeRequestId.make("question");
    const question: OrchestrationV2TurnItem = {
      ...base("question", atSecond(1), 0),
      type: "user_input_request",
      requestId,
      questions: [],
      questionAnswer: { requestId, answers: { color: "Blue" }, attachmentsByQuestionId: {} },
    };
    const answer: OrchestrationV2TurnItem = {
      ...userMessage(),
      id: TurnItemId.make("answer"),
      messageId: MessageId.make(`async-answer:${requestId}`),
    };
    const combined = feedOf([question, answer]);
    expect(combined).toHaveLength(1);
    expect(combined[0]).toMatchObject({
      type: "activity-group",
      activities: [{ workEntry: { questionAnswer: question.questionAnswer } }],
    });
    expect(feedOf([answer])[0]?.type).toBe("message");

    for (const cached of [false, true]) {
      const settledPrefix = [
        projected({ ...question, runId: RunId.make("run-8") }, 0),
        projected(
          {
            ...userMessage(),
            id: TurnItemId.make("q"),
            messageId: MessageId.make("q"),
            runId: RunId.make("run-9"),
          },
          1,
        ),
        projected(
          {
            ...assistantMessage(),
            id: TurnItemId.make("r9"),
            messageId: MessageId.make("r9"),
            runId: RunId.make("run-9"),
          },
          2,
        ),
      ];
      const rows = [
        ...settledPrefix,
        projected({ ...answer, runId: RunId.make("run-10") }, 3),
        projected(
          {
            ...assistantMessage(),
            id: TurnItemId.make("r10"),
            messageId: MessageId.make("r10"),
            runId: RunId.make("run-10"),
          },
          4,
        ),
      ];
      const cache = cached ? createThreadFeedCache() : undefined;
      if (cache) buildThreadFeed(settledPrefix, { cache });
      expect(
        buildThreadFeed(rows, cache ? { cache } : {}).flatMap((e) =>
          e.type === "message" ? [e.id] : [],
        ),
      ).toEqual(["q", "r9", `async-answer:${requestId}`, "r10"]);
    }

    const presented = deriveThreadFeedPresentation(
      feedOf([userMessage(), command(), question, assistantMessage()]),
      null,
      new Set(),
    );
    expect(presented.map((e) => e.type)).toEqual([
      "message",
      "run-fold",
      "activity-group",
      "message",
    ]);
  });

  it("omits raw tool output and patch bodies, counts multi-file patches, and anchors feedback", () => {
    const raw = "RAW_TOOL_OUTPUT";
    const items: OrchestrationV2TurnItem[] = [
      { ...command(), output: raw },
      {
        ...base("dyn", atSecond(3), 2),
        type: "dynamic_tool",
        toolName: "example",
        input: { query: "keep" },
        output: { text: raw },
      },
      {
        ...base("fc", atSecond(4), 3),
        type: "file_change",
        fileName: "src/a.ts",
        diffStr: raw,
        oldStr: raw,
        newStr: raw,
        changes: [
          { operation: "update", path: "src/a.ts" },
          { operation: "add", path: "src/b.ts" },
          { operation: "update", path: "src/c.ts", oldPath: "src/old.ts" },
        ],
      },
    ];
    const activities = activitiesOf(feedOf(items));
    for (const a of activities) {
      expect(a.getFullDetail()).not.toContain(raw);
      expect(a.getCopyText()).not.toContain(raw);
    }
    expect(activities[1]?.getFullDetail()).toContain("keep");
    expect(workEntryRowLabel(activities[2]!.workEntry)).toBe("src/a.ts +2 more");
    expect(summarizeToolGroup([activities[2]!.workEntry]).summary).toBe("Changed 3 files");

    const anchored = buildThreadFeed(
      [
        projected(userMessage("2026-08-29T00:00:01.000Z"), 0),
        projected(
          {
            ...userMessage("2026-08-29T00:00:05.000Z"),
            id: TurnItemId.make("u2"),
            messageId: MessageId.make("u2"),
            ordinal: 2,
          },
          1,
        ),
      ],
      {
        anchoredMessages: [
          {
            id: MessageId.make("fb"),
            role: "user",
            text: "fb",
            streaming: false,
            createdAt: "2026-08-29T00:00:03.000Z",
            updatedAt: "2026-08-29T00:00:03.000Z",
          },
        ],
      },
    );
    expect(anchored.filter((e) => e.type === "message").map((e) => e.id)).toEqual([
      "message-user",
      "fb",
      "u2",
    ]);
  });

  it("preserves authoritative V2 order, separates attempts, and keeps inherited/synthetic identity", () => {
    const ordered = feedOf([
      userMessage(atSecond(3)),
      command(atSecond(1)),
      assistantMessage(atSecond(2)),
    ]);
    expect(ordered.map((e) => e.id)).toEqual([
      "message-user",
      "local:thread-1:item-command",
      "message-assistant",
    ]);

    const n1 = NodeId.make("n1");
    const n2 = NodeId.make("n2");
    const mkAttempt = (
      id: string,
      attemptOrdinal: number,
      rootNodeId: NodeId,
      reason: "initial" | "retry",
    ): OrchestrationV2RunAttempt => ({
      id: RunAttemptId.make(id),
      runId,
      attemptOrdinal,
      rootNodeId,
      providerInstanceId: ProviderInstanceId.make("p"),
      providerThreadId: ProviderThreadId.make("pt"),
      providerTurnId: null,
      reason,
      status: "completed",
      startedAt: DateTime.makeUnsafe(atSecond(attemptOrdinal)),
      completedAt: DateTime.makeUnsafe(atSecond(attemptOrdinal + 1)),
    });
    const split = buildThreadFeed(
      [
        projected({ ...command(), nodeId: n1 }, 0),
        projected(
          { ...command(atSecond(3)), id: TurnItemId.make("c2"), ordinal: 2, nodeId: n2 },
          1,
        ),
      ],
      { attempts: [mkAttempt("a1", 1, n1, "initial"), mkAttempt("a2", 2, n2, "retry")] },
    );
    expect(
      split.map((e) => (e.type === "activity-group" ? e.activities[0]?.attemptId : null)),
    ).toEqual(["a1", "a2"]);

    const { providerThreadId: _pt, ...forkBase } = base("item-fork", atSecond(3), 2);
    const inherited = projected(command(), 0, "inherited");
    const synthetic = projected(
      {
        ...forkBase,
        type: "fork",
        source: { type: "run", threadId: sourceThreadId, runId },
        targetThreadId: threadId,
      },
      1,
      "synthetic",
    );
    const acts = activitiesOf(buildThreadFeed([inherited, synthetic]));
    expect(acts.map((a) => a.projectedItem.visibility)).toEqual(["inherited", "synthetic"]);
    expect(acts[1]?.prominent).toBe(true);
  });

  it("folds progress, splits folds at steers, keeps resource cards visible, and respects run folds", () => {
    const opening = {
      ...assistantMessage("2026-06-20T00:00:01.500Z"),
      id: TurnItemId.make("item-opening"),
      messageId: MessageId.make("message-opening"),
      text: "Checking config.",
    };
    const middle = {
      ...assistantMessage("2026-06-20T00:00:02.500Z"),
      id: TurnItemId.make("item-middle"),
      messageId: MessageId.make("message-middle"),
      text: "Checking build.",
    };
    const steer = {
      ...userMessage(atSecond(4)),
      id: TurnItemId.make("item-steer"),
      messageId: MessageId.make("message-steer"),
      inputIntent: "steer" as const,
    };
    const feed = feedOf([userMessage(), opening, command(), middle, assistantMessage()]);
    const latestRun = {
      runId,
      status: "completed" as const,
      startedAt: atSecond(1),
      completedAt: atSecond(3),
    };
    expect(deriveThreadFeedPresentation(feed, latestRun, new Set()).map((e) => e.id)).toEqual([
      "message-user",
      "run-fold:run-1",
      "message-assistant",
    ]);
    expect(
      messageFoldRunId(feed, "message-middle", deriveThreadFeedPresentation(feed, null, new Set())),
    ).toBe(runId);

    const steered = feedOf([
      userMessage(),
      command(),
      steer,
      { ...command(atSecond(6)), id: TurnItemId.make("after") },
      { ...middle, updatedAt: DateTime.makeUnsafe(atSecond(7)) },
      assistantMessage(atSecond(9)),
    ]);
    expect(
      deriveThreadFeedPresentation(steered, null, new Set()).map((e) =>
        e.type === "message" ? e.id : e.type,
      ),
    ).toEqual(["message-user", "run-fold", "message-steer", "run-fold", "message-assistant"]);

    const { providerThreadId: _pt, ...forkBase } = base("item-fork", atSecond(2), 2);
    const resources = feedOf([
      userMessage(),
      subagentItem("sub", "2026-06-20T00:00:01.500Z", 1),
      {
        ...forkBase,
        type: "fork",
        source: { type: "run", threadId, runId },
        targetThreadId: sourceThreadId,
      },
      {
        ...base("created", atSecond(4), 4),
        type: "thread_created",
        targetThreadId: sourceThreadId,
        targetRunId: null,
        targetProviderInstanceId: ProviderInstanceId.make("codex"),
        targetModel: "gpt-5.4",
      },
      assistantMessage(atSecond(5)),
    ]);
    expect(deriveThreadFeedPresentation(resources, null, new Set()).map((e) => e.type)).toEqual([
      "message",
      "run-fold",
      "activity-group",
      "activity-group",
      "message",
    ]);

    // regression: #21393 progress without tool calls folds
    expect(
      deriveThreadFeedPresentation(
        feedOf([userMessage(), opening, assistantMessage()]),
        null,
        new Set(),
      ).map((e) => e.id),
    ).toEqual(["message-user", "run-fold:run-1", "message-assistant"]);
  });

  it("keeps running subagents visible in settled runs and folds imported V1 and provider-native subagent runs", () => {
    const runningSub = subagentItem("item-live", atSecond(3), 2, {
      providerTurnId: ProviderTurnId.make("pt-1"),
      status: "running",
      completedAt: null,
      result: null,
    });
    const settled = {
      runId,
      status: "completed" as const,
      startedAt: atSecond(1),
      completedAt: atSecond(5),
    };
    const live = deriveThreadFeedPresentation(
      feedOf([userMessage(), command(), runningSub, assistantMessage(atSecond(5))]),
      settled,
      new Set(),
    );
    expect(activitiesOf(live).map((a) => a.projectedItem.item.id)).toEqual(["item-live"]);

    const v1 = <T extends OrchestrationV2TurnItem>(item: T, id: string) => ({
      ...item,
      id: TurnItemId.make(id),
      runId: null,
    });
    const v1Presented = deriveThreadFeedPresentation(
      feedOf([
        v1(userMessage("2026-06-20T00:00:00.000Z"), "p"),
        v1({ ...assistantMessage(atSecond(2)), messageId: MessageId.make("u") }, "u"),
        v1(command(atSecond(4)), "c"),
        v1({ ...assistantMessage(atSecond(8)), messageId: MessageId.make("a") }, "a"),
        {
          ...userMessage(atSecond(60)),
          id: TurnItemId.make("new"),
          messageId: MessageId.make("new"),
        },
      ]),
      { runId, status: "running", startedAt: atSecond(60), completedAt: null },
      new Set(),
      new Set(),
      atSecond(60),
    )
      .slice(0, 3)
      .map((e) => (e.type === "message" ? e.message.role : e.type));
    expect(v1Presented).toEqual(["user", "run-fold", "assistant"]);

    // regression: #40551 waiting label remains while children run after parent status message
    const parked = deriveThreadFeedPresentation(
      feedOf([
        userMessage(),
        subagentItem("a", atSecond(2), 1, {
          status: "running",
          completedAt: null,
          origin: "provider_native",
          childThreadId: null,
        }),
        subagentItem("b", atSecond(3), 2, {
          status: "running",
          completedAt: null,
          origin: "provider_native",
          childThreadId: null,
        }),
        {
          ...assistantMessage(atSecond(5)),
          id: TurnItemId.make("status"),
          messageId: MessageId.make("status"),
          text: "Waiting.",
        },
      ]),
      { runId, status: "running", startedAt: atSecond(1), completedAt: null },
      new Set(),
      new Set(),
      atSecond(1),
    );
    expect(parked.find((e) => e.type === "thinking")).toMatchObject({
      label: "Waiting on 2 subagents",
    });
  });

  it("handles visibility modes (hideSuccessful, hideAll, zen) and final_answer phase", () => {
    const say = (name: string, second: number, user = false, steer = false) => ({
      ...(user ? userMessage(atSecond(second)) : assistantMessage(atSecond(second))),
      id: TurnItemId.make(name),
      messageId: MessageId.make(name),
      text: name,
      ...(steer ? { inputIntent: "steer" as const } : {}),
    });
    const ran = (name: string, second: number, status: "completed" | "failed") => ({
      ...command(atSecond(second)),
      id: TurnItemId.make(name),
      status,
    });
    const turn = [
      say("user", 1, true),
      say("step", 2),
      ran("passed", 3, "completed"),
      ran("failed", 4, "failed"),
      say("final", 5),
    ];
    const ids = (
      items: ReadonlyArray<OrchestrationV2TurnItem>,
      toolCallVisibility: "hideSuccessful" | "hideAll" | "zen",
    ) =>
      deriveThreadFeedPresentation(
        feedOf(items),
        null,
        new Set([runId]),
        new Set(),
        null,
        false,
        undefined,
        { toolCallVisibility, revealedMessageId: null },
      ).map((r) =>
        r.type === "activity-group"
          ? r.activities.map((a) => a.projectedItem.item.id).join("+")
          : r.type === "run-fold"
            ? "fold"
            : r.id,
      );
    expect(ids(turn, "hideSuccessful")).toEqual(["user", "fold", "step", "failed", "final"]);
    expect(ids(turn, "hideAll")).toEqual(["user", "fold", "step", "final"]);
    expect(ids(turn, "zen")).toEqual(["user", "final"]);
    const sayAsst = (name: string, second: number, phase: "final_answer" | "commentary") => ({
      ...assistantMessage(atSecond(second)),
      id: TurnItemId.make(name),
      messageId: MessageId.make(name),
      text: name,
      phase,
    });
    expect(
      ids(
        [
          say("user", 1, true),
          sayAsst("answer", 2, "final_answer"),
          say("steer", 3, true, true),
          say("final", 4),
        ],
        "zen",
      ),
    ).toEqual(["user", "answer", "steer", "final"]);
    expect(
      ids(
        [
          say("user", 1, true),
          sayAsst("answer", 2, "commentary"),
          say("steer", 3, true, true),
          say("final", 4),
        ],
        "zen",
      ),
    ).toEqual(["user", "steer", "final"]);
  });
});

describe("retained v2 feed, delegations, and failures", () => {
  it.each([
    { envelope: "direct", output: { taskId: "a" } },
    { envelope: "structured", output: { structuredContent: { taskId: "a" } } },
    { envelope: "text", output: { content: [{ type: "text", text: '{"taskId":"a"}' }] } },
  ])(
    "folds matched $envelope delegations without hiding pending, failed, or native calls",
    ({ output }) => {
      const agent = (
        id: string,
        i: number,
        origin: "app_owned" | "provider_native" = "app_owned",
      ) =>
        projected(
          subagentItem(id, atSecond(1), i, {
            origin,
            childThreadId: ThreadId.make(`child-${id}`),
            prompt: "Same",
          }),
          i,
        );
      const del = (
        id: string,
        i: number,
        overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>> = {},
      ) =>
        projected(
          {
            ...base(id, atSecond(2), i),
            type: "dynamic_tool",
            toolName: "che-code.delegate_task",
            input: { task: "Same" },
            output,
            ...overrides,
          },
          i,
        );
      const groups = buildThreadFeed([
        agent("a", 1),
        del("matched", 2),
        agent("b", 3),
        del("pending", 4, { status: "running", output: null }),
        del("unmatched", 5, { output: { taskId: "missing" } }),
        del("failed", 6, { status: "failed" }),
        del("error-output", 7, { output: { taskId: "a", isError: true } }),
        agent("native", 8, "provider_native"),
        del("native-del", 9, { output: { taskId: "native" } }),
      ]).flatMap((e) =>
        e.type === "activity-group" ? [e.activities.map((a) => a.projectedItem.item.id)] : [],
      );
      expect(groups[0]).toEqual(["a", "b"]);
      expect(groups.flat()).toEqual([
        "a",
        "b",
        "pending",
        "unmatched",
        "failed",
        "error-output",
        "native",
        "native-del",
      ]);
    },
  );

  it("retains unchanged rows while streaming and keeps failures visible outside folded work", () => {
    const rows = [
      projected(userMessage(), 0),
      projected(command(), 1),
      projected({ ...assistantMessage(), streaming: true }, 2),
    ];
    const before = buildThreadFeed(rows);
    const after = buildThreadFeed([
      rows[0]!,
      rows[1]!,
      projected({ ...assistantMessage(atSecond(4)), text: "More", streaming: true }, 2),
    ]);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[2]);

    const err = errorItem("failure", atSecond(4), 3, "usage_limit", "Stop");
    const failedRun = {
      runId,
      status: "failed" as const,
      startedAt: atSecond(4),
      completedAt: atSecond(4),
    };
    const failedFeed = deriveThreadFeedPresentation(
      feedOf([userMessage(), command(), err]),
      failedRun,
      new Set(),
    );
    expect(activitiesOf(failedFeed).map((a) => a.projectedItem.item.id)).toEqual(["failure"]);
    expect(failedFeed.find((e) => e.type === "run-fold")).toMatchObject({ runId, expanded: false });
  });

  it("keeps trailing non-completed tools visible after final reply and groups contiguous failures", () => {
    const cmd = (
      id: string,
      second: number,
      status: "completed" | "failed" | "running",
    ): OrchestrationV2TurnItem => ({
      ...base(id, atSecond(second), second),
      type: "command_execution",
      status,
      input: status === "failed" ? "false" : "pwd",
      output: "",
      ...(status === "running" ? { completedAt: null } : { exitCode: status === "failed" ? 1 : 0 }),
    });
    const source = feedOf([
      userMessage(),
      cmd("before", 2, "completed"),
      assistantMessage(atSecond(3)),
      cmd("t1", 4, "failed"),
      cmd("t2", 5, "completed"),
      errorItem("err", atSecond(6), 6),
    ]);
    const collapsed = deriveThreadFeedPresentation(
      source,
      { runId, status: "failed", startedAt: atSecond(1), completedAt: atSecond(6) },
      new Set(),
    );
    expect(
      collapsed.flatMap((e) =>
        e.type === "activity-group" ? e.activities.map((a) => a.projectedItem.item.id) : [],
      ),
    ).toEqual(["t1", "err"]);

    const grouped = feedOf([
      userMessage(),
      cmd("c1", 1, "completed"),
      cmd("c2", 2, "failed"),
      cmd("c3", 3, "completed"),
    ]).filter((e) => e.type === "activity-group");
    expect(grouped).toHaveLength(1);
    expect(grouped[0]?.activities).toHaveLength(3);
  });

  it("keeps each continued subagent turn fold between its own prompt and answer", () => {
    const run2 = RunId.make("run-2");
    const items: OrchestrationV2TurnItem[] = [
      {
        ...userMessage(atSecond(0)),
        id: TurnItemId.make("p1"),
        messageId: MessageId.make("p1"),
        ordinal: 1,
      },
      reasoningItem("r1", atSecond(1), 2),
      subagentItem("sub", atSecond(2), 3, {
        runId: run2,
        origin: "provider_native",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        childThreadId: null,
      }),
      {
        ...assistantMessage(atSecond(3)),
        id: TurnItemId.make("a1"),
        messageId: MessageId.make("a1"),
        ordinal: 4,
      },
      {
        ...userMessage(atSecond(30)),
        id: TurnItemId.make("p2"),
        messageId: MessageId.make("p2"),
        runId: run2,
        ordinal: 5,
      },
      reasoningItem("r2", atSecond(31), 6, { runId: run2 }),
      {
        ...assistantMessage(atSecond(41)),
        id: TurnItemId.make("a2"),
        messageId: MessageId.make("a2"),
        runId: run2,
        ordinal: 7,
      },
    ];
    const presented = deriveThreadFeedPresentation(
      feedOf(items),
      { runId: run2, status: "completed", startedAt: atSecond(30), completedAt: atSecond(41) },
      new Set(),
    );
    expect(presented.map((e) => e.id)).toEqual([
      "p1",
      `run-fold:${runId}`,
      "a1",
      "p2",
      `run-fold:${run2}`,
      "a2",
    ]);
  });

  it("stops stranded thinking after a steer and caps long approval/thought headers", () => {
    const at = atSecond(2);
    const thought = reasoningItem("t1", at, 1, {
      status: "running",
      completedAt: null,
      streaming: true,
    });
    const afterSteer = deriveThreadFeedPresentation(
      feedOf([thought, { ...userMessage(at), inputIntent: "steer" as const }]),
      { runId, status: "running", startedAt: at, completedAt: null },
      new Set(),
      new Set(),
      at,
    );
    expect(afterSteer.find((r) => r.type === "work-toggle")).toMatchObject({
      live: false,
      shimmer: false,
    });

    const longPrompt = `python3 - <<'PY'\n${"print('approval')\n".repeat(200)}PY`;
    const approval: OrchestrationV2TurnItem = {
      ...base("apr", at, 2),
      type: "approval_request",
      status: "waiting",
      completedAt: null,
      requestId: RuntimeRequestId.make("apr"),
      requestKind: "command",
      prompt: longPrompt,
    };
    const presented = deriveThreadFeedPresentation(
      feedOf([userMessage(), approval]),
      { runId, status: "running", startedAt: at, completedAt: null },
      new Set(),
      new Set(),
      at,
    );
    const group = presented.find((r) => r.type === "activity-group");
    expect(group?.activities[0]?.groupStandIn?.label.length).toBeLessThanOrEqual(203);
    expect(activitiesOf(feedOf([approval]))[0]?.getCopyText()).toContain(longPrompt);
  });
});

describe("work-row copy coordinator and compacted detail fetching", () => {
  it("fetches compacted reasoning/subagent copy text and falls back on null, error, or abort", async () => {
    const at = atSecond(2);
    const compacted = reasoningItem("cr", at, 1, { text: "Preview…", textOmitted: true });
    const full = reasoningItem("cr", at, 1, { text: "Full body.\nLine 2." });
    const checkpoint: OrchestrationV2TurnItem = {
      ...base("cp", at, 2),
      type: "checkpoint",
      checkpointId: CheckpointId.make("cp"),
      scopeId: CheckpointScopeId.make("s"),
      files: [],
      filesTotal: { count: 40, additions: 1, deletions: 1 },
      filesOmitted: true,
    };
    const [row] = activitiesOf(feedOf([compacted]));
    expect(row?.fetchesDetail).toBe(true);
    expect(formatItemCopyText(projected(checkpoint, 0), checkpoint)).toContain("40 changed files");
    expect(
      await resolveWorkRowCopyText({
        row: row!,
        fetchedItem: null,
        isRead: false,
        fetchTurnItem: async () => full,
      }),
    ).toContain(full.text);
    expect(
      await resolveWorkRowCopyText({
        row: row!,
        fetchedItem: null,
        isRead: false,
        fetchTurnItem: async () => {
          throw new Error("offline");
        },
      }),
    ).toBe(row!.getCopyText());
    const ac = new AbortController();
    const pending = resolveWorkRowCopyText({
      row: row!,
      fetchedItem: null,
      isRead: false,
      signal: ac.signal,
      fetchTurnItem: async (_r, signal) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () => resolve(null), { once: true }),
        ),
    });
    ac.abort();
    expect(await pending).toBeNull();
  });

  it("aborts superseded fetches, prevents late clipboard overwrites, and coordinates across instances", async () => {
    const at = atSecond(2);
    const [rowA, rowBAsync, rowBSync] = activitiesOf(
      feedOf([
        reasoningItem("a", at, 1, { text: "Preview A…", textOmitted: true }),
        reasoningItem("b", at, 2, { text: "Preview B…", textOmitted: true }),
        reasoningItem("plain", at, 3, { text: "Plain B." }),
      ]),
    );
    const fullA = reasoningItem("a", at, 1, { text: "Full A" });
    const fullB = reasoningItem("b", at, 2, { text: "Full B" });
    const listeners = new Set<() => void>();
    const notify = () => listeners.forEach((fn) => fn());
    const coordA = createWorkRowCopyCoordinator({ onCopyStart: notify });
    const coordB = createWorkRowCopyCoordinator({ onCopyStart: notify });
    listeners.add(() => coordA.cancel());
    listeners.add(() => coordB.cancel());
    const copied: Array<string> = [];
    const onCopy = (_id: string, value: string) => {
      notify();
      copied.push(value);
    };
    const start = (coord: ReturnType<typeof createWorkRowCopyCoordinator>, row: typeof rowA) => {
      const pending = createDeferred<OrchestrationV2TurnItem | null>();
      let signal: AbortSignal | undefined;
      const done = coord.copy({
        row: row!,
        fetchedItem: null,
        isRead: false,
        onCopy,
        fetchTurnItem: async (_r, s) => {
          signal = s;
          return pending.promise;
        },
      });
      return { done, resolve: pending.resolve, signal: () => signal };
    };
    const copyA = start(coordA, rowA);
    const copyB = start(coordB, rowBAsync);
    expect(copyA.signal()?.aborted).toBe(true);
    copyA.resolve(fullA);
    copyB.resolve(fullB);
    await Promise.all([copyA.done, copyB.done]);
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("Full B");

    const copyC = start(coordA, rowA);
    await coordB.copy({
      row: rowBSync!,
      fetchedItem: null,
      isRead: false,
      onCopy,
      fetchTurnItem: vi.fn(async () => null),
    });
    expect(copyC.signal()?.aborted).toBe(true);
    copyC.resolve(fullA);
    await copyC.done;
    expect(copied).toHaveLength(2);
    expect(copied[1]).toBe(rowBSync!.getCopyText());
  });
});

it.each(["hideAll", "hideSuccessful"] as const)(
  "keeps deferredTurn run-fold reachable under %s",
  (toolCallVisibility) => {
    const cmd: OrchestrationV2TurnItem = {
      ...command(),
      id: TurnItemId.make("cmd-anchor"),
      ordinal: 2,
      deferredWork: { cursor: "c", itemCount: 160, lastOrdinal: 161, deferredTurn: true },
    };
    const rows = deriveThreadFeedPresentation(
      feedOf([userMessage(), cmd, { ...assistantMessage(), ordinal: 162 }]),
      { runId, status: "completed", startedAt: atSecond(0), completedAt: atSecond(10) },
      new Set(),
      new Set(),
      null,
      false,
      undefined,
      { toolCallVisibility, revealedMessageId: null },
    );
    expect(rows.find((r) => r.type === "run-fold")).toMatchObject({
      runId,
      deferredWorkItemIds: ["cmd-anchor"],
    });
    expect(rows.some((r) => r.type === "activity-group")).toBe(false);
  },
);

describe("incremental cache equivalence", () => {
  const mkAttempt = (
    id: string,
    r: RunId,
    n: NodeId,
    status: "failed" | "running" | "completed",
    s: number,
    e: number | null,
  ): OrchestrationV2RunAttempt => ({
    id: RunAttemptId.make(id),
    runId: r,
    attemptOrdinal: 1,
    rootNodeId: n,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: ProviderThreadId.make("pt-1"),
    providerTurnId: null,
    reason: "initial",
    status,
    startedAt: DateTime.makeUnsafe(atSecond(s)),
    completedAt: e === null ? null : DateTime.makeUnsafe(atSecond(e)),
  });
  const mkNode = (
    id: NodeId,
    r: RunId,
    status: "failed" | "running" | "completed",
    s: number,
    e: number | null,
  ): OrchestrationV2ExecutionNode => ({
    id,
    threadId,
    runId: r,
    rootNodeId: id,
    parentNodeId: null,
    kind: "root_turn",
    status,
    countsForRun: true,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    runtimeRequestId: null,
    checkpointScopeId: null,
    startedAt: DateTime.makeUnsafe(atSecond(s)),
    completedAt: e === null ? null : DateTime.makeUnsafe(atSecond(e)),
  });

  it("matches fresh builds across streaming deltas, mutations, and runless working folds", () => {
    const run1 = RunId.make("stream-run-1");
    const run2 = RunId.make("stream-run-2");
    const node1 = NodeId.make("stream-node-1");
    const node2 = NodeId.make("stream-node-2");
    const attempts = [
      mkAttempt("a1", run1, node1, "failed", 0, 5),
      mkAttempt("a2", run2, node2, "running", 10, null),
    ];
    const nodes = [mkNode(node1, run1, "failed", 0, 5), mkNode(node2, run2, "running", 10, null)];
    let rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
      projected(
        {
          ...userMessage(),
          ...base("u1", atSecond(0), 0),
          runId: run1,
          nodeId: node1,
          messageId: MessageId.make("m1"),
          text: "First",
        },
        0,
      ),
      projected(
        {
          ...errorItem("e1", atSecond(3), 1, "provider_error", "Boom"),
          runId: run1,
          nodeId: node1,
        },
        1,
      ),
      projected(
        {
          ...userMessage(),
          ...base("u2", atSecond(10), 2),
          runId: run2,
          nodeId: node2,
          messageId: MessageId.make("m2"),
          text: "/compact",
        },
        2,
      ),
      projected(
        reasoningItem("r2", atSecond(11), 3, {
          runId: run2,
          nodeId: node2,
          status: "running",
          completedAt: null,
          text: "Think",
          streaming: true,
        }),
        3,
      ),
    ];
    const cache = createThreadFeedCache();
    const latestRun: ThreadFeedLatestRun = {
      runId: run2,
      status: "running",
      startedAt: atSecond(10),
      completedAt: null,
    };
    const verify = (
      nextRows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
      c: ThreadFeedCache = cache,
    ) => {
      const cachedFeed = buildThreadFeed(nextRows, { attempts, nodes, cache: c });
      const freshFeed = buildThreadFeed(nextRows, { attempts, nodes });
      expect(feedValues(cachedFeed)).toEqual(feedValues(freshFeed));
      expect(
        feedValues(
          deriveThreadFeedPresentation(
            cachedFeed,
            latestRun,
            new Set(),
            new Set(),
            atSecond(10),
            false,
            c,
          ),
        ),
      ).toEqual(
        feedValues(
          deriveThreadFeedPresentation(
            freshFeed,
            latestRun,
            new Set(),
            new Set(),
            atSecond(10),
            false,
          ),
        ),
      );
      return cachedFeed;
    };
    const step0 = verify(rows);
    for (let tok = 1; tok <= 3; tok++) {
      const next = rows.slice();
      const prev = next[3]!.item as Extract<OrchestrationV2TurnItem, { type: "reasoning" }>;
      next[3] = {
        ...next[3]!,
        item: {
          ...prev,
          text: `${prev.text} step-${tok}`,
          updatedAt: DateTime.makeUnsafe(atSecond(11 + tok)),
        },
      };
      linkProjectionArrayReplacement(rows, next, 3);
      rows = next;
      expect(verify(rows)[0]).toBe(step0[0]);
    }
    const mutated = rows.slice();
    mutated[2] = {
      ...mutated[2]!,
      item: {
        ...(mutated[2]!.item as Extract<OrchestrationV2TurnItem, { type: "user_message" }>),
        text: "Not compact",
      },
    };
    linkProjectionArrayReplacement(rows, mutated, 2);
    verify(mutated);

    const runlessCache = createThreadFeedCache();
    const { exitCode: _ec, ...cmdBase } = command();
    const runlessRows = (out: string) => [
      projected(
        {
          ...userMessage(),
          id: TurnItemId.make("rp"),
          runId: null,
          ordinal: 0,
          messageId: MessageId.make("mr"),
        },
        0,
      ),
      projected(
        {
          ...cmdBase,
          id: TurnItemId.make("rc"),
          runId: null,
          ordinal: 1,
          status: "running",
          completedAt: null,
          output: out,
        },
        1,
      ),
    ];
    deriveThreadFeedPresentation(
      buildThreadFeed(runlessRows("1"), { cache: runlessCache }),
      null,
      new Set(),
      new Set(),
      atSecond(1),
      true,
      runlessCache,
    );
    const updatedFeed = buildThreadFeed(runlessRows("2"), { cache: runlessCache });
    expect(
      feedValues(
        deriveThreadFeedPresentation(
          updatedFeed,
          null,
          new Set(),
          new Set(),
          atSecond(1),
          true,
          runlessCache,
        ),
      ),
    ).toEqual(
      feedValues(
        deriveThreadFeedPresentation(updatedFeed, null, new Set(), new Set(), atSecond(1), true),
      ),
    );
  });

  it("reuses feed and unchanged expanded tool rows across node updates without staleness", () => {
    const rootNodeId = NodeId.make("root");
    const lateNodeId = NodeId.make("late");
    const futureNodeId = NodeId.make("future");
    const attempts = [mkAttempt("attempt-1", runId, rootNodeId, "running", 0, null)];
    const node = (id: NodeId, status: "running" | "completed") => ({
      ...mkNode(id, runId, status, 0, status === "completed" ? 2 : null),
      parentNodeId: id === rootNodeId ? null : rootNodeId,
      rootNodeId,
    });
    const rows = [
      projected(userMessage(), 0),
      projected({ ...command(), id: TurnItemId.make("cmd-1"), ordinal: 1, nodeId: lateNodeId }, 1),
      projected(assistantMessage(), 2),
    ];
    const cache = createThreadFeedCache();
    const attemptOf = (
      items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
      nodes: ReadonlyArray<OrchestrationV2ExecutionNode>,
    ) =>
      buildThreadFeed(items, { attempts, nodes, cache }).flatMap((entry) =>
        entry.type === "activity-group" ? entry.activities.map((item) => item.attemptId) : [],
      );
    expect(attemptOf(rows, [node(rootNodeId, "running")])).toEqual([null]);
    const arrived = [node(rootNodeId, "running"), node(lateNodeId, "running")];
    expect(attemptOf(rows, arrived)).toEqual(["attempt-1"]);
    const feed = buildThreadFeed(rows, { attempts, nodes: arrived, cache });
    const ended = [node(rootNodeId, "completed"), node(lateNodeId, "completed")];
    expect(buildThreadFeed(rows, { attempts, nodes: ended, cache })).toBe(feed);

    // A node appended before any row references it must still be indexed for later rows.
    const withFuture = [...ended, node(futureNodeId, "running")];
    expect(buildThreadFeed(rows, { attempts, nodes: withFuture, cache })).toBe(feed);
    const withFutureRow = [
      ...rows,
      projected(
        { ...command(), id: TurnItemId.make("cmd-future"), ordinal: 3, nodeId: futureNodeId },
        3,
      ),
    ];
    expect(attemptOf(withFutureRow, withFuture)).toEqual(["attempt-1", "attempt-1"]);

    // Expanded grouped tool details keep unchanged activity references and flip `live` on settle.
    const liveRun: ThreadFeedLatestRun = {
      runId,
      status: "running",
      startedAt: atSecond(0),
      completedAt: null,
    };
    const { exitCode: _exit, ...runningCmdBase } = command();
    const toolRows = [
      projected(userMessage(), 0),
      projected({ ...command(), id: TurnItemId.make("t-1"), ordinal: 1 }, 1),
      projected(
        {
          ...runningCmdBase,
          id: TurnItemId.make("t-2"),
          ordinal: 2,
          status: "running",
          completedAt: null,
          title: "Step 1",
        },
        2,
      ),
    ];
    const groupCache = createThreadFeedCache();
    const baseGroupFeed = buildThreadFeed(toolRows, { cache: groupCache });
    const collapsed = deriveThreadFeedPresentation(
      baseGroupFeed,
      liveRun,
      new Set([runId]),
      new Set(),
      atSecond(0),
      false,
      groupCache,
    );
    const toggle = collapsed.find((entry) => entry.type === "work-toggle");
    if (toggle?.type !== "work-toggle") throw new Error("Expected work-toggle");
    const expanded = new Set([toggle.groupId]);
    const detailsOf = (rows: ReadonlyArray<ThreadFeedEntry>) => {
      const entry = rows.find(
        (candidate) =>
          candidate.type === "activity-group" && candidate.id === `work-details:${toggle.groupId}`,
      );
      if (entry?.type !== "activity-group") throw new Error("Expected work-details group");
      return entry.activities;
    };
    const pres1 = deriveThreadFeedPresentation(
      baseGroupFeed,
      liveRun,
      new Set([runId]),
      expanded,
      atSecond(0),
      false,
      groupCache,
    );
    const acts1 = detailsOf(pres1);
    const settledRows = toolRows.slice();
    settledRows[2] = {
      ...settledRows[2]!,
      item: {
        ...command(),
        id: TurnItemId.make("t-2"),
        ordinal: 2,
        title: "Step 2",
      },
    };
    linkProjectionArrayReplacement(toolRows, settledRows, 2);
    const nextGroupFeed = buildThreadFeed(settledRows, { cache: groupCache });
    const pres2 = deriveThreadFeedPresentation(
      nextGroupFeed,
      { ...liveRun, status: "completed", completedAt: atSecond(5) },
      new Set([runId]),
      expanded,
      null,
      false,
      groupCache,
    );
    const acts2 = detailsOf(pres2);
    expect(acts2[0]).toBe(acts1[0]);
    expect(acts1[1]?.live).toBe(true);
    expect(acts2[1]?.live).toBe(false);
  });
});
