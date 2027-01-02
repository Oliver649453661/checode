import type { EnvironmentThreadShell } from "@cheche/client-runtime/state/shell";
import {
  createThreadJumpHints,
  threadJumpHintLabels,
} from "@cheche/client-runtime/thread-jump-hints";
import { THREAD_JUMP_KEYBINDING_COMMANDS } from "@cheche/contracts";
import { useSyncExternalStore } from "react";

import type { PendingNewTask } from "../../state/pending-new-tasks-model";
import type { ThreadListV2ListItem } from "../threads/threadListV2";
import {
  useHardwareKeyboardCommand,
  type HardwareKeyboardCommand,
} from "./hardwareKeyboardCommands";

type ThreadShortcutListItem = ThreadListV2ListItem | { readonly type: "v2-show-more" };
type ThreadJumpListItem = Extract<ThreadShortcutListItem, { type: "v2-thread" | "v2-pending" }>;

export const threadJumpHints = createThreadJumpHints();

export function threadJumpIndex(command: HardwareKeyboardCommand) {
  return THREAD_JUMP_KEYBINDING_COMMANDS.findIndex((candidate) => candidate === command);
}

function threadJumpItems(items: ReadonlyArray<ThreadShortcutListItem>) {
  return items.filter(
    (item): item is ThreadJumpListItem => item.type === "v2-thread" || item.type === "v2-pending",
  );
}

export function threadJumpTarget(
  items: ReadonlyArray<ThreadShortcutListItem>,
  command: HardwareKeyboardCommand,
) {
  const index = threadJumpIndex(command);
  if (index < 0) return null;
  const jumpItems = threadJumpItems(items);
  const key = threadJumpHints.order(jumpItems.map((item) => item.key))[index];
  return jumpItems.find((item) => item.key === key) ?? null;
}

/**
 * Opens the row a thread jump shortcut names, and returns each row's hint by key while the jump
 * modifier is held, or null.
 */
export function useThreadJumpShortcuts(
  items: ReadonlyArray<ThreadShortcutListItem>,
  listVisible: boolean,
  onSelectThread: (thread: EnvironmentThreadShell) => void,
  onSelectPendingTask: (pendingTask: PendingNewTask) => void,
): ReadonlyMap<string, string> | null {
  const jumpToThread = (command: HardwareKeyboardCommand) => {
    const target = threadJumpTarget(items, command);
    if (!target) return false;
    if (target.type === "v2-thread") onSelectThread(target.item.thread);
    else onSelectPendingTask(target.pendingTask);
    return true;
  };
  useHardwareKeyboardCommand(THREAD_JUMP_KEYBINDING_COMMANDS, jumpToThread);
  const hintsVisible = useSyncExternalStore(
    threadJumpHints.subscribe,
    threadJumpHints.getSnapshot,
    threadJumpHints.getSnapshot,
  );
  // A thread can cover the active list and still accept jumps. Only a visible list sets the badges.
  if (!listVisible || !hintsVisible) return null;
  return threadJumpHintLabels(
    threadJumpHints.order(threadJumpItems(items).map((item) => item.key)),
    process.env.EXPO_OS === "ios" ? "ios" : "android",
  );
}
