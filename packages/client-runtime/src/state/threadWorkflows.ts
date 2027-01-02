import {
  type ChatAttachment,
  type CommandId,
  type ThreadId,
  type ThreadSendAllQueuedInput,
  isCompactionCommandMessage,
  type OrchestrationV2ProviderCapabilities,
} from "@cheche/contracts";
import { modelSelectionsEqual } from "@cheche/shared/model";
import { isSlashCommand } from "@cheche/shared/composerTrigger";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { compactionBlocksSteering } from "./composerDispatch.ts";
import type { ThreadStructure } from "./models.ts";

type Projection = ThreadStructure;
type Run = Projection["runs"][number];
type Message = Projection["messages"][number];
type ProviderSession = Projection["providerSessions"][number];

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>(["preparing", "starting", "running", "waiting"]);
const MERGE_BACK_RUN_STATUSES = new Set<Run["status"]>(["waiting", "completed"]);
const PROVIDER_WORKING_RUN_STATUSES = new Set<Run["status"]>(["preparing", "starting", "running"]);
/** The server forks only from a run in one of these; `waiting` is provider-finished. */
const FORKABLE_RUN_STATUSES = new Set<Run["status"]>([
  "waiting",
  "completed",
  "interrupted",
  "failed",
  "cancelled",
]);

export interface QueuedThreadRun {
  readonly run: Run;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly messageId: Message["id"];
  readonly context?: Message["context"];
  /** After Stop the server still moves a queued command first, but rejects a steer. */
  readonly stopBlocksPromotion: boolean;
  /** Carries the attribution a sent message shows: automation, agent sender, or guest. */
  readonly message?: Message;
}

export interface ThreadQueueWorkflowState {
  readonly activeRun: Run | null;
  readonly queuedRuns: ReadonlyArray<QueuedThreadRun>;
  readonly isHeld: boolean;
  readonly holdReason?: Run["queueHoldReason"];
  readonly canPromoteToSteer: boolean;
  /** The active run is a compaction, so promoting a queued message stops it instead of steering. */
  readonly promoteSkipsCompaction: boolean;
  readonly canSendNow: boolean;
  readonly canSendAllQueued?: boolean;
}

export function resolveActiveThreadRun(projection: Pick<Projection, "runs">): Run | null {
  return projection.runs.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status)) ?? null;
}

/**
 * A successfully finished provider turn remains in `waiting` while its
 * checkpoint is captured. Keep that newest turn available for merge-back
 * instead of falling through to an older fully checkpointed run.
 */
export function resolveLatestMergeBackRun(projection: Projection): Run | null {
  const latestProviderFinishedRun = projection.runs.reduce<Run | null>(
    (latest, run) =>
      MERGE_BACK_RUN_STATUSES.has(run.status) && (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  if (latestProviderFinishedRun === null) return null;

  const hasNewerActiveRun = projection.runs.some(
    (run) =>
      run.ordinal > latestProviderFinishedRun.ordinal &&
      PROVIDER_WORKING_RUN_STATUSES.has(run.status),
  );
  return hasNewerActiveRun ? null : latestProviderFinishedRun;
}

/** A fork was merged into this thread and the next message sent here will deliver its context. */
export function hasPendingMergeBack(
  threadId: ThreadId | undefined,
  contextTransfers: Projection["contextTransfers"] | undefined,
): boolean {
  return (
    contextTransfers?.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.status === "pending" &&
        transfer.targetThreadId === threadId &&
        // The server records an error on a transfer the next message cannot deliver.
        transfer.error === null,
    ) ?? false
  );
}

function resolveThreadProviderSession(
  projection: Projection,
  activeRun = resolveActiveThreadRun(projection),
): ProviderSession | null {
  const providerThreadId = activeRun?.providerThreadId ?? projection.thread.activeProviderThreadId;
  const activeProviderThread =
    providerThreadId === null
      ? null
      : (projection.providerThreads.find((thread) => thread.id === providerThreadId) ?? null);
  const attachedProviderThread =
    activeProviderThread ??
    projection.providerThreads.find(
      (thread) => thread.appThreadId === projection.thread.id && thread.providerSessionId !== null,
    ) ??
    null;
  const sessionId = attachedProviderThread?.providerSessionId ?? null;
  if (sessionId !== null) {
    return projection.providerSessions.find((session) => session.id === sessionId) ?? null;
  }
  return (
    projection.providerSessions.findLast(
      (session) => session.status !== "stopped" && session.status !== "error",
    ) ?? null
  );
}

export function threadSteersDuringCompaction(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  return (
    resolveThreadProviderSession(projection)?.capabilities.turns.activeSteeringDuringCompaction ===
    true
  );
}

function supportsSteering(turns: OrchestrationV2ProviderCapabilities["turns"]): boolean {
  return (
    turns.supportsActiveSteering ||
    (turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
  );
}

// The composer and queue controls ask the same question of the same immutable items.
const lastStopQuery = new WeakMap<
  Projection["turnItems"],
  {
    readonly runId: Run["id"];
    readonly requested: boolean;
  }
>();

/** The server rejects a steer into a run that Stop has reached, though the run still reads as running. */
export function runStopRequested(
  projection: Pick<Projection, "turnItems"> | null | undefined,
  runId: Run["id"] | null | undefined,
): boolean {
  if (projection == null || runId == null) return false;
  const { turnItems } = projection;
  const cached = lastStopQuery.get(turnItems);
  if (cached?.runId === runId) return cached.requested;
  const requested = turnItems.some(
    (item) =>
      item.type === "run_interrupt_request" && item.runId === runId && item.status !== "cancelled",
  );
  lastStopQuery.set(turnItems, { runId, requested });
  return requested;
}

export function threadCanSteer(
  projection: Projection | null,
  input: {
    readonly compactCommandIsActive: boolean;
    readonly compactionRunning: boolean;
    readonly activeRunId: Run["id"] | null | undefined;
  },
): boolean {
  const turns = projection && resolveThreadProviderSession(projection)?.capabilities.turns;
  // A steer submitted before the session attaches can wait for its provider turn.
  if (turns && !supportsSteering(turns)) return false;
  if (runStopRequested(projection, input.activeRunId)) return false;
  return !compactionBlocksSteering({
    compactCommandIsActive: input.compactCommandIsActive,
    compactionRunning: input.compactionRunning,
    steersDuringCompaction: turns?.activeSteeringDuringCompaction === true,
    run: projection?.runs.find((run) => run.id === input.activeRunId),
    messages: projection?.messages,
  });
}

export function threadSupportsProviderHandoff(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  const session = resolveThreadProviderSession(projection);
  if (session !== null) {
    return session.capabilities.sessions.supportsProviderSwitchingViaHandoff;
  }
  if (resolveActiveThreadRun(projection) !== null) return false;
  if (projection.thread.historyOrigin === "v1_import" || projection.runs.length === 0) return true;

  // Detaching a stopped session removes it from the projection. The server still
  // hands off from saved app history, which needs the source provider thread but
  // not its native ref.
  return projection.providerThreads.some(
    (thread) =>
      thread.id === projection.thread.activeProviderThreadId &&
      thread.appThreadId === projection.thread.id &&
      thread.providerInstanceId === projection.thread.modelSelection.instanceId,
  );
}

interface QueueRuns {
  readonly activeRun: Run | null;
  readonly heldRun: Run | undefined;
  readonly queued: ReadonlyArray<Run>;
}

// The projection replaces its immutable runs array on status, hold and order changes.
// Share just the small queue summary across the composer, count and queue controls.
const queueRunsByHistory = new WeakMap<Projection["runs"], QueueRuns>();

function queueRunsFor(runs: Projection["runs"]): QueueRuns {
  const cached = queueRunsByHistory.get(runs);
  if (cached !== undefined) return cached;

  let activeRun: Run | null = null;
  let heldRun: Run | undefined;
  const queued: Run[] = [];
  for (const run of runs) {
    if (run.status === "queued") {
      queued.push(run);
      if (run.queueHeld && heldRun === undefined) heldRun = run;
    } else if (ACTIVE_RUN_STATUSES.has(run.status)) {
      activeRun = run;
    }
  }
  const summary = { activeRun, heldRun, queued };
  queueRunsByHistory.set(runs, summary);
  return summary;
}

// Message ids are unique. A queued send generally lives at the tail of a long
// conversation. Keep only requested ids, even if a message hasn't arrived yet.
function queuedMessagesFor(queued: ReadonlyArray<Run>, messages: Projection["messages"]) {
  const matches = new Map<Run["userMessageId"], Message | undefined>();
  for (const run of queued) matches.set(run.userMessageId, undefined);
  let missing = matches.size;
  for (let i = messages.length - 1; missing > 0 && i >= 0; i--) {
    const message = messages[i]!;
    if (matches.has(message.id)) {
      matches.set(message.id, message);
      missing--;
    }
  }
  return matches;
}

function userQueue(queued: ReadonlyArray<Run>, messages: Projection["messages"]) {
  const entries: Array<{ run: Run; message: Message | undefined }> = [];
  // Avoid an index for a single pending send, the most common case.
  const matches = queued.length > 1 ? queuedMessagesFor(queued, messages) : null;
  for (const run of queued) {
    const message =
      matches === null
        ? messages.findLast((candidate) => candidate.id === run.userMessageId)
        : matches.get(run.userMessageId);
    if (message?.delegatedCompletion === undefined && message?.notification === undefined) {
      entries.push({ run, message });
    }
  }
  return entries;
}

export function getUserQueuedThreadRuns(
  projection: Pick<Projection, "runs" | "messages">,
): ReadonlyArray<Run> {
  const { queued } = queueRunsFor(projection.runs);
  if (queued.length === 0) return queued;
  return userQueue(queued, projection.messages).map(({ run }) => run);
}

export function deriveThreadQueueWorkflowState(
  projection: Projection,
  resolve: M = mFallback,
): ThreadQueueWorkflowState {
  const { activeRun, heldRun, queued } = queueRunsFor(projection.runs);
  const session = resolveThreadProviderSession(projection, activeRun);
  const capabilities = session?.capabilities.turns;
  const canSteer = capabilities !== undefined && supportsSteering(capabilities);
  const activeMessage =
    activeRun === null
      ? undefined
      : projection.messages.findLast((message) => message.id === activeRun.userMessageId);
  const promoteSkipsCompaction =
    activeMessage !== undefined && isCompactionCommandMessage(activeMessage);
  const hasSteerableProviderTurn =
    activeRun?.status === "running" &&
    activeRun.activeAttemptId !== null &&
    projection.providerTurns.findLast(
      (turn) => turn.runAttemptId === activeRun.activeAttemptId && turn.status === "running",
    ) !== undefined;
  const stopRequested = runStopRequested(projection, activeRun?.id) && !promoteSkipsCompaction;
  const entries = userQueue(queued, projection.messages);
  if (entries.length > 1)
    entries.sort(
      ({ run: left }, { run: right }) =>
        (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
        left.ordinal - right.ordinal,
    );
  const queuedRuns = entries.map(({ run, message }) => {
    return {
      run,
      // A queued guest message shows the guest's words; the agent still gets the attributed text.
      text: message?.context?.guest?.text ?? message?.text ?? resolve(msg("Queued message")),
      attachments: message?.attachments ?? [],
      messageId: run.userMessageId,
      stopBlocksPromotion: stopRequested && !(message !== undefined && isSlashCommand(message)),
      ...(message?.context ? { context: message.context } : {}),
      ...(message ? { message } : {}),
    };
  });

  return {
    activeRun,
    queuedRuns,
    isHeld: heldRun !== undefined,
    canSendAllQueued:
      heldRun === undefined &&
      hasSteerableProviderTurn &&
      capabilities?.supportsActiveSteering === true &&
      !promoteSkipsCompaction &&
      activeRun !== null &&
      projection.thread.archivedAt == null &&
      projection.thread.deletedAt == null &&
      queuedRuns.length >= 2 &&
      modelSelectionsEqual(projection.thread.modelSelection, activeRun.modelSelection) &&
      queuedRuns.every(
        ({ run, message, stopBlocksPromotion, attachments }) =>
          !stopBlocksPromotion &&
          message?.createdBy === "user" &&
          message.scheduledTaskId === undefined &&
          !message.context?.guest &&
          !isSlashCommand(message) &&
          !run.freshContext &&
          !run.outputSchema &&
          !run.steerWhenReadyRunId &&
          (attachments.length === 0 || capabilities.activeSteeringAcceptsAttachments !== false) &&
          (message.followsThreadSelection ||
            modelSelectionsEqual(run.modelSelection, activeRun.modelSelection)),
      ),
    ...(heldRun?.queueHoldReason ? { holdReason: heldRun.queueHoldReason } : {}),
    canSendNow:
      activeRun === null &&
      projection.thread.archivedAt == null &&
      projection.thread.deletedAt == null,
    canPromoteToSteer:
      promoteSkipsCompaction ||
      ((activeRun?.status === "preparing" || activeRun?.status === "starting") &&
        (capabilities === undefined || canSteer)) ||
      (hasSteerableProviderTurn && canSteer),
    promoteSkipsCompaction,
  };
}

/** A batch steers one running turn. A paused queue or a message needing its own turn stays intact. */
export function sendAllQueuedInput(
  workflow: ThreadQueueWorkflowState | null | undefined,
  commandId: CommandId,
): ThreadSendAllQueuedInput | null {
  const target = workflow?.activeRun;
  if (!target || !workflow.canSendAllQueued) return null;
  return {
    commandId,
    threadId: target.threadId,
    targetRunId: target.id,
    queuedRunIds: workflow.queuedRuns.map(({ run }) => run.id),
  };
}

export function queuePauseLabel(reason: Run["queueHoldReason"], resolve: M = mFallback): string {
  switch (reason) {
    case "stopped":
      return resolve(msg("Queue paused after you stopped the turn."));
    case "restart":
      return resolve(msg("Queue paused after restart. Check earlier work before resuming."));
    case "worktree":
      return resolve(msg("Queue paused. Finish setting up the worktree first."));
    case "provider_disabled":
      return resolve(msg("Queue paused. The selected provider is disabled."));
    case "provider_failed":
      return resolve(msg("Queue paused because the provider reported an error."));
    case "usage_limit":
      return resolve(msg("Queue paused. The provider's usage limit was reached."));
    case "background_work":
      return resolve(msg("Queue paused while the previous provider finishes background work."));
    default:
      return resolve(msg("Queue paused"));
  }
}

/** A move inserts before the destination's successor. Null appends, undefined disables. */
export function queuedRunMoves(
  queued: ReadonlyArray<{ readonly run: Pick<Run, "id"> }>,
  index: number,
  resolve: M = mFallback,
) {
  if (queued.length < 2 || !queued[index]) return [];
  return [
    { id: "moveUp", title: resolve(msg("Move up")), beforeRunId: queued[index - 1]?.run.id },
    {
      id: "moveDown",
      title: resolve(msg("Move down")),
      beforeRunId: queued[index + 1] ? (queued[index + 2]?.run.id ?? null) : undefined,
    },
  ] as const;
}

export function threadAgentIsWorking(projection: Pick<Projection, "runs">): boolean {
  return projection.runs.some((run) => PROVIDER_WORKING_RUN_STATUSES.has(run.status));
}

export function canForkFromRun(run: Pick<Run, "status">): boolean {
  return FORKABLE_RUN_STATUSES.has(run.status);
}

export function canForkProjectedAssistantItem(input: {
  readonly projectedItem: Projection["visibleTurnItems"][number];
  readonly capabilities?: OrchestrationV2ProviderCapabilities | undefined;
}): boolean {
  const item = input.projectedItem.item;
  if (item.type !== "assistant_message" || item.runId === null || item.status !== "completed") {
    return false;
  }
  if (input.capabilities === undefined) {
    // Historical and inherited rows may outlive their provider-session record.
    // Keep the portable server-side fallback available when capability evidence
    // is absent; a known incapable provider is rejected below.
    return true;
  }
  const capabilities = input.capabilities;
  const canForkNatively =
    capabilities.threads.canForkThread &&
    capabilities.threads.canForkFromTurn &&
    capabilities.identity.nativeThreadIds === "strong";
  return canForkNatively || capabilities.context.supportsFullThreadHandoff;
}

export function canDetachThreadProviderSession(projection: Projection): boolean {
  const session = resolveThreadProviderSession(projection);
  return session !== null && session.status !== "stopped" && session.status !== "error";
}
