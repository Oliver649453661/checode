import type { EnvironmentId } from "@cheche/contracts";
import { mFallback, msg, type M } from "gt-i18n";

import type { EnvironmentThreadShell } from "./models.ts";
import { effectiveSnoozed } from "./threadSettled.ts";
import { isValidPinOrderKey } from "@cheche/shared/pinOrderKey";
import {
  activeSortKeys,
  generateSpreadPinOrderKeys,
  pinnedSortKeys,
  pinOrderKeyBetween,
  planPinnedReorder,
} from "./threadSort.ts";

export type ThreadMoveDestination =
  | "up"
  | "down"
  | {
      readonly targetId: string | null;
      readonly section?: "pinned" | "active" | "settled";
      readonly placement: "before" | "after";
    };

export function threadOrderAfterMove(
  orderedIds: readonly string[],
  movedId: string,
  destination: ThreadMoveDestination,
): string[] | null {
  if (typeof destination === "object" && destination.section === "settled") return null;
  const from = orderedIds.indexOf(movedId);
  if (from < 0 && (typeof destination === "string" || destination.section === undefined))
    return null;
  const result = orderedIds.filter((id) => id !== movedId);
  let to: number;
  if (typeof destination === "string") {
    to = from + (destination === "up" ? -1 : 1);
    if (to < 0 || to >= orderedIds.length) return null;
  } else {
    if (destination.targetId === null) {
      if (destination.section === undefined) return null;
      to = destination.placement === "before" ? 0 : result.length;
    } else {
      const target = result.indexOf(destination.targetId);
      if (target < 0) return null;
      to = target + (destination.placement === "after" ? 1 : 0);
    }
  }
  if (to === from) return null;
  result.splice(to, 0, movedId);
  return result;
}

export type OrderRow = Pick<
  EnvironmentThreadShell,
  | "id"
  | "environmentId"
  | "pinOrderKey"
  | "activeOrderKey"
  | "createdAt"
  | "unsettledAt"
  | "pinnedAt"
> &
  // A group member's move is dated, so it does not drag members created before it.
  Partial<Pick<EnvironmentThreadShell, "activeOrderAt">> &
  Partial<Pick<EnvironmentThreadShell, "group">>;

/**
 * The list keeps a group's members together at its first member's place, so
 * Move up and Move down step over a whole group instead of one of its rows.
 */
function resolveStep(
  ordered: readonly OrderRow[],
  movedId: string,
  direction: ThreadMoveDestination,
  index = ordered.findIndex((row) => rowId(row) === movedId),
): { readonly movedId: string; readonly destination: ThreadMoveDestination } | null {
  if (typeof direction !== "string") return { movedId, destination: direction };
  if (index < 0) return null;
  const groupAt = (at: number) => ordered[at]?.group?.id;
  const lead = (at: number) => {
    let start = at;
    while (groupAt(start) !== undefined && groupAt(start - 1) === groupAt(start)) start -= 1;
    return start;
  };
  const group = groupAt(index);
  if (direction === "up") {
    if (index === 0) return null;
    const above = group !== undefined && groupAt(index - 1) === group ? index - 1 : lead(index - 1);
    const targetId = rowId(ordered[above]!);
    return above === index - 1
      ? { movedId, destination: "up" }
      : { movedId, destination: { targetId, placement: "before" } };
  }
  const next = ordered[index + 1];
  if (next === undefined) return null;
  if (group !== undefined) {
    // The group stays at its first member's place: a row moving into the lead takes it.
    if (groupAt(index + 1) === group)
      return lead(index) === index
        ? { movedId: rowId(next), destination: "up" }
        : { movedId, destination: "down" };
    return {
      movedId: rowId(next),
      destination: { targetId: rowId(ordered[lead(index)]!), placement: "before" },
    };
  }
  let last = index + 1;
  while (groupAt(last) !== undefined && groupAt(last + 1) === groupAt(last)) last += 1;
  return last === index + 1
    ? { movedId, destination: "down" }
    : { movedId, destination: { targetId: rowId(ordered[last]!), placement: "after" } };
}

export interface PendingThreadOrder {
  readonly section: "pinned" | "active";
  readonly orderedIds: readonly string[];
  readonly before: ReadonlyMap<string, ReturnType<typeof savedOrder>>;
  readonly assignments: ReadonlyMap<string, string>;
  readonly confirmed: ReadonlySet<string>;
  readonly commandsComplete: boolean;
}

function rowId(row: OrderRow): string {
  return `${row.environmentId}:${row.id}`;
}

function storedKey(row: OrderRow, section: PendingThreadOrder["section"]) {
  return (section === "pinned" ? row.pinOrderKey : row.activeOrderKey) ?? null;
}

/** What a row saves: our own writes change only `key`, so any other difference is external. */
function savedOrder(row: OrderRow, section: PendingThreadOrder["section"]) {
  return {
    key: storedKey(row, section),
    anchor: section === "pinned" ? (row.pinnedAt ?? "") : (row.unsettledAt ?? row.createdAt),
    group: row.group?.id ?? null,
  };
}

/** Each row's sort key. Grouped rows depend on their group, hence the whole list. */
function sortKeys(
  rows: readonly OrderRow[],
  section: PendingThreadOrder["section"],
  context: readonly OrderRow[] = rows,
): ReadonlyMap<OrderRow, string | null> {
  return section === "active" ? activeSortKeys(rows, undefined, context) : pinnedSortKeys(rows);
}

export function createThreadMovePlanner(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
}) {
  const orderedIds = input.ordered.map(rowId);
  // Hidden rows keep their stored key: only stored keys can collide with a write.
  const keysById = new Map([
    ...(input.allThreads ?? input.ordered).map(
      (row) => [rowId(row), storedKey(row, input.section)] as const,
    ),
    ...[...sortKeys(input.ordered, input.section, input.allThreads)].map(
      ([row, key]) => [rowId(row), key] as const,
    ),
  ]);
  const writableIds = new Set(
    (input.allThreads ?? input.ordered)
      .filter((row) => input.reorderableEnvironmentIds.has(row.environmentId))
      .map(rowId),
  );
  return (movedId: string, direction: ThreadMoveDestination) => {
    if (!writableIds.has(movedId)) return null;
    const step = resolveStep(input.ordered, movedId, direction);
    if (step === null) return null;
    const nextIds = threadOrderAfterMove(orderedIds, step.movedId, step.destination);
    if (nextIds === null) return null;
    const assignments = planPinnedReorder({ orderedIds: nextIds, keysById, movedId: step.movedId });
    return assignments === null ||
      assignments.length === 0 ||
      assignments.some((assignment) => !writableIds.has(assignment.id))
      ? null
      : assignments;
  };
}

export interface ThreadMoveAvailability {
  readonly canMoveUp: boolean;
  readonly canMoveDown: boolean;
}

/** Compute per section; per-card planner probes make minute ticks quadratic. */
export function computeThreadMoveAvailability(input: {
  readonly ordered: readonly OrderRow[];
  readonly allThreads?: readonly OrderRow[];
  readonly section: PendingThreadOrder["section"];
  readonly reorderableEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly pendingOrder?: PendingThreadOrder | null;
}): Map<string, ThreadMoveAvailability> {
  const result = new Map<string, ThreadMoveAvailability>();
  if (input.pendingOrder != null) return result;
  const rows = input.ordered;
  if (rows.length < 2) {
    for (const row of rows) result.set(rowId(row), { canMoveUp: false, canMoveDown: false });
    return result;
  }
  const len = rows.length;
  const orderedIds = new Array<string>(len);
  const indexById = new Map<string, number>();
  const writableRow = new Array<boolean>(len);
  for (let i = 0; i < len; i += 1) {
    const row = rows[i]!;
    const id = rowId(row);
    indexById.set(id, i);
    orderedIds[i] = id;
    writableRow[i] = input.reorderableEnvironmentIds.has(row.environmentId);
  }
  const derivedKeys = sortKeys(rows, input.section, input.allThreads);
  const currentKeys = new Array<string | null>(len);
  const validCurrentKey = new Array<boolean>(len);
  for (let i = 0; i < len; i += 1) {
    const key = derivedKeys.get(rows[i]!) ?? null;
    currentKeys[i] = key;
    validCurrentKey[i] = key !== null && isValidPinOrderKey(key);
  }
  const reservedKeys = new Set<string>();
  const allRows = input.allThreads;
  if (allRows !== undefined && allRows !== rows) {
    for (let i = 0; i < allRows.length; i += 1) {
      const row = allRows[i]!;
      const key = storedKey(row, input.section);
      if (key !== null && !indexById.has(rowId(row))) reservedKeys.add(key);
    }
  }
  const hasReserved = reservedKeys.size > 0;
  // Swaps affect at most two positions; precomputed totals allow constant-size availability checks.
  const midpoints = hasReserved ? new Map<string, string | null>() : null;
  const fastPathAvailable = (beforeIndex: number, afterIndex: number): boolean => {
    const beforeKey = beforeIndex < 0 ? null : currentKeys[beforeIndex]!;
    const afterKey = afterIndex >= len ? null : currentKeys[afterIndex]!;
    if (beforeIndex >= 0 && !validCurrentKey[beforeIndex]) return false;
    if (afterIndex < len && !validCurrentKey[afterIndex]) return false;
    if (afterKey !== null && (beforeKey ?? "") >= afterKey) return false;
    if (!hasReserved) return true;
    const memoKey = `${beforeKey ?? ""}\u0000${afterKey ?? ""}`;
    const cached = midpoints!.get(memoKey);
    if (cached !== undefined) return cached !== null;
    let key = pinOrderKeyBetween(beforeKey, afterKey);
    while (key !== null && reservedKeys.has(key)) key = pinOrderKeyBetween(key, afterKey);
    midpoints!.set(memoKey, key);
    return key !== null;
  };
  // Compute spread baseline lazily so sections resolved on the fast path avoid key generation.
  let spreadKeys: string[] | null = null;
  let baselineWrites = 0;
  let baselineUnwritableWrites = 0;
  const ensureSpreadBaseline = () => {
    if (spreadKeys !== null) return spreadKeys;
    const rawSpread = generateSpreadPinOrderKeys(orderedIds.length + reservedKeys.size);
    const nextSpread: string[] = [];
    for (
      let index = 0;
      index < rawSpread.length && nextSpread.length < orderedIds.length;
      index += 1
    ) {
      const key = rawSpread[index]!;
      if (!reservedKeys.has(key)) nextSpread.push(key);
    }
    spreadKeys = nextSpread;
    for (let position = 0; position < orderedIds.length; position += 1) {
      if (currentKeys[position] === spreadKeys[position]) continue;
      baselineWrites += 1;
      if (!writableRow[position]) baselineUnwritableWrites += 1;
    }
    return spreadKeys;
  };
  const rewriteViableRange = (from: number, to: number): boolean => {
    const spread = ensureSpreadBaseline();
    const lo = from < to ? from : to;
    const hi = from < to ? to : from;
    if (baselineUnwritableWrites > hi - lo + 1) return false;
    let writes = baselineWrites;
    let unwritableWrites = baselineUnwritableWrites;
    for (let position = lo; position <= hi; position += 1) {
      const targetKey = spread[position]!;
      if (currentKeys[position] !== targetKey) {
        writes -= 1;
        if (!writableRow[position]) unwritableWrites -= 1;
      }
      const source = position === to ? from : to < from ? position - 1 : position + 1;
      if (currentKeys[source] !== targetKey) {
        writes += 1;
        if (!writableRow[source]) unwritableWrites += 1;
      }
    }
    return writes > 0 && unwritableWrites === 0;
  };
  // Precompute contiguous group spans so group-stepping moves resolve in O(1).
  let groupLead: number[] | null = null;
  let groupTail: number[] | null = null;
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index]!.group !== undefined && rows[index]!.group !== null) {
      groupLead = new Array<number>(rows.length);
      groupTail = new Array<number>(rows.length);
      for (let i = 0; i < rows.length; i += 1) {
        const gid = rows[i]!.group?.id;
        groupLead[i] =
          gid !== undefined && i > 0 && rows[i - 1]!.group?.id === gid ? groupLead[i - 1]! : i;
      }
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const gid = rows[i]!.group?.id;
        groupTail[i] =
          gid !== undefined && i + 1 < rows.length && rows[i + 1]!.group?.id === gid
            ? groupTail[i + 1]!
            : i;
      }
      break;
    }
  }
  const moveAvailable = (index: number, towardUp: boolean): boolean => {
    let from: number;
    let to: number;
    if (towardUp) {
      if (index === 0) return false;
      from = index;
      if (groupLead !== null) {
        const group = rows[index]!.group?.id;
        to =
          group !== undefined && rows[index - 1]!.group?.id === group
            ? index - 1
            : groupLead[index - 1]!;
      } else {
        to = index - 1;
      }
    } else {
      if (index + 1 >= rows.length) return false;
      if (groupLead !== null && groupTail !== null) {
        const group = rows[index]!.group?.id;
        if (group !== undefined) {
          if (rows[index + 1]!.group?.id === group) {
            if (groupLead[index] === index) {
              from = index + 1;
              to = index;
            } else {
              from = index;
              to = index + 1;
            }
          } else {
            from = index + 1;
            to = groupLead[index]!;
          }
        } else {
          from = index;
          to = groupTail[index + 1]!;
        }
      } else {
        from = index;
        to = index + 1;
      }
    }
    const beforeIndex = to < from ? to - 1 : to;
    const afterIndex = to < from ? to : to + 1;
    if (fastPathAvailable(beforeIndex, afterIndex)) return writableRow[from]!;
    return rewriteViableRange(from, to);
  };
  const denied = { canMoveUp: false, canMoveDown: false };
  for (let index = 0; index < len; index += 1) {
    const movedId = orderedIds[index]!;
    if (!writableRow[index]) {
      result.set(movedId, denied);
      continue;
    }
    result.set(movedId, {
      canMoveUp: moveAvailable(index, true),
      canMoveDown: moveAvailable(index, false),
    });
  }
  return result;
}

export function createPendingThreadOrder(input: {
  readonly section: PendingThreadOrder["section"];
  readonly ordered: readonly OrderRow[];
  readonly movedId: string;
  readonly direction: ThreadMoveDestination;
  readonly assignments: readonly { readonly id: string; readonly orderKey: string }[];
}): PendingThreadOrder {
  const step = resolveStep(input.ordered, input.movedId, input.direction);
  const orderedIds =
    step && threadOrderAfterMove(input.ordered.map(rowId), step.movedId, step.destination);
  if (!orderedIds) throw new Error("Cannot begin an invalid thread move");
  return {
    section: input.section,
    orderedIds,
    // Grouped rows' sort keys move when another member saves, so the hold tracks saved keys.
    before: new Map(input.ordered.map((row) => [rowId(row), savedOrder(row, input.section)])),
    assignments: new Map(input.assignments.map(({ id, orderKey }) => [id, orderKey])),
    confirmed: new Set(),
    commandsComplete: false,
  };
}

/** Receipts and shell updates arrive independently. Only our own key writes
 * may pass through the hold; membership and other arrangement changes win. */
export function reconcilePendingThreadOrder(
  pending: PendingThreadOrder,
  ordered: readonly OrderRow[],
): PendingThreadOrder | null {
  if (ordered.length !== pending.before.size) return null;
  const confirmed = new Set(pending.confirmed);
  for (const row of ordered) {
    const id = rowId(row);
    const before = pending.before.get(id);
    const current = savedOrder(row, pending.section);
    if (before === undefined || current.anchor !== before.anchor || current.group !== before.group)
      return null;
    const assigned = pending.assignments.get(id);
    if (assigned !== undefined && current.key === assigned) confirmed.add(id);
    else if (current.key !== before.key || confirmed.has(id)) return null;
  }
  if (pending.commandsComplete && confirmed.size === pending.assignments.size) return null;
  return confirmed.size === pending.confirmed.size ? pending : { ...pending, confirmed };
}

export function applyPendingThreadOrder<T extends OrderRow>(
  rows: readonly T[],
  section: PendingThreadOrder["section"],
  pending: PendingThreadOrder | null | undefined,
): T[] {
  if (pending == null || pending.section !== section) return [...rows];
  const rank = new Map(pending.orderedIds.map((id, index) => [id, index]));
  return [...rows].sort(
    (left, right) => (rank.get(rowId(left)) ?? Infinity) - (rank.get(rowId(right)) ?? Infinity),
  );
}

export function threadDropLifecycle(
  thread: EnvironmentThreadShell,
  section: "pinned" | "active",
  now: string,
) {
  if (section === "pinned") return { pin: true, unpin: false, unsettle: false, unsnooze: false };
  return {
    pin: false,
    unpin: thread.pinnedAt != null,
    unsettle: thread.settledOverride === "settled",
    unsnooze: effectiveSnoozed(thread, { now }),
  };
}

export type ThreadDragSection = "pinned" | "active" | "snoozed" | "settled";

export function threadDragAction(
  source: ThreadDragSection,
  destination: ThreadDragSection,
  resolve: M = mFallback,
) {
  if (destination === "snoozed") return null;
  if (destination === "settled")
    return source === "settled" ? null : resolve(msg({ context: "verb, thread action" })`Settle`);
  if (source === destination) return resolve(msg({ context: "verb, thread action" })`Reorder`);
  if (destination === "pinned") return resolve(msg({ context: "verb, thread action" })`Pin`);
  if (source === "pinned") return resolve(msg({ context: "verb, thread action" })`Unpin`);
  if (source === "settled") return resolve(msg({ context: "verb, thread action" })`Unsettle`);
  return resolve(msg({ context: "verb, thread action" })`Unsnooze`);
}
