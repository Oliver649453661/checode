import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@cheche/client-runtime/state/models";
import { resolveThreadListStatus } from "@cheche/client-runtime/state/thread-status";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@cheche/contracts";
import { monitorHoldsWakeCompletion } from "@cheche/shared/orchestrationV2PendingBackgroundWork";
import { AsyncResult } from "effect/reactivity";
import * as Notifications from "expo-notifications";
import * as Option from "effect/Option";
import { msg } from "gt-react-native";
import { AppState, Platform } from "react-native";

import { environmentCatalog } from "../../connection/catalog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentShell } from "../../state/shell";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { getAgentNotificationDeepLinkOnScreen } from "./notificationNavigation";

const LOCAL_ALERT_CHANNEL_ID = "agent-alerts";

interface ThreadNotificationSnapshot {
  readonly raw: OrchestrationV2ThreadShell;
  readonly attentionKey: string | null;
  readonly completedAt: number | null;
}

function encodeThreadDeepLink(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `/threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

function summarizeThread(
  environmentId: EnvironmentId,
  raw: OrchestrationV2ThreadShell,
): {
  readonly thread: EnvironmentThreadShell;
  readonly status: ReturnType<typeof resolveThreadListStatus> | "failed";
  readonly attentionKey: string | null;
  readonly completedAt: number | null;
  readonly archived: boolean;
  readonly quiet: boolean;
} {
  const thread = presentThreadShell(environmentId, raw, null);
  let status: ReturnType<typeof resolveThreadListStatus> | "failed" =
    resolveThreadListStatus(thread);
  if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
  const needsAttention =
    status === "input" ||
    status === "request" ||
    status === "approval" ||
    status === "failed" ||
    status === "limited";
  const attentionIdentity =
    raw.pendingRuntimeRequest?.id ??
    (status === "request" ? String(raw.pendingGuestMessageCount ?? 0) : null) ??
    (raw.hasActionableProposedPlan ? "plan" : "");
  const attentionKey = needsAttention
    ? `${status}:${thread.latestRun?.runId ?? ""}:${attentionIdentity}:${raw.lastErrorCode ?? ""}`
    : null;
  const completed =
    status === "ready" &&
    thread.latestRun?.status === "completed" &&
    !monitorHoldsWakeCompletion(raw);
  const parsedCompletedAt = completed
    ? Date.parse(thread.latestRun?.completedAt ?? "")
    : Number.NaN;
  const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
  return {
    thread,
    status,
    attentionKey,
    completedAt,
    archived: thread.archivedAt !== null,
    quiet: raw.latestRunStopRequested === true,
  };
}

function notificationBodyFor(
  status: ReturnType<typeof resolveThreadListStatus> | "failed",
  isCompletion: boolean,
): string {
  if (isCompletion) return m(msg("Finished turn"));
  switch (status) {
    case "approval":
      return m(msg("Waiting for approval"));
    case "input":
    case "request":
      return m(msg("Waiting for your input"));
    case "failed":
      return m(msg("Turn failed"));
    case "limited":
      return m(msg("Usage limit reached"));
    default:
      return m(msg("Needs your attention"));
  }
}

let channelPromise: Promise<void> | null = null;

function ensureLocalAlertChannel(): Promise<void> {
  if (Platform.OS !== "android") return Promise.resolve();
  if (channelPromise === null) {
    channelPromise = Notifications.setNotificationChannelAsync(LOCAL_ALERT_CHANNEL_ID, {
      name: m(msg("Agent alerts")),
      importance: Notifications.AndroidImportance.HIGH,
    })
      .then(() => {})
      .catch(() => {
        channelPromise = null;
      });
  }
  return channelPromise;
}

async function scheduleLocalThreadAlert(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly body: string;
}): Promise<void> {
  const deepLink = encodeThreadDeepLink(input.environmentId, input.threadId);
  if (AppState.currentState === "active" && getAgentNotificationDeepLinkOnScreen() === deepLink) {
    return;
  }
  const permission = await Notifications.getPermissionsAsync().catch(() => null);
  if (!permission?.granted) return;
  await ensureLocalAlertChannel();
  await Notifications.scheduleNotificationAsync({
    content: {
      title: input.title || "CheCode",
      body: input.body,
      sound: true,
      data: {
        environmentId: input.environmentId,
        threadId: input.threadId,
        deepLink,
      },
    },
    trigger: Platform.OS === "android" ? { channelId: LOCAL_ALERT_CHANNEL_ID } : null,
  }).catch(() => {});
}

/**
 * Zero-cloud local notifications: when Cheche Connect / FCM push is not configured,
 * watches connected environments' live thread shells and posts local OS notifications
 * for approvals, user-input requests, failures, and completed turns.
 */
export function installLocalAgentNotifications(): () => void {
  if (hasCloudPublicConfig() || (Platform.OS !== "android" && Platform.OS !== "ios")) {
    return () => {};
  }

  const watched = new Map<
    EnvironmentId,
    {
      readonly unsubscribe: () => void;
      previous: Map<ThreadId, ThreadNotificationSnapshot>;
      seeded: boolean;
    }
  >();

  const watchEnvironment = (environmentId: EnvironmentId) => {
    const entry = {
      previous: new Map<ThreadId, ThreadNotificationSnapshot>(),
      seeded: false,
      unsubscribe: () => {},
    };
    entry.unsubscribe = appAtomRegistry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        if (shell.status !== "live" || Option.isNone(shell.snapshot)) return;
        const prefsResult = appAtomRegistry.get(mobilePreferencesAtom);
        const prefsReady = AsyncResult.isSuccess(prefsResult);
        const prefs = prefsReady ? prefsResult.value : null;
        const enabled = prefsReady && prefs?.localNotificationsEnabled !== false;
        const onlyWhenNeeded = prefs?.notificationsOnlyWhenNeeded === true;

        const next = new Map<ThreadId, ThreadNotificationSnapshot>();
        for (const raw of shell.snapshot.value.threads) {
          const prior = entry.previous.get(raw.id);
          if (prior?.raw === raw) {
            next.set(raw.id, prior);
            continue;
          }
          const summary = summarizeThread(environmentId, raw);
          const nextCompletedAt =
            summary.completedAt !== null
              ? Math.max(summary.completedAt, prior?.completedAt ?? -Infinity)
              : (prior?.completedAt ?? null);
          next.set(summary.thread.id, {
            raw,
            attentionKey: summary.attentionKey,
            completedAt: nextCompletedAt,
          });
          if (!entry.seeded || !enabled || summary.archived) continue;

          if (summary.attentionKey !== null && summary.attentionKey !== prior?.attentionKey) {
            void scheduleLocalThreadAlert({
              environmentId,
              threadId: summary.thread.id,
              title: summary.thread.title,
              body: notificationBodyFor(summary.status, false),
            });
            continue;
          }

          if (
            !onlyWhenNeeded &&
            !summary.quiet &&
            summary.completedAt !== null &&
            prior !== undefined &&
            summary.completedAt > (prior.completedAt ?? -Infinity)
          ) {
            void scheduleLocalThreadAlert({
              environmentId,
              threadId: summary.thread.id,
              title: summary.thread.title,
              body: notificationBodyFor(summary.status, true),
            });
          }
        }
        entry.previous = next;
        entry.seeded = true;
      },
      { immediate: true },
    );
    return entry;
  };

  const syncEnvironments = () => {
    const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
    const activeIds = new Set<EnvironmentId>();
    for (const [environmentId, entry] of catalog.entries) {
      if (entry.enabled && entry.unsupportedReason === undefined) {
        activeIds.add(environmentId);
      }
    }
    for (const [id, entry] of watched) {
      if (!activeIds.has(id)) {
        entry.unsubscribe();
        watched.delete(id);
      }
    }
    for (const id of activeIds) {
      if (!watched.has(id)) {
        watched.set(id, watchEnvironment(id));
      }
    }
  };

  const unsubscribeCatalog = appAtomRegistry.subscribe(
    environmentCatalog.catalogValueAtom,
    syncEnvironments,
    { immediate: true },
  );

  return () => {
    unsubscribeCatalog();
    for (const entry of watched.values()) {
      entry.unsubscribe();
    }
    watched.clear();
  };
}
