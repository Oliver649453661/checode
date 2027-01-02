import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { PastedSecret } from "@cheche/client-runtime/secret-request";
import type { EnvironmentId } from "@cheche/contracts";
import { pendingDraftWork } from "./pendingDraftWork";

export type PastedKey = PastedSecret & {
  readonly id: number;
  readonly text: string;
  /** Saving can finish while an edit blocks insertion of the reference. */
  readonly receipt?: {
    readonly owner: string;
    readonly environmentId: EnvironmentId;
    readonly file: string;
  };
};

type Keys = readonly PastedKey[];
const empty: Keys = [];
// Pending values must survive composer remounts but never enter persisted drafts or undo history.
type KeyBatch = { draft: string; keys: Keys; saving?: symbol };
const useKeys = create<ReadonlyMap<string, KeyBatch>>(() => new Map());

export function usePendingKeyOwners() {
  return useKeys(useShallow((state) => new Set(state.keys())));
}

export function pendingKeyOwners() {
  return useKeys.getState().keys();
}

export function subscribePendingKeyOwners(notify: () => void) {
  return useKeys.subscribe((next, previous) => {
    if (next.size !== previous.size || [...next.keys()].some((owner) => !previous.has(owner)))
      notify();
  });
}

export function hasPendingKeys(owner: string) {
  return useKeys.getState().has(owner);
}

// Discarding a draft can leave a save in flight and a new key with the same numeric id.
export function isPendingKey(owner: string, key: PastedKey) {
  return useKeys.getState().get(owner)?.keys.includes(key) ?? false;
}

function appendPendingKeys(current: Keys, incoming: readonly Omit<PastedKey, "id">[]): Keys {
  const firstId = (current.at(-1)?.id ?? 0) + 1;
  return [...current, ...incoming.map((key, index) => ({ ...key, id: firstId + index }))];
}

export function movePendingKeys(source: string, target: string) {
  const state = useKeys.getState();
  const entry = state.get(source);
  if (!entry || source === target) return false;
  const next = new Map(state);
  next.delete(source);
  next.set(target, {
    ...state.get(target),
    draft: target,
    keys: appendPendingKeys(state.get(target)?.keys ?? empty, entry.keys),
  });
  useKeys.setState(next, true);
  return true;
}

function updatePendingKeys(draft: string, owner: string, change: (current: Keys) => Keys) {
  useKeys.setState((state) => {
    const next = new Map(state);
    const updated = change(state.get(owner)?.keys ?? empty);
    if (updated.length) next.set(owner, { ...state.get(owner), draft, keys: updated });
    else next.delete(owner);
    return next;
  }, true);
}

export function stagePastedKeys(
  draft: string,
  owner: string,
  keys: readonly Omit<PastedKey, "id">[],
) {
  updatePendingKeys(draft, owner, (current) => appendPendingKeys(current, keys));
}

export function usePendingKeys(draft: string, owner: string) {
  const batch = useKeys((state) => state.get(owner));
  const update = (change: (current: Keys) => Keys) => updatePendingKeys(draft, owner, change);
  return [batch?.keys ?? empty, update, batch?.saving !== undefined] as const;
}

// A remounted composer must not start a second save for keys still in flight.
export function savePendingKeys(owner: string, save: () => Promise<void>) {
  const batch = useKeys.getState().get(owner);
  if (!batch || batch.saving) return;
  const saving = Symbol();
  useKeys.setState(new Map(useKeys.getState()).set(owner, { ...batch, saving }), true);
  pendingDraftWork.begin(owner);
  void save().finally(() => {
    pendingDraftWork.end(owner);
    const state = useKeys.getState();
    const remaining = state.get(owner);
    if (remaining?.saving === saving) {
      useKeys.setState(
        new Map(state).set(owner, { draft: remaining.draft, keys: remaining.keys }),
        true,
      );
    }
  });
}

export function clearPendingKeysWhere(matches: (draft: string, owner: string) => boolean) {
  const state = useKeys.getState();
  if (state.size)
    useKeys.setState(
      new Map([...state].filter(([owner, entry]) => !matches(entry.draft, owner))),
      true,
    );
}
