import type {
  ModelSelection,
  ProjectId,
  RunId,
  RuntimeMode,
  ServerConfig,
} from "@cheche/contracts";
import { resolveSelectableModel } from "@cheche/shared/model";
import { usageLimitNoticeResetAt } from "@cheche/shared/orchestrationV2ThreadError";
import {
  CHATGPT_USAGE_LIMIT_CODE,
  CHATGPT_WORKSPACE_USAGE_LIMIT_CODE,
  exhaustedUsageWindow,
} from "@cheche/shared/usageLimits";
import { type M, mFallback, msg } from "gt-i18n";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveProviderInstanceDisplayName } from "./providerInstanceDisplay.ts";
import { limitRecoveryOwnsSnooze } from "./threadExecution.ts";
import type { PendingThreadRequests } from "./threadRequests.ts";

function stoppedAt(thread: EnvironmentThreadShell) {
  return Date.parse(
    thread.latestRun?.completedAt ?? thread.latestRun?.requestedAt ?? thread.updatedAt,
  );
}

export function threadLimitNoticeResetAt(thread: EnvironmentThreadShell, nowMs: number) {
  const runId = thread.latestRun?.runId;
  const stoppedAtMs = stoppedAt(thread);
  const recovery = thread.limitRecovery;
  const resetAt = usageLimitNoticeResetAt({
    runId,
    resetAt: thread.runtime?.usageLimitResetAt,
    stoppedAtMs,
    recovery,
    snoozedUntilMs: thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : null,
    nowMs,
  });
  // Turning off a backoff retry keeps its server-issued time available for re-arming.
  if (
    (!resetAt || Date.parse(resetAt) <= stoppedAtMs) &&
    recovery &&
    !recovery.autoResume &&
    recovery.runId === runId &&
    Date.parse(recovery.resetAt) > stoppedAtMs
  )
    return recovery.resetAt;
  return resetAt;
}

export interface UsageRecoveryChange {
  readonly requestId: string | undefined;
  readonly resetAt: string;
  readonly enabled: boolean;
  readonly expires: number;
}

export function usageRecoverySchedule(
  thread: EnvironmentThreadShell,
  nowMs: number,
  change: UsageRecoveryChange | null,
) {
  const runId = thread.latestRun?.runId;
  const recovery = thread.limitRecovery;
  const resetAt = threadLimitNoticeResetAt(thread, nowMs);
  const canSchedule =
    thread.settledOverride !== "settled" &&
    resetAt !== null &&
    Date.parse(resetAt) > stoppedAt(thread);
  const scheduled =
    change && change.requestId === recovery?.requestId && change.resetAt === resetAt
      ? change.enabled
      : recovery?.runId === runId && recovery?.resetAt === resetAt && recovery?.autoResume === true;
  const displayAt =
    canSchedule &&
    scheduled &&
    resetAt &&
    thread.snoozedUntil &&
    Date.parse(thread.snoozedUntil) > Date.parse(resetAt)
      ? thread.snoozedUntil
      : resetAt;
  return { runId, recovery, resetAt, canSchedule, scheduled, displayAt };
}

let resetDateFormat: Intl.DateTimeFormat | undefined;
function formatResetDate(iso: string) {
  resetDateFormat ??= new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const time = Date.parse(iso);
  return Number.isFinite(time) ? resetDateFormat.format(time) : null;
}

export function usageRecoveryNotice(
  thread: EnvironmentThreadShell,
  schedule: ReturnType<typeof usageRecoverySchedule>,
  state: {
    readonly resetPassed: boolean;
    readonly displayPassed: boolean;
    readonly copied: boolean;
  },
  m: M = mFallback,
) {
  const { runId, recovery, resetAt, canSchedule, scheduled, displayAt } = schedule;
  const { resetPassed, displayPassed, copied } = state;
  const code = thread.runtime?.lastErrorCode;
  // Older servers report ChatGPT sharing limits as provider errors.
  const workspaceLimit = code === CHATGPT_WORKSPACE_USAGE_LIMIT_CODE;
  const chatGptLimit = workspaceLimit || code === CHATGPT_USAGE_LIMIT_CODE;
  if (
    thread.runtime?.status !== "failed" ||
    (thread.runtime.lastErrorClass !== "usage_limit" && !chatGptLimit) ||
    !runId
  )
    return null;
  const resumes = canSchedule && scheduled;
  const resumesUpcoming = resumes && !displayPassed;
  const isRetry = resetAt !== (thread.runtime.usageLimitResetAt ?? null);
  const retryPending = displayPassed && isRetry && scheduled;
  const shownAt = resumesUpcoming ? displayAt : resetAt;
  const resetDate = shownAt ? formatResetDate(shownAt) : null;
  const resetText = retryPending
    ? m(msg("Waiting to retry."))
    : resetDate === null
      ? null
      : resumesUpcoming
        ? m(msg`Resumes ${{ date: resetDate }}.`)
        : resetPassed
          ? m(msg`Reset ${{ date: resetDate }}.`)
          : m(msg`Resets ${{ date: resetDate }}.`);
  const message = workspaceLimit
    ? copied
      ? m(msg("Request copied. Send it to your workspace admin."))
      : m(
          msg(
            "You've reached your workspace's limit for using your ChatGPT plan in other apps. Copy a request to ask your workspace admin for increased usage limits.",
          ),
        )
    : chatGptLimit
      ? (resetText ?? m(msg("Review your usage settings in ChatGPT.")))
      : retryPending
        ? m(msg("Usage limit reached. Waiting to retry."))
        : resetDate !== null
          ? resumesUpcoming
            ? m(msg`Usage limit reached. Resumes ${{ date: resetDate }}.`)
            : resetPassed
              ? m(msg`Usage limit reached. Reset ${{ date: resetDate }}.`)
              : m(msg`Usage limit reached. Resets ${{ date: resetDate }}.`)
          : m(
              msg(
                "Usage limit reached. The provider did not report a reset time. Retry manually when your limit is available.",
              ),
            );

  return {
    workspaceLimit,
    chatGptLimit,
    message,
    retryText: workspaceLimit && isRetry && resumes ? resetText : null,
    snoozed:
      !resetPassed &&
      limitRecoveryOwnsSnooze({ runId, resetAt, recovery, snoozedUntil: thread.snoozedUntil }),
  };
}

interface AccountModelOption {
  readonly selection: ModelSelection;
  readonly supportedRuntimeModes?: readonly RuntimeMode[] | undefined;
}

export function usageAccountSwitch(input: {
  readonly thread: EnvironmentThreadShell | null | undefined;
  readonly runId: RunId;
  readonly config: ServerConfig | null | undefined;
  readonly options: readonly AccountModelOption[];
  readonly now: number;
  readonly canSwitch: boolean;
  readonly editing: boolean;
  readonly pending: PendingThreadRequests | null | undefined;
  readonly isModelSelectionUnavailable: (
    config: ServerConfig,
    selection: ModelSelection,
    projectId: ProjectId,
  ) => boolean;
}) {
  const { thread, config, options, now, canSwitch, editing, pending, isModelSelectionUnavailable } =
    input;
  const active = thread?.modelSelection;
  const driver = config?.providers.find(
    (provider) => provider.instanceId === active?.instanceId,
  )?.driver;
  const allowed =
    canSwitch &&
    !editing &&
    !pending?.approvals.length &&
    !pending?.userInputs.length &&
    thread?.latestRun?.runId === input.runId &&
    thread.runtime?.status === "failed";
  const accounts =
    !active || !thread || !config || (driver !== "codex" && driver !== "claudeAgent")
      ? []
      : config.providers.flatMap((provider) => {
          if (provider.driver !== driver) return [];
          const current = provider.instanceId === active.instanceId;
          const model = resolveSelectableModel(provider.driver, active.model, provider.models);
          const option = options.find(
            (candidate) =>
              candidate.selection.instanceId === provider.instanceId &&
              candidate.selection.model === model,
          );
          if (
            !current &&
            (!option ||
              isModelSelectionUnavailable(config, option.selection, thread.projectId) ||
              (option.supportedRuntimeModes &&
                !option.supportedRuntimeModes.includes(thread.runtimeMode)))
          )
            return [];
          const selection = {
            ...active,
            instanceId: provider.instanceId,
            model: model ?? active.model,
          };
          const limited = !!exhaustedUsageWindow(provider, now, selection.model);
          return [
            { current, selection, label: resolveProviderInstanceDisplayName(provider), limited },
          ];
        });
  return { active, allowed, accounts };
}
