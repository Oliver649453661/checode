import type {
  OrchestrationProjectShell,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadShellPatch,
} from "@cheche/contracts";
import { sameData } from "./sameData.ts";

export function sameThreadPullRequests(
  left: OrchestrationV2ThreadShell["pullRequests"],
  right: OrchestrationV2ThreadShell["pullRequests"],
): boolean {
  return left === right || sameData(left, right);
}

/**
 * Links are compared apart from the rest of the row because a deferred snapshot arrives without
 * them; such a row keeps its links until they fill in. Pass `deferredLinks: false` for a snapshot
 * whose rows carry their links, so an omitted field is not filled from the previous row.
 */
export function reuseUnchangedThreadShells(
  previous: OrchestrationV2ShellSnapshot | null,
  next: OrchestrationV2ShellSnapshot,
  deferredLinks = true,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous.threads.length === 0 || previous.threads === next.threads) {
    return next;
  }
  // Reconnects normally keep both the order and content of every row. Avoid
  // building an id index or copying the list until the first divergence.
  let byId: Map<OrchestrationV2ThreadShell["id"], OrchestrationV2ThreadShell> | undefined;
  let rows: OrchestrationV2ThreadShell[] | undefined;
  let changed = false;
  for (let i = 0; i < next.threads.length; i++) {
    const thread = next.threads[i]!;
    const atIndex = previous.threads[i];
    let prior = atIndex;
    if (atIndex?.id !== thread.id) {
      if (byId === undefined) {
        byId = new Map();
        for (const row of previous.threads) byId.set(row.id, row);
      }
      prior = byId.get(thread.id);
    }
    let retained = thread;
    if (prior !== undefined && prior !== thread) {
      const candidate =
        deferredLinks && thread.pullRequests === undefined && prior.pullRequests !== undefined
          ? { ...thread, pullRequests: prior.pullRequests }
          : thread;
      retained = sameData(prior, candidate) ? prior : candidate;
    }
    if (retained !== thread) changed = true;
    if (rows === undefined && retained !== atIndex) rows = previous.threads.slice(0, i);
    rows?.push(retained);
  }
  if (rows === undefined && previous.threads.length === next.threads.length) {
    return { ...next, threads: previous.threads };
  }
  return changed
    ? { ...next, threads: rows ?? previous.threads.slice(0, next.threads.length) }
    : next;
}

function findIndexById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  id: unknown,
): number {
  for (let i = 0; i < items.length; i += 1) {
    if (items[i]!.id === id) return i;
  }
  return -1;
}

interface ThreadShellSingleReplacement {
  readonly index: number;
  readonly prevRow: OrchestrationV2ThreadShell;
  readonly nextRow: OrchestrationV2ThreadShell;
}

// Weak-keyed pair map so hints never retain historical thread arrays across streaming ticks.
const threadShellReplacements = new WeakMap<
  ReadonlyArray<OrchestrationV2ThreadShell>,
  WeakMap<ReadonlyArray<OrchestrationV2ThreadShell>, ThreadShellSingleReplacement>
>();

export function linkThreadShellReplacement(
  previous: ReadonlyArray<OrchestrationV2ThreadShell>,
  next: ReadonlyArray<OrchestrationV2ThreadShell>,
  index: number,
  prevRow: OrchestrationV2ThreadShell,
  nextRow: OrchestrationV2ThreadShell,
): void {
  if (previous === next) return;
  let replacements = threadShellReplacements.get(previous);
  if (replacements === undefined) {
    replacements = new WeakMap();
    threadShellReplacements.set(previous, replacements);
  }
  replacements.set(next, { index, prevRow, nextRow });
}

export function getThreadShellSingleReplacement(
  previous: ReadonlyArray<OrchestrationV2ThreadShell> | undefined,
  next: ReadonlyArray<OrchestrationV2ThreadShell>,
): ThreadShellSingleReplacement | undefined {
  return previous === undefined ? undefined : threadShellReplacements.get(previous)?.get(next);
}

function replaceAtIndex<T>(items: ReadonlyArray<T>, index: number, item: T): ReadonlyArray<T> {
  const next = items.slice();
  next[index] = item;
  return next;
}

function replaceThreadAtIndex(
  items: ReadonlyArray<OrchestrationV2ThreadShell>,
  index: number,
  item: OrchestrationV2ThreadShell,
): ReadonlyArray<OrchestrationV2ThreadShell> {
  const prevRow = items[index]!;
  const next = replaceAtIndex(items, index, item);
  linkThreadShellReplacement(items, next, index, prevRow, item);
  return next;
}

function removeById<T extends { readonly id: unknown }>(
  items: ReadonlyArray<T>,
  id: unknown,
): ReadonlyArray<T> {
  if (items.length === 0) return items;
  const index = findIndexById(items, id);
  if (index === -1) return items;
  if (items.length === 1) return [];
  const next = items.slice();
  next.splice(index, 1);
  return next;
}

function retainRepositoryIdentity(
  previous: OrchestrationProjectShell | undefined,
  next: OrchestrationProjectShell,
): OrchestrationProjectShell {
  if (
    next.repositoryIdentity == null &&
    previous?.repositoryIdentity != null &&
    previous.workspaceRoot === next.workspaceRoot
  ) {
    return { ...next, repositoryIdentity: previous.repositoryIdentity };
  }
  return next;
}

export interface MergeShellSnapshotOptions {
  /**
   * Metadata-only enrichment refresh: structure and sequence never change;
   * listed roots accept identity exactly (including null).
   * Omit this options object for authoritative HTTP/initial WebSocket snapshots.
   */
  readonly resolvedRepositoryIdentityRoots: ReadonlyArray<string>;
}

export function mergeShellSnapshotProjects(
  previous: OrchestrationV2ShellSnapshot | null | undefined,
  next: OrchestrationV2ShellSnapshot,
  options?: MergeShellSnapshotOptions,
): OrchestrationV2ShellSnapshot {
  if (previous === null || previous === undefined) {
    return next;
  }

  const isEnrichment = options !== undefined;
  const resolvedRootSet = isEnrichment ? new Set(options.resolvedRepositoryIdentityRoots) : null;

  if (isEnrichment) {
    const nextById = new Map(next.projects.map((project) => [project.id, project] as const));
    const projects = previous.projects.map((project) => {
      const candidate = nextById.get(project.id);
      if (candidate === undefined || candidate.workspaceRoot !== project.workspaceRoot) {
        return project;
      }
      if (resolvedRootSet?.has(project.workspaceRoot) === true) {
        // Refreshes re-resolve every root; an unchanged identity keeps the project's identity
        // so every subscriber (each pull request row, the sidebar) skips re-rendering.
        if (sameData(project.repositoryIdentity, candidate.repositoryIdentity)) {
          return project;
        }
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      if (project.repositoryIdentity == null && candidate.repositoryIdentity != null) {
        return { ...project, repositoryIdentity: candidate.repositoryIdentity };
      }
      return project;
    });
    return projects.every((project, index) => project === previous.projects[index])
      ? previous
      : { ...previous, projects };
  }

  const previousById = new Map(previous.projects.map((project) => [project.id, project] as const));
  // Project atoms and shell persistence compare by reference, so unchanged projects keep their objects.
  const projects = next.projects.map((project) => {
    const prior = previousById.get(project.id);
    const merged = retainRepositoryIdentity(prior, project);
    return prior !== undefined && sameData(prior, merged) ? prior : merged;
  });
  const unchanged =
    projects.length === previous.projects.length &&
    projects.every((project, index) => project === previous.projects[index]);
  return { ...next, projects: unchanged ? previous.projects : projects };
}

export function applyShellStreamThreadPatch(
  existing: OrchestrationV2ThreadShell,
  patch: OrchestrationV2ThreadShellPatch,
): OrchestrationV2ThreadShell {
  const current = existing as Readonly<Record<string, unknown>>;
  const patchRecord = patch as Readonly<Record<string, unknown>>;
  let next: Record<string, unknown> | undefined;
  for (const key in patchRecord) {
    if (!Object.hasOwn(patchRecord, key)) continue;
    const value = patchRecord[key];
    if (value === undefined || sameData(current[key], value)) continue;
    next ??= { ...existing };
    next[key] = value;
  }
  return next === undefined ? existing : (next as OrchestrationV2ThreadShell);
}

function applySingleShellStreamEvent(
  snapshot: OrchestrationV2ShellSnapshot,
  event: ShellStreamEvent,
): {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly missingPatchTarget: boolean;
} {
  if (event.sequence <= snapshot.snapshotSequence) {
    return { snapshot, missingPatchTarget: false };
  }

  switch (event.kind) {
    case "cursor":
      return {
        snapshot: { ...snapshot, snapshotSequence: event.sequence },
        missingPatchTarget: false,
      };
    case "project.updated": {
      // Enrichment is async. Keep the prior repositoryIdentity for the same workspace
      // root so multi-env grouping does not split until a full snapshot refresh arrives.
      const index = findIndexById(snapshot.projects, event.project.id);
      const previous = index === -1 ? undefined : snapshot.projects[index];
      const project = retainRepositoryIdentity(previous, event.project);
      if (previous !== undefined && sameData(previous, project)) {
        return {
          snapshot: { ...snapshot, snapshotSequence: event.sequence },
          missingPatchTarget: false,
        };
      }
      return {
        snapshot: {
          ...snapshot,
          projects:
            index === -1
              ? [...snapshot.projects, project]
              : replaceAtIndex(snapshot.projects, index, project),
          snapshotSequence: event.sequence,
        },
        missingPatchTarget: false,
      };
    }
    case "project.removed":
      return {
        snapshot: {
          ...snapshot,
          projects: removeById(snapshot.projects, event.projectId),
          snapshotSequence: event.sequence,
        },
        missingPatchTarget: false,
      };
    case "thread.updated": {
      if (event.location !== "active") {
        return {
          snapshot: {
            ...snapshot,
            threads: removeById(snapshot.threads, event.thread.id),
            // Legacy archive deltas remove rows from the shell instead of growing its cache.
            archivedThreads: removeById(snapshot.archivedThreads, event.thread.id),
            snapshotSequence: event.sequence,
          },
          missingPatchTarget: false,
        };
      }
      const index = findIndexById(snapshot.threads, event.thread.id);
      const existing = index === -1 ? undefined : snapshot.threads[index];
      if (existing !== undefined && sameData(existing, event.thread)) {
        return {
          snapshot: { ...snapshot, snapshotSequence: event.sequence },
          missingPatchTarget: false,
        };
      }
      return {
        snapshot: {
          ...snapshot,
          threads:
            index === -1
              ? [...snapshot.threads, event.thread]
              : replaceThreadAtIndex(snapshot.threads, index, event.thread),
          archivedThreads: removeById(snapshot.archivedThreads, event.thread.id),
          snapshotSequence: event.sequence,
        },
        missingPatchTarget: false,
      };
    }
    case "thread.patched": {
      if (event.location !== "active") {
        return {
          snapshot: {
            ...snapshot,
            threads: removeById(snapshot.threads, event.threadId),
            archivedThreads: removeById(snapshot.archivedThreads, event.threadId),
            snapshotSequence: event.sequence,
          },
          missingPatchTarget: false,
        };
      }
      const index = findIndexById(snapshot.threads, event.threadId);
      if (index === -1) return { snapshot, missingPatchTarget: true };
      const existing = snapshot.threads[index]!;
      const patched = applyShellStreamThreadPatch(existing, event.patch);
      if (patched === existing) {
        return {
          snapshot: { ...snapshot, snapshotSequence: event.sequence },
          missingPatchTarget: false,
        };
      }
      return {
        snapshot: {
          ...snapshot,
          threads: replaceThreadAtIndex(snapshot.threads, index, patched),
          archivedThreads: removeById(snapshot.archivedThreads, event.threadId),
          snapshotSequence: event.sequence,
        },
        missingPatchTarget: false,
      };
    }
    case "thread.removed":
      return {
        snapshot: {
          ...snapshot,
          threads: removeById(snapshot.threads, event.threadId),
          archivedThreads: removeById(snapshot.archivedThreads, event.threadId),
          snapshotSequence: event.sequence,
        },
        missingPatchTarget: false,
      };
    default:
      return { snapshot, missingPatchTarget: false };
  }
}

export function applyShellStreamEvent(
  snapshot: OrchestrationV2ShellSnapshot,
  event: ShellStreamEvent,
): OrchestrationV2ShellSnapshot {
  return applySingleShellStreamEvent(snapshot, event).snapshot;
}

const BATCH_UNSET = Symbol("unset");
const BATCH_MULTIPLE = Symbol("multiple");

/** Index a collection lazily and materialize it only if a delta changes its rows. */
function batchRows<T extends { readonly id: unknown }>(
  rows: ReadonlyArray<T>,
  onSingleReplace?: (
    prev: ReadonlyArray<T>,
    next: ReadonlyArray<T>,
    index: number,
    prevRow: T,
    nextRow: T,
  ) => void,
) {
  let byId: Map<T["id"], T> | undefined;
  let changed = false;
  let structuralChange = false;
  let singleId: unknown = BATCH_UNSET;
  let singlePrevRow: T | undefined;
  let singleNextRow: T | undefined;
  const index = () => {
    if (byId === undefined) {
      byId = new Map();
      for (const row of rows) byId.set(row.id, row);
    }
    return byId;
  };
  return {
    get: (id: T["id"]) => index().get(id),
    set: (row: T) => {
      const id = row.id;
      const map = index();
      if (!structuralChange) {
        const existing = map.get(id);
        if (existing === undefined) {
          structuralChange = true;
        } else if (singleId === BATCH_UNSET) {
          singleId = id;
          singlePrevRow = existing;
          singleNextRow = row;
        } else if (singleId === id) {
          singleNextRow = row;
        } else {
          singleId = BATCH_MULTIPLE;
        }
      }
      map.set(id, row);
      changed = true;
    },
    remove: (id: T["id"]) => {
      if (index().delete(id)) {
        changed = true;
        structuralChange = true;
      }
    },
    finish: () => {
      if (!changed) return rows;
      const next = Array.from(index().values());
      if (
        onSingleReplace !== undefined &&
        !structuralChange &&
        singleId !== BATCH_UNSET &&
        singleId !== BATCH_MULTIPLE &&
        singlePrevRow !== undefined &&
        singleNextRow !== undefined &&
        next.length === rows.length
      ) {
        const rowIndex = rows.indexOf(singlePrevRow);
        if (rowIndex !== -1 && next[rowIndex] === singleNextRow) {
          onSingleReplace(rows, next, rowIndex, singlePrevRow, singleNextRow);
        }
      }
      return next;
    },
  };
}

export type ShellStreamEvent = Extract<
  OrchestrationV2ShellStreamItem,
  { readonly sequence: number }
>;

function hasSingleRowEvent(events: ReadonlyArray<ShellStreamEvent>): boolean {
  const changesRow = (event: ShellStreamEvent) => event.kind !== "cursor";
  const first = events.findIndex(changesRow);
  return first !== -1 && first === events.findLastIndex(changesRow);
}

/** Apply ordered deltas and report if a patch arrived for a thread absent from the local snapshot. */
export function applyShellStreamEventsWithStatus(
  snapshot: OrchestrationV2ShellSnapshot,
  events: ReadonlyArray<ShellStreamEvent>,
): {
  readonly snapshot: OrchestrationV2ShellSnapshot;
  readonly missingPatchTarget: boolean;
} {
  if (events.length === 1 || hasSingleRowEvent(events)) {
    let current = snapshot;
    for (const event of events) {
      const next = applySingleShellStreamEvent(current, event);
      if (next.missingPatchTarget) return { snapshot: current, missingPatchTarget: true };
      current = next.snapshot;
    }
    return { snapshot: current, missingPatchTarget: false };
  }
  const projects = batchRows(snapshot.projects);
  const threads = batchRows(snapshot.threads, linkThreadShellReplacement);
  const archivedThreads = batchRows(snapshot.archivedThreads);
  let sequence = snapshot.snapshotSequence;
  let missingPatchTarget = false;
  for (const event of events) {
    if (event.sequence <= sequence) continue;
    switch (event.kind) {
      case "cursor":
        break;
      case "project.updated": {
        const previous = projects.get(event.project.id);
        const project = retainRepositoryIdentity(previous, event.project);
        if (previous !== undefined && sameData(previous, project)) break;
        projects.set(project);
        break;
      }
      case "project.removed":
        projects.remove(event.projectId);
        break;
      case "thread.updated": {
        const id = event.thread.id;
        if (event.location === "active") {
          const previous = threads.get(id);
          if (previous !== undefined && sameData(previous, event.thread)) break;
          threads.set(event.thread);
        } else {
          threads.remove(id);
        }
        // Legacy archive deltas remove rows from the shell; the archive is queried separately.
        archivedThreads.remove(id);
        break;
      }
      case "thread.patched": {
        const id = event.threadId;
        if (event.location === "active") {
          const previous = threads.get(id);
          if (previous === undefined) {
            missingPatchTarget = true;
            break;
          }
          const patched = applyShellStreamThreadPatch(previous, event.patch);
          if (patched !== previous) threads.set(patched);
        } else {
          threads.remove(id);
        }
        archivedThreads.remove(id);
        break;
      }
      case "thread.removed":
        threads.remove(event.threadId);
        archivedThreads.remove(event.threadId);
        break;
      default:
        continue;
    }
    if (missingPatchTarget) break;
    sequence = event.sequence;
  }
  if (sequence === snapshot.snapshotSequence) {
    return { snapshot, missingPatchTarget };
  }
  return {
    snapshot: {
      ...snapshot,
      snapshotSequence: sequence,
      projects: projects.finish(),
      threads: threads.finish(),
      archivedThreads: archivedThreads.finish(),
    },
    missingPatchTarget,
  };
}

/** Apply ordered deltas with one index and at most one new array per collection. */
export function applyShellStreamEvents(
  snapshot: OrchestrationV2ShellSnapshot,
  events: ReadonlyArray<ShellStreamEvent>,
): OrchestrationV2ShellSnapshot {
  return applyShellStreamEventsWithStatus(snapshot, events).snapshot;
}
