import { pastedSecretReferenceFiles } from "@cheche/client-runtime/secret-request";
import type { ComposerContextId, ComposerContextKind } from "@cheche/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@cheche/shared/composerContextReferences";

export interface ComposerContextReference {
  kind: ComposerContextKind;
  contextId: string;
  label: string;
}

export function producerIdFromComposerContextId(
  kind: ComposerContextKind,
  contextId: string,
): string {
  const prefix = `${kind}_`;
  return contextId.startsWith(prefix) ? contextId.slice(prefix.length) : contextId;
}

export function formatInlineContextReference(reference: ComposerContextReference): string {
  return formatComposerContextReference({
    kind: reference.kind,
    contextId: reference.contextId as ComposerContextId,
    label: reference.label,
  });
}

const PROMPT_MEMO_LIMIT = 8;
const EMPTY_INLINE_CONTEXT_IDS: ReadonlyArray<string> = Object.freeze([]);
const EMPTY_INLINE_CONTEXT_ID_SET: ReadonlySet<string> = new Set<string>();
const inlineContextIdsMemo = new Map<
  string,
  { readonly ids: ReadonlyArray<string>; readonly set: ReadonlySet<string> }
>();

function readInlineContextIdsEntry(prompt: string) {
  if (!prompt.includes("che-context://")) {
    return { ids: EMPTY_INLINE_CONTEXT_IDS, set: EMPTY_INLINE_CONTEXT_ID_SET };
  }
  const cached = inlineContextIdsMemo.get(prompt);
  if (cached !== undefined) {
    inlineContextIdsMemo.delete(prompt);
    inlineContextIdsMemo.set(prompt, cached);
    return cached;
  }
  const set = new Set<string>();
  for (const occurrence of collectComposerContextReferences(prompt)) {
    set.add(occurrence.contextId);
  }
  const entry = {
    ids: set.size === 0 ? EMPTY_INLINE_CONTEXT_IDS : Array.from(set),
    set: set.size === 0 ? EMPTY_INLINE_CONTEXT_ID_SET : set,
  };
  inlineContextIdsMemo.set(prompt, entry);
  if (inlineContextIdsMemo.size > PROMPT_MEMO_LIMIT) {
    const oldest = inlineContextIdsMemo.keys().next().value;
    if (oldest !== undefined) inlineContextIdsMemo.delete(oldest);
  }
  return entry;
}

export function collectInlineContextIds(prompt: string): string[] {
  const { ids } = readInlineContextIdsEntry(prompt);
  return ids.length === 0 ? [] : ids.slice();
}

export function collectInlineContextIdSet(prompt: string): ReadonlySet<string> {
  return readInlineContextIdsEntry(prompt).set;
}

type PastedSecretReferenceFile = ReturnType<typeof pastedSecretReferenceFiles>[number];
const EMPTY_PASTED_SECRET_REFERENCES: ReadonlyArray<PastedSecretReferenceFile> = Object.freeze([]);
const pastedSecretReferencesMemo = new Map<string, ReadonlyArray<PastedSecretReferenceFile>>();

export function readPastedSecretReferenceFiles(
  prompt: string,
): ReadonlyArray<PastedSecretReferenceFile> {
  if (!prompt.includes("never print it)")) return EMPTY_PASTED_SECRET_REFERENCES;
  const cached = pastedSecretReferencesMemo.get(prompt);
  if (cached !== undefined) {
    pastedSecretReferencesMemo.delete(prompt);
    pastedSecretReferencesMemo.set(prompt, cached);
    return cached;
  }
  const parsed = pastedSecretReferenceFiles(prompt);
  const result = parsed.length === 0 ? EMPTY_PASTED_SECRET_REFERENCES : parsed;
  pastedSecretReferencesMemo.set(prompt, result);
  if (pastedSecretReferencesMemo.size > PROMPT_MEMO_LIMIT) {
    const oldest = pastedSecretReferencesMemo.keys().next().value;
    if (oldest !== undefined) pastedSecretReferencesMemo.delete(oldest);
  }
  return result;
}

export function stripInlineContextReferences(prompt: string): string {
  return replaceComposerContextReferences(prompt, () => "");
}

function isBoundaryWhitespace(char: string | undefined): boolean {
  return char === undefined || char === " " || char === "\n" || char === "\t" || char === "\r";
}

export function inlineContextReferenceReplacement(
  prompt: string,
  selection: { start: number; end: number },
  references: ReadonlyArray<ComposerContextReference>,
): { start: number; end: number; text: string } {
  const start = Math.max(0, Math.min(prompt.length, Math.floor(selection.start)));
  const end = Math.max(start, Math.min(prompt.length, Math.floor(selection.end)));
  const needsLeadingSpace = !isBoundaryWhitespace(prompt[start - 1]);
  return {
    start,
    end: prompt[end] === " " ? end + 1 : end,
    text: `${needsLeadingSpace ? " " : ""}${references.map(formatInlineContextReference).join(" ")} `,
  };
}

export function insertInlineContextReference(
  prompt: string,
  cursorInput: number,
  reference: ComposerContextReference,
): { prompt: string; cursor: number } {
  const edit = inlineContextReferenceReplacement(prompt, { start: cursorInput, end: cursorInput }, [
    reference,
  ]);
  return {
    prompt: `${prompt.slice(0, edit.start)}${edit.text}${prompt.slice(edit.end)}`,
    cursor: edit.start + edit.text.length,
  };
}

export function appendInlineContextReference(
  prompt: string,
  reference: ComposerContextReference,
): string {
  return insertInlineContextReference(prompt, prompt.length, reference).prompt;
}

export function removeInlineContextReference(
  prompt: string,
  contextId: string,
): { prompt: string; cursor: number } {
  const occurrences = collectComposerContextReferences(prompt).filter(
    (candidate) => candidate.contextId === contextId,
  );
  if (occurrences.length === 0) return { prompt, cursor: prompt.length };
  let result = prompt;
  let cursor = prompt.length;
  for (const occurrence of occurrences.reverse()) {
    let { start, end } = occurrence;
    if (result[end] === " ") end += 1;
    else if (result[start - 1] === " ") start -= 1;
    result = `${result.slice(0, start)}${result.slice(end)}`;
    cursor = start;
  }
  if (cursor >= result.length) {
    result = result.trimEnd();
    cursor = result.length;
  }
  return { prompt: result, cursor };
}

export function ensureInlineContextReferences(
  prompt: string,
  references: ReadonlyArray<ComposerContextReference>,
): string {
  const referenced = new Set(collectInlineContextIdSet(prompt));
  let result = prompt;
  for (const reference of references) {
    if (referenced.has(reference.contextId)) continue;
    referenced.add(reference.contextId);
    result = appendInlineContextReference(result, reference);
  }
  return result;
}
