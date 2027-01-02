import { randomUUID } from "../lib/utils";
import { thrownErrorMessage } from "@cheche/client-runtime/errors";
import type { EnvironmentThreadShell } from "@cheche/client-runtime/state/models";
import { squashAtomCommandFailure } from "@cheche/client-runtime/state/runtime";
import { threadGroups } from "@cheche/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@cheche/client-runtime/state/thread-list";
import type { ThreadGroup } from "@cheche/contracts";
import { useGT, useMessages } from "gt-react";
import { lazy, Suspense } from "react";
import { create } from "zustand";

import {
  readDelegatedUnderParent,
  readEnvironmentThreadGroupsEnabled,
  readThreadShells,
} from "../state/entities";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { DialogWindow } from "./DialogWindow";
import type { ThreadGroupDialogRequest } from "./ThreadGroupDialogContent";
import { toastManager } from "./ui/toast";

const LazyThreadGroupDialogContent = lazy(() =>
  import("./ThreadGroupDialogContent").then((module) => ({
    default: module.ThreadGroupDialogContent,
  })),
);

type Thread = EnvironmentThreadShell;
type Request = ThreadGroupDialogRequest;

const useRequest = create<{ request: (Request & { key: string }) | null }>(() => ({
  request: null,
}));
export function openThreadGroupDialog(request: Request) {
  useRequest.setState({ request: { ...request, key: randomUUID() } });
}

export function ThreadGroupDialogHost() {
  const request = useRequest((s) => s.request);
  if (!request) return null;
  const close = () => {
    if (useRequest.getState().request === request) useRequest.setState({ request: null });
  };
  return (
    <DialogWindow key={request.key} onWindowClosed={close}>
      <Suspense fallback={null}>
        <LazyThreadGroupDialogContent request={request} close={close} />
      </Suspense>
    </DialogWindow>
  );
}

type GroupChange = { readonly thread: Thread; readonly group: ThreadGroup | null };

/** The changes that take each grouped thread out of its group. */
export function ungrouped(threads: readonly Thread[]): GroupChange[] {
  return threads.flatMap((thread) => (thread.group ? [{ thread, group: null }] : []));
}

/**
 * The groups a menu offers for `threads`, by name: each group that does not hold all of them.
 * Null when a thread's machine has Thread groups off, so the menu has no group items.
 */
export function joinableGroups(threads: readonly Thread[]): ThreadGroup[] | null {
  if (!threads.every((thread) => readEnvironmentThreadGroupsEnabled(thread.environmentId)))
    return null;
  return [
    ...threadGroups(
      filterVisibleThreadListThreads(readThreadShells(), {
        delegatedUnderParent: readDelegatedUnderParent(),
      }),
    ).values(),
  ]
    .map((members) => members[0]!.group!)
    .filter((group) => threads.some((thread) => thread.group?.id !== group.id))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}

/**
 * Moves threads into or out of groups, each on its own environment. A thread that changed group
 * since the caller read it keeps its newer group.
 */
export function useSetThreadGroups() {
  const gt = useGT();
  const m = useMessages();
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  return async (changes: readonly GroupChange[]) => {
    const results = await Promise.all(
      changes.map(({ thread, group }) =>
        setGroup({
          environmentId: thread.environmentId,
          input: { threadId: thread.id, group, expectedGroup: thread.group ?? null },
        }),
      ),
    );
    const failed = results.find((result) => result._tag === "Failure");
    if (failed) {
      toastManager.add({
        type: "error",
        title: gt`Some threads could not be updated`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(failed), m) ??
          gt`Check the connection and try again.`,
      });
    }
  };
}
