import {
  CheckpointRef,
  MessageId,
  NodeId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveTimelineEntriesFromVisibleTurnItems,
  deriveTimelineEntriesFromVisibleTurnItemsWithState,
  workEntryDisplayIndicatesToolFailure,
  type TimelineEntry,
  type WorkLogEntry,
} from "../../session-logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import type { TurnDiffSummary } from "../../types";
import {
  computeStableMessagesTimelineRows,
  deriveMessagesTimelineRows,
  deriveMessagesTimelineRowsWithState,
  liveAnswerPreview,
  liveWorkEntryLabel,
  type MessagesTimelineRow,
  workEntryDisplayLabel,
  workEntryIsVisibleInGroup,
} from "./MessagesTimeline.logic";

type DeriveInput = Parameters<typeof deriveMessagesTimelineRows>[0];
type MessageEntry = Extract<TimelineEntry, { kind: "message" }>;
type WorkEntry = Extract<TimelineEntry, { kind: "work" }>;

const iso = (second: number, base = Date.UTC(2026, 0, 1, 0, 0, 0)) =>
  new Date(base + second * 1_000).toISOString();

const utc = (second: number, base = Date.UTC(2026, 0, 1, 0, 0, 0)) =>
  DateTime.makeUnsafe(iso(second, base));

const deriveRows = (
  timelineEntries: ReadonlyArray<TimelineEntry>,
  overrides: Partial<DeriveInput> = {},
) =>
  deriveMessagesTimelineRows({
    timelineEntries,
    isWorking: false,
    turnDiffSummaries: [],
    supportsConversationRollback: false,
    ...overrides,
  });

const msgEntry = (
  id: string,
  role: "user" | "assistant",
  createdAt: string,
  overrides: Partial<MessageEntry["message"]> = {},
  extra: Partial<Omit<MessageEntry, "kind" | "id" | "createdAt" | "message">> = {},
): MessageEntry => ({
  id,
  kind: "message",
  createdAt,
  message: {
    id: MessageId.make(id),
    role,
    text: id,
    runId: null,
    createdAt,
    updatedAt: createdAt,
    streaming: false,
    ...overrides,
  },
  ...extra,
});

const workEntry = (
  id: string,
  createdAt: string,
  overrides: Partial<WorkLogEntry> = {},
  extra: Partial<Omit<WorkEntry, "kind" | "id" | "createdAt" | "entry">> = {},
): WorkEntry => ({
  id,
  kind: "work",
  createdAt,
  entry: {
    id,
    createdAt,
    label: "Ran command",
    tone: "tool",
    ...overrides,
  },
  ...extra,
});

const projected = (
  item: OrchestrationV2TurnItem,
  position = item.ordinal,
): OrchestrationV2ProjectedTurnItem => ({
  position,
  visibility: "local",
  sourceThreadId: item.threadId,
  sourceItemId: item.id,
  item,
});

const baseItem = (
  threadId: ThreadId,
  runId: RunId | null,
  id: string,
  ordinal: number,
  startedAt: DateTime.Utc,
  completedAt: DateTime.Utc | null = startedAt,
) => ({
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
  startedAt,
  completedAt,
  updatedAt: completedAt ?? startedAt,
});

const userMsgItem = (
  threadId: ThreadId,
  runId: RunId | null,
  id: string,
  ordinal: number,
  at: DateTime.Utc,
  text: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "user_message" }>> = {},
): OrchestrationV2TurnItem => ({
  ...baseItem(threadId, runId, id, ordinal, at),
  type: "user_message",
  messageId: MessageId.make(id),
  text,
  attachments: [],
  inputIntent: "turn_start",
  createdBy: "user",
  creationSource: "web",
  ...overrides,
});

const assistantMsgItem = (
  threadId: ThreadId,
  runId: RunId | null,
  id: string,
  ordinal: number,
  at: DateTime.Utc,
  text: string,
): OrchestrationV2TurnItem => ({
  ...baseItem(threadId, runId, id, ordinal, at),
  type: "assistant_message",
  messageId: MessageId.make(id),
  text,
  streaming: false,
});

const cmdItem = (
  threadId: ThreadId,
  runId: RunId | null,
  id: string,
  ordinal: number,
  at: DateTime.Utc,
  input: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): OrchestrationV2TurnItem => ({
  ...baseItem(threadId, runId, id, ordinal, at),
  type: "command_execution",
  input,
  ...overrides,
});

const rowGroupEntries = (rows: ReadonlyArray<MessagesTimelineRow>) =>
  rows.flatMap((row) => (row.kind === "work" ? row.groupedEntries : []));

describe("deriveMessagesTimelineRows", () => {
  it("groups approval and user-input requests with commands without expanding them when waiting", () => {
    const fixture = makeStreamingTimelineFixture();
    const source = fixture.visibleTurnItems[0]!;
    const common = {
      ...source.item,
      threadId: fixture.threadId,
      runId: fixture.runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      status: "waiting" as const,
    };
    const items: OrchestrationV2TurnItem[] = [
      {
        ...common,
        id: TurnItemId.make("command"),
        type: "command_execution",
        input: "pwd",
        output: "",
      },
      {
        ...common,
        id: TurnItemId.make("approval"),
        type: "approval_request",
        requestId: RuntimeRequestId.make("approval-request"),
        requestKind: "command",
        prompt: "Allow pwd?",
      },
      {
        ...common,
        id: TurnItemId.make("input"),
        type: "user_input_request",
        requestId: RuntimeRequestId.make("input-request"),
        questions: [],
      },
    ];
    const entries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map((item, position) => ({
        ...source,
        item,
        position,
        sourceItemId: item.id,
      })),
      optimisticMessages: [],
    });
    expect(entries.map((entry) => entry.kind)).toEqual(["work", "work", "work"]);
    const baseInput: Partial<DeriveInput> = {
      isWorking: true,
      runningRunId: fixture.runId,
      activeTurnStartedAt: fixture.time(0),
    };
    const rows = deriveRows(entries, baseInput);
    const workRows = rows.filter((row) => row.kind === "work-toggle" || row.kind === "work-live");
    expect(workRows).toHaveLength(1);
    expect(workRows[0]).toMatchObject({ expanded: false });
    expect(rows.some((row) => row.kind === "event")).toBe(false);

    const expanded = deriveRows(entries, {
      ...baseInput,
      expandedWorkGroupIds: new Set([workRows[0]!.groupId]),
    }).find((row) => row.kind === "work" && row.isExpandedToolGroup);
    expect(
      expanded?.kind === "work" && expanded.groupedEntries.map((entry) => entry.itemType),
    ).toEqual(["command_execution", "approval_request", "user_input_request"]);

    const pendingApprovalRequestIds = new Set([RuntimeRequestId.make("approval-request")]);
    const pendingRows = deriveRows(entries, { ...baseInput, pendingApprovalRequestIds });
    expect(pendingRows.filter((row) => row.kind === "work")).toContainEqual(
      expect.objectContaining({
        groupedEntries: [expect.objectContaining({ itemType: "approval_request" })],
        isExpandedToolGroup: false,
      }),
    );
    expect(
      pendingRows
        .filter((row) => row.kind === "work-live")
        .flatMap((row) => row.groupedEntries)
        .some((entry) => entry.itemType === "approval_request"),
    ).toBe(false);

    const approvalOnlyRows = deriveRows(entries.slice(1, 2), {
      ...baseInput,
      pendingApprovalRequestIds,
    });
    expect(approvalOnlyRows.some((row) => row.kind === "thinking")).toBe(false);
  });

  it.each(["running", "completed", "superseded"] as const)(
    "keeps system notices visible as non-failing warnings through %s work",
    (state) => {
      const fixture = makeStreamingTimelineFixture();
      const message =
        "Claude changed its safety mode.\nReview the active permission settings before continuing.";
      const source: OrchestrationV2ProjectedTurnItem = {
        ...fixture.visibleTurnItems[0]!,
        sourceItemId: TurnItemId.make("safety-notice"),
        item: {
          ...baseItem(
            fixture.threadId,
            fixture.runId,
            "safety-notice",
            1,
            DateTime.makeUnsafe(fixture.time(1)),
          ),
          type: "system_notice",
          message,
          title: message,
        },
      };
      const [notice] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [source],
        optimisticMessages: [],
      });
      if (notice?.kind !== "work") throw new Error("Expected a notice work entry");
      expect(notice.entry.projectedItem).toBe(source);
      expect(notice.entry.sourceActivityKind).toBe("runtime.warning");
      expect(workEntryDisplayLabel(notice.entry, undefined)).toBe(message);
      expect(workEntryDisplayIndicatesToolFailure(notice.entry)).toBe(false);
      const rows = deriveRows(
        [
          {
            ...notice,
            ...(state === "superseded"
              ? {
                  attempt: {
                    id: "old-attempt" as never,
                    runId: fixture.runId,
                    status: "superseded" as const,
                    attemptOrdinal: 0,
                    rootNodeId: "old-root" as never,
                    completedAt: null,
                  },
                }
              : {}),
          },
          workEntry("nearby-tool", notice.createdAt, {
            runId: fixture.runId,
            toolLifecycleStatus: "completed",
          }),
          msgEntry("terminal-message", "assistant", notice.createdAt, {
            runId: fixture.runId,
            text: "Continuing with the selected settings.",
            streaming: state === "running",
          }),
        ],
        {
          isWorking: state === "running",
          activeTurnStartedAt: notice.createdAt,
          latestRun: {
            runId: fixture.runId,
            status: state === "running" ? "running" : "completed",
            startedAt: notice.createdAt,
            completedAt: state === "running" ? null : notice.createdAt,
          },
        },
      );
      expect(
        rows.find((row) => row.kind === "work" && row.groupedEntries.includes(notice.entry)),
      ).toMatchObject({
        kind: "work",
        groupedEntries: [notice.entry],
      });
    },
  );

  it("gives live compaction the activity slot and restores Thinking", () => {
    const fixture = makeStreamingTimelineFixture();
    const last = fixture.visibleTurnItems.at(-1)!;
    if (last.item.type !== "assistant_message") throw new Error("Expected assistant fixture");
    const compact = {
      ...last,
      item: {
        ...last.item,
        type: "compaction" as const,
        status: "running" as const,
        driver: null,
        beforeTokenCount: 899_000,
      },
    };
    const input = {
      isWorking: true,
      runningRunId: fixture.runId,
      activeTurnStartedAt: fixture.time(5),
    };
    const runningEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [...fixture.visibleTurnItems.slice(0, -1), compact],
      optimisticMessages: [],
    });
    const runningRows = deriveRows(runningEntries, input);
    expect(runningRows.find((row) => row.kind === "context-compaction")).toMatchObject({
      active: true,
      label: "Compacting context",
    });
    expect(runningRows.some((row) => row.kind === "thinking")).toBe(false);

    const completedRows = deriveRows(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          ...fixture.visibleTurnItems.slice(0, -1),
          { ...compact, item: { ...compact.item, status: "completed", afterTokenCount: 19_000 } },
        ],
        optimisticMessages: [],
      }),
      input,
    );
    expect(completedRows.find((row) => row.kind === "context-compaction")).toMatchObject({
      active: false,
      label: "Context compacted 899K → 19K tokens",
      tokenCounts: { before: "899K", after: "19K" },
    });
    expect(completedRows.at(-1)?.kind).toBe("thinking");

    const settledRows = deriveRows(runningEntries, { ...input, isWorking: false });
    expect(settledRows.find((row) => row.kind === "context-compaction")).toMatchObject({
      active: false,
    });
    const stable = computeStableMessagesTimelineRows(runningRows, { result: [], byId: new Map() });
    expect(computeStableMessagesTimelineRows(settledRows, stable).result).toEqual(settledRows);
  });

  it("rewinds the first visible run to thread start after a rewind", () => {
    const runId = RunId.make("turn-1");
    const checkpoint: TurnDiffSummary = {
      runId,
      completedAt: iso(30),
      assistantMessageId: MessageId.make("assistant-1"),
      checkpointTurnCount: 2,
      checkpointRef: CheckpointRef.make("checkpoint-1"),
      status: "ready",
      files: [{ path: "src/index.ts", kind: "modified", additions: 3, deletions: 1 }],
    };
    const rows = deriveRows(
      [
        msgEntry("user-entry", "user", iso(0), {
          runId,
          inputIntent: "turn_start",
          text: "Do the thing",
        }),
        msgEntry("assistant-entry", "assistant", iso(20), {
          runId,
          text: "Done",
          updatedAt: iso(30),
        }),
      ],
      {
        turnDiffSummaries: [checkpoint],
        supportsConversationRollback: true,
        threadStartCheckpointAvailable: true,
      },
    );
    const userRow = rows.find(
      (row): row is Extract<MessagesTimelineRow, { kind: "message" }> =>
        row.kind === "message" && row.message.role === "user",
    );
    expect(userRow?.revertTurnCount).toBe(0);
  });

  it("folds a completed activity after the terminal response and exposes failed or running ones", () => {
    const runId = RunId.make("turn-1");
    const timelineEntries: TimelineEntry[] = [
      workEntry("work-entry-before-text", iso(1), {
        id: "work-before-text",
        runId,
        label: "Status updated",
        tone: "info",
      }),
      msgEntry("assistant-final-entry", "assistant", iso(5), {
        runId,
        text: "CI is re-running. Waiting.",
        updatedAt: iso(6),
      }),
      workEntry("work-entry-after-text-0", iso(7), {
        id: "work-after-text-0",
        runId,
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
      }),
    ];
    const input = {
      latestRun: { runId, status: "completed" as const, startedAt: iso(0), completedAt: iso(10) },
    };
    expect(deriveRows(timelineEntries, input).map((row) => row.id)).toEqual([
      "turn-fold:turn-1",
      "assistant-final-entry",
    ]);
    const expanded = deriveRows(timelineEntries, { ...input, expandedRunIds: new Set([runId]) });
    expect(
      expanded.some(
        (row) =>
          row.id === "work-entry-after-text-0" ||
          (row.kind === "work-toggle" &&
            row.id === "work-toggle:work-entry-after-text-0" &&
            row.hiddenCount === 1),
      ),
    ).toBe(true);

    const withStatus = (toolLifecycleStatus: "failed" | "inProgress") =>
      timelineEntries.map((entry) =>
        entry.kind === "work" && entry.id === "work-entry-after-text-0"
          ? { ...entry, entry: { ...entry.entry, toolLifecycleStatus } }
          : entry,
      );
    expect(
      deriveRows(withStatus("failed"), input).some((row) => row.id === "work-entry-after-text-0"),
    ).toBe(true);

    const pending = withStatus("inProgress");
    const pendingRows = deriveRows(pending, {
      latestRun: { ...input.latestRun, status: "running", completedAt: null },
      isWorking: true,
      activeTurnStartedAt: input.latestRun.startedAt,
    });
    expect(
      pendingRows.some((row) => row.kind === "work-live" && row.entry.id === "work-after-text-0"),
    ).toBe(true);

    for (const expandedRunIds of [new Set<RunId>(), new Set([runId])]) {
      const settledRows = deriveRows(pending, {
        latestRun: { ...input.latestRun, status: "failed" },
        expandedRunIds,
      });
      expect(rowGroupEntries(settledRows).map((entry) => entry.id)).toContain("work-after-text-0");
      expect(settledRows.some((row) => row.kind === "work-live")).toBe(false);
    }
  });

  it("splits a settled turn's work at each steer and keeps the total time on top", () => {
    const runId = RunId.make("steered-run");
    const entries: TimelineEntry[] = [
      msgEntry("prompt", "user", iso(0), { runId, inputIntent: "turn_start" }),
      workEntry("work-before-steer", iso(4), { runId }),
      msgEntry("steer", "user", iso(10), { runId, inputIntent: "steer" }),
      workEntry("work-after-steer", iso(15), { runId }),
      msgEntry("final", "assistant", iso(30), { runId }),
      {
        kind: "event",
        id: "late-subagent",
        createdAt: iso(50),
        projectedItem: { item: { type: "subagent", status: "completed", runId } } as never,
      },
    ];
    const latestRun = {
      runId: RunId.make("wake-run"),
      status: "completed" as const,
      startedAt: iso(55),
      completedAt: iso(58),
    };
    const segmentKey = RunId.make(`${runId}:steer:steer`);
    const collapsed = deriveRows(entries, { latestRun });
    expect(collapsed.map((row) => row.id)).toEqual([
      "prompt",
      `turn-fold:${runId}`,
      "steer",
      `turn-fold:${segmentKey}`,
      "final",
      "late-subagent",
    ]);
    expect(collapsed[1]).toMatchObject({ label: "Worked for 30s" });
    expect(collapsed[3]).toMatchObject({ label: "Continued for 20s", createdAt: iso(10) });

    expect(
      deriveRows(entries, { latestRun, expandedRunIds: new Set([segmentKey]) }).map(
        (row) => row.id,
      ),
    ).toEqual([
      "prompt",
      `turn-fold:${runId}`,
      "steer",
      `turn-fold:${segmentKey}`,
      "work-after-steer",
      "final",
      "late-subagent",
    ]);
  });

  it("keeps the previous turn folded while a newly sent message awaits its turn", () => {
    const runId = RunId.make("turn-1");
    const rows = deriveRows(
      [
        workEntry("work-entry-1", iso(5), { id: "work-1", runId }),
        msgEntry("assistant-final-entry", "assistant", iso(20), {
          runId,
          text: "Done",
          updatedAt: iso(22),
        }),
        msgEntry("user-followup-entry", "user", iso(60), { text: "yooo" }),
      ],
      {
        latestRun: { runId, status: "completed", startedAt: iso(0), completedAt: iso(22) },
        isWorking: true,
        activeTurnStartedAt: iso(60),
      },
    );
    expect(rows.map((row) => row.id)).toEqual([
      "turn-fold:turn-1",
      "assistant-final-entry",
      "user-followup-entry",
      "working-indicator-row",
      "live-activity-row",
    ]);
    const finalRow = rows.find((row) => row.id === "assistant-final-entry");
    expect(finalRow?.kind === "message" && finalRow.showAssistantMeta).toBe(true);
    expect(rows.at(-1)).toMatchObject({ kind: "thinking" });
  });

  it("does not show Thinking once the provider turn has ended or its reply is streaming", () => {
    const runId = RunId.make("turn-1");
    const user = msgEntry("user-entry", "user", iso(0), { runId, text: "Take over the queue" });
    const latestRun = { runId, status: "running" as const, startedAt: iso(0), completedAt: null };
    const input = { latestRun, isWorking: true, activeTurnStartedAt: iso(0) };

    expect(deriveRows([user], input).at(-1)?.kind).toBe("thinking");
    expect(
      deriveRows([user], { ...input, latestRun: { ...latestRun, turnEnded: true } }).some(
        (row) => row.kind === "thinking",
      ),
    ).toBe(false);

    const streamingReply = deriveRows(
      [
        user,
        msgEntry("assistant-entry", "assistant", iso(5), {
          runId,
          streaming: true,
          updatedAt: iso(6),
        }),
      ],
      input,
    );
    expect(streamingReply.at(-1)?.id).toBe("assistant-entry");
    expect(streamingReply.some((row) => row.kind === "thinking")).toBe(false);
  });

  it("keeps an actually running tool in the shared activity row", () => {
    const runId = RunId.make("turn-1");
    const rows = deriveRows(
      [
        workEntry("running-command-entry", iso(5), {
          id: "running-command",
          runId,
          label: "Running rg",
          command: "rg toolCall",
          requestKind: "command",
          toolLifecycleStatus: "inProgress",
        }),
        workEntry("completed-edit-entry", iso(6), {
          id: "completed-edit",
          runId,
          label: "Edited files",
          requestKind: "file-change",
          changedFiles: ["src/one.ts", "src/two.ts"],
          toolLifecycleStatus: "completed",
        }),
        workEntry("completed-command-entry", iso(7), {
          id: "completed-command",
          runId,
          label: "Ran tests",
          command: "vp test run",
          requestKind: "command",
          toolLifecycleStatus: "completed",
        }),
      ],
      {
        latestRun: { runId, status: "running", startedAt: iso(0), completedAt: null },
        isWorking: true,
        activeTurnStartedAt: iso(0),
      },
    );
    expect(rows.map((row) => row.kind)).toEqual(["working", "work-live"]);
    expect(rows.find((row) => row.kind === "work-live")).toMatchObject({
      entry: { id: "running-command" },
      active: true,
      groupedEntries: [
        { id: "running-command" },
        { id: "completed-edit" },
        { id: "completed-command" },
      ],
    });
  });

  it.each([false, true])(
    "preserves chronological order and latest activity across 1000 active tools, expanded=%s",
    (expanded) => {
      const runId = RunId.make("long-active-run");
      const createdAt = iso(0);
      const timelineEntries = Array.from({ length: 1_000 }, (_, index) =>
        workEntry(`work-entry-${index}`, createdAt, {
          id: `work-${index}`,
          runId,
          label: `Tool ${index}`,
          tone: index % 2 === 0 ? "thinking" : "tool",
          itemType: index % 2 === 0 ? "reasoning" : "command_execution",
          ...(index % 2 === 0 ? { detail: `Thought ${index}` } : {}),
          toolLifecycleStatus: index === 999 ? "inProgress" : "completed",
        }),
      );
      const rows = deriveRows(timelineEntries, {
        isWorking: true,
        runningRunId: runId,
        activeTurnStartedAt: createdAt,
        expandedWorkGroupIds: new Set(expanded ? ["work-group:work-entry-0"] : []),
      });
      const live = rows.find((row) => row.kind === "work-live");
      expect(live).toBeDefined();
      expect(live?.entry.id).toBe("work-999");
      expect(live && liveWorkEntryLabel(live.entry, undefined, live.active)).toContain("999");
      expect(live?.thought?.id).toBe("work-998");
      expect(live?.groupedEntries.map(({ id }) => id)).toEqual(
        timelineEntries.map(({ entry }) => entry.id),
      );
      expect(live?.groupId).toBe("work-group:work-entry-0");
      const details = rows.filter((row) => row.kind === "work");
      expect(details).toHaveLength(expanded ? 1 : 0);
      if (expanded) expect(details[0]?.groupedEntries).toEqual(live?.groupedEntries);
    },
  );

  it("keeps answered questions in their own row outside tool groups and turn folds", () => {
    const threadId = ThreadId.make("answered-question-thread");
    const runId = RunId.make("answered-question-run");
    const requestId = RuntimeRequestId.make("scope-question");
    const base = Date.UTC(2026, 9, 17, 12, 0, 0);
    const rowsFor = (settled: boolean, expandedRunIds?: ReadonlySet<RunId>) => {
      const items: OrchestrationV2TurnItem[] = [
        userMsgItem(threadId, runId, "prompt", 0, utc(0, base), "Pick a repository"),
        cmdItem(threadId, runId, "before", 1, utc(1, base), "cat before"),
        {
          ...baseItem(threadId, runId, "question", 2, utc(2, base)),
          type: "user_input_request",
          requestId,
          questions: [],
          questionAnswer: {
            requestId,
            questionTextById: { scope: "Which repository?" },
            answers: { scope: "The private one" },
            attachmentsByQuestionId: {},
          },
        },
        cmdItem(threadId, runId, "after", 3, utc(3, base), "cat after"),
        settled
          ? assistantMsgItem(threadId, runId, "answer", 4, utc(5, base), "Done")
          : cmdItem(threadId, runId, "running", 4, utc(4, base), "cat running", {
              status: "running",
              completedAt: null,
            }),
      ];
      return deriveRows(
        deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: items.map((item, position) => projected(item, position)),
          optimisticMessages: [],
        }),
        {
          latestRun: {
            runId,
            status: settled ? "completed" : "running",
            startedAt: iso(0, base),
            completedAt: settled ? iso(5, base) : null,
          },
          runningRunId: settled ? null : runId,
          isWorking: !settled,
          activeTurnStartedAt: settled ? null : iso(0, base),
          ...(expandedRunIds === undefined ? {} : { expandedRunIds }),
        },
      );
    };
    const shape = (timeline: ReadonlyArray<MessagesTimelineRow>) =>
      timeline.map((row) =>
        row.kind === "turn-fold"
          ? "fold"
          : row.kind === "message"
            ? `${row.message.role}:${row.message.id}`
            : row.kind === "work" || row.kind === "work-live"
              ? `${row.kind}:${row.groupedEntries.map((entry) => entry.id).join(" + ")}`
              : row.kind,
      );
    expect(shape(rowsFor(true))).toEqual([
      "user:prompt",
      "fold",
      "work:question",
      "assistant:answer",
    ]);
    expect(shape(rowsFor(true, new Set([runId])))).toEqual([
      "user:prompt",
      "fold",
      "work:before",
      "work:question",
      "work:after",
      "assistant:answer",
    ]);
    expect(shape(rowsFor(false))).toEqual([
      "user:prompt",
      "working",
      "work:before",
      "work:question",
      "work-live:after + running",
    ]);
  });
});

describe("v2 run and attempt history", () => {
  it("folds settled-turn commentary and work behind a Worked-for row", () => {
    const runId = RunId.make("turn-1");
    const timelineEntries: TimelineEntry[] = [
      msgEntry("user-entry", "user", iso(0), { text: "Build it" }),
      msgEntry("assistant-thought-entry", "assistant", iso(5), {
        runId,
        text: "Looking around first.",
        updatedAt: iso(6),
      }),
      workEntry("work-entry-1", iso(8), { id: "work-1", runId }),
      workEntry("provider-recovered-entry", iso(9), {
        id: "provider-recovered",
        runId,
        label: "Provider recovered (2/5 retries)",
        tone: "info",
        itemType: "error",
        toolLifecycleStatus: "completed",
      }),
      {
        id: "thread-created-entry",
        kind: "event",
        createdAt: iso(10),
        projectedItem: { item: { type: "thread_created" } } as never,
      },
      msgEntry("assistant-final-entry", "assistant", iso(20), {
        runId,
        text: "Done",
        updatedAt: iso(22),
      }),
    ];

    const collapsed = deriveRows(timelineEntries);
    expect(collapsed.find((row) => row.kind === "turn-fold")).toMatchObject({
      runId,
      expanded: false,
      label: "Worked for 22s",
    });
    expect(collapsed.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);

    const expanded = deriveRows(timelineEntries, { expandedRunIds: new Set([runId]) });
    expect(expanded.map((row) => row.id)).toEqual([
      "user-entry",
      "turn-fold:turn-1",
      "assistant-thought-entry",
      "work-toggle:work-entry-1",
      "thread-created-entry",
      "assistant-final-entry",
    ]);
    const opened = deriveRows(timelineEntries, {
      expandedRunIds: new Set([runId]),
      expandedWorkGroupIds: new Set(["work-group:work-entry-1"]),
    });
    expect(rowGroupEntries(opened)).toEqual([
      expect.objectContaining({ id: "work-1" }),
      expect.objectContaining({ id: "provider-recovered" }),
    ]);
  });

  it("hides tool calls or everything but the final answer", () => {
    const runId = RunId.make("turn-1");
    const [user, step, passed, failed, final] = [
      msgEntry("user", "user", iso(0)),
      msgEntry("step", "assistant", iso(5), { runId }),
      workEntry("passed", iso(8), {
        runId,
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
      }),
      workEntry("failed", iso(9), {
        runId,
        itemType: "command_execution",
        toolLifecycleStatus: "failed",
      }),
      msgEntry("final", "assistant", iso(20), { runId }),
    ];
    const running = { runId, status: "running" as const, startedAt: iso(0), completedAt: null };
    const ended = { ...running, turnEnded: true };
    const ids = (
      timelineEntries: ReadonlyArray<TimelineEntry>,
      toolCallVisibility: "hideSuccessful" | "hideAll" | "zen",
      latestRun?: typeof ended | typeof running,
    ) =>
      deriveRows(timelineEntries, {
        expandedRunIds: new Set([runId]),
        isWorking: latestRun !== undefined,
        ...(latestRun ? { latestRun } : {}),
        toolCallVisibility,
      }).map((row) => row.id);

    const turn = [user, step, passed, failed, final];
    expect(ids(turn, "hideSuccessful")).toEqual([
      "user",
      "turn-fold:turn-1",
      "step",
      "failed",
      "final",
    ]);
    expect(ids([user, failed, final], "hideAll")).toEqual(["user", "final"]);
    expect(ids(turn, "zen")).toEqual(["user", "final"]);
    const steer = msgEntry("steer", "user", iso(4), { inputIntent: "steer" });
    const answer = msgEntry("answer", "assistant", iso(7), { runId });
    expect(ids([user, steer, answer, final], "zen")).toEqual(["user", "steer", "answer", "final"]);
    expect(ids([user, steer, step, passed, final], "zen")).toEqual(["user", "steer", "final"]);
    expect(ids([user, steer, answer, step], "zen", running)).toEqual([
      "user",
      "working-indicator-row",
      "steer",
      "answer",
      "live-activity-row",
    ]);
    expect(ids([user, step, passed], "zen", running)).toEqual([
      "user",
      "working-indicator-row",
      "live-activity-row",
    ]);
    expect(liveAnswerPreview([user, step, passed])).toBe("step");
    expect(ids(turn, "zen", ended)).toEqual(["user", "final"]);
    const followUp = msgEntry("follow-up", "user", iso(30));
    expect(ids([...turn, followUp], "zen", ended)).toEqual([
      "user",
      "final",
      "follow-up",
      "working-indicator-row",
    ]);
    const wakeId = RunId.make("wake");
    const wake = workEntry("wake", iso(30), {
      runId: wakeId,
      label: "Task finished",
      tone: "info",
      itemType: "notification",
    });
    expect(ids([user, final, wake], "zen", { ...running, runId: wakeId })).toEqual([
      "user",
      "final",
      "wake",
      "working-indicator-row",
      "live-activity-row",
    ]);
  });

  it("collapses only output from a superseded V2 attempt within the active logical run", () => {
    const runId = RunId.make("run-steered");
    const supersededAttemptId = RunAttemptId.make("attempt-1");
    const supersededAttempt = {
      id: supersededAttemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId: NodeId.make("node-attempt-1"),
      status: "superseded" as const,
      completedAt: null,
    };
    const activeAttempt = {
      id: RunAttemptId.make("attempt-2"),
      runId,
      attemptOrdinal: 2,
      rootNodeId: NodeId.make("node-attempt-2"),
      status: "running" as const,
      completedAt: null,
    };
    const timelineEntries: TimelineEntry[] = [
      {
        id: "context-handoff-entry",
        kind: "event",
        createdAt: iso(0),
        attempt: supersededAttempt,
        projectedItem: { item: { type: "handoff", runId } } as never,
      },
      msgEntry(
        "initial-user-entry",
        "user",
        iso(0),
        { id: MessageId.make("initial-user"), text: "Build it", runId, inputIntent: "turn_start" },
        { attempt: supersededAttempt },
      ),
      msgEntry(
        "superseded-assistant-entry",
        "assistant",
        iso(2),
        {
          id: MessageId.make("superseded-assistant"),
          text: "Partial old response",
          runId,
          updatedAt: iso(3),
        },
        { attempt: supersededAttempt },
      ),
      workEntry(
        "superseded-work-entry",
        iso(4),
        {
          id: "superseded-work",
          runId,
          label: "Old command",
          projectedItem: {
            sourceItemId: "old-work-anchor",
            item: {
              type: "command_execution",
              deferredWork: { cursor: "old-work", itemCount: 200, lastOrdinal: 200 },
            },
          } as never,
        },
        { attempt: supersededAttempt },
      ),
      {
        id: "superseded-thread-created-entry",
        kind: "event",
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 4, 500)).toISOString(),
        attempt: supersededAttempt,
        projectedItem: { item: { type: "thread_created" } } as never,
      },
      msgEntry(
        "steer-user-entry",
        "user",
        iso(5),
        { id: MessageId.make("steer-user"), text: "Change direction", runId, inputIntent: "steer" },
        { attempt: activeAttempt },
      ),
      msgEntry(
        "active-assistant-entry",
        "assistant",
        iso(6),
        {
          id: MessageId.make("active-assistant"),
          text: "Current response",
          runId,
          updatedAt: iso(7),
          streaming: true,
        },
        { attempt: activeAttempt },
      ),
    ];
    const common = {
      latestRun: { runId, status: "running" as const, startedAt: iso(0), completedAt: null },
    };

    const collapsed = deriveRows(timelineEntries, common);
    expect(collapsed.map((row) => row.id)).toEqual([
      "context-handoff-entry",
      "initial-user-entry",
      `attempt-fold:${supersededAttemptId}`,
      "superseded-thread-created-entry",
      "steer-user-entry",
      "active-assistant-entry",
    ]);
    expect(collapsed.find((row) => row.kind === "attempt-fold")).toMatchObject({
      attemptId: supersededAttemptId,
      runId,
      label: "Superseded attempt",
      expanded: false,
      deferredWorkItemIds: ["old-work-anchor"],
    });

    expect(
      deriveRows(timelineEntries, {
        ...common,
        expandedAttemptIds: new Set([supersededAttemptId]),
      }).map((row) => row.id),
    ).toEqual([
      "context-handoff-entry",
      "initial-user-entry",
      `attempt-fold:${supersededAttemptId}`,
      "superseded-assistant-entry",
      "superseded-work-entry",
      "superseded-thread-created-entry",
      "steer-user-entry",
      "active-assistant-entry",
    ]);

    const settled = deriveRows(
      timelineEntries.map((entry) =>
        entry.kind === "message" && entry.id === "active-assistant-entry"
          ? { ...entry, message: { ...entry.message, streaming: false } }
          : entry,
      ),
      {
        latestRun: { ...common.latestRun, status: "completed", completedAt: iso(8) },
        expandedRunIds: new Set([runId]),
      },
    );
    expect(settled.find((row) => row.kind === "attempt-fold")).toMatchObject({
      deferredWorkItemIds: ["old-work-anchor"],
    });
    expect(
      settled
        .filter((row) => row.kind === "turn-fold")
        .flatMap((row) => row.deferredWorkItemIds ?? []),
    ).not.toContain("old-work-anchor");

    const deferredTail = deriveRows(
      [
        timelineEntries[0]!,
        timelineEntries[2]!,
        timelineEntries[1]!,
        ...timelineEntries.slice(3),
      ].map((entry) => ({
        ...entry,
        ...(entry.attempt
          ? {
              attempt:
                entry.attempt.id === supersededAttemptId
                  ? { ...entry.attempt, completedAt: utc(8) }
                  : entry.attempt,
            }
          : {}),
        ...(entry.id === "superseded-assistant-entry"
          ? {
              projectedItem: {
                item: {
                  type: "assistant_message",
                  ordinal: 2,
                  status: "completed",
                  completedAt: utc(3),
                },
              } as never,
            }
          : {}),
      })),
      common,
    );
    expect(deferredTail.some((row) => row.kind === "attempt-fold")).toBe(true);
  });

  it("folds a stopped turn once a newer turn has run after it", () => {
    const turn1 = RunId.make("turn-1");
    const turn2 = RunId.make("turn-2");
    const rows = deriveRows(
      [
        msgEntry("prompt-1", "user", iso(0)),
        workEntry("stopped-work-1", iso(2), { runId: turn1 }),
        workEntry("stopped-work-2", iso(4), { runId: turn1 }),
        {
          id: "run_interrupt_result",
          kind: "event",
          createdAt: iso(5),
          projectedItem: {
            position: 0,
            visibility: "local",
            sourceThreadId: ThreadId.make("thread-1"),
            sourceItemId: TurnItemId.make("item-run_interrupt_result"),
            item: {
              ...baseItem(ThreadId.make("thread-1"), turn1, "item-run_interrupt_result", 0, utc(5)),
              type: "run_interrupt_result",
              message: "Stopped",
            },
          } as never,
        },
        msgEntry("prompt-2", "user", iso(10)),
        workEntry("next-work", iso(12), { runId: turn2 }),
        msgEntry("next-reply", "assistant", iso(14), { runId: turn2 }),
      ],
      {
        latestRun: { runId: turn2, status: "completed", startedAt: iso(10), completedAt: iso(14) },
      },
    );
    const foldedRunIds = rows.flatMap((row) => (row.kind === "turn-fold" ? [row.runId] : []));
    expect(foldedRunIds).toContain(turn2);
    expect(foldedRunIds).toContain(turn1);
    expect(rows.some((row) => row.id === "stopped-work-1")).toBe(false);
    expect(rows.find((row) => row.id === "turn-fold:turn-1")).toMatchObject({
      label: "You stopped after 4s",
    });
  });
});

describe("streaming v2 row projection", () => {
  const makeFixture = (text = "") => {
    const source = makeStreamingTimelineFixture(text);
    const timelineInput = { visibleTurnItems: source.visibleTurnItems, optimisticMessages: [] };
    const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
    const input: DeriveInput = {
      timelineEntries: timeline.entries,
      latestRun: {
        runId: source.runId,
        status: "running",
        startedAt: source.time(5),
        completedAt: null,
      },
      runningRunId: source.runId,
      isWorking: true,
      activeTurnStartedAt: source.time(5),
      turnDiffSummaries: [
        {
          runId: source.historyRunId,
          checkpointTurnCount: 1,
          checkpointRef: CheckpointRef.make("refs/che/checkpoints/history"),
          status: "ready",
          files: [],
          assistantMessageId: MessageId.make("history-assistant"),
          completedAt: source.time(4),
        },
      ] satisfies ReadonlyArray<TurnDiffSummary>,
      supportsConversationRollback: true,
    };
    return { ...source, timelineInput, timeline, input };
  };

  const updateText = (items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>, text: string) =>
    items.map((row) =>
      row.item.type === "assistant_message" && row.item.streaming
        ? {
            ...row,
            item: { ...row.item, text, updatedAt: DateTime.makeUnsafe("2026-09-04T00:00:08.000Z") },
          }
        : row,
    );

  it("keeps row identity through streaming, insertion and reordering without mutating an earlier projection", () => {
    const row = (id: string, label: string): MessagesTimelineRow => ({
      kind: "turn-fold",
      id,
      runId: RunId.make(id),
      createdAt: iso(0),
      label,
      expanded: false,
    });
    const first = row("a", "A");
    const second = row("b", "B");
    const start = computeStableMessagesTimelineRows([first, second], {
      byId: new Map(),
      result: [],
    });
    const updated = row("b", "B updated");
    const streamed = computeStableMessagesTimelineRows([first, updated], start);
    expect(streamed.byId).toBe(start.byId);
    expect(start.result[1]).toBe(second);
    const reordered = computeStableMessagesTimelineRows(
      [row("b", "B updated"), row("c", "C"), row("a", "A")],
      streamed,
    );
    expect(reordered.result[0]).toBe(updated);
    expect(reordered.result[2]).toBe(first);
    expect(computeStableMessagesTimelineRows([row("a", "A")], reordered).result[0]).toBe(first);
  });

  it.each([
    ["", "Now visible"],
    ["Visible", ""],
    ["Visible", "★ Insight\nKeep these line breaks"],
  ])("keeps row parity and history identity from %j to %j", (before, after) => {
    const initial = makeFixture(before);
    const previous = deriveMessagesTimelineRowsWithState({
      ...initial.input,
      availableRevertTurnCounts: new Map([[null, 0]]),
      pendingApprovalRequestIds: new Set<RuntimeRequestId>(),
    });
    Object.freeze(previous.rows);
    for (const row of previous.rows) Object.freeze(row);
    const timelineInput = {
      ...initial.timelineInput,
      visibleTurnItems: updateText(initial.visibleTurnItems, after),
    };
    const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
      timelineInput,
      initial.timeline,
    );
    const input: DeriveInput = {
      ...initial.input,
      timelineEntries: timeline.entries,
      latestRun: { ...initial.input.latestRun! },
      turnDiffSummaries: initial.input.turnDiffSummaries.map((summary) => ({ ...summary })),
      availableRevertTurnCounts: new Map([[null, 0]]),
      pendingApprovalRequestIds: new Set<RuntimeRequestId>(),
    };
    const next = deriveMessagesTimelineRowsWithState(input, previous);
    expect(next.rows).toEqual(
      deriveMessagesTimelineRows({
        ...input,
        timelineEntries: deriveTimelineEntriesFromVisibleTurnItems(timelineInput),
      }),
    );
    for (const [index, row] of previous.rows.entries()) {
      if (
        (row.kind === "message" || row.kind === "assistant-meta") &&
        row.message.id === "live-assistant"
      ) {
        expect(next.rows[index]).toMatchObject({ message: { text: after } });
        expect(next.rows[index]).toHaveProperty(
          "projectedItem",
          timelineInput.visibleTurnItems.at(-1),
        );
        expect(row.message.text).toBe(before);
      } else {
        expect(next.rows[index]).toBe(row);
      }
    }
  });

  it.each(["file", "image", "handoff", "streaming-image"] as const)(
    "keeps history references with %s previews through the v2 materializer",
    (kind) => {
      const initial = makeFixture("Partial");
      const image = {
        type: "image" as const,
        id: "image",
        name: "image.png",
        mimeType: "image/png",
        sizeBytes: 42,
      };
      const file = {
        type: "file" as const,
        id: "file",
        name: "file.txt",
        mimeType: "text/plain",
        sizeBytes: 8,
      };
      const timelineInput = {
        ...initial.timelineInput,
        visibleTurnItems: initial.visibleTurnItems.map((row, index) =>
          (row.item.type === "user_message" && index === 0) ||
          (row.item.type === "assistant_message" &&
            row.item.streaming &&
            kind === "streaming-image")
            ? {
                ...row,
                item: { ...row.item, attachments: kind === "file" ? [file] : [image, file] },
              }
            : row,
        ),
        attachmentUrlById: new Map([
          [image.id, kind === "handoff" ? "blob:handoff" : "https://server.test/image"],
        ]),
      };
      const timeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(timelineInput);
      const input = { ...initial.input, timelineEntries: timeline.entries };
      const previous = deriveMessagesTimelineRowsWithState(input);
      const nextTimelineInput = {
        ...timelineInput,
        visibleTurnItems: updateText(timelineInput.visibleTurnItems, "Next token"),
        attachmentUrlById: new Map(timelineInput.attachmentUrlById),
      };
      const nextTimeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        nextTimelineInput,
        timeline,
      );
      const nextInput = { ...input, timelineEntries: nextTimeline.entries };
      const next = deriveMessagesTimelineRowsWithState(nextInput, previous);
      expect(next.rows).toEqual(deriveMessagesTimelineRows(nextInput));
      for (const [index, row] of previous.rows.entries()) {
        if (
          (row.kind === "message" || row.kind === "assistant-meta") &&
          row.message.id === "live-assistant"
        )
          continue;
        expect(next.rows[index]).toBe(row);
      }
      const renewedInput = {
        ...nextTimelineInput,
        attachmentUrlById: new Map([[image.id, "https://renewed.test/image"]]),
      };
      const renewedTimeline = deriveTimelineEntriesFromVisibleTurnItemsWithState(
        renewedInput,
        nextTimeline,
      );
      const renewedRowsInput = { ...input, timelineEntries: renewedTimeline.entries };
      const renewed = deriveMessagesTimelineRowsWithState(renewedRowsInput, next);
      expect(renewed.rows).toEqual(deriveMessagesTimelineRows(renewedRowsInput));
      if (kind !== "file") {
        expect(renewed.rows.find((row) => row.id === "history-user")).toMatchObject({
          message: { attachments: [{ previewUrl: "https://renewed.test/image" }, file] },
        });
      }
    },
  );
});

it("keeps compacted reasoning entries visible in work groups when textOmitted is set", () => {
  const threadId = ThreadId.make("thread-reasoning-visible");
  const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
  const item: OrchestrationV2TurnItem = {
    ...baseItem(threadId, null, "reasoning-omitted", 1, now),
    type: "reasoning",
    text: "",
    textOmitted: true,
    streaming: false,
  };
  expect(
    workEntryIsVisibleInGroup({
      id: String(item.id),
      createdAt: "2026-06-20T00:00:00.000Z",
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      projectedItem: projected(item, 0),
    }),
  ).toBe(true);
});

describe("deferredTurn anchors under toolCallVisibility", () => {
  const threadId = ThreadId.make("thread-deferred-turn-vis");
  const run1 = RunId.make("run-deferred-turn-vis");
  const base = Date.UTC(2026, 9, 9, 10, 0, 0);
  const makeEntries = (deferredTurn: boolean) => {
    const items: OrchestrationV2TurnItem[] = [
      userMsgItem(threadId, run1, "prompt-1", 1, utc(0, base), "Refactor the module"),
      cmdItem(threadId, run1, "cmd-anchor", 2, utc(1, base), "vp test run", {
        title: "Run checks",
        completedAt: utc(2, base),
        updatedAt: utc(2, base),
        exitCode: 0,
        deferredWork: {
          cursor: "cursor-v2",
          itemCount: 160,
          lastOrdinal: 161,
          ...(deferredTurn ? { deferredTurn: true as const } : {}),
        },
      }),
      assistantMsgItem(threadId, run1, "answer-1", 162, utc(10, base), "Done refactoring."),
    ];
    return deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: items.map((item, position) => projected(item, position)),
      optimisticMessages: [],
    });
  };

  it.each(["hideAll", "hideSuccessful"] as const)(
    "keeps a deferredTurn fold reachable under %s without leaking the hidden tool row",
    (toolCallVisibility) => {
      const timelineEntries = makeEntries(true);
      const latestRun = {
        runId: run1,
        status: "completed" as const,
        startedAt: iso(0, base),
        completedAt: iso(10, base),
      };
      const collapsed = deriveRows(timelineEntries, { latestRun, toolCallVisibility });
      expect(collapsed.find((row) => row.kind === "turn-fold")).toMatchObject({
        kind: "turn-fold",
        runId: run1,
        expanded: false,
        deferredWorkItemIds: ["cmd-anchor"],
      });
      expect(collapsed.some((row) => row.kind === "work" || row.kind === "work-toggle")).toBe(
        false,
      );

      const expanded = deriveRows(timelineEntries, {
        latestRun,
        expandedRunIds: new Set([run1]),
        toolCallVisibility,
      });
      expect(expanded.find((row) => row.kind === "turn-fold")).toMatchObject({
        kind: "turn-fold",
        runId: run1,
        expanded: true,
        deferredWorkItemIds: ["cmd-anchor"],
      });
      expect(expanded.some((row) => row.kind === "work" || row.kind === "work-toggle")).toBe(false);

      const legacyCollapsed = deriveRows(makeEntries(false), { latestRun, toolCallVisibility });
      expect(legacyCollapsed.some((row) => row.kind === "turn-fold")).toBe(false);
    },
  );
});
