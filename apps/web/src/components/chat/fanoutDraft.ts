import {
  RegisterFanoutGroup,
  fanoutMemberThreadId,
  type ModelSelection,
  type ProjectId,
  ThreadId,
} from "@cheche/contracts";
import * as Schema from "effect/Schema";
import { modelSelectionsEqual } from "@cheche/shared/model";
import { randomUUID } from "../../lib/utils";

const Draft = Schema.fromJsonString(
  Schema.Struct({
    signature: Schema.String,
    createdAt: Schema.String,
    group: RegisterFanoutGroup,
    pending: Schema.optionalKey(Schema.Array(ThreadId)),
  }),
);
const decode = Schema.decodeUnknownOption(Draft);
const memoryOnly = new Map<string, typeof Draft.Type>();
type DraftStorage = "localStorage" | "sessionStorage";

/** Two windows can prepare the same persisted draft before either launch reaches the server. */
async function withDraftLock<A>(key: string, update: (storage: DraftStorage) => A): Promise<A> {
  try {
    if (globalThis.navigator?.locks)
      return await navigator.locks.request(key, () => update("localStorage"));
  } catch (cause) {
    if (!(cause instanceof DOMException && cause.name === "SecurityError")) throw cause;
  }
  return update("sessionStorage");
}

function readSaved(key: string, storage: DraftStorage) {
  try {
    const saved = decode(globalThis[storage]?.getItem(key));
    return saved._tag === "Some" ? saved.value : undefined;
  } catch {
    return undefined;
  }
}

function removeSaved(key: string, storage: DraftStorage) {
  try {
    globalThis[storage]?.removeItem(key);
  } catch {
    /* Browser storage may be disabled. */
  }
}

function saveDraft(key: string, draft: typeof Draft.Type, storage: DraftStorage) {
  if (globalThis.crypto.subtle) {
    try {
      globalThis[storage].setItem(key, JSON.stringify(draft));
      memoryOnly.delete(key);
      return;
    } catch {
      /* Keep the reservation in this window when the write fails. */
    }
  }
  memoryOnly.set(key, draft);
}

export async function reserveFanoutDraft(
  route: string,
  content: string,
  projectId: ProjectId,
  baseBranch: string,
  selections: readonly ModelSelection[],
  createdAt: string,
) {
  const routeKey = `che:fanout-draft:${route}`;
  const digest = globalThis.crypto.subtle
    ? await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(content))
    : null;
  const signature = digest
    ? Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
    : content;
  const key = `${routeKey}:${signature}`;
  return withDraftLock(routeKey, (storage) => {
    // v0.4 kept one reservation in the originating tab's session storage.
    const legacy = readSaved(routeKey, "sessionStorage");
    const previous = memoryOnly.get(key) ?? readSaved(key, storage) ?? legacy;
    const matches =
      previous?.signature === signature &&
      previous.group.projectId === projectId &&
      previous.group.baseBranch === baseBranch &&
      selections.every((s) =>
        previous.group.members.some((m) => modelSelectionsEqual(m.selection, s)),
      );
    const draft: typeof Draft.Type = matches
      ? previous
      : {
          signature,
          createdAt,
          group: {
            groupId: randomUUID(),
            projectId,
            baseBranch,
            members: selections.map((selection) => ({
              threadId: fanoutMemberThreadId(randomUUID()),
              selection,
            })),
          },
        };
    saveDraft(key, draft, storage);
    if (legacy?.group.groupId === draft.group.groupId && !memoryOnly.has(key))
      removeSaved(routeKey, "sessionStorage");
    return draft;
  });
}
export function confirmFanoutStarts(
  route: string,
  draft: typeof Draft.Type,
  started: readonly ThreadId[],
) {
  const routeKey = `che:fanout-draft:${route}`;
  const key = `${routeKey}:${draft.signature}`;
  return withDraftLock(routeKey, (storage) => {
    const current = memoryOnly.get(key) ?? readSaved(key, storage);
    if (current?.group.groupId !== draft.group.groupId) return;
    const pending = (current.pending ?? current.group.members.map((m) => m.threadId)).filter(
      (id) => !started.includes(id),
    );
    if (pending.length) {
      saveDraft(key, { ...current, pending }, storage);
    } else {
      memoryOnly.delete(key);
      removeSaved(key, storage);
      if (readSaved(routeKey, "sessionStorage")?.group.groupId === draft.group.groupId)
        removeSaved(routeKey, "sessionStorage");
    }
  });
}
