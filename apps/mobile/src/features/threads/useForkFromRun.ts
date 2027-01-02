import { scopeThreadRef } from "@cheche/client-runtime/environment";
import { isAtomCommandInterrupted } from "@cheche/client-runtime/state/runtime";
import { CommandId, type EnvironmentId, type RunId, ThreadId } from "@cheche/contracts";
import * as Haptics from "expo-haptics";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { uuidv4 } from "../../lib/uuid";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSelectWorkspaceDetail } from "../layout/workspace/useSelectWorkspaceDetail";
import { waitForThreadShell, watchShownPage } from "./threadForkNavigation";

export type ForkLatestCommand = (isCurrent: () => boolean, consume: () => void) => Promise<void>;

export function useForkFromRun(environmentId: EnvironmentId, sourceTitle: string) {
  const gt = useGT();
  const forkFromRun = useAtomCommand(threadEnvironment.forkFromRun, "fork from response");
  const forkLatest = useAtomCommand(threadEnvironment.forkLatest, "fork from last response");
  const inFlight = useRef(false);
  const selectDetail = useSelectWorkspaceDetail();
  const [busy, setBusy] = useState(false);
  const fork = async (
    target:
      | { sourceThreadId: ThreadId; runId: RunId }
      | { threadId: ThreadId; isCurrent: () => boolean; consume: () => void },
  ) => {
    if (inFlight.current) return;
    const targetThreadId = ThreadId.make(uuidv4());
    const stillOnSourcePage = watchShownPage();
    const common = {
      targetThreadId,
      title: gt`${{ title: sourceTitle }} fork`,
      creationSource: "mobile" as const,
    };
    inFlight.current = true;
    setBusy(true);
    void Haptics.selectionAsync();
    const request =
      "threadId" in target
        ? forkLatest({
            environmentId,
            input: { ...common, commandId: CommandId.make(uuidv4()), threadId: target.threadId },
          })
        : forkFromRun({ environmentId, input: { ...common, ...target } });
    await request
      .then(async (result) => {
        if (isAtomCommandInterrupted(result)) return;
        if (result._tag !== "Success") {
          Dialog.alert(
            gt`Could not confirm fork`,
            gt`Reconnect and check the thread list before trying again.`,
          );
          return;
        }
        if ("threadId" in target) {
          if (!stillOnSourcePage() || !target.isCurrent()) return;
          target.consume();
        }
        const ready = await waitForThreadShell(scopeThreadRef(environmentId, targetThreadId));
        if (!stillOnSourcePage()) return;
        if (!ready) {
          Dialog.alert(
            gt`Fork created`,
            gt`Its thread data did not reach this client. Reconnect and try opening it from the thread list.`,
          );
          return;
        }
        selectDetail({ name: "Thread", params: { environmentId, threadId: targetThreadId } });
      })
      .finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
  };
  return { fork, busy };
}
