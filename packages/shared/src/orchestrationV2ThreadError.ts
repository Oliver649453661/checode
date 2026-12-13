import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";

type ErrorTurnItem = Extract<OrchestrationV2TurnItem, { type: "error" }>;
/** Only error items are read, so callers may pass items stripped of other fields. */
type FailureScanTurnItem =
  | ErrorTurnItem
  | { readonly type: Exclude<OrchestrationV2TurnItem["type"], "error"> };

export function latestRootProviderFailure(
  run: OrchestrationV2Run | null,
  turnItems: ReadonlyArray<FailureScanTurnItem>,
): OrchestrationV2ProviderFailure | null {
  return latestRootProviderFailureItem(run, turnItems)?.failure ?? null;
}

export function latestRootProviderFailureItem(
  run: OrchestrationV2Run | null,
  turnItems: ReadonlyArray<FailureScanTurnItem>,
): ErrorTurnItem | null {
  if (run?.status !== "failed") return null;
  let latest: ErrorTurnItem | null = null;
  for (const item of turnItems) {
    if (
      item.type !== "error" ||
      item.status !== "failed" ||
      item.runId !== run.id ||
      item.nodeId !== run.rootNodeId
    )
      continue;
    if (
      latest === null ||
      DateTime.toEpochMillis(item.updatedAt) > DateTime.toEpochMillis(latest.updatedAt) ||
      (DateTime.toEpochMillis(item.updatedAt) === DateTime.toEpochMillis(latest.updatedAt) &&
        (item.ordinal > latest.ordinal || (item.ordinal === latest.ordinal && item.id > latest.id)))
    ) {
      latest = item;
    }
  }
  return latest;
}

export function threadErrorSummary(
  failure: OrchestrationV2ProviderFailure | null,
  sessionError: string | null,
) {
  const currentFailure =
    sessionError !== null && sessionError !== failure?.message ? null : failure;
  return {
    usageLimitResetAt:
      currentFailure?.class === "usage_limit" ? (currentFailure.resetAt ?? null) : null,
    lastError: sessionError ?? failure?.message ?? null,
    lastErrorClass: currentFailure?.class ?? null,
    lastErrorCode: currentFailure?.code ?? null,
  };
}

export function latestExecutedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  let lastEnd = -Infinity;
  for (const run of runs) {
    if (run.status === "queued") continue;
    if (run.status === "cancelled" && run.startedAt === null) continue;
    const end = completionTime(run);
    if (latest === null || end > lastEnd || (end === lastEnd && run.ordinal > latest.ordinal)) {
      latest = run;
      lastEnd = end;
    }
  }
  return latest;
}

/**
 * Work started now would run in the project checkout, not the worktree the thread asked for. A
 * failed or interrupted setup leaves the request standing until a worktree exists or later work
 * has run past it.
 */
export function orchestrationV2WorktreePending(
  worktreePath: string | null,
  runs: ReadonlyArray<OrchestrationV2Run>,
): boolean {
  if (worktreePath !== null) return false;
  const latest = latestExecutedRun(runs);
  return (
    (latest?.status === "preparing" ||
      latest?.status === "failed" ||
      latest?.status === "interrupted") &&
    latest.startedAt === null &&
    latest.workspacePreparation?.type === "worktree"
  );
}

function completionTime(run: Pick<OrchestrationV2Run, "completedAt">): number {
  return run.completedAt ? DateTime.toEpochMillis(run.completedAt) : Infinity;
}

/** Held queues can execute out of ordinal order; unfinished runs count as latest. */
export function runRanAfter(
  run: Pick<OrchestrationV2Run, "ordinal" | "completedAt">,
  other: Pick<OrchestrationV2Run, "ordinal" | "completedAt">,
): boolean {
  const end = completionTime(run);
  const otherEnd = completionTime(other);
  return end === otherEnd ? run.ordinal > other.ordinal : end > otherEnd;
}

export function usageLimitBlockedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<FailureScanTurnItem>,
  sessionError: string | null,
): OrchestrationV2Run | null {
  const executed = latestExecutedRun(runs);
  if (executed?.status !== "failed") return null;
  const summary = threadErrorSummary(latestRootProviderFailure(executed, turnItems), sessionError);
  return summary.lastErrorClass === "usage_limit" ? executed : null;
}

/** Retains a limited run's outcome when higher-ordinal runs never started. */
export function usageLimitRunPresentedAsLatest(
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<FailureScanTurnItem>,
  sessionError: string | null,
): OrchestrationV2Run | null {
  const blocked = usageLimitBlockedRun(runs, turnItems, sessionError);
  return blocked !== null && runs.some((run) => run.ordinal > blocked.ordinal) ? blocked : null;
}

export function latestUnheldRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
): OrchestrationV2Run | null {
  let latest: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.status === "queued" && run.queueHeld === true) continue;
    if (latest === null || run.ordinal > latest.ordinal) latest = run;
  }
  if (latest === null || !cancelledBeforeStart(latest)) return latest;

  // Steering can cancel a queued turn before it starts. Such a cancellation is hidden
  // when a lower ordinal was still running at that instant. The first ordinal with the
  // latest end time is itself visible and hides every later pre-start cancellation.
  // This also works for out-of-order history pages, without rescanning per cancellation.
  let boundary = latest;
  let lastEnd = completionTime(latest);
  let ordinary: OrchestrationV2Run | null = null;
  for (const run of runs) {
    if (run.status === "queued" && run.queueHeld === true) continue;
    if (!cancelledBeforeStart(run) && (ordinary === null || run.ordinal > ordinary.ordinal)) {
      ordinary = run;
    }
    if (run.status === "queued") continue;
    const end = completionTime(run);
    if (end > lastEnd || (end === lastEnd && run.ordinal < boundary.ordinal)) {
      boundary = run;
      lastEnd = end;
    }
  }
  if (ordinary !== null && ordinary.ordinal > boundary.ordinal) return ordinary;

  // Preserve the first visible row if overlapping pages supplied the same ordinal twice.
  let priorEnd = -Infinity;
  for (const run of runs) {
    if (run.ordinal < boundary.ordinal && run.status !== "queued") {
      priorEnd = Math.max(priorEnd, completionTime(run));
    }
  }
  for (const run of runs) {
    if (run.ordinal !== boundary.ordinal || (run.status === "queued" && run.queueHeld === true))
      continue;
    if (!cancelledBeforeStart(run) || completionTime(run) > priorEnd) return run;
  }
  return boundary;
}

function cancelledBeforeStart(run: OrchestrationV2Run): boolean {
  return run.status === "cancelled" && run.startedAt === null && !!run.completedAt;
}
