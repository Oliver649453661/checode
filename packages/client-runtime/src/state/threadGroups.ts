import { resolveSidebarRowLayout, type SidebarRowLayout } from "../threadRowLayout.ts";
import type { EnvironmentId, ProjectId, ScopedProjectRef, ThreadGroup } from "@cheche/contracts";
import {
  legacyThreadPullRequestKey,
  resolveThreadCurrentPullRequestLink,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";

import type { ThreadListSection } from "./threadList.ts";

export * from "./threadGroupIcons.ts";

type Grouped = { readonly group?: ThreadGroup | null | undefined };

export function threadGroups<T extends Grouped>(threads: readonly T[]) {
  const groups = new Map<string, T[]>();
  for (const thread of threads) {
    if (!thread.group) continue;
    const members = groups.get(thread.group.id);
    if (members) members.push(thread);
    else groups.set(thread.group.id, [thread]);
  }
  return groups;
}

// Each block takes its highest member's position in the normal shelf order.
export function adjacentGroupMembers<T extends Grouped>(threads: readonly T[]): readonly T[] {
  const groups = threadGroups(threads);
  if (groups.size === 0) return threads;
  const result: T[] = [];
  for (const thread of threads) {
    if (!thread.group) result.push(thread);
    else {
      const members = groups.get(thread.group.id);
      if (members) result.push(...members);
      groups.delete(thread.group.id);
    }
  }
  return result;
}

// A pinned member keeps the whole group in Pinned. Snoozed and settled members are not passed in:
// those decisions stay per thread.
export function placePinnedGroups<T extends Grouped>(pinned: T[], active: T[]) {
  const pinnedGroups = new Set<string>();
  for (const thread of pinned) if (thread.group) pinnedGroups.add(thread.group.id);
  if (pinnedGroups.size === 0) return;
  const stay: T[] = [];
  for (const thread of active.splice(0)) {
    (thread.group && pinnedGroups.has(thread.group.id) ? pinned : stay).push(thread);
  }
  active.push(...stay);
}

type Pinnable = Grouped & {
  readonly archivedAt: string | null;
  readonly pinnedAt?: string | null | undefined;
};

const NO_PIN_TARGETS: readonly never[] = [];

/** Pinning promotes snoozed and settled threads, so those group headings do not offer it. */
export function threadGroupPinnable(section: ThreadListSection) {
  return section !== "snoozed" && section !== "settled";
}

/** Every unarchived pinned thread, by group. */
export function pinnedThreadsByGroup<T extends Pinnable>(threads: readonly T[]) {
  return threadGroups(
    threads.filter((thread) => thread.archivedAt === null && thread.pinnedAt != null),
  );
}

export function threadGroupPinTargets<T extends Pinnable>(
  heading: { readonly section: ThreadListSection; readonly groupId: string },
  members: readonly T[],
  pinnedByGroup: ReadonlyMap<string, readonly T[]>,
): readonly T[] {
  return heading.section === "pinned"
    ? (pinnedByGroup.get(heading.groupId) ?? NO_PIN_TARGETS)
    : members;
}

type GroupMember = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "projectId"
  | "modelSelection"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
>;

function pullRequestIdentity(thread: GroupMember) {
  // Every shown link counts: a row with a second pull request shows a badge its sibling does not.
  if (thread.pullRequests && resolveThreadCurrentPullRequestLink(thread.pullRequests)) {
    return visibleThreadPullRequests(thread.pullRequests)
      .map(threadPullRequestKeyOf)
      .sort()
      .join("\n");
  }
  const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
  return legacy ? threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)) : null;
}

/** The traits that differ between the members of a group. Rows show only these. */
export interface GroupDifferences {
  readonly environment: boolean;
  readonly model: boolean;
  readonly pullRequest: boolean;
  readonly project: boolean;
  /** Two or more traits differ, so they take a line under the title. */
  readonly multiline: boolean;
  readonly layout: SidebarRowLayout;
}

// One shared object for each combination, so a row re-renders only when its traits change.
const DIFFERENCES_WITH_SUBAGENTS = new WeakMap<GroupDifferences, SidebarRowLayout>();

// One shared object for each combination, so a row re-renders only when its traits change.
const DIFFERENCES: readonly GroupDifferences[] = Array.from({ length: 16 }, (_, mask) => {
  const [environment, model, pullRequest, project] = [1, 2, 4, 8].map((bit) => (mask & bit) !== 0);
  const multiline = Number(environment) + Number(model) + Number(pullRequest) > 1;
  const top = [
    ...(project ? ["projectIcon"] : []),
    "title",
    ...(pullRequest ? ["pullRequest"] : []),
  ];
  const layoutFor = (subagents: boolean) => {
    const detail = [
      ...(environment ? ["environment:wide"] : []),
      ...(subagents ? ["subagents"] : []),
      ...(model ? ["agents"] : []),
    ];
    // An item takes its first place, so a trait placed above is not hidden.
    return resolveSidebarRowLayout({
      top: multiline ? top : [...top, ...detail],
      bottom: multiline ? detail : [],
      keep: multiline ? ["bottom"] : [],
      hidden: [
        "projectIcon",
        "projectName",
        "environment",
        "branch",
        "terminals",
        "subagents",
        "pullRequest",
        "issues",
        "agents",
        "time",
      ],
    });
  };
  const differences: GroupDifferences = {
    environment: environment!,
    model: model!,
    pullRequest: pullRequest!,
    project: project!,
    multiline,
    layout: layoutFor(false),
  };
  DIFFERENCES_WITH_SUBAGENTS.set(differences, layoutFor(true));
  return differences;
});

export function threadGroupRowLayout(
  differences: GroupDifferences,
  rowLayout: SidebarRowLayout,
): SidebarRowLayout {
  return rowLayout.hidden.some((token) => token.id === "subagents")
    ? differences.layout
    : (DIFFERENCES_WITH_SUBAGENTS.get(differences) ?? differences.layout);
}

export function groupDifferences<T extends GroupMember>(
  members: readonly T[],
  projectKey?: (thread: T) => string,
): GroupDifferences {
  const first = members[0];
  if (first === undefined || members.length < 2) return DIFFERENCES[0]!;
  let mask = 0;
  const firstEnv = first.environmentId;
  const firstModel = first.modelSelection.model;
  const firstInstance = first.modelSelection.instanceId;
  const firstPullRequest = pullRequestIdentity(first);
  const firstProjectId = first.projectId;
  const firstProject = projectKey !== undefined ? projectKey(first) : "";
  for (let index = 1; index < members.length; index += 1) {
    const thread = members[index]!;
    if ((mask & 1) === 0 && thread.environmentId !== firstEnv) mask |= 1;
    if (
      (mask & 2) === 0 &&
      (thread.modelSelection.model !== firstModel ||
        thread.modelSelection.instanceId !== firstInstance)
    ) {
      mask |= 2;
    }
    if ((mask & 4) === 0 && pullRequestIdentity(thread) !== firstPullRequest) mask |= 4;
    if ((mask & 8) === 0) {
      const projectDiffers =
        projectKey !== undefined
          ? projectKey(thread) !== firstProject
          : thread.projectId !== firstProjectId || thread.environmentId !== firstEnv;
      if (projectDiffers) mask |= 8;
    }
    if (mask === 15) break;
  }
  return DIFFERENCES[mask]!;
}

export interface ThreadGroupRow {
  /** The group name and member count, on the first row of the group only. */
  readonly heading: string | null;
  readonly differences: GroupDifferences;
}

export function groupRowsEqual(a: ThreadGroupRow | undefined, b: ThreadGroupRow | undefined) {
  return a === b || (a?.heading === b?.heading && a?.differences === b?.differences);
}

// Native virtual lists render a heading with the first row so that shelf offsets
// and swipe targets still refer to individual threads. `loaded` is every loaded thread of the
// shelf when `threads` is one page of it: a group with members below the page counts as "3+".
export function threadGroupRows(
  threads: readonly EnvironmentThreadShell[],
  loaded: readonly EnvironmentThreadShell[] = threads,
  projectKey?: (thread: EnvironmentThreadShell) => string,
) {
  const rows = new Map<EnvironmentThreadShell, ThreadGroupRow>();
  const loadedGroups = loaded === threads ? null : threadGroups(loaded);
  for (const [id, members] of threadGroups(threads)) {
    const differences = groupDifferences(members, projectKey);
    const more = (loadedGroups?.get(id)?.length ?? 0) > members.length ? "+" : "";
    for (let index = 0; index < members.length; index += 1) {
      const thread = members[index]!;
      rows.set(thread, {
        heading: index === 0 ? `${thread.group!.name}  ·  ${members.length}${more}` : null,
        differences,
      });
    }
  }
  return rows;
}

export function threadGroupPullRequestCount(members: readonly GroupMember[]) {
  // A fork keeps its source's pull requests, so count each one once.
  const keys = new Set<string>();
  for (const thread of members) {
    const visible = visibleThreadPullRequests(thread.pullRequests);
    for (const link of visible) keys.add(threadPullRequestKeyOf(link));
    const legacy = thread.linkedPullRequest ?? thread.branchPullRequest;
    if (visible.length === 0 && legacy) {
      keys.add(threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy)));
    }
  }
  return keys.size;
}

// Snoozed and Settled hold threads set aside, so their groups start collapsed.
const threadGroupStartsCollapsed = (section: ThreadListSection) =>
  section === "snoozed" || section === "settled";

// A saved key is a group toggled away from how its section starts. Pinned and Active cannot
// list the same group together, so sharing the bare group id preserves the state across
// pin/unpin. Parked shelves keep section-scoped keys so toggling there never collapses or
// expands the same group above.
function threadGroupCollapseKey(section: ThreadListSection, groupId: string) {
  return threadGroupStartsCollapsed(section) ? `${section}:${groupId}` : groupId;
}

export function threadGroupCollapsed(
  section: ThreadListSection,
  groupId: string,
  toggled: ReadonlySet<string> | undefined,
) {
  return (
    (toggled?.has(threadGroupCollapseKey(section, groupId)) ?? false) !==
    threadGroupStartsCollapsed(section)
  );
}

const MAX_TOGGLED_THREAD_GROUPS = 200;

/** Flips a group's saved toggle. Ids the list does not show stay saved; the cap bounds storage. */
export function toggleThreadGroupCollapse(
  toggled: readonly string[],
  section: ThreadListSection,
  groupId: string,
): string[] {
  const key = threadGroupCollapseKey(section, groupId);
  return toggled.includes(key)
    ? toggled.filter((id) => id !== key)
    : [...toggled, key].slice(-MAX_TOGGLED_THREAD_GROUPS);
}

export interface ThreadGroupDestination {
  readonly projectRef: ScopedProjectRef;
  readonly projectLabel: string;
  /** The machine's name, when the destinations are on more than one machine. */
  readonly environmentLabel: string | null;
}

function threadGroupDestinations(input: {
  readonly members: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
  readonly projectLabel: (projectRef: ScopedProjectRef) => string | null;
  readonly environmentLabel: (environmentId: EnvironmentId) => string | null;
}): ThreadGroupDestination[] {
  const seen = new Set<string>();
  const destinations: Array<Omit<ThreadGroupDestination, "environmentLabel">> = [];
  for (const { environmentId, projectId } of input.members) {
    const key = `${environmentId}:${projectId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const projectRef = { environmentId, projectId };
    const projectLabel = input.projectLabel(projectRef);
    if (projectLabel !== null) destinations.push({ projectRef, projectLabel });
  }
  const machines = new Set(destinations.map(({ projectRef }) => projectRef.environmentId));
  return destinations.map((destination) => ({
    ...destination,
    environmentLabel:
      machines.size > 1 ? input.environmentLabel(destination.projectRef.environmentId) : null,
  }));
}

/** The group a new thread joins under the group's current name, or `group` as stored. */
export function currentThreadGroup(group: ThreadGroup, threads: readonly Grouped[]): ThreadGroup {
  for (const thread of threads) {
    if (thread.group?.id === group.id) return thread.group;
  }
  return group;
}

const NO_DESTINATIONS: readonly ThreadGroupDestination[] = [];

/**
 * Group destinations by group id, keeping identical arrays across updates to avoid redundant renders.
 */
export function createThreadGroupDestinationsCache() {
  let previous = new Map<string, { key: string; destinations: ThreadGroupDestination[] }>();
  return (input: {
    readonly threads: ReadonlyArray<{
      readonly group?: ThreadGroup | null | undefined;
      readonly archivedAt: string | null;
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }>;
    readonly projectLabel: (projectRef: ScopedProjectRef) => string | null;
    readonly environmentLabel: (environmentId: EnvironmentId) => string | null;
  }) => {
    const next = new Map<string, { key: string; destinations: ThreadGroupDestination[] }>();
    const live = input.threads.filter((thread) => thread.archivedAt === null);
    for (const [groupId, members] of threadGroups(live)) {
      const destinations = threadGroupDestinations({ ...input, members });
      const key = destinations
        .map(({ projectRef, projectLabel, environmentLabel }) =>
          [projectRef.environmentId, projectRef.projectId, projectLabel, environmentLabel].join(
            "\u0000",
          ),
        )
        .join("\n");
      const prior = previous.get(groupId);
      next.set(groupId, prior?.key === key ? prior : { key, destinations });
    }
    previous = next;
    return (groupId: string) => next.get(groupId)?.destinations ?? NO_DESTINATIONS;
  };
}
