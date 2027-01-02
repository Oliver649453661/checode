import { errorDisplayMessage } from "@cheche/client-runtime/errors";
import { usageAccountSwitch } from "@cheche/client-runtime/state/usage";
import { runAtomCommand, squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import { threadSupportsProviderHandoff } from "@cheche/client-runtime/state/thread-workflows";
import {
  AuthOrchestrationOperateScope,
  type ModelSelection,
  type ScopedThreadRef,
  type RunId,
} from "@cheche/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { FitSheet } from "../../components/ui/FitSheet";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { scopedThreadKey } from "../../lib/scopedEntities";
import {
  buildModelOptions,
  isModelSelectionUnavailable,
  serverConfigForCwd,
} from "../../lib/modelOptions";
import { useNowMinuteMs } from "../../lib/clock";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useQueuedRunEdit } from "../../state/queued-run-edit";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment, environmentThreadDetails } from "../../state/threads";
import {
  releaseComposerDraftModelSelection,
  getComposerDraftSnapshot,
} from "../../state/use-composer-drafts";
import { useSelectedThreadWorktree } from "../../state/use-selected-thread-worktree";

export function UsageAccountSheet({
  route,
}: StaticScreenProps<ScopedThreadRef & { readonly runId: RunId }>) {
  const ref = route.params;
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const thread = useQuietThreadShell(ref);
  const { selectedThreadCwd } = useSelectedThreadWorktree();
  const config = serverConfigForCwd(
    useEnvironmentServerConfig(ref.environmentId),
    selectedThreadCwd,
  );
  const options = buildModelOptions(
    config,
    thread?.modelSelection ?? null,
    undefined,
    thread?.projectId ?? null,
  );
  const key = scopedThreadKey(ref.environmentId, ref.threadId);
  const editing = useQueuedRunEdit(key);
  const connected =
    useEnvironmentPresentation(ref.environmentId).presentation?.connection.phase === "connected";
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
    const previous = getComposerDraftSnapshot(key).modelSelection;
    const result = await runAtomCommand(appAtomRegistry, threadEnvironment.setModelSelection, {
      environmentId: ref.environmentId,
      input: { threadId: ref.threadId, modelSelection },
    }).finally(() => {
      inFlight.current = false;
      setSaving(false);
    });
    if (result._tag === "Failure") {
      setError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not switch accounts.`,
      );
      return;
    }
    if (previous) releaseComposerDraftModelSelection(key, previous);
    if (navigation.isFocused()) navigation.goBack();
  }
  const notice = !allowed
    ? gt`This thread can no longer switch accounts.`
    : accounts.some(({ current }) => !current)
      ? gt`Choose an account for this thread. The model stays the same.`
      : gt`No other account on this machine can use this model. Add an account in provider settings.`;
  return (
    <FitSheet
      header={<SheetHeader title={gt`Switch account`} onClose={() => navigation.goBack()} />}
    >
      <Text className="text-sm text-foreground-muted">{notice}</Text>
      <View className="gap-1 rounded-2xl bg-subtle">
        {accounts.map(({ current, selection, label, limited }) => (
          <Pressable
            key={selection.instanceId}
            disabled={saving || !allowed || current}
            accessibilityRole="button"
            accessibilityState={{ selected: current, disabled: saving || !allowed || current }}
            className="min-h-14 flex-row items-center gap-3 px-4 py-2 active:opacity-70"
            onPress={() => void choose(selection)}
          >
            <View className="min-w-0 flex-1">
              <Text className="font-che-medium text-foreground" numberOfLines={1}>
                {label}
              </Text>
              <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                {selection.instanceId}
              </Text>
            </View>
            {current || limited ? (
              <Text className="text-sm text-foreground-muted">
                {current ? gt`Current` : gt`Limit reached`}
              </Text>
            ) : null}
          </Pressable>
        ))}
      </View>
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-destructive">
          {error}
        </Text>
      ) : null}
    </FitSheet>
  );
}
