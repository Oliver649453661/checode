import { readSavedDrafts, UnreadableSavedDraft } from "@cheche/client-runtime/state/saved-drafts";
import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  type ComposerContextRecord,
  OrchestrationMessageContext,
} from "@cheche/contracts";
import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@cheche/shared/composerContextReferences";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

import { chePlatform } from "../platform/native.ts";
import { appAtomRegistry } from "./registry.ts";

/**
 * apps/mobile's composer drafts: each composer's unsent text and the context records its mention
 * chips name, kept as a file beside the environment caches so a draft survives leaving the thread
 * and relaunching. Attachments stay in `composerAttachments.ts`.
 */
const DRAFTS_FILE = "composer-drafts.json";
const SAVE_DELAY_MS = 300;

export interface ComposerDraft {
  readonly text: string;
  readonly records: ReadonlyArray<ComposerContextRecord>;
}

const EMPTY_DRAFT: ComposerDraft = { text: "", records: [] };

const QUEUED_EDIT_MARKER = "~queued-edit~";

/** A queued message is edited in a draft of its own, so the thread's unsent draft survives it. */
export function queuedEditDraftKey(threadKey: string, runId: string): string {
  return `${threadKey}${QUEUED_EDIT_MARKER}${runId}`;
}

const isEmptyDraft = (draft: ComposerDraft | undefined) =>
  draft === undefined || (draft.text.trim() === "" && draft.records.length === 0);

const decodeDraft = Schema.decodeUnknownOption(
  Schema.Struct({ text: Schema.String, context: Schema.optional(OrchestrationMessageContext) }),
);
const DraftsDocument = Schema.Struct({
  version: Schema.Literal(1),
  drafts: Schema.Record(Schema.String, Schema.Unknown),
  unreadableDrafts: Schema.optional(Schema.Array(UnreadableSavedDraft)),
});
let unreadableDrafts: ReadonlyArray<UnreadableSavedDraft> = [];
const decodeDocument = Schema.decodeUnknownOption(Schema.fromJsonString(DraftsDocument));
const encodeDocument = Schema.encodeUnknownSync(Schema.fromJsonString(DraftsDocument));

const state = Atom.make<{
  readonly drafts: Readonly<Record<string, ComposerDraft>>;
  readonly ready: boolean;
}>({ drafts: {}, ready: false }).pipe(Atom.keepAlive, Atom.withLabel("nitro:composer-drafts"));

export const composerDraftsAtom = Atom.map(state, (value) => value.drafts);
export const composerDraftsReadyAtom = Atom.map(state, (value) => value.ready);
export const composerDraftTextAtom = Atom.family((key: string) =>
  Atom.map(composerDraftsAtom, (drafts) => drafts[key]?.text ?? ""),
);

let loading: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;

function load() {
  loading ??= Promise.resolve()
    .then(() => chePlatform().readCacheFile(DRAFTS_FILE))
    .then((raw) => {
      const document = raw === undefined ? undefined : decodeDocument(raw);
      const saved: Record<string, ComposerDraft> = {};
      if (document?._tag === "Some") {
        const recovered = readSavedDrafts(document.value, decodeDraft);
        unreadableDrafts = recovered.unreadableDrafts;
        for (const [key, draft] of recovered.drafts) {
          if (Object.hasOwn(saved, key)) {
            unreadableDrafts = [...unreadableDrafts, { key, draft }];
            continue;
          }
          saved[key] = { text: draft.text, records: draft.context?.records ?? [] };
        }
      }
      // Edits made before the file was read win over what it holds.
      const current = appAtomRegistry.get(state).drafts;
      const drafts = { ...saved, ...current };
      // An edit of a queued message ends with the app, so the draft it left goes back to its
      // thread's composer when that is empty and is dropped otherwise.
      for (const [key, draft] of Object.entries(saved)) {
        const marker = key.indexOf(QUEUED_EDIT_MARKER);
        if (marker === -1 || key in current) continue;
        delete drafts[key];
        const threadKey = key.slice(0, marker);
        // Attachment chips with no record are the queued message's own, which stay with it.
        const recordIds = new Set(draft.records.map((record) => record.contextId));
        const text = replaceComposerContextReferences(draft.text, (reference) =>
          (reference.kind === "file" || reference.kind === "image") &&
          !recordIds.has(reference.contextId)
            ? ""
            : reference.source,
        );
        if (isEmptyDraft(drafts[threadKey])) drafts[threadKey] = { ...draft, text };
      }
      const cleaned = Object.fromEntries(
        Object.entries(drafts).filter(([, draft]) => !isEmptyDraft(draft)),
      );
      appAtomRegistry.set(state, { drafts: cleaned, ready: true });
    })
    .catch(() => {
      // Retry an unreadable cache before overwriting a possible handoff destination.
      loading = undefined;
    });
  return loading;
}

function scheduleSave() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    // After the read, so a save never drops drafts the file holds.
    writes = writes
      .then(load)
      .then(() => {
        if (!appAtomRegistry.get(composerDraftsReadyAtom)) return;
        const drafts = Object.fromEntries(
          Object.entries(appAtomRegistry.get(state).drafts).flatMap(([key, draft]) =>
            isEmptyDraft(draft)
              ? []
              : [
                  [
                    key,
                    {
                      text: draft.text,
                      ...(draft.records.length > 0
                        ? { context: { version: 1 as const, records: draft.records } }
                        : {}),
                    },
                  ] as const,
                ],
          ),
        );
        return chePlatform().writeCacheFile(
          DRAFTS_FILE,
          encodeDocument({ version: 1, drafts, unreadableDrafts }),
        );
      })
      // A failed write leaves the draft in memory; the next edit writes again.
      .catch(() => undefined);
  }, SAVE_DELAY_MS);
}

function update(key: string, transform: (draft: ComposerDraft) => ComposerDraft) {
  void load();
  const current = appAtomRegistry.get(state);
  appAtomRegistry.set(state, {
    ...current,
    drafts: { ...current.drafts, [key]: transform(current.drafts[key] ?? EMPTY_DRAFT) },
  });
  scheduleSave();
}

export function readComposerDraft(key: string): ComposerDraft {
  return appAtomRegistry.get(state).drafts[key] ?? EMPTY_DRAFT;
}

/** Resolves once the saved drafts file has been read into memory. */
export function waitForComposerDraftsLoaded(): Promise<void> {
  return load();
}

/** Whether the saved drafts have been read, so a composer that mounted earlier can take its own. */
export function useComposerDraftsReady(): boolean {
  void load();
  return useAtomValue(composerDraftsReadyAtom);
}

// A queued edit has its own key, so recovered answers never replace the message being edited.
export const draftLoaders = new Map<string, (text: string, caret?: number) => void>();

export async function appendUnsentAnswers(key: string, answers: ReadonlyArray<string>) {
  await waitForComposerDraftsLoaded();
  const current = readComposerDraft(key).text.trimEnd();
  const text = [current, ...answers].filter(Boolean).join("\n\n");
  const loader = draftLoaders.get(key);
  if (loader) loader(text);
  else setComposerDraftText(key, text);
}

export function setComposerDraftText(key: string, text: string): void {
  if (readComposerDraft(key).text === text) return;
  update(key, (draft) => ({ ...draft, text }));
}

/**
 * Adds the record a mention chip names; false when the draft already holds as many records as a
 * message can carry. A record already attached is replaced, so a renamed thread sends its new title.
 */
export function addComposerDraftRecord(key: string, record: ComposerContextRecord): boolean {
  const { records } = readComposerDraft(key);
  const attached = records.some((existing) => existing.contextId === record.contextId);
  if (!attached && records.length >= COMPOSER_CONTEXT_MAX_RECORDS) return false;
  update(key, (draft) => ({
    ...draft,
    records: attached
      ? draft.records.map((existing) =>
          existing.contextId === record.contextId ? record : existing,
        )
      : [...draft.records, record],
  }));
  return true;
}

/** The records whose chips `text` still names, as the context its send carries. */
export function composerDraftContext(
  key: string,
  text: string,
): ReadonlyArray<ComposerContextRecord> {
  const named = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  return readComposerDraft(key).records.filter((record) => named.has(record.contextId));
}

/** Clearing can synchronously move another thread's draft here. Return what the editor should show. */
export function clearComposerDraft(key: string): ComposerDraft {
  const current = appAtomRegistry.get(state);
  const draft = current.drafts[key];
  if (draft === undefined) return EMPTY_DRAFT;
  if (current.ready) {
    const { [key]: _removed, ...rest } = current.drafts;
    appAtomRegistry.set(state, { ...current, drafts: rest });
    scheduleSave();
  } else if (draft.text !== "" || draft.records.length > 0) {
    update(key, () => EMPTY_DRAFT);
  }
  return readComposerDraft(key);
}

/** Moves `from`'s text and records over `to`'s, e.g. an edit whose queued message started. */
export function moveComposerDraft(from: string, to: string): void {
  if (from === to) return;
  const draft = readComposerDraft(from);
  update(to, () => draft);
  clearComposerDraft(from);
}

/**
 * Migrates a draft across environments as plain text (flattening environment-scoped context chips
 * to their labels) and cleans up the old key.
 */
export function migrateComposerDraft(from: string, to: string): void {
  if (from === to) return;
  const draft = readComposerDraft(from);
  const text = replaceComposerContextReferences(draft.text, (reference) => reference.label);
  if (text.trim() !== "") {
    setComposerDraftText(to, text);
  }
  clearComposerDraft(from);
}

/** Puts a failed send's text and records back ahead of any text and records added since. */
export function restoreComposerDraft(
  key: string,
  text: string,
  records: ReadonlyArray<ComposerContextRecord>,
): void {
  update(key, (draft) => ({
    text:
      text === "" || draft.text === text
        ? draft.text
        : draft.text === ""
          ? text
          : `${text}\n\n${draft.text}`,
    records: [
      ...records,
      ...draft.records.filter(
        (record) => !records.some((restored) => restored.contextId === record.contextId),
      ),
    ],
  }));
}

const freshSessionFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** Set while `/clear` is armed: the thread's next message starts a fresh provider session. */
export function freshSessionAtom(key: string) {
  return freshSessionFamily(key);
}

export function setFreshSessionPending(key: string, pending: boolean): void {
  appAtomRegistry.set(freshSessionFamily(key), pending);
}

const keepFullHistoryFamily = Atom.family((_key: string) => Atom.make(false).pipe(Atom.keepAlive));

/** apps/mobile's compact-before-send opt-out: the thread's next send keeps its full history. */
export function keepFullHistoryAtom(key: string) {
  return keepFullHistoryFamily(key);
}

export function setKeepFullHistory(key: string, keep: boolean): void {
  appAtomRegistry.set(keepFullHistoryFamily(key), keep);
}
