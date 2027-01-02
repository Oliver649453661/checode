import { errorDisplayMessage } from "@cheche/client-runtime/errors";
import { usageAccountSwitch } from "@cheche/client-runtime/state/usage";
import { runAtomCommand, squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import { threadSupportsProviderHandoff } from "@cheche/client-runtime/state/thread-workflows";
import { AuthOrchestrationOperateScope, type ModelSelection } from "@cheche/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { useQueuedRunEdit } from "../../state/threadRun.ts";
import {
  threadEnvironment,
  environmentThreadDetails,
  environmentThreadShells,
  composerSettingsAtom,
} from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { isModelSelectionUnavailable } from "../modelPicker/modelOptions.ts";

export function UsageAccountSheet() {
  const ref = useRoute().params as DetailRoutes["ThreadUsageAccounts"];
  const navigation = useNavigation();
  const m = useMessages();
  const theme = useTheme();
  const thread = useAtomValue(environmentThreadShells.quietThreadShellAtom(ref));
  const { config, options } = useThreadPicks(ref);
  const editing = useQueuedRunEdit(ref);
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(ref.environmentId)) === "connected";
  const now = useNowMinuteMs();
  const canOperate = useEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope);
  const canSwitch = useAtomValue(environmentThreadDetails.quietThreadAtom(ref), (source) =>
    threadSupportsProviderHandoff(source?.projection),
  );
  const pending = useAtomValue(environmentThreadDetails.pendingRequestsAtom(ref));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const { active, allowed, accounts } = usageAccountSwitch({
    thread,
    runId: ref.runId,
    config,
    options,
    now,
    canSwitch: connected && canOperate && canSwitch,
    editing: editing !== null,
    pending,
    isModelSelectionUnavailable,
  });
  async function choose(modelSelection: ModelSelection) {
    if (!allowed || inFlight.current || modelSelection.instanceId === active?.instanceId) return;
    inFlight.current = true;
    setSaving(true);
    setError(null);
    const settings = composerSettingsAtom(ref);
    const previous = appAtomRegistry.get(settings).modelSelection;
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.setModelSelection, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, modelSelection },
    }).finally(() => {
      inFlight.current = false;
      setSaving(false);
    });
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          m(msg("Could not switch accounts.")),
      );
      return;
    }
    const { modelSelection: staged, ...rest } = appAtomRegistry.get(settings);
    if (staged && staged === previous) appAtomRegistry.set(settings, rest);
    if (navigation.isFocused()) navigation.goBack();
  }
  const notice = !allowed
    ? m(msg("This thread can no longer switch accounts."))
    : accounts.some(({ current }) => !current)
      ? m(msg("Choose an account for this thread. The model stays the same."))
      : m(
          msg(
            "No other account on this machine can use this model. Add an account in provider settings.",
          ),
        );
  return (
    <ScrollPage gap={12} paddingHorizontal={20} paddingTop={16} paddingBottom={24}>
      <Text fontSize={14} color={theme.muted}>
        {notice}
      </Text>
      {accounts.map(({ current, selection, label, limited }) => (
        <Pressable
          key={selection.instanceId}
          isUserInteractionEnabled={allowed && !saving && !current}
          onPress={() => void choose(selection)}
          layout={{
            minHeight: 56,
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            paddingHorizontal: 16,
            paddingVertical: 8,
          }}
          style={{ cornerRadius: 12, background: theme.inputBackground }}
        >
          <View layout={{ flex: 1, minWidth: 0 }}>
            <Text fontSize={16} color={theme.foreground} numberOfLines={1}>
              {label}
            </Text>
            <Text fontSize={13} color={theme.muted} numberOfLines={1}>
              {selection.instanceId}
            </Text>
          </View>
          {current || limited ? (
            <Text fontSize={14} color={theme.muted}>
              {current ? m(msg("Current")) : m(msg("Limit reached"))}
            </Text>
          ) : null}
        </Pressable>
      ))}
      {error ? (
        <Text fontSize={14} color={theme.danger}>
          {error}
        </Text>
      ) : null}
    </ScrollPage>
  );
}
