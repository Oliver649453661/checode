import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextId,
  type OrchestrationMessageContext,
  ReviewCommentContextRecord,
  type ScopedThreadRef,
} from "@cheche/contracts";
import {
  formatComposerContextReference,
  reidentifyComposerContext,
} from "@cheche/shared/composerContextReferences";
import {
  buildReviewCommentContextRecord,
  type ReviewCommentTarget,
} from "@cheche/shared/reviewCommentFormat";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import {
  parseScopedThreadKey,
  scopedThreadKey as threadKey,
} from "@cheche/client-runtime/environment";
import { randomUUID, chePlatform } from "../platform/native.ts";
import { NewChatDraft, newChatDraftAtom } from "./newChatDraft.ts";
import { appAtomRegistry } from "./registry.ts";

/** A review comment waiting in the thread's draft: its chip and the record the chip names. */
export interface PendingReviewComment {
  readonly reference: string;
  readonly record: ReviewCommentContextRecord;
}

const COMMENTS_FILE = "review-comments.json";
const EMPTY: ReadonlyArray<PendingReviewComment> = [];

const ReviewCommentsDocument = Schema.Struct({
  version: Schema.Literal(1),
  comments: Schema.Record(
    Schema.String,
    Schema.Struct({
      records: Schema.Array(ReviewCommentContextRecord),
      draft: Schema.optional(NewChatDraft),
    }),
  ),
});
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewCommentsDocument));
const encodeDocument = Schema.encodeUnknownSync(Schema.fromJsonString(ReviewCommentsDocument));

interface PendingReview {
  readonly items: ReadonlyArray<PendingReviewComment>;
  readonly draft?: NewChatDraft;
}

const stateAtom = Atom.make<Readonly<Record<string, PendingReview>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:review-comments"),
);

const pendingFamily = Atom.family((key: string) =>
  Atom.map(stateAtom, (byThread) => byThread[key]?.items ?? EMPTY).pipe(
    Atom.withLabel(`nitro:review-comments:${key}`),
  ),
);

export const reviewCommentKeysAtom = Atom.map(stateAtom, Object.keys);
export const savedReviewDraftsAtom = Atom.map(stateAtom, (byThread) =>
  Object.entries(byThread).flatMap(([key, { draft, items }]) => {
    if (
      !draft?.environmentId ||
      !draft.projectId ||
      !items[0] ||
      threadKey({ environmentId: draft.environmentId, threadId: draft.threadId }) !== key
    )
      return [];
    return [{ draft, label: items[0].record.label }];
  }),
);

let loading: Promise<void> | undefined;
export const reviewCommentsLoadedAtom = Atom.make(false).pipe(Atom.keepAlive);
const clearedBeforeLoad = new Set<string>();
const clearedEnvironmentsBeforeLoad = new Set<string>();
let writes: Promise<void> = Promise.resolve();

function mergePendingComments(
  saved: ReadonlyArray<PendingReviewComment>,
  current: ReadonlyArray<PendingReviewComment>,
): ReadonlyArray<PendingReviewComment> {
  if (saved.length === 0) return current;
  if (current.length === 0) return saved;
  const merged = [...saved];
  for (const item of current) {
    if (merged.length >= COMPOSER_CONTEXT_MAX_RECORDS) break;
    const duplicate = saved.some(
      ({ record }) =>
        record.contextId === item.record.contextId ||
        (item.record.pullRequest !== undefined &&
          record.pullRequest?.url === item.record.pullRequest.url &&
          record.filePath === item.record.filePath),
    );
    if (!duplicate) merged.push(item);
  }
  return merged;
}

function load(): Promise<void> {
  loading ??= Promise.resolve()
    .then(() => chePlatform().readCacheFile(COMMENTS_FILE))
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeDocument(raw);
      const current = appAtomRegistry.get(stateAtom);
      const next: Record<string, PendingReview> = { ...current };
      let changed = false;
      let pruned = false;
      if (document?._tag === "Some") {
        for (const [key, { records, draft }] of Object.entries(document.value.comments)) {
          if (clearedEnvironmentsBeforeLoad.has(parseScopedThreadKey(key)?.environmentId ?? "")) {
            pruned = true;
            continue;
          }
          if (clearedBeforeLoad.has(key) || records.length === 0) continue;
          const saved = records.map((record) => ({
            reference: formatComposerContextReference(record),
            record,
          }));
          next[key] = {
            items: mergePendingComments(saved, current[key]?.items ?? EMPTY),
            draft: current[key]?.draft ?? draft,
          };
          changed = true;
        }
      }
      clearedBeforeLoad.clear();
      clearedEnvironmentsBeforeLoad.clear();
      Atom.batch(() => {
        if (changed) appAtomRegistry.set(stateAtom, next);
        appAtomRegistry.set(reviewCommentsLoadedAtom, true);
      });
      if (pruned) void save();
    })
    .catch(() => {
      // A locked file must not be overwritten by the first edit. Retry on next access.
      loading = undefined;
    });
  return loading;
}

function save(): Promise<void> {
  // After the read, so a save never drops comments the file holds.
  writes = writes
    .then(load)
    .then(() => {
      if (!appAtomRegistry.get(reviewCommentsLoadedAtom)) return;
      const comments = Object.fromEntries(
        Object.entries(appAtomRegistry.get(stateAtom)).map(
          ([key, { items, draft }]) =>
            [key, { records: items.map((item) => item.record), draft }] as const,
        ),
      );
      return chePlatform().writeCacheFile(COMMENTS_FILE, encodeDocument({ version: 1, comments }));
    })
    // A failed write leaves the comments in memory; the next edit writes again.
    .catch(() => undefined);
  return writes;
}

function readPending(key: string): ReadonlyArray<PendingReviewComment> {
  return appAtomRegistry.get(stateAtom)[key]?.items ?? EMPTY;
}

function setPending(
  key: string,
  next: ReadonlyArray<PendingReviewComment>,
  restored?: NewChatDraft,
): void {
  void load();
  const current = appAtomRegistry.get(stateAtom);
  if (next.length === 0) {
    if (!(key in current)) return;
    const { [key]: _removed, ...rest } = current;
    appAtomRegistry.set(stateAtom, rest);
  } else {
    const active = appAtomRegistry.get(newChatDraftAtom);
    const draft =
      active?.environmentId &&
      threadKey({ environmentId: active.environmentId, threadId: active.threadId }) === key
        ? active
        : (current[key]?.draft ?? restored);
    appAtomRegistry.set(stateAtom, { ...current, [key]: { items: next, draft } });
  }
  void save();
}

/** Resolves once saved review comments have been read into memory. */
export function waitForReviewCommentsLoaded(): Promise<void> {
  return load();
}

/** The review comments the thread's next message carries, as apps/mobile adds them to its draft. */
export function pendingReviewCommentsAtom(ref: ScopedThreadRef) {
  void load();
  return pendingFamily(threadKey(ref));
}

const isReviewCommentContextRecord = Schema.is(ReviewCommentContextRecord);

/** Adds a comment on `target`; false when the draft already holds as many records as a message can. */
export function addReviewComment(
  ref: ScopedThreadRef,
  target: ReviewCommentTarget,
  comment: string,
): boolean {
  const key = threadKey(ref);
  const current = readPending(key);
  if (current.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  const baseRecord = buildReviewCommentContextRecord(target, comment);
  if (!isReviewCommentContextRecord(baseRecord)) return false;
  const { text, context } = reidentifyComposerContext(
    formatComposerContextReference(baseRecord),
    [baseRecord],
    randomUUID,
  );
  const record = context.records[0];
  if (!record || !isReviewCommentContextRecord(record)) return false;
  setPending(key, [...current, { reference: text.trim(), record }]);
  return true;
}

/** Adds a pull request's context chip once; false when the draft already holds as many as it can. */
export function addPullRequestContext(
  ref: ScopedThreadRef,
  record: ReviewCommentContextRecord,
): boolean {
  const key = threadKey(ref);
  const current = readPending(key);
  const attached = current.some(
    ({ record: existing }) =>
      existing.pullRequest?.url === record.pullRequest?.url &&
      existing.filePath === record.filePath,
  );
  if (attached) return true;
  if (current.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  setPending(key, [...current, { reference: formatComposerContextReference(record), record }]);
  return true;
}

export function removeReviewComment(ref: ScopedThreadRef, contextId: string): void {
  const key = threadKey(ref);
  const current = readPending(key);
  const next = current.filter((comment) => comment.record.contextId !== contextId);
  if (next.length === current.length) return;
  setPending(key, next);
}

export function rememberReviewCheckout(draft: NewChatDraft): void {
  if (!draft.environmentId) return;
  const key = threadKey({ environmentId: draft.environmentId, threadId: draft.threadId });
  const items = readPending(key);
  if (items.length) setPending(key, items);
}

export function clearReviewComments(ref: ScopedThreadRef): void {
  const key = threadKey(ref);
  if (!appAtomRegistry.get(reviewCommentsLoadedAtom)) {
    clearedBeforeLoad.add(key);
    if (readPending(key).length === 0) {
      void save();
      return;
    }
  }
  setPending(key, EMPTY);
}

/**
 * Takes the pending comments for a send: the text with their chips after it, and their records.
 * When `contextIds` is given, only those captured comments are taken and newer ones stay pending.
 * `restore` puts them back when the send fails.
 */
export function takeReviewComments(
  ref: ScopedThreadRef,
  text: string,
  contextIds?: ReadonlySet<ComposerContextId>,
) {
  const key = threadKey(ref);
  const current = readPending(key);
  const draft = appAtomRegistry.get(stateAtom)[key]?.draft;
  const comments =
    contextIds === undefined
      ? current
      : current.filter((comment) => contextIds.has(comment.record.contextId));
  if (comments.length === 0) return { text, context: undefined, restore: () => {} };
  setPending(
    key,
    contextIds === undefined
      ? EMPTY
      : current.filter((comment) => !contextIds.has(comment.record.contextId)),
  );
  const context: OrchestrationMessageContext = {
    version: 1,
    records: comments.map((comment) => comment.record),
  };
  return {
    text: [text, ...comments.map((comment) => comment.reference)]
      .filter((part) => part.length > 0)
      .join("\n\n"),
    context,
    restore: () => setPending(key, [...comments, ...readPending(key)], draft),
  };
}

export function moveReviewComments(from: string, to: string): void {
  const { [from]: comments, ...rest } = appAtomRegistry.get(stateAtom);
  if (!comments?.items.length || rest[to]?.items.length) return;
  appAtomRegistry.set(stateAtom, { ...rest, [to]: { items: comments.items } });
  void save();
}

export async function clearEnvironmentReviewComments(environmentId: string): Promise<void> {
  const loaded = appAtomRegistry.get(reviewCommentsLoadedAtom);
  if (!loaded) clearedEnvironmentsBeforeLoad.add(environmentId);
  const current = appAtomRegistry.get(stateAtom);
  const next: Record<string, PendingReview> = {};
  let changed = false;
  for (const [key, comments] of Object.entries(current)) {
    if (key.startsWith(environmentId + ":")) {
      changed = true;
      continue;
    }
    next[key] = comments;
  }
  if (changed) appAtomRegistry.set(stateAtom, next);
  if (!loaded) {
    await load();
    return writes;
  }
  if (changed) await save();
}
