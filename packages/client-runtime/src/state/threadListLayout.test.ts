import { EnvironmentId, ProviderInstanceId, ThreadId } from "@cheche/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { sortActiveThreadsByOrderKey } from "./threadSort.ts";
import {
  buildThreadListItems,
  buildThreadListRowItems,
  getThreadListOrderedSection,
  resolveThreadGroupHeadingAction,
  threadListRowsAreEqual,
  type ThreadListItem,
} from "./threadList.ts";

const NOW = "2026-06-02T00:00:00.000Z";
const [pinned, active, working, settledOpen, settledOther] = previewThreads({
  environmentId: EnvironmentId.make("environment-1"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  now: Date.parse(NOW),
  random: null,
}).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

it("lays out collapsible group headings and shares snooze wake labels", () => {
  const groupA = { id: "group-a", name: "Alpha" };
  const groupB = { id: "group-b", name: "Beta" };
  const wakeAt = "2026-06-03T09:00:00.000Z";
  const threads = [
    { ...active!, group: groupA, pullRequests: working!.pullRequests },
    {
      ...working!,
      group: groupA,
      pullRequests: [...working!.pullRequests, ...pinned!.pullRequests],
    },
    { ...pinned!, pinnedAt: null, group: null },
    {
      ...settledOther!,
      id: settledOpen!.id,
      snoozedUntil: wakeAt,
      group: groupB,
    },
    {
      ...settledOther!,
      snoozedUntil: wakeAt,
      group: groupB,
    },
  ];
  const selectedKey = `${settledOpen!.environmentId}:${settledOpen!.id}`;
  const layout = buildThreadListItems({
    threads,
    environmentId: active!.environmentId,
    searchQuery: "",
    now: NOW,
    snoozedShelfExpanded: true,
    selectedThreadKey: selectedKey,
    toggledGroupKeys: new Set([groupA.id]),
  });

  const rows = buildThreadListRowItems({
    ...layout,
    pendingTasks: [],
    snoozedShelfExpanded: true,
    snoozeLabelNow: NOW,
  });
  expect(rows.find((row) => row.type === "list-group")).toMatchObject({
    heading: { pullRequestCount: 2 },
  });
  // Active groupA is toggled collapsed (no selected thread -> 0 rows under its heading).
  // Snoozed groupB starts collapsed, keeping only the selected thread with groupEnd/groupActive.
  expect(
    rows.map((row) =>
      row.type === "list-group"
        ? `group:${row.heading.section}:${row.heading.group.id}:${row.heading.collapsed}:${row.sharedWakeLabelText !== undefined}`
        : row.type === "list-thread"
          ? `${row.item.thread.id}:end=${row.item.groupEnd === true}:active=${row.item.groupActive === true}:wake=${row.snoozeWakeLabelText !== undefined}:div=${row.showTrailingDivider}`
          : row.type,
    ),
  ).toEqual([
    `${pinned!.id}:end=false:active=false:wake=false:div=false`,
    "group:active:group-a:true:false",
    "list-snoozed-shelf",
    "group:snoozed:group-b:true:true",
    `${settledOpen!.id}:end=true:active=true:wake=false:div=false`,
  ]);
});

it("sorts pinned and active threads once per shell update for move order and layout", () => {
  const at = (minute: number) => `2026-06-01T${String(minute).padStart(2, "0")}:00:00.000Z`;
  // Only the section sorts read order keys here, so key reads count sort passes.
  const keyReads = { pinned: 0, active: 0 };
  const threads = Array.from({ length: 12 }, (_, index) =>
    Object.defineProperties(
      {
        ...active!,
        id: ThreadId.make(`thread-${index}`),
        createdAt: at(index),
        updatedAt: at(index),
        pinnedAt: index < 4 ? at(index) : null,
        settledOverride: index >= 9 ? ("settled" as const) : null,
      },
      {
        pinOrderKey: { get: () => (keyReads.pinned++, null) },
        activeOrderKey: { get: () => (keyReads.active++, null) },
      },
    ),
  );
  const shellUpdate = (input: typeof threads) => {
    keyReads.pinned = 0;
    keyReads.active = 0;
    const order = [
      ...getThreadListOrderedSection({ threads: input, section: "pinned", now: NOW }),
      ...getThreadListOrderedSection({ threads: input, section: "active", now: NOW }),
    ];
    const layout = buildThreadListItems({
      threads: input,
      environmentId: null,
      searchQuery: "",
      now: NOW,
    });
    return { order, layout, reads: { ...keyReads } };
  };
  shellUpdate(threads);
  const updated = threads.map((thread) =>
    thread.id === "thread-6" ? { ...thread, title: "Renamed" } : thread,
  );
  const { order, layout, reads } = shellUpdate(updated);
  keyReads.active = 0;
  sortActiveThreadsByOrderKey(updated.slice(4, 9), undefined, updated);
  expect(
    [reads.pinned, reads.active],
    "order key reads by pinned and active sorts for one shell update",
  ).toEqual([0, keyReads.active]);
  expect(layout.items.slice(0, order.length).map((item) => item.thread)).toEqual(order);
});

it("runs a group heading's Pin and Snooze on the group's current threads", () => {
  const group = { id: "group-a", name: "Alpha" };
  const pinnedAt = "2026-06-01T00:00:00.000Z";
  const threads = [
    { ...pinned!, pinnedAt, group },
    { ...active!, group },
    // Pinned on a machine the list filters out: it would keep the group in Pinned.
    { ...settledOther!, environmentId: EnvironmentId.make("hidden"), pinnedAt, group },
  ];
  const headingIn = (environmentId: EnvironmentId | null, list = threads) =>
    buildThreadListItems({ threads: list, environmentId, searchQuery: "", now: NOW })
      .groupHeadings![0]!.heading;
  const ids = (plan: ReturnType<typeof resolveThreadGroupHeadingAction>) =>
    "threads" in plan ? [plan.kind, plan.threads.map((thread) => thread.id)] : [plan.kind];

  const pinnedHeading = headingIn(active!.environmentId);
  expect(pinnedHeading.section).toBe("pinned");
  expect(
    ids(
      resolveThreadGroupHeadingAction({ heading: pinnedHeading, action: "pin", threads, now: NOW }),
    ),
  ).toEqual(["unpin", [pinned!.id, settledOther!.id]]);

  const unpinned = threads.slice(0, 2).map((thread) => ({ ...thread, pinnedAt: null }));
  const activeHeading = headingIn(null, unpinned);
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "pin",
        threads: unpinned,
        now: NOW,
      }),
    ),
  ).toEqual(["pin", activeHeading.threadKeys.map((key) => key.split(":")[1])]);
  // A thread that left the group since the heading rendered is not changed.
  expect(
    ids(
      resolveThreadGroupHeadingAction({
        heading: activeHeading,
        action: "settle",
        threads: [unpinned[0]!, { ...unpinned[1]!, group: null }],
        now: NOW,
      }),
    ),
  ).toEqual(["settle", [unpinned[0]!.id]]);
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, hasPendingApprovals: true }],
      now: NOW,
    }),
  ).toMatchObject({ kind: "cannot-snooze", thread: { id: active!.id } });
  expect(
    resolveThreadGroupHeadingAction({
      heading: activeHeading,
      action: "snooze",
      threads: [unpinned[0]!, { ...unpinned[1]!, pendingGuestMessageCount: 1 }],
      now: NOW,
    }),
  ).toMatchObject({
    kind: "cannot-snooze",
    reason: "A guest sent this thread a message. Review it before snoozing the thread.",
  });
});

describe("buildThreadListRowItems time labels", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const tickRows = (minute: number, threads: ReadonlyArray<ThreadListItem["thread"]>) => {
    const now = `2026-06-02T00:${String(minute).padStart(2, "0")}:00.000Z`;
    vi.setSystemTime(Date.parse(now));
    const items = threads.map((thread): ThreadListItem => ({
      thread,
      variant: thread.settledAt === null ? "card" : "slim",
      snoozed: thread.snoozedUntil != null,
      pinned: false,
      wokeAt: null,
      isLast: false,
    }));
    return buildThreadListRowItems({
      items,
      pendingTasks: [],
      snoozeLabelNow: now,
    });
  };
  const invalidatedRows = (
    before: ReturnType<typeof tickRows>,
    after: ReturnType<typeof tickRows>,
  ) => after.filter((row, index) => !threadListRowsAreEqual(before[index]!, row)).length;

  it("keeps snoozable rows with unchanged labels equal across minute ticks", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const hoursAgo = (hours: number) =>
      `2026-06-01T${String(24 - hours).padStart(2, "0")}:00:00.000Z`;
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = Array.from({ length: 6 }, (_, index) => ({
      ...quiet,
      id: ThreadId.make(`quiet-${index}`),
      updatedAt: hoursAgo(2 + index),
      settledAt: index % 2 === 0 ? null : hoursAgo(3 + index),
    }));
    let previous = tickRows(0, threads);
    let invalidated = 0;
    for (let minute = 1; minute <= 10; minute += 1) {
      const next = tickRows(minute, threads);
      invalidated += invalidatedRows(previous, next);
      previous = next;
    }
    expect(invalidated, "rows invalidated by minute ticks with unchanged labels").toBe(0);
  });

  it("still invalidates rows whose time or wake label changes on a minute tick", () => {
    vi.useFakeTimers({ now: Date.parse(NOW) });
    const quiet = { ...settledOther!, latestRun: null, runtime: null, latestUserMessageAt: null };
    const threads = [
      {
        ...quiet,
        id: ThreadId.make("recent"),
        settledAt: null,
        updatedAt: "2026-06-01T23:55:00.000Z",
      },
      {
        ...quiet,
        id: ThreadId.make("waking"),
        settledAt: null,
        updatedAt: "2026-06-01T20:00:00.000Z",
        snoozedUntil: "2026-06-02T00:05:00.000Z",
      },
    ];
    const before = tickRows(0, threads);
    const after = tickRows(1, threads);
    expect(
      after.map((row) =>
        row.type === "list-thread" ? [row.timeLabel, row.snoozeWakeLabelText] : [],
      ),
    ).toEqual([
      ["6m", undefined],
      ["", "4m"],
    ]);
    expect(
      before.map((row) => (row.type === "list-thread" ? row.snoozeWakeLabelText : "")),
    ).toEqual([undefined, "5m"]);
    expect(invalidatedRows(before, after)).toBe(2);
  });
});
