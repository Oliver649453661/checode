import { isListedThreadLineage, type OrchestrationV2ThreadProjection } from "@cheche/contracts";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@cheche/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@cheche/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import { compareSemverVersions, parseSemver } from "@cheche/shared/semver";
import {
  piBackgroundCompactionTriggerTokens,
  resolvePiCompactionPoint,
} from "@cheche/provider-pi/server";

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;

export { resolveBackgroundCompactionEnabled as backgroundCompactionEnabled } from "@cheche/contracts";

export const BACKGROUND_COMPACT_PREFIX = "server:background-compact:";

export function backgroundCompactionThreshold(
  driver: string,
  usage: {
    readonly autoCompactThreshold?: number | undefined;
    readonly maxTokens?: number | null | undefined;
  },
): number | null {
  const max = usage.maxTokens;
  const point =
    usage.autoCompactThreshold ??
    (driver === "pi" ? resolvePiCompactionPoint({ contextWindow: max ?? 0 }) : max);
  if (point == null || !Number.isSafeInteger(point) || point <= 0) return null;
  switch (driver) {
    case "pi":
      return piBackgroundCompactionTriggerTokens(point);
    case "codex":
      return Math.max(1, Math.floor(point * 0.85));
    // Claude and OpenCode manage precomputation in their own processes.
    default:
      return null;
  }
}

export function codexBackgroundCompactionConfig(input: {
  readonly enabled: boolean;
  readonly version?: string;
  readonly config?: Readonly<Record<string, unknown>>;
}) {
  if (
    !input.enabled ||
    !input.version ||
    !parseSemver(input.version) ||
    compareSemverVersions(input.version, "0.163.0") < 0
  )
    return undefined;
  return {
    "features.async_compaction":
      input.config && input.config.model_auto_compact_token_limit == null
        ? { enabled: true, model_async_compact_threshold_percent: 85 }
        : true,
    suppress_unstable_features_warning: true,
  };
}

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

/**
 * When an idle Claude thread should compact, or null when it should not. The
 * window ends when the prompt cache of Claude's last request expires (1h on
 * subscriptions, 5m on API keys); compacting after that pays a full uncached
 * read.
 */
export function idleCompactionWindow(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
  background = false,
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
} | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  if (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this Claude session.
  if (
    providerThread === undefined ||
    (!background && providerThread.driver !== "claudeAgent") ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    // The prompt cache is per model, so compacting on a newly selected model reads cold.
    latestRun.modelSelection.model !== thread.modelSelection.model
  )
    return null;
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const usage = usages[0];
  if (!usage) return null;
  if (background) {
    const threshold = backgroundCompactionThreshold(providerThread.driver, usage);
    if (threshold === null || usage.usedTokens < threshold) return null;
    return { runId: latestRun.id, startMs: nowMs, endMs: Infinity };
  }
  if (usage.usedTokens < MIN_CONTEXT_TOKENS) return null;
  // A request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache. Treat it as unknown and skip.
  const expiresAt = usage.promptCacheExpiresAt;
  const endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return { runId: latestRun.id, startMs: endMs - LEAD_MS, endMs };
}
