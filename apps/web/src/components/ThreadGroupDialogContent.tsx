import { randomUUID } from "../lib/utils";
import type { EnvironmentThreadShell } from "@cheche/client-runtime/state/models";
import { threadGroups } from "@cheche/client-runtime/state/thread-groups";
import { filterVisibleThreadListThreads } from "@cheche/client-runtime/state/thread-list";
import type { ThreadGroup } from "@cheche/contracts";
import { T, useGT } from "gt-react";
import { ListTreeIcon } from "lucide-react";
import { useState } from "react";

import { useDelegatedUnderParent, useThreadShells } from "../state/entities";
import { useSetThreadGroups } from "./ThreadGroupDialog";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { Input } from "./ui/input";

type Thread = EnvironmentThreadShell;
export type ThreadGroupDialogRequest =
  | { kind: "add"; threads: readonly Thread[] }
  | { kind: "rename" | "dissolve"; threads: readonly Thread[]; group: ThreadGroup };

export function ThreadGroupDialogContent({
  request,
  close,
}: {
  request: ThreadGroupDialogRequest;
  close: () => void;
}) {
  const gt = useGT();
  const shells = useThreadShells();
  const all = filterVisibleThreadListThreads(shells, {
    delegatedUnderParent: useDelegatedUnderParent(),
  });
  const listedGroups = [...threadGroups(all).values()].map((members) => members[0]!.group!);
  const [pendingGroups, setPendingGroups] = useState<readonly ThreadGroup[] | null>(null);
  const groups = pendingGroups ?? listedGroups;
  const [name, setName] = useState(request.kind === "rename" ? request.group.name : "");
  const busy = pendingGroups !== null;
  const setGroups = useSetThreadGroups();
  const removing = request.kind === "dissolve";
  // Typing an existing name joins that group. Two groups with one name are hard to tell apart.
  const namedGroup =
    request.kind === "add"
      ? groups.find((g) => g.name.toLowerCase() === name.trim().toLowerCase())
      : undefined;

  const apply = async (target: ThreadGroup | null) => {
    setPendingGroups(groups);
    // Align with `canEdit`/`onEdit`: update non-archived members of the group.
    const targets =
      request.kind === "add"
        ? request.threads
        : shells.filter(
            (thread) => thread.group?.id === request.group.id && thread.archivedAt === null,
          );
    await setGroups(targets.map((thread) => ({ thread, group: target })));
    close();
  };

  const title =
    request.kind === "rename"
      ? gt`Rename group`
      : removing
        ? gt`Ungroup threads`
        : gt`Add to group`;
  const submit = () => {
    if (busy) return;
    if (removing) return void apply(null);
    if (!name.trim()) return;
    void apply(
      request.kind === "rename"
        ? { id: request.group.id, name: name.trim() }
        : (namedGroup ?? { id: randomUUID(), name: name.trim() }),
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="sm:max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <span className="flex items-center gap-2">
                <ListTreeIcon className="size-4" />
                {title}
              </span>
            </DialogTitle>
            {removing ? (
              <DialogDescription>
                <T>Threads stay in their current lists.</T>
              </DialogDescription>
            ) : null}
          </DialogHeader>
          <DialogPanel>
            {removing ? null : (
              <Input
                aria-label={gt`Group name`}
                autoFocus
                placeholder={gt`Group name`}
                value={name}
                maxLength={80}
                onChange={(event) => setName(event.target.value)}
              />
            )}
            {request.kind === "add" && groups.length > 0 ? (
              <div className="mt-3 flex flex-col">
                {groups
                  .filter(
                    (g) =>
                      request.threads.some((t) => t.group?.id !== g.id) &&
                      g.name.toLowerCase().includes(name.trim().toLowerCase()),
                  )
                  .map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      disabled={busy}
                      onClick={() => void apply(g)}
                      className="flex h-9 cursor-pointer items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                    >
                      <ListTreeIcon className="size-4 shrink-0 text-muted-foreground" />
                      <span className="truncate">{g.name}</span>
                    </button>
                  ))}
              </div>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={busy || (!removing && !name.trim())}>
              {removing
                ? title
                : request.kind === "rename"
                  ? gt`Save`
                  : namedGroup
                    ? gt`Add to group`
                    : gt`Create group`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
