import type { EnvironmentId, ThreadGroup } from "@cheche/contracts";
import { mFallback, msg, type M } from "gt-i18n";
import type { EnvironmentThreadShell } from "./models.ts";
import {
  threadGroups,
  threadGroupRows,
  groupRowsEqual,
  threadGroupCollapsed,
  threadGroupPullRequestCount,
  pinnedThreadsByGroup,
  threadGroupPinTargets,
} from "./threadGroups.ts";
import type { ThreadListSection } from "./threadList.ts";
import {
  resolveProjectFolderDot,
  resolveThreadListV2ItemTimeLabel,
  type ThreadListV2ProjectFolder as ThreadListProjectFolder,
  type ThreadListV2Item,
  type ThreadListV2Layout,
  type ProjectFolderDot,
  type ThreadListPendingTask,
} from "./threadListV2.ts";
import type { ThreadMoveAvailability } from "./threadOrder.ts";
import { canSnooze, snoozeWakeLabel } from "./threadSettled.ts";

export { type ThreadListStatus } from "./threadStatus.ts";
export {
  getThreadListV2OrderedSection as getThreadListOrderedSection,
  type ThreadListV2ProjectFolders as ThreadListProjectFolders,
  type ThreadListV2Variant as ThreadListVariant,
} from "./threadListV2.ts";

/** The minute snooze menus resolve their times against. */
export function threadListMinute(now: string) {
  return `${now.slice(0, 16)}:00.000Z`;
}

export interface ThreadListGroupHeading {
  /** `group:<section>:<group id>`; a group with threads in two sections has a heading in each. */
  readonly key: string;
  readonly group: ThreadGroup;
  readonly section: ThreadListSection;
  readonly count: number;
  /** The shelf lists only some of the group's loaded threads, so the count reads "3+". */
  readonly partial: boolean;
  readonly collapsed: boolean;
  /** The group holds the selected thread. */
  readonly active: boolean;
  /** Only while collapsed: the most urgent state among the group's threads. */
  readonly dot: ProjectFolderDot | null;
  readonly pullRequestCount: number;
  /** Every thread under a Snoozed heading wakes at this time. */
  readonly sharedWakeAt: string | null;
  /** The machines of the threads under the heading, sorted. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  /** `<environment id>:<thread id>` of the threads under the heading, also while collapsed. */
  readonly threadKeys: ReadonlyArray<string>;
}

export type ThreadGroupHeadingAction = "pin" | "settle" | "snooze" | "wake";

export type ThreadGroupHeadingActionPlan =
  | {
      readonly kind: "pin" | "unpin" | "settle" | "unsettle" | "snooze" | "unsnooze";
      readonly threads: ReadonlyArray<EnvironmentThreadShell>;
    }
  /** A thread under the heading cannot snooze yet, so the group keeps its threads together. */
  | {
      readonly kind: "cannot-snooze";
      readonly thread: EnvironmentThreadShell;
      /** Why, for the alert. */
      readonly reason: string;
    };

// The order canSnooze checks in: what waits on the user, then a guest's message, then a turn starting.
function snoozeBlockedReason(thread: EnvironmentThreadShell) {
  const request = thread.source?.pendingRuntimeRequest;
  if (
    thread.hasPendingApprovals ||
    thread.pendingSubagentRequest != null ||
    (request != null && request.kind !== "user_input")
  ) {
    return msg("This thread is waiting on you. Respond to the pending request before snoozing it.");
  }
  if ((thread.pendingGuestMessageCount ?? 0) > 0) {
    return msg("A guest sent this thread a message. Review it before snoozing the thread.");
  }
  return msg("This thread is still starting a turn. Try again once it's running.");
}

/** Which of a group heading's menu items this connection may use on every machine under it. */
export function threadGroupHeadingPermissions(input: {
  readonly heading: Pick<ThreadListGroupHeading, "environmentIds">;
  readonly canOperate: (environmentId: EnvironmentId) => boolean;
  /** Settle, snooze and their undo, which a triage-only connection may also do. */
  readonly canTriage: (environmentId: EnvironmentId) => boolean;
  readonly pinningEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly settlementEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly snoozeEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const every = (allowed: (environmentId: EnvironmentId) => boolean) =>
    input.heading.environmentIds.every(allowed);
  return {
    canEdit: every(input.canOperate),
    canPin: every((id) => input.canOperate(id) && input.pinningEnvironmentIds.has(id)),
    canSettle: every((id) => input.canTriage(id) && input.settlementEnvironmentIds.has(id)),
    canSnooze: every((id) => input.canTriage(id) && input.snoozeEnvironmentIds.has(id)),
  };
}

/**
 * What a group heading's menu item does to the current threads under it, as the web sidebar's
 * group menu does: Pin and Settle turn into Unpin and Reopen in their own sections.
 */
export function resolveThreadGroupHeadingAction(input: {
  readonly heading: Pick<ThreadListGroupHeading, "section" | "group" | "threadKeys">;
  readonly action: ThreadGroupHeadingAction;
  /** Every loaded thread shell. */
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly now: string;
}): ThreadGroupHeadingActionPlan {
  const { heading, action } = input;
  const byKey = new Map<string, EnvironmentThreadShell>(
    input.threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]),
  );
  // In the heading's order, so pinning keeps the group's order. The keys date from the last
  // render, so a thread that has since left the group is dropped.
  const members = heading.threadKeys.flatMap((key) => {
    const thread = byKey.get(key);
    return thread?.group?.id === heading.group.id ? [thread] : [];
  });
  switch (action) {
    case "pin":
      return {
        kind: heading.section === "pinned" ? "unpin" : "pin",
        threads: threadGroupPinTargets(
          { section: heading.section, groupId: heading.group.id },
          members,
          pinnedThreadsByGroup(input.threads),
        ),
      };
    case "settle":
      return { kind: heading.section === "settled" ? "unsettle" : "settle", threads: members };
    case "wake":
      return { kind: "unsnooze", threads: members };
    case "snooze": {
      const blocked = members.find((thread) => !canSnooze(thread, { now: input.now }));
      return blocked
        ? { kind: "cannot-snooze", thread: blocked, reason: snoozeBlockedReason(blocked) }
        : { kind: "snooze", threads: members };
    }
  }
}

export interface ThreadListGroupHeadingPlacement {
  /** Lists before `items[index]`, or last in its section when no row of the section follows. */
  readonly index: number;
  readonly heading: ThreadListGroupHeading;
}

function stringArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

export function threadGroupHeadingsEqual(a: ThreadListGroupHeading, b: ThreadListGroupHeading) {
  return (
    a.key === b.key &&
    a.group.id === b.group.id &&
    a.group.name === b.group.name &&
    a.count === b.count &&
    a.partial === b.partial &&
    a.collapsed === b.collapsed &&
    a.active === b.active &&
    a.dot === b.dot &&
    a.pullRequestCount === b.pullRequestCount &&
    a.sharedWakeAt === b.sharedWakeAt &&
    stringArraysEqual(a.environmentIds, b.environmentIds) &&
    stringArraysEqual(a.threadKeys, b.threadKeys)
  );
}

export function layoutThreadGroupSection(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly loaded?: ReadonlyArray<EnvironmentThreadShell>;
  readonly section: ThreadListSection;
  /** The list index of the section's first row. */
  readonly startIndex: number;
  readonly toggledGroupKeys: ReadonlySet<string> | undefined;
  readonly selectedThreadKey: string | null;
}) {
  const { threads, section } = input;
  const groups = threadGroups(threads);
  const headings: ThreadListGroupHeadingPlacement[] = [];
  const ends = new Set<EnvironmentThreadShell>();
  const activeIds = new Set<string>();
  if (groups.size === 0) return { threads, outlines: null, headings, ends, activeIds };
  const loadedGroups =
    input.loaded === undefined || input.loaded === threads ? null : threadGroups(input.loaded);
  const outlines = threadGroupRows(threads, input.loaded);
  const shown: EnvironmentThreadShell[] = [];
  const collapsedIds = new Set<string>();
  for (const thread of threads) {
    const key = `${thread.environmentId}:${thread.id}`;
    const group = thread.group;
    if (!group) {
      shown.push(thread);
      continue;
    }
    const members = groups.get(group.id);
    if (members) {
      groups.delete(group.id);
      const collapsed = threadGroupCollapsed(section, group.id, input.toggledGroupKeys);
      if (collapsed) collapsedIds.add(group.id);
      const wake = members[0]!.snoozedUntil ?? null;
      const selected = members.find(
        (member) => `${member.environmentId}:${member.id}` === input.selectedThreadKey,
      );
      const last = collapsed ? selected : members.at(-1);
      if (last) ends.add(last);
      if (selected) activeIds.add(group.id);
      headings.push({
        index: input.startIndex + shown.length,
        heading: {
          key: `group:${section}:${group.id}`,
          group,
          section,
          count: members.length,
          partial: (loadedGroups?.get(group.id)?.length ?? 0) > members.length,
          collapsed,
          active: selected !== undefined,
          dot: collapsed ? resolveProjectFolderDot(members) : null,
          pullRequestCount: threadGroupPullRequestCount(members),
          sharedWakeAt:
            section === "snoozed" && members.every((member) => member.snoozedUntil === wake)
              ? wake
              : null,
          environmentIds: [...new Set(members.map((member) => member.environmentId))].sort(),
          threadKeys: members.map((member) => `${member.environmentId}:${member.id}`),
        },
      });
    }
    if (!collapsedIds.has(group.id) || key === input.selectedThreadKey) shown.push(thread);
  }
  return { threads: shown, outlines, headings, ends, activeIds };
}

export interface ThreadListItem extends ThreadListV2Item {
  readonly groupEnd?: boolean;
  readonly groupActive?: boolean;
}
export interface ThreadListLayout extends ThreadListV2Layout {
  readonly items: ThreadListItem[];
  readonly groupHeadings?: ReadonlyArray<ThreadListGroupHeadingPlacement>;
}

export interface ThreadListGroupListItem {
  readonly type: "list-group";
  readonly key: string;
  readonly heading: ThreadListGroupHeading;
  readonly sharedWakeLabelText: string | undefined;
}

export interface ThreadListThreadRow {
  readonly type: "list-thread";
  readonly key: string;
  readonly item: ThreadListItem;
  readonly snoozeWakeLabelText: string | undefined;
  readonly timeLabel: string;
  readonly showTrailingDivider: boolean;
  /** Include queued state in item equality; outbox writes do not update thread shells. */
  readonly hasQueuedMessages: boolean;
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

export interface ThreadListPendingListItem<
  P extends ThreadListPendingTask = ThreadListPendingTask,
> {
  readonly type: "list-pending";
  readonly key: string;
  readonly pendingTask: P;
  readonly showPendingDivider: boolean;
  readonly showTrailingDivider: boolean;
}

export interface ThreadListWorkingShelfListItem {
  readonly type: "list-working-shelf";
  readonly key: "list-working-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListSnoozedShelfListItem {
  readonly type: "list-snoozed-shelf";
  readonly key: "list-snoozed-shelf";
  readonly count: number;
  readonly expanded: boolean;
  /** Include disabled state in item equality; recycled cells ignore render-closure updates. */
  readonly disabled: boolean;
}

export interface ThreadListSettledShelfListItem {
  readonly type: "list-settled-shelf";
  readonly key: "list-settled-shelf";
  readonly count: number;
  readonly expanded: boolean;
  readonly disabled: boolean;
}

export interface ThreadListProjectFolderListItem {
  readonly type: "list-project-folder";
  readonly key: string;
  readonly folderKey: string;
  readonly collapsed: boolean;
  readonly hiddenCount: number;
  readonly dot: ProjectFolderDot | null;
  readonly disabled: boolean;
}

export interface ThreadListProjectFolderMoreListItem {
  readonly type: "list-project-folder-more";
  readonly key: string;
  readonly folderKey: string;
  readonly hiddenCount: number;
}

export type ThreadListRowItem<P extends ThreadListPendingTask = ThreadListPendingTask> =
  | ThreadListThreadRow
  | ThreadListGroupListItem
  | ThreadListPendingListItem<P>
  | ThreadListProjectFolderListItem
  | ThreadListProjectFolderMoreListItem
  | ThreadListWorkingShelfListItem
  | ThreadListSnoozedShelfListItem
  | ThreadListSettledShelfListItem;

function spliceProjectFolderListItems<Item>(
  threadItems: ReadonlyArray<Item>,
  folders: ReadonlyArray<ThreadListProjectFolder>,
  shelfDisabled: boolean,
): Array<Item | ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem> {
  const out: Array<Item | ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem> =
    [];
  for (const folder of folders) {
    out.push({
      type: "list-project-folder",
      key: `list-project-folder:${folder.key}`,
      folderKey: folder.key,
      collapsed: folder.collapsed,
      hiddenCount: folder.hiddenCount,
      dot: folder.dot,
      disabled: shelfDisabled,
    });
    out.push(...threadItems.slice(folder.startIndex, folder.startIndex + folder.rowCount));
    if ((!folder.collapsed && folder.hiddenCount > 0) || folder.canShowLess) {
      out.push({
        type: "list-project-folder-more",
        key: `list-project-folder-more:${folder.key}`,
        folderKey: folder.key,
        hiddenCount: folder.collapsed ? 0 : folder.hiddenCount,
      });
    }
  }
  return out;
}

function projectFolderListItemsAreEqual(
  previous: { readonly type: string },
  item: ThreadListProjectFolderListItem | ThreadListProjectFolderMoreListItem,
): boolean {
  if (item.type === "list-project-folder") {
    const prev = previous as ThreadListProjectFolderListItem;
    return (
      prev.type === "list-project-folder" &&
      prev.folderKey === item.folderKey &&
      prev.collapsed === item.collapsed &&
      prev.hiddenCount === item.hiddenCount &&
      prev.dot === item.dot &&
      prev.disabled === item.disabled
    );
  }
  const prev = previous as ThreadListProjectFolderMoreListItem;
  return (
    prev.type === "list-project-folder-more" &&
    prev.folderKey === item.folderKey &&
    prev.hiddenCount === item.hiddenCount
  );
}

/**
 * Interleaves group headings with the thread rows of one or more adjacent sections, the rows
 * at `start` up to `end` of `rows`. Headings of other sections are left out.
 */
function withThreadGroupHeadings<Row>(
  rows: ReadonlyArray<Row>,
  start: number,
  end: number,
  headings: ReadonlyArray<ThreadListGroupHeadingPlacement>,
  sections: ReadonlyArray<ThreadListSection>,
  toItem: (heading: ThreadListGroupHeading) => ThreadListGroupListItem,
): Array<Row | ThreadListGroupListItem> {
  const listed = headings.filter((placement) => sections.includes(placement.heading.section));
  if (listed.length === 0) return rows.slice(start, end);
  const out: Array<Row | ThreadListGroupListItem> = [];
  let next = 0;
  for (let index = start; index <= end; index += 1) {
    while (next < listed.length && listed[next]!.index <= index) {
      out.push(toItem(listed[next]!.heading));
      next += 1;
    }
    if (index < end) out.push(rows[index]!);
  }
  return out;
}

/** Compare rebuilt items by content so minute ticks and partition runs do not re-render every mounted row. */
export function threadListRowsAreEqual<P extends ThreadListPendingTask>(
  previous: ThreadListRowItem<P>,
  item: ThreadListRowItem<P>,
): boolean {
  switch (item.type) {
    case "list-thread":
      return (
        previous.type === "list-thread" &&
        previous.key === item.key &&
        previous.item.thread === item.item.thread &&
        groupRowsEqual(previous.item.outline, item.item.outline) &&
        previous.item.groupEnd === item.item.groupEnd &&
        previous.item.groupActive === item.item.groupActive &&
        previous.item.variant === item.item.variant &&
        previous.item.snoozed === item.item.snoozed &&
        previous.item.pinned === item.item.pinned &&
        previous.item.wokeAt === item.item.wokeAt &&
        previous.snoozeWakeLabelText === item.snoozeWakeLabelText &&
        previous.timeLabel === item.timeLabel &&
        previous.showTrailingDivider === item.showTrailingDivider &&
        previous.hasQueuedMessages === item.hasQueuedMessages &&
        previous.canMoveUp === item.canMoveUp &&
        previous.canMoveDown === item.canMoveDown
      );
    case "list-group":
      return (
        previous.type === "list-group" &&
        previous.sharedWakeLabelText === item.sharedWakeLabelText &&
        threadGroupHeadingsEqual(previous.heading, item.heading)
      );
    case "list-pending":
      return (
        previous.type === "list-pending" &&
        previous.key === item.key &&
        previous.pendingTask === item.pendingTask &&
        previous.showPendingDivider === item.showPendingDivider &&
        previous.showTrailingDivider === item.showTrailingDivider
      );
    case "list-project-folder":
    case "list-project-folder-more":
      return projectFolderListItemsAreEqual(previous, item);
    case "list-working-shelf":
      return (
        previous.type === "list-working-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-snoozed-shelf":
      return (
        previous.type === "list-snoozed-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
    case "list-settled-shelf":
      return (
        previous.type === "list-settled-shelf" &&
        previous.count === item.count &&
        previous.expanded === item.expanded &&
        previous.disabled === item.disabled
      );
  }
}

export function buildThreadListRowItems<P extends ThreadListPendingTask>(input: {
  readonly items: ReadonlyArray<ThreadListItem>;
  readonly pendingTasks: ReadonlyArray<P>;
  readonly projectFolders?: ThreadListLayout["projectFolders"];
  readonly workingCount?: number;
  readonly workingShelfExpanded?: boolean;
  readonly workingShelfHeaderIndex?: number | null;
  readonly snoozedCount?: number;
  readonly snoozedShelfExpanded?: boolean;
  readonly snoozedShelfHeaderIndex?: number | null;
  readonly settledCount?: number;
  readonly settledShelfExpanded?: boolean;
  readonly settledShelfHeaderIndex?: number | null;
  readonly snoozeLabelNow?: string;
  readonly queuedThreadKeys?: ReadonlySet<string>;
  readonly moveAvailability?: ReadonlyMap<string, ThreadMoveAvailability>;
  readonly shelfPreferencesLoading?: boolean;
  readonly groupHeadings?: ThreadListLayout["groupHeadings"];
  readonly resolve?: M;
}): ThreadListRowItem<P>[] {
  const resolve = input.resolve ?? mFallback;
  const queuedThreadKeys = input.queuedThreadKeys?.size ? input.queuedThreadKeys : undefined;
  const headings = input.groupHeadings ?? [];
  // A Snoozed heading that shows one wake time for its rows replaces their own labels.
  const sharedWakeGroups = new Set(
    headings.flatMap(({ heading }) => (heading.sharedWakeAt !== null ? [heading.group.id] : [])),
  );
  const threadItems = input.items.map((item): ThreadListRowItem<P> => {
    const snoozeWakeLabelText =
      item.snoozed &&
      item.thread.snoozedUntil != null &&
      input.snoozeLabelNow !== undefined &&
      !(item.thread.group && sharedWakeGroups.has(item.thread.group.id))
        ? snoozeWakeLabel(item.thread.snoozedUntil, { now: input.snoozeLabelNow }, resolve)
        : undefined;
    const move =
      item.variant === "card"
        ? input.moveAvailability?.get(`${item.thread.environmentId}:${item.thread.id}`)
        : undefined;
    return {
      type: "list-thread",
      key: `list-thread:${item.thread.environmentId}:${item.thread.id}`,
      item,
      snoozeWakeLabelText,
      timeLabel: resolveThreadListV2ItemTimeLabel(item, snoozeWakeLabelText !== undefined, resolve),
      showTrailingDivider: false,
      hasQueuedMessages:
        queuedThreadKeys?.has(`${item.thread.environmentId}:${item.thread.id}`) === true,
      canMoveUp: move?.canMoveUp === true,
      canMoveDown: move?.canMoveDown === true,
    };
  });
  const pendingItems = input.pendingTasks.map((pendingTask, index): ThreadListRowItem<P> => ({
    type: "list-pending",
    key: `list-${pendingTask.key}`,
    pendingTask,
    showPendingDivider: index === 0,
    showTrailingDivider: false,
  }));
  const workingCount = input.workingCount ?? 0;
  const workingShelfHeaderIndex = input.workingShelfHeaderIndex ?? null;
  const snoozedCount = input.snoozedCount ?? 0;
  const snoozedShelfHeaderIndex = input.snoozedShelfHeaderIndex ?? null;
  const settledCount = input.settledCount ?? 0;
  const settledShelfHeaderIndex = input.settledShelfHeaderIndex ?? null;
  const snoozedEnd = settledShelfHeaderIndex ?? threadItems.length;
  const workingEnd = snoozedShelfHeaderIndex ?? snoozedEnd;
  const activeEnd = workingShelfHeaderIndex ?? workingEnd;
  const shelfDisabled = input.shelfPreferencesLoading === true;
  const toGroupItem = (heading: ThreadListGroupHeading): ThreadListGroupListItem => ({
    type: "list-group",
    key: `list-${heading.key}`,
    heading,
    sharedWakeLabelText:
      heading.sharedWakeAt !== null && input.snoozeLabelNow !== undefined
        ? snoozeWakeLabel(heading.sharedWakeAt, { now: input.snoozeLabelNow }, resolve)
        : undefined,
  });
  const section = (start: number, end: number, sections: ReadonlyArray<ThreadListSection>) =>
    withThreadGroupHeadings(threadItems, start, end, headings, sections, toGroupItem);
  const folders = input.projectFolders;
  // Folders list only the active section, whose rows have no headings.
  const pinnedEnd = folders?.[0]?.startIndex ?? activeEnd;
  const result: ThreadListRowItem<P>[] = [
    ...pendingItems,
    ...(folders != null
      ? [
          ...section(0, pinnedEnd, ["pinned"]),
          ...spliceProjectFolderListItems(threadItems, folders, shelfDisabled),
        ]
      : section(0, activeEnd, ["pinned", "active"])),
  ];
  if (workingShelfHeaderIndex !== null && workingCount > 0) {
    result.push({
      type: "list-working-shelf",
      key: "list-working-shelf",
      count: workingCount,
      expanded: input.workingShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(workingShelfHeaderIndex, workingEnd, ["working"]));
  }
  if (snoozedShelfHeaderIndex !== null && snoozedCount > 0) {
    result.push({
      type: "list-snoozed-shelf",
      key: "list-snoozed-shelf",
      count: snoozedCount,
      expanded: input.snoozedShelfExpanded === true,
      disabled: shelfDisabled,
    });
    result.push(...section(snoozedShelfHeaderIndex, snoozedEnd, ["snoozed"]));
  }
  if (settledShelfHeaderIndex !== null && settledCount > 0) {
    result.push({
      type: "list-settled-shelf",
      key: "list-settled-shelf",
      count: settledCount,
      expanded: input.settledShelfExpanded !== false,
      disabled: shelfDisabled,
    });
    result.push(...section(settledShelfHeaderIndex, threadItems.length, ["settled"]));
  }
  return result.map((entry, index) => {
    if (entry.type !== "list-thread" && entry.type !== "list-pending") return entry;
    const next = result[index + 1];
    const showTrailingDivider =
      next?.type === "list-thread" || (next?.type === "list-pending" && !next.showPendingDivider);
    return showTrailingDivider === entry.showTrailingDivider
      ? entry
      : { ...entry, showTrailingDivider };
  });
}
