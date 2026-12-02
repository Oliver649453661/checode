import {
  RegisterFanoutGroup,
  fanoutMemberThreadId,
  type ModelSelection,
  type ProjectId,
} from "@cheche/contracts";
import * as Schema from "effect/Schema";
import { randomUUID } from "../../lib/utils";

const Draft = Schema.fromJsonString(
  Schema.Struct({ signature: Schema.String, createdAt: Schema.String, group: RegisterFanoutGroup }),
);
const decode = Schema.decodeUnknownOption(Draft);
const live = new Map<string, typeof Draft.Type>();

export async function reserveFanoutDraft(
  route: string,
  content: string,
  projectId: ProjectId,
  baseBranch: string,
  selections: readonly ModelSelection[],
  createdAt: string,
) {
  const key = `che:fanout-draft:${route}`;
  const digest = globalThis.crypto.subtle
    ? await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(content))
    : null;
  const signature = digest
    ? Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
    : content;
  let previous = live.get(key);
  try {
    const saved = digest ? decode(sessionStorage.getItem(key)) : null;
    if (!previous && saved?._tag === "Some") previous = saved.value;
  } catch {
    /* An in-memory reservation still protects this open draft. */
  }
  const contains = (draft: typeof Draft.Type) =>
    selections.every((s) =>
      draft.group.members.some((m) => JSON.stringify(m.selection) === JSON.stringify(s)),
    );
  if (previous && previous.signature === signature && contains(previous)) {
    live.set(key, previous);
    return previous;
  }
  const draft: typeof Draft.Type = {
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
  live.set(key, draft);
  try {
    if (digest) sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    /* Storage can be disabled. */
  }
  return draft;
}
export function finishFanoutDraft(route: string, groupId: string) {
  const key = `che:fanout-draft:${route}`;
  if (live.get(key)?.group.groupId !== groupId) return;
  live.delete(key);
  try {
    sessionStorage.removeItem(key);
  } catch {
    /* No persistent storage. */
  }
}
