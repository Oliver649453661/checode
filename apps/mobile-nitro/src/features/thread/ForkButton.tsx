import { useAtomValue } from "@effect/atom-react";
import { FORK_UNAVAILABLE } from "@cheche/client-runtime/state/composer-dispatch";
import { resolveLatestForkTarget } from "@cheche/client-runtime/state/threads";
import { Atom } from "effect/reactivity";
import { isCurrentQueuedRunEdit } from "../../state/threadRun.ts";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/server.ts";
import { isAtomCommandInterrupted, runAtomCommand } from "@cheche/client-runtime/state/runtime";
import { canForkProjectedAssistantItem } from "@cheche/client-runtime/state/thread-workflows";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  type RunId,
  type OrchestrationV2ProjectedTurnItem,
  type ScopedThreadRef,
  ThreadId,
} from "@cheche/contracts";
import { msg } from "gt-i18n";
import { memo, useMemo, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { m as mNow } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  threadEnvironment,
} from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { impactHaptic, showAlert } from "../../ui/uikit.ts";

const SHELL_WAIT_MS = 2_000;

/** Resolves true once a thread this client just created, such as a fork, reaches its state. */
function waitForThreadShell(ref: ScopedThreadRef): Promise<boolean> {
  const atom = environmentThreadShells.threadShellAtom(ref);
  if (appAtomRegistry.get(atom) !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(ready);
    };
    const timer = setTimeout(() => finish(false), SHELL_WAIT_MS);
    const unsubscribe = appAtomRegistry.subscribe(atom, (shell) => {
      if (shell !== null) finish(true);
    });
  });
}

const FORK_BUTTON_LAYOUT = {
  width: 30,
  height: 30,
  alignItems: "center",
  justifyContent: "center",
} as const;
const SPINNER_LAYOUT = { width: 16, height: 16 } as const;

/** apps/mobile's AssistantForkButton: a new thread that starts from this response. */
export const ForkButton = memo(function ForkButton(props: {
  readonly threadRef: ScopedThreadRef;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
}) {
  const theme = useTheme();
  const canOperate = useEnvironmentScope(
    props.threadRef.environmentId,
    AuthOrchestrationOperateScope,
  );
  const { projectedItem, threadRef } = props;
  const sourceRef = useMemo(
    () =>
      projectedItem.sourceThreadId === threadRef.threadId
        ? threadRef
        : { environmentId: threadRef.environmentId, threadId: projectedItem.sourceThreadId },
    [threadRef, projectedItem.sourceThreadId],
  );
  const canFork = useAtomValue(environmentThreadDetails.quietThreadAtom(sourceRef), (thread) => {
    const projection = thread?.projection;
    const provider = projection?.providerThreads.find(
      (entry) => entry.id === projectedItem.item.providerThreadId,
    );
    const capabilities = projection?.providerSessions.find(
      (entry) => entry.id === provider?.providerSessionId,
    )?.capabilities;
    return canForkProjectedAssistantItem({ projectedItem, capabilities });
  });
  const { fork, busy } = useFork(props.threadRef);
  const runId = projectedItem.item.runId;
  if (!canOperate || !canFork || runId === null) return null;

  return (
    <Pressable
      onPress={() => {
        if (!busy) void fork({ sourceThreadId: projectedItem.sourceThreadId, runId });
      }}
      layout={FORK_BUTTON_LAYOUT}
    >
      {busy ? (
        <ActivityIndicator layout={SPINNER_LAYOUT} />
      ) : (
        <Icon name="arrow.triangle.branch" size={13} color={theme.iconSubtle} />
      )}
    </Pressable>
  );
});

type LatestCommand = { readonly isCurrent: () => boolean; readonly consume: () => void };

function useFork(threadRef: ScopedThreadRef) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const fork = async (target: { sourceThreadId: ThreadId; runId: RunId } | LatestCommand) => {
    const { environmentId } = threadRef;
    if (inFlight.current || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return;
    inFlight.current = true;
    setBusy(true);
    try {
      const targetThreadId = ThreadId.make(randomUUID());
      const sourceTitle =
        appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef))?.title ??
        mNow(msg("Thread"));
      const title = mNow(msg`${{ title: sourceTitle }} fork`);

      impactHaptic();
      const common = { targetThreadId, title, creationSource: "mobile" as const };
      const result =
        "sourceThreadId" in target
          ? await runAtomCommand(appAtomRegistry, threadEnvironment.forkFromRun, {
              environmentId,
              input: { ...common, ...target },
            })
          : await runAtomCommand(appAtomRegistry, threadEnvironment.forkLatest, {
              environmentId,
              input: {
                ...common,
                commandId: CommandId.make(randomUUID()),
                threadId: threadRef.threadId,
              },
            });
      if (isAtomCommandInterrupted(result)) {
        return;
      }
      if (result._tag !== "Success") {
        void showAlert(
          mNow(msg("Could not confirm fork")),
          mNow(msg("Reconnect and check the thread list before trying again.")),
        );
        return;
      }

      if ("consume" in target) {
        if (!navigation.isFocused() || !target.isCurrent()) return;
        target.consume();
      }
      const ready = await waitForThreadShell({ environmentId, threadId: targetThreadId });
      if (!ready) {
        void showAlert(
          mNow(msg("Fork created")),
          mNow(
            msg(
              "Its thread data did not reach this client. Reconnect and try opening it from the thread list.",
            ),
          ),
        );
        return;
      }
      // Each thread is its own route here, so losing focus covers switching chats in the split view.
      if (!navigation.isFocused()) return;
      navigation.push("Thread", { environmentId, threadId: targetThreadId, title, subtitle: "" });
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { fork, busy };
}

const NO_REQUESTS = Atom.make(null);

export function useForkLatest(threadRef: ScopedThreadRef, enabled: boolean) {
  const pendingAtom = enabled
    ? environmentThreadDetails.pendingRequestsAtom(threadRef)
    : NO_REQUESTS;
  const blocked = useAtomValue(
    pendingAtom,
    (pending) => !!(pending?.approvals.length || pending?.userInputs.length),
  );
  const targetAtom = environmentThreadDetails.latestForkTargetAtom(
    enabled && !blocked ? threadRef : null,
  );
  const available = useAtomValue(targetAtom, (target) => target !== null);
  const navigation = useNavigation();
  const { fork, busy } = useFork(threadRef);
  if (!available || busy) return undefined;
  return async (command: LatestCommand) => {
    const target = await resolveLatestForkTarget(
      appAtomRegistry,
      targetAtom,
      threadEnvironment.loadEarlierHistory,
    );
    const pending = appAtomRegistry.get(pendingAtom);
    if (
      !navigation.isFocused() ||
      !isCurrentQueuedRunEdit(threadRef, null) ||
      pending?.approvals.length ||
      pending?.userInputs.length ||
      !command.isCurrent()
    )
      return;
    if (!target) {
      void showAlert(mNow(FORK_UNAVAILABLE), "");
      return;
    }
    await fork(command);
  };
}
