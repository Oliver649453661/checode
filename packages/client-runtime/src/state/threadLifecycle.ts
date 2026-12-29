import type {
  EnvironmentId,
  OrchestrationV2ShellSnapshot,
  OrchestrationV2ThreadShell,
  ThreadId,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { Atom } from "effect/reactivity";

import type { AtomCommand } from "./runtime.ts";
import {
  type EnvironmentShellState,
  type ShellCommandReceipt,
  shellCommandHistoryInvalidated,
} from "./shell.ts";
import { getThreadShellSingleReplacement, linkThreadShellReplacement } from "./shellReducer.ts";

interface PendingThreadUpdate {
  readonly threadId: ThreadId;
  readonly apply: (thread: OrchestrationV2ThreadShell) => OrchestrationV2ThreadShell;
  confirmation?: {
    readonly expired: (
      snapshot: OrchestrationV2ShellSnapshot | null,
      history: EnvironmentShellState["commandHistory"],
    ) => boolean;
    readonly unsubscribe: () => void;
  };
}

export function createOptimisticThreadLifecycle(
  sourceSnapshotAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
  commandHistoryAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentShellState["commandHistory"]>,
) {
  const pendingAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<PendingThreadUpdate>>([]).pipe(Atom.keepAlive),
  );
  // A history change can retire several confirmations, or just acknowledge the same session.
  // Keep the list identity in the latter case so a marker alone doesn't redraw the rows.
  const visibleUpdatesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const updates = get(pendingAtom(environmentId));
      if (updates.length === 0) return updates;
      const snapshot = get(sourceSnapshotAtom(environmentId));
      const history = get(commandHistoryAtom(environmentId));
      const active = updates.filter((item) => !item.confirmation?.expired(snapshot, history));
      return active.length === updates.length ? updates : active;
    }),
  );
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) => {
    let previous: {
      readonly sourceThreads: ReadonlyArray<OrchestrationV2ThreadShell>;
      readonly pending: ReadonlyArray<PendingThreadUpdate>;
      readonly byThread: ReadonlyMap<ThreadId, ReadonlyArray<PendingThreadUpdate>>;
      readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
    } | null = null;
    return Atom.make((get) => {
      const snapshot = get(sourceSnapshotAtom(environmentId));
      const pending = get(visibleUpdatesAtom(environmentId));
      if (snapshot === null || pending.length === 0) {
        previous = null;
        return snapshot;
      }
      if (previous !== null && previous.pending === pending) {
        if (previous.sourceThreads === snapshot.threads) {
          return { ...snapshot, threads: previous.threads };
        }
        const diff = getThreadShellSingleReplacement(previous.sourceThreads, snapshot.threads);
        if (diff !== undefined && diff.prevRow.id === diff.nextRow.id) {
          const updates = previous.byThread.get(diff.nextRow.id);
          const nextRow =
            updates === undefined
              ? diff.nextRow
              : updates.reduce((current, update) => update.apply(current), diff.nextRow);
          const prevRow = previous.threads[diff.index]!;
          if (nextRow === prevRow) {
            previous = { ...previous, sourceThreads: snapshot.threads };
            return { ...snapshot, threads: previous.threads };
          }
          const nextThreads = previous.threads.slice();
          nextThreads[diff.index] = nextRow;
          linkThreadShellReplacement(previous.threads, nextThreads, diff.index, prevRow, nextRow);
          previous = { ...previous, sourceThreads: snapshot.threads, threads: nextThreads };
          return { ...snapshot, threads: nextThreads };
        }
      }
      const byThread = new Map<ThreadId, PendingThreadUpdate[]>();
      for (const update of pending) {
        const updates = byThread.get(update.threadId) ?? [];
        updates.push(update);
        byThread.set(update.threadId, updates);
      }
      if (byThread.size === 0) {
        previous = null;
        return snapshot;
      }
      const threads = snapshot.threads.map((thread) =>
        (byThread.get(thread.id) ?? []).reduce((current, update) => update.apply(current), thread),
      );
      previous = { sourceThreads: snapshot.threads, pending, byThread, threads };
      return { ...snapshot, threads };
    });
  });

  // Until the durable snapshot catches up, an older pending update can still replace what shows.
  const pendingThreadIdsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlySet<ThreadId> =>
        new Set(get(visibleUpdatesAtom(environmentId)).map((update) => update.threadId)),
    ),
  );

  function wrap<Input extends { readonly threadId: ThreadId }, E>(
    command: AtomCommand<
      { readonly environmentId: EnvironmentId; readonly input: Input },
      ShellCommandReceipt,
      E
    >,
    apply: (
      thread: OrchestrationV2ThreadShell,
      input: Input,
      now: DateTime.Utc,
      accepted: boolean,
    ) => OrchestrationV2ThreadShell,
  ): AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: Input },
    ShellCommandReceipt["value"],
    E
  > {
    return {
      label: command.label,
      run: (registry, target) =>
        Effect.suspend(() => {
          const now = DateTime.nowUnsafe();
          const pending = pendingAtom(target.environmentId);
          const source = sourceSnapshotAtom(target.environmentId);
          const history = commandHistoryAtom(target.environmentId);
          let latestSequence = registry.get(source)?.snapshotSequence ?? -Infinity;
          const update: PendingThreadUpdate = {
            threadId: target.input.threadId,
            apply: (thread) => apply(thread, target.input, now, update.confirmation !== undefined),
          };
          const remove = () =>
            registry.update(pending, (current) => current.filter((item) => item !== update));
          // Stays applied after the reply until a snapshot at or past its sequence replaces it,
          // or the shell rewinds (a restored backup) past the event log the reply refers to.
          const confirm = ({ value: { sequence }, dispatched }: ShellCommandReceipt) => {
            const expired = (
              snapshot: OrchestrationV2ShellSnapshot | null,
              currentHistory: EnvironmentShellState["commandHistory"],
            ) =>
              shellCommandHistoryInvalidated(dispatched, currentHistory) ||
              snapshot === null ||
              snapshot.snapshotSequence >= sequence ||
              (currentHistory === undefined && snapshot.snapshotSequence < latestSequence);
            const reconcile = () => {
              const snapshot = registry.get(source);
              const currentHistory = registry.get(history);
              if (snapshot !== null && !expired(snapshot, currentHistory)) {
                latestSequence = snapshot.snapshotSequence;
                return true;
              }
              // One rewind can settle multiple replies. Publish only the remaining updates.
              registry.update(pending, (current) =>
                current.filter((item) => {
                  if (!item.confirmation?.expired(snapshot, currentHistory)) return true;
                  item.confirmation.unsubscribe();
                  return false;
                }),
              );
              return false;
            };
            const unsubscribeSource = registry.subscribe(source, reconcile);
            const unsubscribeHistory = registry.subscribe(history, reconcile);
            update.confirmation = {
              expired,
              unsubscribe: () => {
                unsubscribeSource();
                unsubscribeHistory();
              },
            };
            if (reconcile()) registry.update(pending, (current) => [...current]);
          };
          registry.update(pending, (current) => [...current, update]);
          return command.run(registry, target).pipe(
            Effect.onExit((exit) =>
              Effect.sync(() => (Exit.isSuccess(exit) ? confirm(exit.value) : remove())),
            ),
            Effect.map(({ value }) => value),
          );
        }),
    };
  }

  return { snapshotAtom, pendingThreadIdsAtom, wrap };
}
