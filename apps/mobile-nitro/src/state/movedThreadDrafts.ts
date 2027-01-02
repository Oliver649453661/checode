import { scopedThreadKey as threadKey } from "@cheche/client-runtime/environment";
import { subscribeMovedThreadDrafts } from "@cheche/client-runtime/state/peerLinks";
import { Atom } from "effect/reactivity";

import {
  draftAttachmentKeysAtom,
  moveDraftAttachments,
  readDraftAttachments,
} from "./composerAttachments.ts";
import {
  composerDraftsAtom,
  composerDraftsReadyAtom,
  moveComposerDraft,
  readComposerDraft,
  waitForComposerDraftsLoaded,
} from "./composerDrafts.ts";
import { appAtomRegistry } from "./registry.ts";
import { environmentThreadShells } from "./threads.ts";
import {
  moveReviewComments,
  reviewCommentKeysAtom,
  reviewCommentsLoadedAtom,
  waitForReviewCommentsLoaded,
} from "./reviewComments.ts";
import { environmentCatalog } from "./environments.ts";

const unsentDraftKeysAtom = Atom.make((get) => {
  if (!get(composerDraftsReadyAtom) || !get(reviewCommentsLoadedAtom)) return [];
  const keys = new Set([...get(draftAttachmentKeysAtom), ...get(reviewCommentKeysAtom)]);
  for (const [key, draft] of Object.entries(get(composerDraftsAtom))) {
    if (draft.text.trim() !== "" || draft.records.length > 0) keys.add(key);
  }
  return [...keys];
}).pipe(
  Atom.withEquality(
    (a: readonly string[], b: readonly string[]) =>
      a.length === b.length && a.every((key, i) => key === b[i]),
  ),
);

/** Takes a thread's unsent draft and attachments along when it moves to another machine. */
export function installMovedThreadDrafts(): () => void {
  void waitForComposerDraftsLoaded();
  void waitForReviewCommentsLoaded();
  return subscribeMovedThreadDrafts({
    registry: appAtomRegistry,
    draftKeysAtom: unsentDraftKeysAtom,
    threadRefsAtom: environmentThreadShells.threadRefsAtom,
    threadShellAtom: environmentThreadShells.quietThreadShellAtom,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    move: (from, to) => {
      const fromKey = threadKey(from);
      const toKey = threadKey(to);
      const destination = readComposerDraft(toKey);
      if (
        destination.text.trim() !== "" ||
        destination.records.length > 0 ||
        readDraftAttachments(toKey).length > 0 ||
        appAtomRegistry.get(reviewCommentKeysAtom).includes(toKey)
      ) {
        return;
      }
      // A second handoff may already be waiting on the destination.
      Atom.batch(() => {
        moveComposerDraft(fromKey, toKey);
        moveDraftAttachments(fromKey, toKey, to.environmentId, from.environmentId);
        moveReviewComments(fromKey, toKey);
      });
    },
  });
}
