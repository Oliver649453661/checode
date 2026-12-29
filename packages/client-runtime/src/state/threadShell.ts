import { mFallback, msg, select, part } from "gt-i18n";
import type { M } from "gt-i18n";
import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  ProjectId,
  ScopedProjectRef,
  ScopedThreadRef,
  ThreadId,
} from "@cheche/contracts";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { sameData } from "./sameData.ts";
import { getThreadShellSingleReplacement, linkThreadShellReplacement } from "./shellReducer.ts";

import type { EnvironmentThreadShell, PendingSubagentRequest } from "./models.ts";
import {
  delegatedChildIsWorking,
  presentThreadShell,
  shellRuntime,
  threadRuntimeIsActive,
} from "./models.ts";
import { hiddenThreadKeys, NO_HIDDEN_THREADS } from "./threadTagFilter.ts";
import { type EnvironmentCatalogState, enabledEnvironmentIds } from "./connections.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import {
  arrayElementsEqual,
  parseProjectRefCollectionKey,
  parseThreadKey,
  projectRefCollectionKey,
  threadKey,
  threadRefsEqual,
} from "./entities.ts";

const EMPTY_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = Object.freeze([]);
const EMPTY_THREAD_INDEX: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = new Map();
const EMPTY_SUBAGENT_REQUESTS: ReadonlyMap<ThreadId, never> = new Map<ThreadId, never>();
const EMPTY_SIDE_CHATS_BY_PARENT: ReadonlyMap<
  ThreadId,
  ReadonlyArray<OrchestrationV2ThreadShell>
> = new Map();
const EMPTY_SUBAGENT_CHILDREN_BY_PARENT: ReadonlyMap<
  ThreadId,
  ReadonlyArray<OrchestrationV2ThreadShell>
> = new Map();
const EMPTY_THREAD_SHELLS: ReadonlyArray<EnvironmentThreadShell> = Object.freeze([]);
const EMPTY_THREAD_REFS_BY_PROJECT: ReadonlyMap<
  ProjectId,
  ReadonlyArray<ScopedThreadRef>
> = new Map();
const EMPTY_CHILD_THREADS_BY_PARENT_KEY: ReadonlyMap<
  string,
  Array<{ readonly environmentId: EnvironmentId; readonly thread: OrchestrationV2ThreadShell }>
> = new Map();
const OVERLAY_THREAD_INDEX_MAX_OVERRIDES = 32;

// Immutable O(1) single-row overlay over a base thread index for streaming ticks.
class OverlayThreadIndex implements ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> {
  readonly base: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;
  readonly overrides: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>;

  constructor(
    base: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
    overrides: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
  ) {
    this.base = base;
    this.overrides = overrides;
  }

  get size(): number {
    return this.base.size;
  }

  has(key: ThreadId): boolean {
    return this.base.has(key);
  }

  get(key: ThreadId): OrchestrationV2ThreadShell | undefined {
    return this.overrides.get(key) ?? this.base.get(key);
  }

  forEach(
    callbackfn: (
      value: OrchestrationV2ThreadShell,
      key: ThreadId,
      map: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell>,
    ) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.base) {
      callbackfn.call(thisArg, this.overrides.get(key) ?? value, key, this);
    }
  }

  keys(): MapIterator<ThreadId> {
    return this.base.keys();
  }

  *values(): MapIterator<OrchestrationV2ThreadShell> {
    for (const [key, value] of this.base) {
      yield this.overrides.get(key) ?? value;
    }
  }

  *entries(): MapIterator<[ThreadId, OrchestrationV2ThreadShell]> {
    for (const [key, value] of this.base) {
      yield [key, this.overrides.get(key) ?? value];
    }
  }

  [Symbol.iterator](): MapIterator<[ThreadId, OrchestrationV2ThreadShell]> {
    return this.entries();
  }
}

function childParentKey(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): string | null {
  const parent = thread.lineage.parentThreadId;
  if (
    parent !== null &&
    (thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true)
  ) {
    return threadKey({ environmentId, threadId: parent });
  }
  return thread.delegatedFrom === undefined ? null : threadKey(thread.delegatedFrom);
}

// An async question outlives the subagent's run, but once that run ends the
// parent is no longer waiting on the answer, so it stops counting as input.
// The activity run stays set when a follow-up is queued behind a blocked run;
// older servers omit it, so fall back to the latest run's status.
const isChildRunLive = (thread: Pick<OrchestrationV2ThreadShell, "activityRunStatus" | "status">) =>
  thread.activityRunStatus !== undefined
    ? thread.activityRunStatus !== null
    : thread.status === "preparing" ||
      thread.status === "starting" ||
      thread.status === "running" ||
      thread.status === "waiting";

/**
 * Whether a thread shows under its parent rather than in thread lists: a
 * subagent, a side chat, or a task a linked environment delegated here whose parent the
 * client lists (`delegatedUnderParent`, by thread key). A task whose parent
 * the client cannot list stays in the lists, so its work is never out of reach.
 */
export function isShownUnderParent(
  ref: ScopedThreadRef,
  lineage: OrchestrationV2ThreadShell["lineage"],
  delegatedUnderParent: ReadonlySet<string>,
): boolean {
  return (
    !isListedThreadLineage(lineage) ||
    (delegatedUnderParent.size > 0 && delegatedUnderParent.has(threadKey(ref)))
  );
}

/**
 * Keys of the copies that moved threads left behind, where this client also lists the thread
 * they continue as. The two are one conversation, so lists show only where it continues. A copy
 * whose continuation the client cannot list stays, and opening it follows the move.
 */
export function movedThreadCopyKeys(
  threads: Iterable<
    Pick<EnvironmentThreadShell, "environmentId" | "id"> & {
      readonly handoff?: EnvironmentThreadShell["handoff"];
    }
  >,
): ReadonlySet<string> {
  const departed: Array<{ readonly key: string; readonly continuesAs: string }> = [];
  const listed = new Set<string>();
  for (const thread of threads) {
    const key = threadKey({ environmentId: thread.environmentId, threadId: thread.id });
    listed.add(key);
    if (thread.handoff?.state === "departed") {
      departed.push({
        key,
        continuesAs: threadKey({
          environmentId: thread.handoff.environmentId,
          threadId: thread.handoff.threadId,
        }),
      });
    }
  }
  return new Set(departed.flatMap((copy) => (listed.has(copy.continuesAs) ? [copy.key] : [])));
}

// Subagents, side chats and tasks delegated from a listed parent have no list row,
// so an open one is represented by its nearest listed ancestor. A broken chain
// (missing or archived parent, cycle) resolves to the thread itself, which then matches no row.
export function resolveListedAncestorThreadRef(
  ref: ScopedThreadRef,
  threads: readonly Pick<
    EnvironmentThreadShell,
    "id" | "environmentId" | "lineage" | "delegatedFrom" | "archivedAt"
  >[],
): ScopedThreadRef {
  const findThread = (target: ScopedThreadRef) =>
    threads.find(
      (thread) => thread.id === target.threadId && thread.environmentId === target.environmentId,
    );
  const visited = new Set<string>();
  let current = ref;
  let thread = findThread(current);
  while (thread !== undefined) {
    let parent: ScopedThreadRef;
    if (!isListedThreadLineage(thread.lineage)) {
      if (thread.lineage.parentThreadId === null) return ref;
      parent = { environmentId: thread.environmentId, threadId: thread.lineage.parentThreadId };
    } else if (thread.delegatedFrom != null) {
      parent = {
        environmentId: thread.delegatedFrom.environmentId,
        threadId: thread.delegatedFrom.threadId,
      };
      // Mirrors delegatedUnderParent: a task whose parent is not listed keeps its own row.
      if (findThread(parent)?.archivedAt !== null) return current;
    } else {
      return current;
    }
    if (visited.has(threadKey(current))) return ref;
    visited.add(threadKey(current));
    current = parent;
    thread = findThread(current);
  }
  return ref;
}

/** Provider-native
    subagents ask on their parent, so they are skipped. */
export function subagentRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (
    kind === undefined ||
    kind === "auth_refresh" ||
    (thread.lineage.relationshipToParent !== "subagent" && thread.delegatedFrom === undefined) ||
    isProviderNativeSubagentThread(thread) ||
    !isChildRunLive(thread)
  ) {
    return null;
  }
  return kind === "user_input" ? "user_input" : "approval";
}

/** A user-only card keeps its mark through roll-ups; clients see it as user_input. */
type RolledUpRequest = PendingSubagentRequest | "user_only_input";

const rolledUpRequest = (
  thread: OrchestrationV2ThreadShell,
  request: PendingSubagentRequest | null,
): RolledUpRequest | null =>
  request === "user_input" && thread.pendingRuntimeRequest?.userOnly === true
    ? "user_only_input"
    : request;

/** A side chat asks its user directly, so questions roll up to the parent as well as approvals. */
function sideChatRequest(thread: OrchestrationV2ThreadShell): PendingSubagentRequest | null {
  const kind = thread.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh" || thread.lineage.sideChat !== true) {
    return null;
  }
  return kind === "user_input" ? "user_input" : "approval";
}

const asksParent = (thread: OrchestrationV2ThreadShell) =>
  subagentRequest(thread) !== null || sideChatRequest(thread) !== null;

function sameLineage(
  left: OrchestrationV2ThreadShell["lineage"],
  right: OrchestrationV2ThreadShell["lineage"],
): boolean {
  return (
    left === right ||
    (left.parentThreadId === right.parentThreadId &&
      left.relationshipToParent === right.relationshipToParent &&
      left.sideChat === right.sideChat &&
      left.workflowStep === right.workflowStep)
  );
}

function sameDelegatedFrom(
  left: OrchestrationV2ThreadShell["delegatedFrom"],
  right: OrchestrationV2ThreadShell["delegatedFrom"],
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.environmentId === right.environmentId &&
      left.threadId === right.threadId)
  );
}

function sameLocalSubagentRequestContribution(
  prev: OrchestrationV2ThreadShell,
  next: OrchestrationV2ThreadShell,
): boolean {
  if (prev.id !== next.id || !sameLineage(prev.lineage, next.lineage)) return false;
  if (next.lineage.sideChat === true) {
    return sideChatRequest(prev) === sideChatRequest(next);
  }
  if (next.lineage.relationshipToParent === "subagent") {
    return (
      rolledUpRequest(prev, subagentRequest(prev)) === rolledUpRequest(next, subagentRequest(next))
    );
  }
  return true;
}

function remoteWorkParentKey(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): string | null {
  const parent = thread.delegatedFrom;
  if (
    parent &&
    parent.environmentId !== environmentId &&
    thread.archivedAt === null &&
    delegatedChildIsWorking(thread)
  ) {
    return threadKey(parent);
  }
  return null;
}

function isCrossEnvDelegated(
  environmentId: EnvironmentId,
  thread: OrchestrationV2ThreadShell,
): boolean {
  const from = thread.delegatedFrom;
  return from !== undefined && from.environmentId !== environmentId;
}

function isNonSideChatSubagent(thread: OrchestrationV2ThreadShell): boolean {
  const parentId = thread.lineage.parentThreadId;
  return (
    thread.lineage.relationshipToParent === "subagent" &&
    thread.lineage.sideChat !== true &&
    parentId !== null &&
    parentId !== thread.id
  );
}

/**
 * The threads to flag for a subagent's live approval, up its
 * subagent chain and through a side chat to its parent. `delegated` are tasks this
 * environment's threads delegated to linked environments, with what each one, or its
 * own subagents, asks.
 */
export function pendingSubagentRequestsByThread(
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  delegated: ReadonlyArray<{
    readonly parentThreadId: ThreadId;
    readonly request: RolledUpRequest;
  }> = [],
): ReadonlyMap<ThreadId, RolledUpRequest> {
  const requests = new Map<ThreadId, RolledUpRequest>();
  let byId: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> | undefined;
  const flag = (firstParentId: ThreadId | null, request: RolledUpRequest, seen: Set<ThreadId>) => {
    // The coordinator answers child questions; approvals and user-only cards need the user.
    if (request === "user_input") return;
    byId ??= new Map(threads.map((thread) => [thread.id, thread] as const));
    let parentId = firstParentId;
    while (parentId !== null && !seen.has(parentId)) {
      seen.add(parentId);
      if (requests.get(parentId) !== "approval") requests.set(parentId, request);
      const parent = byId.get(parentId);
      parentId =
        parent?.lineage.relationshipToParent === "subagent" || parent?.lineage.sideChat === true
          ? parent.lineage.parentThreadId
          : null;
    }
  };
  for (const child of threads) {
    const parentId = child.lineage.parentThreadId;
    if (child.lineage.sideChat === true) {
      const request = sideChatRequest(child);
      if (parentId !== null && request !== null && requests.get(parentId) !== "approval") {
        requests.set(parentId, request);
      }
      continue;
    }
    if (child.lineage.relationshipToParent !== "subagent") continue;
    const request = rolledUpRequest(child, subagentRequest(child));
    if (request !== null) flag(parentId, request, new Set([child.id]));
  }
  for (const task of delegated) flag(task.parentThreadId, task.request, new Set());
  return requests.size === 0 ? EMPTY_SUBAGENT_REQUESTS : requests;
}

const sameRequests = (
  left: ReadonlyMap<ThreadId, RolledUpRequest>,
  right: ReadonlyMap<ThreadId, RolledUpRequest>,
) =>
  left.size === right.size &&
  [...right].every(([threadId, request]) => left.get(threadId) === request);

export function childThreadInputsTitle(
  children: ReadonlyArray<Pick<EnvironmentThreadShell, "hasPendingApprovals" | "lineage">>,
  resolve: M = mFallback,
): string {
  const approvals = children.filter((child) => child.hasPendingApprovals).length;
  const need = approvals === 0 ? "input" : approvals === children.length ? "approval" : "you";
  const sideChats = children.filter((child) => child.lineage.sideChat === true).length;
  const kind = sideChats === children.length ? "sideChat" : sideChats === 0 ? "subagent" : "thread";
  const count = children.length;
  if (count === 1) {
    return resolve(
      msg`${select(
        { kind },
        {
          sideChat: part`${select(
            { need },
            {
              input: "Side chat needs input",
              approval: "Side chat needs approval",
              other: "Side chat needs you",
            },
          )}`,
          other: part`${select(
            { need },
            {
              input: "Subagent needs input",
              approval: "Subagent needs approval",
              other: "Subagent needs you",
            },
          )}`,
        },
      )}`,
    );
  }
  return resolve(
    msg`${select(
      { kind },
      {
        sideChat: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} side chats need input`,
            approval: part`${{ count: String(count) }} side chats need approval`,
            other: part`${{ count: String(count) }} side chats need you`,
          },
        )}`,
        subagent: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} subagents need input`,
            approval: part`${{ count: String(count) }} subagents need approval`,
            other: part`${{ count: String(count) }} subagents need you`,
          },
        )}`,
        other: part`${select(
          { need },
          {
            input: part`${{ count: String(count) }} threads need input`,
            approval: part`${{ count: String(count) }} threads need approval`,
            other: part`${{ count: String(count) }} threads need you`,
          },
        )}`,
      },
    )}`,
  );
}

// Quiet shells hold through recorded opens (which only rank search, read from live
// shells) and, while a run streams, through timestamps, item counts and latest message.
// Only the zero crossing of the counts says whether a running thread has started. Once
// the run stops every other field counts again, so snooze wakes and failure times update.
function sameQuietThreadShell(
  previous: EnvironmentThreadShell,
  next: EnvironmentThreadShell,
): boolean {
  if (previous === next) return true;
  return (
    previous.environmentId === next.environmentId &&
    previous.connectionPhase === next.connectionPhase &&
    previous.pendingSubagentRequest === next.pendingSubagentRequest &&
    previous.remoteWorking === next.remoteWorking &&
    sameQuietThread(previous.source, next.source, threadRuntimeIsActive(next.runtime))
  );
}

function isQuietIgnoredField(key: string, ignoreStreaming: boolean): boolean {
  return (
    key === "opens" ||
    (ignoreStreaming &&
      (key === "updatedAt" ||
        key === "itemCount" ||
        key === "visibleItemCount" ||
        key === "latestVisibleMessage"))
  );
}

function sameQuietFields(
  before: OrchestrationV2ThreadShell,
  after: OrchestrationV2ThreadShell,
  ignoreStreaming: boolean,
): boolean {
  const left = before as unknown as Record<string, unknown>;
  const right = after as unknown as Record<string, unknown>;
  for (const key in left) {
    if (isQuietIgnoredField(key, ignoreStreaming)) continue;
    const leftVal = left[key];
    const rightVal = right[key];
    if (leftVal !== rightVal && !sameData(leftVal, rightVal)) return false;
  }
  for (const key in right) {
    if (isQuietIgnoredField(key, ignoreStreaming)) continue;
    if (right[key] !== undefined && !Object.hasOwn(left, key)) return false;
  }
  return true;
}

/** The server's side of `sameQuietThreadShell`. `running`: the run of `after` is active. */
export function sameQuietThread(
  before: OrchestrationV2ThreadShell,
  after: OrchestrationV2ThreadShell,
  running: boolean,
): boolean {
  if (before === after) return true;
  if (!running) {
    return sameQuietFields(before, after, false);
  }
  return (
    before.itemCount > 0 === after.itemCount > 0 &&
    before.visibleItemCount > 0 === after.visibleItemCount > 0 &&
    sameQuietFields(before, after, true)
  );
}

export function createEnvironmentThreadShellAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly connectionPhaseAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
  readonly snapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>;
  /** Tags whose threads display lists leave out; null while the filter is off. */
  readonly hiddenThreadTagsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<string> | null>;
  /** The environment's Thread groups setting. While off, its threads read as having no group. */
  readonly threadGroupsEnabledAtom: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
}) {
  // Point reads and aggregate lists share presentations. A source normally has
  // one scope, so compare its fields directly instead of building a string key per tick.
  const scopedThreads = new WeakMap<
    OrchestrationV2ThreadShell,
    Array<{ readonly remote: boolean; readonly value: EnvironmentThreadShell }>
  >();
  const scopedThread = (
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>,
    connectionPhase: EnvironmentConnectionPhase | undefined,
    remoteWork?: ReadonlySet<string>,
  ): EnvironmentThreadShell => {
    const request = subagentRequests.get(thread.id) ?? null;
    const remote =
      remoteWork !== undefined &&
      remoteWork.size > 0 &&
      remoteWork.has(threadKey({ environmentId, threadId: thread.id }));
    let cached = scopedThreads.get(thread);
    if (cached) {
      for (const entry of cached) {
        const { value } = entry;
        if (
          entry.remote === remote &&
          value.environmentId === environmentId &&
          value.pendingSubagentRequest === request &&
          value.connectionPhase === connectionPhase
        )
          return value;
      }
    } else {
      cached = [];
      scopedThreads.set(thread, cached);
    }
    const shell = presentThreadShell(environmentId, thread, request);
    // Its own run, background wait or failure outranks work it delegated elsewhere.
    const ownState =
      threadRuntimeIsActive(shell.runtime) ||
      shell.runtime?.status === "idle" ||
      shell.runtime?.status === "failed";
    const value = { ...shell, connectionPhase, remoteWorking: remote && !ownState };
    cached.push({ remote, value });
    return value;
  };

  // One copy for each thread, so rows keep their identity between snapshots.
  const ungrouped = new WeakMap<OrchestrationV2ThreadShell, OrchestrationV2ThreadShell>();
  const stripGroup = (thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell => {
    if (!thread.group) return thread;
    let copy = ungrouped.get(thread);
    if (!copy) ungrouped.set(thread, (copy = { ...thread, group: null }));
    return copy;
  };
  const environmentThreadsAtom = Atom.family((environmentId: EnvironmentId) => {
    let lastRaw: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let lastEnabled: boolean | undefined;
    let lastResult: ReadonlyArray<OrchestrationV2ThreadShell> = EMPTY_THREADS;
    let lastGroupedCount = 0;
    return Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      const threads = get(input.snapshotAtom(environmentId))?.threads ?? EMPTY_THREADS;
      const groupsEnabled = get(input.threadGroupsEnabledAtom(environmentId));
      if (groupsEnabled) {
        lastRaw = threads;
        lastEnabled = true;
        lastResult = threads;
        lastGroupedCount = 0;
        return threads;
      }
      if (lastEnabled === false && lastRaw !== undefined) {
        if (lastRaw === threads) return lastResult;
        const diff = getThreadShellSingleReplacement(lastRaw, threads);
        if (diff !== undefined) {
          const prevGrouped = Boolean(diff.prevRow.group);
          const nextGrouped = Boolean(diff.nextRow.group);
          const nextGroupedCount = lastGroupedCount + (nextGrouped ? 1 : 0) - (prevGrouped ? 1 : 0);
          lastRaw = threads;
          lastGroupedCount = nextGroupedCount;
          if (nextGroupedCount === 0) {
            linkThreadShellReplacement(
              lastResult,
              threads,
              diff.index,
              lastResult[diff.index]!,
              diff.nextRow,
            );
            lastResult = threads;
            return threads;
          }
          const nextRow = stripGroup(diff.nextRow);
          const prevRow = lastResult[diff.index]!;
          const nextResult = lastResult.slice();
          nextResult[diff.index] = nextRow;
          linkThreadShellReplacement(lastResult, nextResult, diff.index, prevRow, nextRow);
          lastResult = nextResult;
          return nextResult;
        }
      }
      let groupedCount = 0;
      for (let i = 0; i < threads.length; i += 1) {
        if (threads[i]!.group) groupedCount += 1;
      }
      lastRaw = threads;
      lastEnabled = false;
      lastGroupedCount = groupedCount;
      if (groupedCount === 0) {
        lastResult = threads;
        return threads;
      }
      const nextResult = threads.map(stripGroup);
      lastResult = nextResult;
      return nextResult;
    }).pipe(Atom.withLabel(`environment-threads:${environmentId}`));
  });

  // Parents with a task at work on another connected environment.
  let previousRemoteWork: ReadonlySet<string> = new Set();
  let remoteWorkInitialized = false;
  const remoteWorkTracked: Array<{
    environmentId: EnvironmentId;
    threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  }> = [];
  const remoteWorkAtom = Atom.make((get) => {
    let fastPath = remoteWorkInitialized;
    let count = 0;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      if (get(input.connectionPhaseAtom(environmentId)) !== "connected") continue;
      const threads = get(environmentThreadsAtom(environmentId));
      const entry = remoteWorkTracked[count];
      if (entry === undefined) {
        fastPath = false;
        remoteWorkTracked.push({ environmentId, threads });
      } else {
        if (fastPath) {
          if (entry.environmentId !== environmentId) {
            fastPath = false;
          } else if (entry.threads !== threads) {
            const diff = getThreadShellSingleReplacement(entry.threads, threads);
            if (
              diff === undefined ||
              remoteWorkParentKey(environmentId, diff.prevRow) !==
                remoteWorkParentKey(environmentId, diff.nextRow)
            ) {
              fastPath = false;
            }
          }
        }
        entry.environmentId = environmentId;
        entry.threads = threads;
      }
      count += 1;
    }
    if (count !== remoteWorkTracked.length) {
      fastPath = false;
      remoteWorkTracked.length = count;
    }
    if (fastPath) return previousRemoteWork;
    const next = new Set<string>();
    for (let i = 0; i < count; i += 1) {
      const { environmentId, threads } = remoteWorkTracked[i]!;
      for (const thread of threads) {
        const key = remoteWorkParentKey(environmentId, thread);
        if (key !== null) next.add(key);
      }
    }
    remoteWorkInitialized = true;
    if (
      next.size === previousRemoteWork.size &&
      [...next].every((key) => previousRemoteWork.has(key))
    ) {
      return previousRemoteWork;
    }
    previousRemoteWork = next;
    return next;
  }).pipe(Atom.withLabel("environment-remote-work"));

  const environmentThreadIndexAtom = Atom.family((environmentId: EnvironmentId) => {
    let lastThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    let baseMap: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = EMPTY_THREAD_INDEX;
    let overrides: Map<ThreadId, OrchestrationV2ThreadShell> | null = null;
    let lastIndex: ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> = EMPTY_THREAD_INDEX;
    return Atom.make((get): ReadonlyMap<ThreadId, OrchestrationV2ThreadShell> => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (threads === lastThreads) return lastIndex;
      if (threads.length === 0) {
        lastThreads = threads;
        baseMap = EMPTY_THREAD_INDEX;
        overrides = null;
        lastIndex = EMPTY_THREAD_INDEX;
        return EMPTY_THREAD_INDEX;
      }
      const diff =
        lastThreads === undefined
          ? undefined
          : getThreadShellSingleReplacement(lastThreads, threads);
      if (
        diff !== undefined &&
        diff.prevRow.id === diff.nextRow.id &&
        baseMap.has(diff.nextRow.id)
      ) {
        lastThreads = threads;
        if (overrides === null) {
          overrides = new Map([[diff.nextRow.id, diff.nextRow]]);
          lastIndex = new OverlayThreadIndex(baseMap, overrides);
          return lastIndex;
        }
        if (overrides.has(diff.nextRow.id) || overrides.size < OVERLAY_THREAD_INDEX_MAX_OVERRIDES) {
          overrides = new Map(overrides);
          overrides.set(diff.nextRow.id, diff.nextRow);
          lastIndex = new OverlayThreadIndex(baseMap, overrides);
          return lastIndex;
        }
        const compacted = new Map(baseMap);
        for (const [id, row] of overrides) compacted.set(id, row);
        compacted.set(diff.nextRow.id, diff.nextRow);
        baseMap = compacted;
        overrides = null;
        lastIndex = compacted;
        return lastIndex;
      }
      const index = new Map<ThreadId, OrchestrationV2ThreadShell>();
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        index.set(thread.id, thread);
      }
      lastThreads = threads;
      baseMap = index;
      overrides = null;
      lastIndex = index;
      return index;
    }).pipe(Atom.withLabel(`environment-thread-index:${environmentId}`));
  });

  // Per-registry dispatcher notifies only the single replaced thread/project instead of all K mounted rows.
  interface EnvironmentThreadStore {
    threads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    byId: Map<ThreadId, OrchestrationV2ThreadShell>;
    byProject: Map<ProjectId, ReadonlyArray<OrchestrationV2ThreadShell>> | null;
    rowListeners: Map<ThreadId, Set<(thread: OrchestrationV2ThreadShell | null) => void>>;
    projectListeners: Map<
      ProjectId,
      Set<(threads: ReadonlyArray<OrchestrationV2ThreadShell>) => void>
    >;
  }
  const threadStoresByRegistry = new WeakMap<
    AtomRegistry.AtomRegistry,
    Map<EnvironmentId, EnvironmentThreadStore>
  >();
  const getThreadStore = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): EnvironmentThreadStore => {
    let envStores = threadStoresByRegistry.get(registry);
    if (envStores === undefined) {
      envStores = new Map();
      threadStoresByRegistry.set(registry, envStores);
    }
    let store = envStores.get(environmentId);
    if (store === undefined) {
      store = {
        threads: undefined,
        byId: new Map(),
        byProject: null,
        rowListeners: new Map(),
        projectListeners: new Map(),
      };
      envStores.set(environmentId, store);
    }
    return store;
  };
  const ensureByProject = (
    store: EnvironmentThreadStore,
  ): Map<ProjectId, ReadonlyArray<OrchestrationV2ThreadShell>> => {
    if (store.byProject !== null) return store.byProject;
    const grouped = new Map<ProjectId, OrchestrationV2ThreadShell[]>();
    const threads = store.threads ?? EMPTY_THREADS;
    for (let i = 0; i < threads.length; i += 1) {
      const thread = threads[i]!;
      const bucket = grouped.get(thread.projectId);
      if (bucket === undefined) grouped.set(thread.projectId, [thread]);
      else bucket.push(thread);
    }
    store.byProject = grouped;
    return grouped;
  };
  const syncThreadStore = (
    store: EnvironmentThreadStore,
    nextThreads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    if (store.threads === nextThreads) return;
    const prevThreads = store.threads;
    const diff =
      prevThreads === undefined
        ? undefined
        : getThreadShellSingleReplacement(prevThreads, nextThreads);
    if (diff !== undefined && diff.prevRow.id === diff.nextRow.id) {
      store.threads = nextThreads;
      store.byId.set(diff.nextRow.id, diff.nextRow);
      const rowListeners = store.rowListeners.get(diff.nextRow.id);
      const prevPid = diff.prevRow.projectId;
      const nextPid = diff.nextRow.projectId;
      let prevProjectListeners:
        | Set<(threads: ReadonlyArray<OrchestrationV2ThreadShell>) => void>
        | undefined;
      let nextProjectListeners:
        | Set<(threads: ReadonlyArray<OrchestrationV2ThreadShell>) => void>
        | undefined;
      if (store.byProject !== null) {
        if (prevPid === nextPid) {
          const prevList = store.byProject.get(nextPid);
          if (prevList !== undefined) {
            const idx = prevList.indexOf(diff.prevRow);
            if (idx !== -1) {
              const spliced = prevList.slice();
              spliced[idx] = diff.nextRow;
              store.byProject.set(nextPid, spliced);
            } else {
              store.byProject = null;
            }
          }
        } else {
          store.byProject = null;
        }
      }
      if (store.projectListeners.size > 0) {
        prevProjectListeners = store.projectListeners.get(prevPid);
        nextProjectListeners =
          prevPid === nextPid ? undefined : store.projectListeners.get(nextPid);
      }
      if (
        (rowListeners !== undefined && rowListeners.size > 0) ||
        (prevProjectListeners !== undefined && prevProjectListeners.size > 0) ||
        (nextProjectListeners !== undefined && nextProjectListeners.size > 0)
      ) {
        Atom.batch(() => {
          if (rowListeners !== undefined) {
            for (const notify of rowListeners) notify(diff.nextRow);
          }
          if (prevProjectListeners !== undefined && prevProjectListeners.size > 0) {
            const list = ensureByProject(store).get(prevPid) ?? EMPTY_THREADS;
            for (const notify of prevProjectListeners) notify(list);
          }
          if (nextProjectListeners !== undefined && nextProjectListeners.size > 0) {
            const list = ensureByProject(store).get(nextPid) ?? EMPTY_THREADS;
            for (const notify of nextProjectListeners) notify(list);
          }
        });
      }
      return;
    }
    const prevById = store.byId;
    const prevByProject = store.byProject;
    const nextById = new Map<ThreadId, OrchestrationV2ThreadShell>();
    for (let i = 0; i < nextThreads.length; i += 1) {
      const thread = nextThreads[i]!;
      nextById.set(thread.id, thread);
    }
    store.threads = nextThreads;
    store.byId = nextById;
    store.byProject = null;
    if (store.rowListeners.size === 0 && store.projectListeners.size === 0) return;
    Atom.batch(() => {
      for (const [threadId, listeners] of store.rowListeners) {
        const prevRow = prevById.get(threadId) ?? null;
        const nextRow = nextById.get(threadId) ?? null;
        if (prevRow !== nextRow) {
          for (const notify of listeners) notify(nextRow);
        }
      }
      if (store.projectListeners.size > 0) {
        const nextByProject = ensureByProject(store);
        for (const [projectId, listeners] of store.projectListeners) {
          const prevList = prevByProject?.get(projectId);
          const nextList = nextByProject.get(projectId) ?? EMPTY_THREADS;
          if (prevList !== undefined && arrayElementsEqual(prevList, nextList)) {
            nextByProject.set(projectId, prevList);
            continue;
          }
          for (const notify of listeners) notify(nextList);
        }
      }
    });
  };
  const environmentThreadSyncAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const registry = get.registry;
      const store = getThreadStore(registry, environmentId);
      get.subscribe(
        environmentThreadsAtom(environmentId),
        (nextThreads) => syncThreadStore(store, nextThreads),
        { immediate: true },
      );
      get.addFinalizer(() => {
        const envStores = threadStoresByRegistry.get(registry);
        if (envStores?.get(environmentId) === store) envStores.delete(environmentId);
      });
      return null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-thread-sync:${environmentId}`)),
  );
  const rawThreadAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get): OrchestrationV2ThreadShell | null => {
      get.mount(environmentThreadSyncAtom(ref.environmentId));
      const store = getThreadStore(get.registry, ref.environmentId);
      syncThreadStore(store, get.once(environmentThreadsAtom(ref.environmentId)));
      const listener = (next: OrchestrationV2ThreadShell | null) => {
        get.setSelf(next);
      };
      let listeners = store.rowListeners.get(ref.threadId);
      if (listeners === undefined) {
        listeners = new Set();
        store.rowListeners.set(ref.threadId, listeners);
      }
      listeners.add(listener);
      get.addFinalizer(() => {
        listeners.delete(listener);
        if (listeners.size === 0) store.rowListeners.delete(ref.threadId);
      });
      return store.byId.get(ref.threadId) ?? null;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-raw-thread:${key}`));
  });
  const environmentProjectThreadsAtomFamily = Atom.family((key: string) => {
    const [environmentId, projectId] = JSON.parse(key) as [EnvironmentId, ProjectId];
    return Atom.make((get): ReadonlyArray<OrchestrationV2ThreadShell> => {
      get.mount(environmentThreadSyncAtom(environmentId));
      const store = getThreadStore(get.registry, environmentId);
      syncThreadStore(store, get.once(environmentThreadsAtom(environmentId)));
      const listener = (next: ReadonlyArray<OrchestrationV2ThreadShell>) => {
        get.setSelf(next);
      };
      let listeners = store.projectListeners.get(projectId);
      if (listeners === undefined) {
        listeners = new Set();
        store.projectListeners.set(projectId, listeners);
      }
      listeners.add(listener);
      get.addFinalizer(() => {
        listeners.delete(listener);
        if (listeners.size === 0) store.projectListeners.delete(projectId);
      });
      return ensureByProject(store).get(projectId) ?? EMPTY_THREADS;
    }).pipe(Atom.setIdleTTL(0), Atom.withLabel(`environment-project-threads:${key}`));
  });

  // Side chats by parent, built once per change for every parent's row. Without side chats
  // it stays the same empty map, and structurally unchanged entries keep their prior identity.
  const environmentSideChatsByParentAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<
      ThreadId,
      ReadonlyArray<OrchestrationV2ThreadShell>
    > = EMPTY_SIDE_CHATS_BY_PARENT;
    let lastThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (lastThreads !== undefined) {
        if (lastThreads === threads) return previous;
        const diff = getThreadShellSingleReplacement(lastThreads, threads);
        if (
          diff !== undefined &&
          !(
            diff.prevRow.lineage.sideChat === true && diff.prevRow.lineage.parentThreadId !== null
          ) &&
          !(diff.nextRow.lineage.sideChat === true && diff.nextRow.lineage.parentThreadId !== null)
        ) {
          lastThreads = threads;
          return previous;
        }
      }
      lastThreads = threads;
      let byParent: Map<ThreadId, OrchestrationV2ThreadShell[]> | undefined;
      for (const thread of threads) {
        const parentId = thread.lineage.parentThreadId;
        if (thread.lineage.sideChat !== true || parentId === null) continue;
        byParent ??= new Map();
        const siblings = byParent.get(parentId);
        if (siblings) siblings.push(thread);
        else byParent.set(parentId, [thread]);
      }
      if (byParent === undefined) {
        previous = EMPTY_SIDE_CHATS_BY_PARENT;
        return previous;
      }
      let sameMap = byParent.size === previous.size;
      const next = new Map<ThreadId, ReadonlyArray<OrchestrationV2ThreadShell>>();
      for (const [parentId, siblings] of byParent) {
        const prevSiblings = previous.get(parentId);
        if (
          prevSiblings !== undefined &&
          prevSiblings.length === siblings.length &&
          prevSiblings.every((item, index) => item === siblings[index])
        ) {
          next.set(parentId, prevSiblings);
        } else {
          sameMap = false;
          next.set(parentId, siblings);
        }
      }
      if (sameMap) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-side-chats-by-parent:${environmentId}`));
  });

  // What an environment's own subagents ask. Kept apart from the tasks other
  // environments run for it, so two environments delegating to each other
  // never read each other's totals.
  const localSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, RolledUpRequest> = EMPTY_SUBAGENT_REQUESTS;
    let lastThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (lastThreads !== undefined) {
        if (lastThreads === threads) return previous;
        const diff = getThreadShellSingleReplacement(lastThreads, threads);
        if (
          diff !== undefined &&
          sameLocalSubagentRequestContribution(diff.prevRow, diff.nextRow)
        ) {
          lastThreads = threads;
          return previous;
        }
      }
      lastThreads = threads;
      const next = pendingSubagentRequestsByThread(threads);
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-local-subagent-requests:${environmentId}`));
  });

  // Flags for environments whose threads delegated tasks, counting what each task
  // or anything it delegated on asks. Each pass settles one more hop of a chain;
  // flags only grow, so environments delegating to each other settle too.
  let previousDelegatedSubagentRequests = new Map<
    EnvironmentId,
    ReadonlyMap<ThreadId, RolledUpRequest>
  >();
  let delegatedInitialized = false;
  let delegatedHadTasks = false;
  const delegatedTrackedEnvs: Array<{
    environmentId: EnvironmentId;
    threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  }> = [];
  const delegatedTrackedLocalRequests: Array<{
    environmentId: EnvironmentId;
    requests: ReadonlyMap<ThreadId, RolledUpRequest>;
  }> = [];
  const delegatedTrackedDelegators: Array<{
    environmentId: EnvironmentId;
    threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  }> = [];
  const delegatedSubagentRequestsAtom = Atom.make((get) => {
    let fastPath = delegatedInitialized;
    let count = 0;
    for (const runsIn of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const threads = get(environmentThreadsAtom(runsIn));
      const entry = delegatedTrackedEnvs[count];
      if (entry === undefined) {
        fastPath = false;
        delegatedTrackedEnvs.push({ environmentId: runsIn, threads });
      } else {
        if (fastPath) {
          if (entry.environmentId !== runsIn) {
            fastPath = false;
          } else if (entry.threads !== threads) {
            const diff = getThreadShellSingleReplacement(entry.threads, threads);
            if (diff === undefined) {
              fastPath = false;
            } else if (!delegatedHadTasks) {
              if (
                isCrossEnvDelegated(runsIn, diff.prevRow) ||
                isCrossEnvDelegated(runsIn, diff.nextRow)
              ) {
                fastPath = false;
              }
            } else if (
              diff.prevRow.id !== diff.nextRow.id ||
              !sameDelegatedFrom(diff.prevRow.delegatedFrom, diff.nextRow.delegatedFrom) ||
              (isCrossEnvDelegated(runsIn, diff.nextRow) &&
                rolledUpRequest(diff.prevRow, subagentRequest(diff.prevRow)) !==
                  rolledUpRequest(diff.nextRow, subagentRequest(diff.nextRow)))
            ) {
              fastPath = false;
            }
          }
        }
        entry.environmentId = runsIn;
        entry.threads = threads;
      }
      count += 1;
    }
    if (count !== delegatedTrackedEnvs.length) {
      fastPath = false;
      delegatedTrackedEnvs.length = count;
    }
    if (fastPath && delegatedHadTasks) {
      for (let i = 0; i < delegatedTrackedLocalRequests.length; i += 1) {
        const entry = delegatedTrackedLocalRequests[i]!;
        if (get(localSubagentRequestsAtom(entry.environmentId)) !== entry.requests) {
          fastPath = false;
        }
      }
      for (let i = 0; i < delegatedTrackedDelegators.length; i += 1) {
        const entry = delegatedTrackedDelegators[i]!;
        const threads = get(environmentThreadsAtom(entry.environmentId));
        if (fastPath && entry.threads !== threads) {
          const diff = getThreadShellSingleReplacement(entry.threads, threads);
          if (
            diff === undefined ||
            !sameLocalSubagentRequestContribution(diff.prevRow, diff.nextRow)
          ) {
            fastPath = false;
          }
        }
        entry.threads = threads;
      }
    }
    if (fastPath) return previousDelegatedSubagentRequests;

    const tasksByDelegator = new Map<
      EnvironmentId,
      Array<{
        readonly runsIn: EnvironmentId;
        readonly thread: OrchestrationV2ThreadShell;
        readonly parentThreadId: ThreadId;
      }>
    >();
    for (let i = 0; i < count; i += 1) {
      const { environmentId: runsIn, threads } = delegatedTrackedEnvs[i]!;
      for (const thread of threads) {
        const from = thread.delegatedFrom;
        if (from === undefined || from.environmentId === runsIn) continue;
        const task = { runsIn, thread, parentThreadId: from.threadId };
        const tasks = tasksByDelegator.get(from.environmentId);
        if (tasks === undefined) tasksByDelegator.set(from.environmentId, [task]);
        else tasks.push(task);
      }
    }
    delegatedTrackedLocalRequests.length = 0;
    delegatedTrackedDelegators.length = 0;
    delegatedHadTasks = tasksByDelegator.size > 0;
    let flags = new Map<EnvironmentId, ReadonlyMap<ThreadId, RolledUpRequest>>();
    const seenLocalRequests = delegatedHadTasks ? new Set<EnvironmentId>() : undefined;
    const seenDelegators = delegatedHadTasks ? new Set<EnvironmentId>() : undefined;
    const readLocalRequests = (environmentId: EnvironmentId) => {
      const requests = get(localSubagentRequestsAtom(environmentId));
      if (seenLocalRequests !== undefined && !seenLocalRequests.has(environmentId)) {
        seenLocalRequests.add(environmentId);
        delegatedTrackedLocalRequests.push({ environmentId, requests });
      }
      return requests;
    };
    const requestsOf = (environmentId: EnvironmentId) =>
      flags.get(environmentId) ?? readLocalRequests(environmentId);
    for (let changed = tasksByDelegator.size > 0; changed;) {
      changed = false;
      const next = new Map(flags);
      for (const [environmentId, tasks] of tasksByDelegator) {
        const delegated = tasks.flatMap(({ runsIn, thread, parentThreadId }) => {
          const own = rolledUpRequest(thread, subagentRequest(thread));
          const nested = requestsOf(runsIn).get(thread.id);
          const request = own === "approval" ? own : (nested ?? own);
          return request === null ? [] : [{ parentThreadId, request }];
        });
        if (delegated.length === 0) continue;
        const delegatorThreads = get(environmentThreadsAtom(environmentId));
        if (seenDelegators !== undefined && !seenDelegators.has(environmentId)) {
          seenDelegators.add(environmentId);
          delegatedTrackedDelegators.push({ environmentId, threads: delegatorThreads });
        }
        const requests = pendingSubagentRequestsByThread(delegatorThreads, delegated);
        if (sameRequests(requestsOf(environmentId), requests)) continue;
        next.set(environmentId, requests);
        changed = true;
      }
      flags = next;
    }
    delegatedInitialized = true;
    if (
      flags.size === previousDelegatedSubagentRequests.size &&
      [...flags].every(([envId, map]) => {
        const prev = previousDelegatedSubagentRequests.get(envId);
        return prev !== undefined && sameRequests(prev, map);
      })
    ) {
      return previousDelegatedSubagentRequests;
    }
    previousDelegatedSubagentRequests = flags;
    return flags;
  }).pipe(Atom.withLabel("environment-delegated-subagent-requests"));

  const pendingSubagentRequestsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<ThreadId, PendingSubagentRequest> = EMPTY_SUBAGENT_REQUESTS;
    return Atom.make((get) => {
      const rolledUp =
        get(delegatedSubagentRequestsAtom).get(environmentId) ??
        get(localSubagentRequestsAtom(environmentId));
      const next = new Map<ThreadId, PendingSubagentRequest>();
      for (const [threadId, request] of rolledUp) {
        next.set(threadId, request === "user_only_input" ? "user_input" : request);
      }
      if (sameRequests(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-pending-subagent-requests:${environmentId}`));
  });

  const environmentThreadRefsAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyArray<ScopedThreadRef> = [];
    let lastThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (lastThreads !== undefined) {
        if (lastThreads === threads) return previous;
        const diff = getThreadShellSingleReplacement(lastThreads, threads);
        if (diff !== undefined && diff.prevRow.id === diff.nextRow.id) {
          lastThreads = threads;
          return previous;
        }
      }
      lastThreads = threads;
      const next = threads.map((thread) => ({
        environmentId,
        threadId: thread.id,
      }));
      if (threadRefsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-thread-refs:${environmentId}`));
  });

  const environmentThreadRefsByProjectAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<
      ProjectId,
      ReadonlyArray<ScopedThreadRef>
    > = EMPTY_THREAD_REFS_BY_PROJECT;
    let lastThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    return Atom.make((get) => {
      const threads = get(environmentThreadsAtom(environmentId));
      if (lastThreads !== undefined) {
        if (lastThreads === threads) return previous;
        const diff = getThreadShellSingleReplacement(lastThreads, threads);
        if (
          diff !== undefined &&
          diff.prevRow.id === diff.nextRow.id &&
          diff.prevRow.projectId === diff.nextRow.projectId
        ) {
          lastThreads = threads;
          return previous;
        }
      }
      lastThreads = threads;
      const grouped = new Map<ProjectId, ScopedThreadRef[]>();
      for (const thread of threads) {
        const refs = grouped.get(thread.projectId);
        const ref = { environmentId, threadId: thread.id };
        if (refs === undefined) {
          grouped.set(thread.projectId, [ref]);
        } else {
          refs.push(ref);
        }
      }
      if (grouped.size === 0) {
        previous = EMPTY_THREAD_REFS_BY_PROJECT;
        return previous;
      }
      const next = new Map<ProjectId, ReadonlyArray<ScopedThreadRef>>();
      for (const [projectId, refs] of grouped) {
        const previousRefs = previous.get(projectId);
        next.set(
          projectId,
          previousRefs !== undefined && threadRefsEqual(previousRefs, refs) ? previousRefs : refs,
        );
      }
      const previousProjectIds = [...previous.keys()];
      if (
        next.size === previous.size &&
        [...next].every(
          ([projectId, refs], index) =>
            previousProjectIds[index] === projectId && previous.get(projectId) === refs,
        )
      ) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-refs-by-project:${environmentId}`));
  });

  // A removed environment's snapshot outlives it while a screen still reads it.
  const environmentRemovedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const catalog = get(input.catalogValueAtom);
      return catalog.isReady && !catalog.entries.has(environmentId);
    }).pipe(Atom.withLabel(`environment-removed:${environmentId}`)),
  );

  const threadShellAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      if (get(environmentRemovedAtom(ref.environmentId))) return null;
      const source = get(rawThreadAtomFamily(key));
      return source === null
        ? null
        : scopedThread(
            ref.environmentId,
            source,
            get(pendingSubagentRequestsAtom(ref.environmentId)),
            get(input.connectionPhaseAtom(ref.environmentId)),
            get(remoteWorkAtom),
          );
    }).pipe(Atom.withLabel(`environment-thread-shell:${key}`));
  });

  // Keeps the previous shell while only recorded opens or (during a run) streaming
  // ticks changed; anything that needs live opens or counts reads threadShellAtom.
  const quietThreadShellAtomFamily = Atom.family((key: string) => {
    let previous: EnvironmentThreadShell | null = null;
    return Atom.make((get) => {
      const next = get(threadShellAtomFamily(key));
      if (previous !== null && next !== null && sameQuietThreadShell(previous, next)) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-quiet-thread-shell:${key}`));
  });

  let previousHasChildThreadInputs = false;
  let hasChildInputsInitialized = false;
  const hasChildInputsTracked: Array<{
    environmentId: EnvironmentId;
    threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  }> = [];
  const hasChildThreadInputsAtom = Atom.make((get) => {
    let fastPath = hasChildInputsInitialized;
    let count = 0;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const threads = get(environmentThreadsAtom(environmentId));
      const entry = hasChildInputsTracked[count];
      if (entry === undefined) {
        fastPath = false;
        hasChildInputsTracked.push({ environmentId, threads });
      } else {
        if (fastPath) {
          if (entry.environmentId !== environmentId) {
            fastPath = false;
          } else if (entry.threads !== threads) {
            const diff = getThreadShellSingleReplacement(entry.threads, threads);
            if (diff === undefined || asksParent(diff.prevRow) !== asksParent(diff.nextRow)) {
              fastPath = false;
            }
          }
        }
        entry.environmentId = environmentId;
        entry.threads = threads;
      }
      count += 1;
    }
    if (count !== hasChildInputsTracked.length) {
      fastPath = false;
      hasChildInputsTracked.length = count;
    }
    if (fastPath) return previousHasChildThreadInputs;
    let next = false;
    for (let i = 0; i < count; i += 1) {
      if (hasChildInputsTracked[i]!.threads.some(asksParent)) {
        next = true;
        break;
      }
    }
    hasChildInputsInitialized = true;
    previousHasChildThreadInputs = next;
    return next;
  }).pipe(Atom.withLabel("environment-has-child-thread-inputs"));

  // Shared global parent -> child adjacency graph so each mounted row walks only its own subtree (O(N) once instead of O(K*N)).
  let previousChildThreadsByParentKey = EMPTY_CHILD_THREADS_BY_PARENT_KEY;
  let childThreadsInitialized = false;
  const childThreadsTracked: Array<{
    environmentId: EnvironmentId;
    threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  }> = [];
  const childThreadsByParentKeyAtom = Atom.make((get) => {
    if (!get(hasChildThreadInputsAtom)) {
      childThreadsInitialized = false;
      childThreadsTracked.length = 0;
      previousChildThreadsByParentKey = EMPTY_CHILD_THREADS_BY_PARENT_KEY;
      return EMPTY_CHILD_THREADS_BY_PARENT_KEY;
    }
    let fastPath = childThreadsInitialized;
    let count = 0;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const threads = get(environmentThreadsAtom(environmentId));
      const entry = childThreadsTracked[count];
      if (entry === undefined) {
        fastPath = false;
        childThreadsTracked.push({ environmentId, threads });
      } else {
        if (fastPath) {
          if (entry.environmentId !== environmentId) {
            fastPath = false;
          } else if (entry.threads !== threads) {
            const diff = getThreadShellSingleReplacement(entry.threads, threads);
            if (
              diff === undefined ||
              diff.prevRow.id !== diff.nextRow.id ||
              childParentKey(environmentId, diff.prevRow) !==
                childParentKey(environmentId, diff.nextRow) ||
              asksParent(diff.prevRow) ||
              asksParent(diff.nextRow)
            ) {
              fastPath = false;
            }
          }
        }
        entry.environmentId = environmentId;
        entry.threads = threads;
      }
      count += 1;
    }
    if (count !== childThreadsTracked.length) {
      fastPath = false;
      childThreadsTracked.length = count;
    }
    if (fastPath) return previousChildThreadsByParentKey;
    const children = new Map<
      string,
      Array<{ readonly environmentId: EnvironmentId; readonly thread: OrchestrationV2ThreadShell }>
    >();
    const addChild = (
      parentKey: string,
      environmentId: EnvironmentId,
      thread: OrchestrationV2ThreadShell,
    ) => {
      const siblings = children.get(parentKey);
      if (siblings) siblings.push({ environmentId, thread });
      else children.set(parentKey, [{ environmentId, thread }]);
    };
    for (let i = 0; i < count; i += 1) {
      const { environmentId, threads } = childThreadsTracked[i]!;
      for (const thread of threads) {
        const parentKey = childParentKey(environmentId, thread);
        if (parentKey !== null) addChild(parentKey, environmentId, thread);
      }
    }
    childThreadsInitialized = true;
    previousChildThreadsByParentKey =
      children.size === 0 ? EMPTY_CHILD_THREADS_BY_PARENT_KEY : children;
    return previousChildThreadsByParentKey;
  }).pipe(Atom.withLabel("environment-child-threads-by-parent-key"));

  // Child approvals and questions are hidden with their sidebar rows. Read their
  // shell summaries, without subscribing to every child transcript. A task
  // delegated to a linked environment is a child too, with its own subagents.
  const childThreadInputsAtomFamily = Atom.family((key: string) => {
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      if (!get(hasChildThreadInputsAtom)) {
        if (previous.length !== 0) previous = [];
        return previous;
      }
      const children = get(childThreadsByParentKeyAtom);
      if (!children.has(key)) {
        if (previous.length !== 0) previous = [];
        return previous;
      }
      const seen = new Set<string>([key]);
      const pending = [key];
      const next: EnvironmentThreadShell[] = [];
      for (const parent of pending) {
        for (const { environmentId, thread } of children.get(parent) ?? []) {
          const childKey = threadKey({ environmentId, threadId: thread.id });
          if (seen.has(childKey)) continue;
          seen.add(childKey);
          pending.push(childKey);
          if (asksParent(thread)) {
            next.push(
              scopedThread(
                environmentId,
                thread,
                get(pendingSubagentRequestsAtom(environmentId)),
                get(input.connectionPhaseAtom(environmentId)),
              ),
            );
          }
        }
      }
      // Indicators read only ids, titles and the request kind, so other shell
      // updates keep the old array.
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.environmentId === next[index]?.environmentId &&
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-child-thread-inputs:${key}`));
  });

  // A parent's side chats. Rows read only ids, titles and whether one needs the user, so
  // streaming updates keep the old array.
  const sideChatsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous = EMPTY_THREAD_SHELLS;
    return Atom.make((get) => {
      const sideChats = get(environmentSideChatsByParentAtom(ref.environmentId)).get(ref.threadId);
      if (sideChats === undefined) {
        previous = EMPTY_THREAD_SHELLS;
        return previous;
      }
      const subagentRequests = get(pendingSubagentRequestsAtom(ref.environmentId));
      const next = sideChats.map((thread) =>
        scopedThread(
          ref.environmentId,
          thread,
          subagentRequests,
          get(input.connectionPhaseAtom(ref.environmentId)),
        ),
      );
      if (
        previous.length === next.length &&
        previous.every(
          (thread, index) =>
            thread.id === next[index]?.id &&
            thread.title === next[index]?.title &&
            thread.hasPendingApprovals === next[index]?.hasPendingApprovals &&
            thread.hasPendingUserInput === next[index]?.hasPendingUserInput &&
            thread.pendingSubagentRequest === next[index]?.pendingSubagentRequest,
        )
      ) {
        return previous;
      }
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-side-chats:${key}`));
  });

  const threadShellsForProjectRefsAtomFamily = Atom.family((key: string) => {
    const projectRefs = parseProjectRefCollectionKey(key);
    const projectKeys = projectRefs.map((projectRef) =>
      JSON.stringify([projectRef.environmentId, projectRef.projectId]),
    );
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    return Atom.make((get) => {
      const next: EnvironmentThreadShell[] = [];
      const remote = get(remoteWorkAtom);
      const seen = new Set<string>();
      for (let i = 0; i < projectRefs.length; i += 1) {
        const projectRef = projectRefs[i]!;
        const threads = get(environmentProjectThreadsAtomFamily(projectKeys[i]!));
        if (threads.length === 0) continue;
        const subagentRequests = get(pendingSubagentRequestsAtom(projectRef.environmentId));
        const connectionPhase = get(input.connectionPhaseAtom(projectRef.environmentId));
        for (let j = 0; j < threads.length; j += 1) {
          const thread = threads[j]!;
          const itemKey = threadKey({
            environmentId: projectRef.environmentId,
            threadId: thread.id,
          });
          if (seen.has(itemKey)) continue;
          seen.add(itemKey);
          next.push(
            scopedThread(
              projectRef.environmentId,
              thread,
              subagentRequests,
              connectionPhase,
              remote,
            ),
          );
        }
      }
      if (arrayElementsEqual(previous, next)) {
        return previous;
      }
      previous = next;
      return previous;
    }).pipe(Atom.withLabel(`environment-thread-shells-for-projects:${key}`));
  });

  let previousThreadRefs: ReadonlyArray<ScopedThreadRef> = [];
  const threadRefsAtom = Atom.make((get) => {
    const refs: ScopedThreadRef[] = [];
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      refs.push(...get(environmentThreadRefsAtom(environmentId)));
    }
    if (threadRefsEqual(previousThreadRefs, refs)) {
      return previousThreadRefs;
    }
    previousThreadRefs = refs;
    return refs;
  }).pipe(Atom.withLabel("environment-thread-refs"));

  let previousThreadShells: ReadonlyArray<EnvironmentThreadShell> = [];
  let previousThreadShellsRemote: ReadonlySet<string> | undefined;
  let threadShellsInitialized = false;
  const threadShellsTracked: Array<{
    environmentId: EnvironmentId;
    subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>;
    connectionPhase: EnvironmentConnectionPhase | undefined;
    threads: ReadonlyArray<OrchestrationV2ThreadShell>;
    offset: number;
  }> = [];
  const threadShellsAtom = Atom.make((get) => {
    const remote = get(remoteWorkAtom);
    let fastPath = threadShellsInitialized && remote === previousThreadShellsRemote;
    let singleReplacement:
      | {
          readonly environmentId: EnvironmentId;
          readonly globalIndex: number;
          readonly nextThread: OrchestrationV2ThreadShell;
          readonly subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>;
          readonly connectionPhase: EnvironmentConnectionPhase | undefined;
        }
      | undefined;
    let count = 0;
    let offset = 0;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const subagentRequests = get(pendingSubagentRequestsAtom(environmentId));
      const connectionPhase = get(input.connectionPhaseAtom(environmentId));
      const threads = get(environmentThreadsAtom(environmentId));
      const entry = threadShellsTracked[count];
      if (entry === undefined) {
        fastPath = false;
        threadShellsTracked.push({
          environmentId,
          subagentRequests,
          connectionPhase,
          threads,
          offset,
        });
      } else {
        if (fastPath) {
          if (
            entry.environmentId !== environmentId ||
            entry.subagentRequests !== subagentRequests ||
            entry.connectionPhase !== connectionPhase ||
            entry.offset !== offset
          ) {
            fastPath = false;
          } else if (entry.threads !== threads) {
            const diff = getThreadShellSingleReplacement(entry.threads, threads);
            if (diff === undefined || singleReplacement !== undefined) {
              fastPath = false;
            } else {
              singleReplacement = {
                environmentId,
                globalIndex: offset + diff.index,
                nextThread: diff.nextRow,
                subagentRequests,
                connectionPhase,
              };
            }
          }
        }
        entry.environmentId = environmentId;
        entry.subagentRequests = subagentRequests;
        entry.connectionPhase = connectionPhase;
        entry.threads = threads;
        entry.offset = offset;
      }
      offset += threads.length;
      count += 1;
    }
    if (count !== threadShellsTracked.length) {
      fastPath = false;
      threadShellsTracked.length = count;
    }
    if (fastPath) {
      if (singleReplacement === undefined) return previousThreadShells;
      const nextShell = scopedThread(
        singleReplacement.environmentId,
        singleReplacement.nextThread,
        singleReplacement.subagentRequests,
        singleReplacement.connectionPhase,
        remote,
      );
      if (nextShell === previousThreadShells[singleReplacement.globalIndex]) {
        return previousThreadShells;
      }
      const spliced = previousThreadShells.slice();
      spliced[singleReplacement.globalIndex] = nextShell;
      previousThreadShells = spliced;
      return previousThreadShells;
    }
    const next: EnvironmentThreadShell[] = [];
    for (let i = 0; i < count; i += 1) {
      const { environmentId, threads, subagentRequests, connectionPhase } = threadShellsTracked[i]!;
      for (const thread of threads) {
        next.push(scopedThread(environmentId, thread, subagentRequests, connectionPhase, remote));
      }
    }
    threadShellsInitialized = true;
    previousThreadShellsRemote = remote;
    if (arrayElementsEqual(previousThreadShells, next)) {
      return previousThreadShells;
    }
    previousThreadShells = next;
    return previousThreadShells;
  }).pipe(Atom.withLabel("environment-thread-shell-list"));

  // Point reads and threadShellsAtom stay complete, so code that asks whether a thread
  // exists (outboxes, drafts, removals) never mistakes a hidden thread for a missing one.
  let previousHiddenThreadKeys: ReadonlySet<string> = NO_HIDDEN_THREADS;
  const hiddenThreadKeysAtom = Atom.make((get) => {
    const environments = Array.from(
      enabledEnvironmentIds(get(input.catalogValueAtom)),
      (environmentId) => ({
        environmentId,
        hiddenTags: get(input.hiddenThreadTagsAtom(environmentId)),
      }),
    );
    // Read shells only while some environment hides tags, so streaming ticks cost nothing otherwise.
    if (!environments.some((environment) => environment.hiddenTags !== null)) {
      previousHiddenThreadKeys = NO_HIDDEN_THREADS;
      return NO_HIDDEN_THREADS;
    }
    const next = hiddenThreadKeys(
      environments.map((environment) => ({
        ...environment,
        threads: get(environmentThreadsAtom(environment.environmentId)),
      })),
    );
    if (
      next.size === previousHiddenThreadKeys.size &&
      [...next].every((key) => previousHiddenThreadKeys.has(key))
    ) {
      return previousHiddenThreadKeys;
    }
    previousHiddenThreadKeys = next;
    return next;
  }).pipe(Atom.withLabel("environment-hidden-thread-keys"));

  const anyEnvironmentHidingAtom = Atom.make((get) =>
    Array.from(enabledEnvironmentIds(get(input.catalogValueAtom))).some(
      (environmentId) => get(input.hiddenThreadTagsAtom(environmentId)) !== null,
    ),
  ).pipe(Atom.withLabel("environment-any-hiding-thread-tags"));

  /** threadShellsAtom without the threads the tag filter hides, for pickers and palettes. */
  let previousVisibleThreadShells: ReadonlyArray<EnvironmentThreadShell> = [];
  const visibleThreadShellsAtom = Atom.make((get) => {
    const threads = get(threadShellsAtom);
    const hidden = get(hiddenThreadKeysAtom);
    if (hidden.size === 0) return threads;
    const next = threads.filter(
      (thread) =>
        !hidden.has(threadKey({ environmentId: thread.environmentId, threadId: thread.id })),
    );
    if (arrayElementsEqual(previousVisibleThreadShells, next)) return previousVisibleThreadShells;
    previousVisibleThreadShells = next;
    return next;
  }).pipe(Atom.withLabel("environment-visible-thread-shell-list"));

  let previousDelegatedUnderParent: ReadonlySet<string> = new Set();
  let delegatedUnderParentInitialized = false;
  const delegatedUnderParentTracked: Array<{
    environmentId: EnvironmentId;
    threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  }> = [];
  const delegatedUnderParentAtom = Atom.make((get) => {
    let fastPath = delegatedUnderParentInitialized;
    let count = 0;
    for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
      const threads = get(environmentThreadsAtom(environmentId));
      const entry = delegatedUnderParentTracked[count];
      if (entry === undefined) {
        fastPath = false;
        delegatedUnderParentTracked.push({ environmentId, threads });
      } else {
        if (fastPath) {
          if (entry.environmentId !== environmentId) {
            fastPath = false;
          } else if (entry.threads !== threads) {
            const diff = getThreadShellSingleReplacement(entry.threads, threads);
            if (
              diff === undefined ||
              diff.prevRow.id !== diff.nextRow.id ||
              (diff.prevRow.archivedAt === null) !== (diff.nextRow.archivedAt === null) ||
              !sameDelegatedFrom(diff.prevRow.delegatedFrom, diff.nextRow.delegatedFrom)
            ) {
              fastPath = false;
            }
          }
        }
        entry.environmentId = environmentId;
        entry.threads = threads;
      }
      count += 1;
    }
    if (count !== delegatedUnderParentTracked.length) {
      fastPath = false;
      delegatedUnderParentTracked.length = count;
    }
    if (fastPath) return previousDelegatedUnderParent;
    const byEnvironment = new Map<EnvironmentId, ReadonlyArray<OrchestrationV2ThreadShell>>();
    for (let i = 0; i < count; i += 1) {
      const { environmentId, threads } = delegatedUnderParentTracked[i]!;
      byEnvironment.set(environmentId, threads);
    }
    let parentIndexes: Map<EnvironmentId, Map<ThreadId, OrchestrationV2ThreadShell>> | undefined;
    const next = new Set<string>();
    for (let i = 0; i < count; i += 1) {
      const { environmentId, threads } = delegatedUnderParentTracked[i]!;
      for (const thread of threads) {
        const parent = thread.delegatedFrom;
        if (parent === undefined) continue;
        const parentThreads = byEnvironment.get(parent.environmentId);
        if (parentThreads === undefined) continue;
        parentIndexes ??= new Map();
        let parentIndex = parentIndexes.get(parent.environmentId);
        if (parentIndex === undefined) {
          parentIndex = new Map();
          for (const candidate of parentThreads) parentIndex.set(candidate.id, candidate);
          parentIndexes.set(parent.environmentId, parentIndex);
        }
        // An archived parent leaves navigation; its task there stays listed on its own.
        if (parentIndex.get(parent.threadId)?.archivedAt === null) {
          next.add(threadKey({ environmentId, threadId: thread.id }));
        }
      }
    }
    delegatedUnderParentInitialized = true;
    if (
      next.size === previousDelegatedUnderParent.size &&
      [...next].every((key) => previousDelegatedUnderParent.has(key))
    ) {
      return previousDelegatedUnderParent;
    }
    previousDelegatedUnderParent = next;
    return next;
  }).pipe(Atom.withLabel("environment-delegated-under-parent"));

  // Live search, navigation and the full quiet list share presentation. Only
  // navigation omits child and moved rows, and only quiet lists absorb stream ticks.
  interface ShellListSource {
    readonly environmentId: EnvironmentId;
    readonly subagentRequests: ReadonlyMap<ThreadId, PendingSubagentRequest>;
    readonly connectionPhase: EnvironmentConnectionPhase | undefined;
    readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  }

  function excluded(
    environmentId: EnvironmentId,
    thread: OrchestrationV2ThreadShell,
    hidden: ReadonlySet<string>,
    underParent: ReadonlySet<string> | null,
  ) {
    const ref = { environmentId, threadId: thread.id };
    return (
      (underParent !== null &&
        (thread.archivedAt !== null || isShownUnderParent(ref, thread.lineage, underParent))) ||
      (hidden.size > 0 && hidden.has(threadKey(ref)))
    );
  }

  function sameQuietRows(
    before: ShellListSource,
    after: ShellListSource,
    hidden: ReadonlySet<string>,
    underParent: ReadonlySet<string> | null,
  ) {
    if (
      before.environmentId !== after.environmentId ||
      before.subagentRequests !== after.subagentRequests ||
      before.connectionPhase !== after.connectionPhase
    )
      return false;
    if (before.threads === after.threads) return true;
    const diff = getThreadShellSingleReplacement(before.threads, after.threads);
    if (!diff) return false;
    const { prevRow, nextRow } = diff;
    const wasExcluded = excluded(before.environmentId, prevRow, hidden, underParent);
    const nowExcluded = excluded(after.environmentId, nextRow, hidden, underParent);
    if (wasExcluded || nowExcluded) return wasExcluded === nowExcluded;
    return (
      prevRow.id === nextRow.id &&
      sameQuietThread(prevRow, nextRow, threadRuntimeIsActive(shellRuntime(nextRow)))
    );
  }

  function makeShellList(mode: "quiet" | "navigation" | "live-navigation") {
    const quiet = mode !== "live-navigation";
    let previous: ReadonlyArray<EnvironmentThreadShell> = [];
    let previousSources: ShellListSource[] = [];
    let previousHidden: ReadonlySet<string> | undefined;
    let previousRemote: ReadonlySet<string> | undefined;
    let previousParents: ReadonlySet<string> | null = null;
    return Atom.make((get) => {
      const underParent = mode === "quiet" ? null : get(delegatedUnderParentAtom);
      const hidden = get(hiddenThreadKeysAtom);
      const remote = get(remoteWorkAtom);
      const sources: ShellListSource[] = [];
      for (const environmentId of enabledEnvironmentIds(get(input.catalogValueAtom))) {
        sources.push({
          environmentId,
          subagentRequests: get(pendingSubagentRequestsAtom(environmentId)),
          connectionPhase: get(input.connectionPhaseAtom(environmentId)),
          threads: get(environmentThreadsAtom(environmentId)),
        });
      }
      if (quiet) {
        const unchanged =
          hidden === previousHidden &&
          remote === previousRemote &&
          underParent === previousParents &&
          sources.length === previousSources.length &&
          sources.every((source, index) =>
            sameQuietRows(previousSources[index]!, source, hidden, underParent),
          );
        previousSources = sources;
        previousHidden = hidden;
        previousRemote = remote;
        previousParents = underParent;
        if (unchanged) return previous;
      }

      const next: EnvironmentThreadShell[] = [];
      for (const { environmentId, threads, connectionPhase, subagentRequests } of sources) {
        for (const thread of threads) {
          if (excluded(environmentId, thread, hidden, underParent)) continue;
          next.push(scopedThread(environmentId, thread, subagentRequests, connectionPhase, remote));
        }
      }
      const moved = underParent === null ? null : movedThreadCopyKeys(next);
      const listed = moved?.size
        ? next.filter(
            (row) => !moved.has(threadKey({ environmentId: row.environmentId, threadId: row.id })),
          )
        : next;
      if (quiet) {
        // Most updates keep their position. Build an index only on an insert or reorder.
        let byKey: Map<string, EnvironmentThreadShell> | undefined;
        for (const [index, row] of listed.entries()) {
          let held = previous[index];
          if (
            previous.length &&
            (held?.id !== row.id || held.environmentId !== row.environmentId)
          ) {
            byKey ??= new Map(
              previous.map((value) => [
                threadKey({ environmentId: value.environmentId, threadId: value.id }),
                value,
              ]),
            );
            held = byKey.get(threadKey({ environmentId: row.environmentId, threadId: row.id }));
          }
          if (held && held !== row && sameQuietThreadShell(held, row)) listed[index] = held;
        }
      }
      if (arrayElementsEqual(previous, listed)) return previous;
      previous = listed;
      return listed;
    }).pipe(Atom.withLabel(`environment-${mode}-thread-shells`));
  }

  const quietThreadShellsAtom = makeShellList("quiet");
  const liveNavigationThreadShellsAtom = makeShellList("live-navigation");
  const navigationThreadShellsAtom = makeShellList("navigation");

  // Quiet subagent children grouped by parent thread; suppresses streaming ticks on running subagents.
  const subagentChildrenByParentAtomFamily = Atom.family((environmentId: EnvironmentId) => {
    let previous: ReadonlyMap<
      ThreadId,
      ReadonlyArray<OrchestrationV2ThreadShell>
    > = EMPTY_SUBAGENT_CHILDREN_BY_PARENT;
    const cachedById = new Map<
      ThreadId,
      { raw: OrchestrationV2ThreadShell; quiet: OrchestrationV2ThreadShell; gen: number }
    >();
    let generation = 0;
    let lastThreads: ReadonlyArray<OrchestrationV2ThreadShell> | undefined;
    return Atom.make((get) => {
      if (get(environmentRemovedAtom(environmentId))) {
        cachedById.clear();
        lastThreads = undefined;
        previous = EMPTY_SUBAGENT_CHILDREN_BY_PARENT;
        return previous;
      }
      const threads = get(environmentThreadsAtom(environmentId));
      if (lastThreads !== undefined) {
        if (lastThreads === threads) return previous;
        const diff = getThreadShellSingleReplacement(lastThreads, threads);
        if (
          diff !== undefined &&
          !isNonSideChatSubagent(diff.prevRow) &&
          !isNonSideChatSubagent(diff.nextRow)
        ) {
          lastThreads = threads;
          return previous;
        }
      }
      lastThreads = threads;
      // Zero-allocation fast path when no subagent shell reference changed or was added/removed.
      let seenExisting = 0;
      let dirty = false;
      for (let i = 0; i < threads.length; i += 1) {
        const thread = threads[i]!;
        if (thread.lineage.relationshipToParent !== "subagent") continue;
        if (thread.lineage.sideChat === true) continue;
        const parentId = thread.lineage.parentThreadId;
        if (parentId === null || parentId === thread.id) continue;
        const cached = cachedById.get(thread.id);
        if (cached === undefined || cached.raw !== thread) {
          dirty = true;
          break;
        }
        seenExisting += 1;
      }
      if (!dirty && seenExisting === cachedById.size) {
        return previous;
      }
      generation += 1;
      let subagentCount = 0;
      const next = new Map<ThreadId, OrchestrationV2ThreadShell[]>();
      for (const thread of threads) {
        if (thread.lineage.relationshipToParent !== "subagent") continue;
        if (thread.lineage.sideChat === true) continue;
        const parentId = thread.lineage.parentThreadId;
        if (parentId === null || parentId === thread.id) continue;
        const cached = cachedById.get(thread.id);
        let quiet: OrchestrationV2ThreadShell;
        if (cached === undefined) {
          quiet = thread;
          cachedById.set(thread.id, { raw: thread, quiet, gen: generation });
          subagentCount += 1;
        } else {
          if (cached.gen !== generation) {
            cached.gen = generation;
            subagentCount += 1;
          }
          if (cached.raw === thread) {
            quiet = cached.quiet;
          } else {
            quiet = sameQuietThread(
              cached.quiet,
              thread,
              threadRuntimeIsActive(shellRuntime(thread)),
            )
              ? cached.quiet
              : thread;
            cached.raw = thread;
            cached.quiet = quiet;
          }
        }
        const existing = next.get(parentId);
        if (existing) existing.push(quiet);
        else next.set(parentId, [quiet]);
      }
      if (subagentCount < cachedById.size) {
        for (const [id, entry] of cachedById) {
          if (entry.gen !== generation) cachedById.delete(id);
        }
      }
      if (next.size === 0) {
        previous = EMPTY_SUBAGENT_CHILDREN_BY_PARENT;
        return previous;
      }
      let same = next.size === previous.size;
      if (same) {
        for (const [parentId, children] of next) {
          const prevChildren = previous.get(parentId);
          if (prevChildren === undefined || !arrayElementsEqual(prevChildren, children)) {
            same = false;
            break;
          }
        }
      }
      if (same) return previous;
      const stabilized = new Map<ThreadId, ReadonlyArray<OrchestrationV2ThreadShell>>();
      for (const [parentId, children] of next) {
        const prevChildren = previous.get(parentId);
        stabilized.set(
          parentId,
          prevChildren !== undefined && arrayElementsEqual(prevChildren, children)
            ? prevChildren
            : children,
        );
      }
      previous = stabilized;
      return stabilized;
    }).pipe(Atom.withLabel(`environment-subagent-children-by-parent:${environmentId}`));
  });

  // Descendant subagent shells under a thread (direct children and nested sub-subagents).
  const descendantSubagentsAtomFamily = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    let previous = EMPTY_THREADS;
    return Atom.make((get) => {
      const childrenByParent = get(subagentChildrenByParentAtomFamily(ref.environmentId));
      if (!childrenByParent.has(ref.threadId)) {
        previous = EMPTY_THREADS;
        return previous;
      }
      const seen = new Set<ThreadId>([ref.threadId]);
      const queue: ThreadId[] = [ref.threadId];
      const next: OrchestrationV2ThreadShell[] = [];
      for (const parentId of queue) {
        for (const child of childrenByParent.get(parentId) ?? []) {
          if (seen.has(child.id)) continue;
          seen.add(child.id);
          next.push(child);
          queue.push(child.id);
        }
      }
      if (arrayElementsEqual(previous, next)) return previous;
      previous = next;
      return next;
    }).pipe(Atom.withLabel(`environment-descendant-subagents:${key}`));
  });

  return {
    environmentThreadsAtom,
    environmentThreadIndexAtom,
    environmentThreadRefsAtom,
    environmentThreadRefsByProjectAtom,
    threadRefsAtom,
    threadShellsAtom,
    visibleThreadShellsAtom,
    hiddenThreadKeysAtom,
    anyEnvironmentHidingAtom,
    quietThreadShellsAtom,
    liveNavigationThreadShellsAtom,
    navigationThreadShellsAtom,
    delegatedUnderParentAtom,
    pendingSubagentRequestsAtom,
    threadShellsForProjectRefsAtom: (refs: ReadonlyArray<ScopedProjectRef>) =>
      threadShellsForProjectRefsAtomFamily(projectRefCollectionKey(refs)),
    threadShellAtom: (ref: ScopedThreadRef) => threadShellAtomFamily(threadKey(ref)),
    quietThreadShellAtom: (ref: ScopedThreadRef) => quietThreadShellAtomFamily(threadKey(ref)),
    childThreadInputsAtom: (ref: ScopedThreadRef) => childThreadInputsAtomFamily(threadKey(ref)),
    descendantSubagentsAtom: (ref: ScopedThreadRef) =>
      descendantSubagentsAtomFamily(threadKey(ref)),
    sideChatsAtom: (ref: ScopedThreadRef) => sideChatsAtomFamily(threadKey(ref)),
  };
}
