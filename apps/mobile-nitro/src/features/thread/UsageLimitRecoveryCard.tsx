import { errorDisplayMessage } from "@cheche/client-runtime/errors";
import { runAtomCommand, squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@cheche/client-runtime/state/shell";
import {
  type UsageRecoveryChange,
  usageRecoveryNotice,
  usageRecoverySchedule,
} from "@cheche/client-runtime/state/usage";
import type { EnvironmentId } from "@cheche/contracts";
import { CHATGPT_USAGE_URL, CHATGPT_WORKSPACE_ADMIN_REQUEST } from "@cheche/shared/usageLimits";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Switch } from "../settings/controls.tsx";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { copyText, chePlatform } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useDeadlinePassed, useNowAfter } from "../../state/threadList.ts";
import { threadEnvironment } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";

/**
 * apps/mobile's UsageLimitRecoveryCard above the composer: a failed run's usage limit, with
 * auto-resume and snooze at the reported reset, and ChatGPT's own notice and action.
 */
export function UsageLimitRecoveryCard(props: {
  readonly thread: EnvironmentThreadShell;
  readonly environmentId: EnvironmentId;
  readonly canOperate: boolean;
  readonly onSwitchAccount?: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { thread, environmentId, canOperate, onSwitchAccount } = props;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [actionPending, setActionPending] = useState(false);
  const saving = useRef(false);
  const [change, setChange] = useState<UsageRecoveryChange | null>(null);
  const expired = useDeadlinePassed(change?.expires ?? null);
  const nowMs = useNowAfter(thread.snoozedUntil ? Date.parse(thread.snoozedUntil) : null);
  const schedule = usageRecoverySchedule(thread, nowMs, expired ? null : change);
  const { runId, recovery, resetAt, canSchedule, scheduled, displayAt } = schedule;
  const resetPassed = useDeadlinePassed(resetAt === null ? null : Date.parse(resetAt));
  const displayPassed = useDeadlinePassed(displayAt === null ? null : Date.parse(displayAt));
  const notice = usageRecoveryNotice(thread, schedule, { resetPassed, displayPassed, copied }, m);
  if (!notice) return null;
  const { workspaceLimit, chatGptLimit, message, retryText, snoozed } = notice;

  async function toggle(action: "resume" | "snooze", enabled = !scheduled) {
    if (!canOperate || saving.current || !resetAt || !runId || !canSchedule) return;
    if (action === "snooze" && !snoozed && Date.parse(resetAt) <= Date.now()) {
      setError(mNow(msg("The reset time has passed. Retry the thread manually.")));
      return;
    }
    saving.current = true;
    setPending(true);
    if (action === "resume")
      setChange({ requestId: recovery?.requestId, resetAt, enabled, expires: Date.now() + 5000 });
    setError(null);
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.updateMetadata, {
      environmentId,
      input: {
        threadId: thread.id,
        limitRecovery: {
          runId,
          resetAt,
          ...(action === "resume" ? { autoResume: enabled } : { snooze: !snoozed }),
        },
      },
    });
    saving.current = false;
    setPending(false);
    if (result._tag === "Failure") {
      if (action === "resume") setChange(null);
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
          mNow(msg("Could not change limit recovery.")),
      );
    }
  }

  const action = workspaceLimit
    ? {
        label: m(msg("Copy request for admin")),
        run: () => {
          setError(null);
          copyText(CHATGPT_WORKSPACE_ADMIN_REQUEST);
          setCopied(true);
        },
      }
    : {
        label: m(msg("Manage usage")),
        run: () => {
          setError(null);
          setActionPending(true);
          void chePlatform()
            .openURL(CHATGPT_USAGE_URL)
            .then((opened) => {
              if (!opened)
                setError(
                  mNow(msg("Could not open ChatGPT. Go to chatgpt.com → Settings → Usage.")),
                );
            })
            .finally(() => setActionPending(false));
        },
      };

  return (
    <View
      layout={{ flexDirection: "row", gap: 8, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: `${theme.warningForeground}40`,
        cornerRadius: 12,
      }}
    >
      {chatGptLimit ? (
        <View layout={{ paddingTop: 2 }}>
          <ProviderIcon driver="codex" size={16} />
        </View>
      ) : null}
      <View layout={{ flex: 1, gap: 4 }}>
        {chatGptLimit ? (
          <Text fontSize={14} fontWeight="medium" color={theme.foreground}>
            {m(msg("ChatGPT usage limit reached"))}
          </Text>
        ) : null}
        <Text fontSize={14} color={chatGptLimit ? theme.muted : theme.warningForeground}>
          {message}
        </Text>
        {retryText !== null ? (
          <Text fontSize={14} color={theme.muted}>
            {retryText}
          </Text>
        ) : null}
        {chatGptLimit || (canOperate && canSchedule) || onSwitchAccount ? (
          // The margins cancel the 44 pt touch height so the links sit 8 pt under the text.
          <View
            layout={{
              flexDirection: "row",
              flexWrap: "wrap",
              columnGap: 16,
              marginTop: -8,
              marginBottom: -12,
            }}
          >
            {chatGptLimit ? (
              <RecoveryAction label={action.label} disabled={actionPending} onPress={action.run} />
            ) : null}
            {onSwitchAccount ? (
              <RecoveryAction
                label={m(msg("Switch account"))}
                disabled={pending}
                onPress={onSwitchAccount}
              />
            ) : null}
            {canOperate && canSchedule ? (
              <>
                {resetPassed && !scheduled ? (
                  <RecoveryAction
                    label={m(msg("Resume now"))}
                    disabled={pending}
                    onPress={() => void toggle("resume", true)}
                  />
                ) : (
                  <View
                    layout={{ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 8 }}
                  >
                    <Text fontSize={14} color={theme.foreground}>
                      {m(msg("Auto-continue"))}
                    </Text>
                    <Switch
                      value={scheduled}
                      disabled={pending}
                      onChange={(value) => void toggle("resume", value)}
                    />
                  </View>
                )}
                <RecoveryAction
                  label={snoozed ? m(msg("Wake now")) : m(msg("Snooze until reset"))}
                  disabled={pending || (!snoozed && resetPassed)}
                  onPress={() => void toggle("snooze")}
                />
              </>
            ) : null}
          </View>
        ) : null}
        {error ? (
          <Text fontSize={14} color={theme.danger}>
            {error}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function RecoveryAction(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={() => {
        if (!props.disabled) props.onPress();
      }}
      layout={{ minHeight: 44, justifyContent: "center" }}
    >
      <Text fontSize={14} fontWeight="medium" color={props.disabled ? theme.muted : theme.primary}>
        {props.label}
      </Text>
    </Pressable>
  );
}
