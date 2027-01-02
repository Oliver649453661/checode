import { closeHistory, history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import type { Schema } from "@tiptap/pm/model";
import { EditorState, Plugin, Selection } from "@tiptap/pm/state";

import { collapseDetachedMarkdownSource } from "../../composer-markdown-source";
import { COMPOSER_UNDO_GROUP_DELAY } from "../../composer-undo-grouping";

import {
  cacheComposerDraftEditorState,
  getCachedComposerDraft,
  type ComposerEditorMode,
} from "./composerDraftCache";

interface HistorySnapshot {
  readonly doc: Record<string, unknown>;
  readonly selection: Record<string, unknown>;
}

const HISTORY_PLUGIN_KEY = history().spec.key;

function isHistoryPlugin(plugin: Plugin): boolean {
  if (HISTORY_PLUGIN_KEY !== undefined) {
    return plugin.spec.key === HISTORY_PLUGIN_KEY;
  }
  const internalKey = (plugin as Plugin & { readonly key?: unknown }).key;
  return typeof internalKey === "string" && internalKey.startsWith("history$");
}

function hasComposerHistory(state: EditorState): boolean {
  return undoDepth(state) > 0 || redoDepth(state) > 0;
}

/**
 * Collapses transient detached markdown source and strips Tiptap editor-instance closure plugins,
 * retaining only the ProseMirror history plugin(s) that carry undo/redo state.
 */
function detachEditorStatePlugins(savedState: EditorState): EditorState {
  const safePlugins = savedState.plugins.filter((plugin) => !plugin.spec.appendTransaction);
  const stateOnlyPlugins = savedState.plugins.flatMap((plugin) =>
    plugin.spec.appendTransaction && plugin.spec.key && plugin.spec.state
      ? [
          new Plugin({
            key: plugin.spec.key,
            state: {
              init: () => undefined,
              apply: (_tr, value) => value,
            },
          }),
        ]
      : [],
  );
  const collapsed = collapseDetachedMarkdownSource(
    savedState.reconfigure({ plugins: [...safePlugins, ...stateOnlyPlugins] }),
  );
  const historyPlugins = collapsed.plugins.filter(isHistoryPlugin);
  return collapsed.plugins.length === historyPlugins.length &&
    collapsed.plugins.every((plugin, index) => plugin === historyPlugins[index])
    ? collapsed
    : collapsed.reconfigure({ plugins: historyPlugins });
}

function snapshotOf(state: EditorState): HistorySnapshot {
  return {
    doc: state.doc.toJSON() as Record<string, unknown>,
    selection: state.selection.toJSON() as Record<string, unknown>,
  };
}

function applySnapshotSelection(state: EditorState, snapshot: HistorySnapshot): EditorState {
  try {
    const selection = Selection.fromJSON(state.doc, snapshot.selection);
    return state.apply(state.tr.setSelection(selection));
  } catch {
    return state.apply(state.tr.setSelection(Selection.atEnd(state.doc)));
  }
}

/**
 * Rebuilds a saved ProseMirror history stack onto a new editor schema after remounting
 * (for example, switching between a new-thread draft and an existing thread).
 */
function rehydrateEditorState(
  savedState: EditorState,
  targetSchema: Schema,
  targetPlugins: readonly Plugin[],
): EditorState | null {
  try {
    const cleanState = detachEditorStatePlugins(savedState);
    const past: HistorySnapshot[] = [];
    const future: HistorySnapshot[] = [];

    let cursor = cleanState;
    const maxUndo = undoDepth(cursor);
    for (let step = 0; step < maxUndo && undoDepth(cursor) > 0; step += 1) {
      let next: EditorState | null = null;
      const applied = undo(cursor, (tr) => {
        next = cursor.apply(tr);
      });
      if (!applied || !next) break;
      cursor = next;
      past.push(snapshotOf(cursor));
    }

    cursor = cleanState;
    const maxRedo = redoDepth(cursor);
    for (let step = 0; step < maxRedo && redoDepth(cursor) > 0; step += 1) {
      let next: EditorState | null = null;
      const applied = redo(cursor, (tr) => {
        next = cursor.apply(tr);
      });
      if (!applied || !next) break;
      cursor = next;
      future.push(snapshotOf(cursor));
    }

    const timeline = [...past.reverse(), snapshotOf(cleanState), ...future];
    const [first, ...rest] = timeline;
    if (!first || rest.length === 0) return null;

    let replayed = EditorState.create({
      doc: targetSchema.nodeFromJSON(first.doc),
      plugins: [history({ newGroupDelay: COMPOSER_UNDO_GROUP_DELAY })],
    });
    replayed = applySnapshotSelection(replayed, first);

    let replayedFutureSteps = 0;
    const futureStartIndex = past.length;
    for (let index = 0; index < rest.length; index += 1) {
      const entry = rest[index]!;
      const nextDoc = targetSchema.nodeFromJSON(entry.doc);
      if (!replayed.doc.eq(nextDoc)) {
        const tr = closeHistory(
          replayed.tr.replaceWith(0, replayed.doc.content.size, nextDoc.content),
        );
        replayed = replayed.apply(tr);
        if (index >= futureStartIndex) replayedFutureSteps += 1;
      }
      replayed = applySnapshotSelection(replayed, entry);
    }

    // Undo through the editor's own plugins, so state such as the markdown source's
    // detached mode comes back as a live undo leaves it, and normalizing keeps redo.
    replayed = replayed.reconfigure({ plugins: targetPlugins });
    for (let step = 0; step < replayedFutureSteps; step += 1) {
      let next: EditorState | null = null;
      const applied = undo(replayed, (tr) => {
        next = replayed.apply(tr);
      });
      if (!applied || !next) break;
      replayed = next;
    }

    return replayed;
  } catch {
    return null;
  }
}

export function saveComposerDraftEditorState(
  draftKey: string,
  state: EditorState,
  mode: ComposerEditorMode,
) {
  if (!hasComposerHistory(state)) {
    cacheComposerDraftEditorState(draftKey, null, mode);
    return;
  }
  try {
    const detached = detachEditorStatePlugins(state);
    cacheComposerDraftEditorState(draftKey, hasComposerHistory(detached) ? detached : null, mode);
  } catch {
    cacheComposerDraftEditorState(draftKey, null, mode);
  }
}

export function restoreComposerDraftEditorState(input: {
  draftKey: string;
  mode: ComposerEditorMode;
  expectedValue: string;
  serialize: (state: EditorState) => string;
  targetSchema: Schema;
  targetPlugins: readonly Plugin[];
}): EditorState | null {
  const entry = getCachedComposerDraft(input.draftKey);
  if (!entry?.editorState) {
    // No history to undo into, so deleted chips can no longer come back.
    entry?.retained?.clear();
    return null;
  }

  const savedState = entry.editorState;
  const matchesDraft =
    entry.mode === input.mode && input.serialize(savedState) === input.expectedValue;
  if (!matchesDraft) {
    // Drop the stale state and release old chip payloads in place while keeping the active slot attached.
    entry.editorState = null;
    entry.mode = null;
    entry.retained?.clear();
    return null;
  }

  if (savedState.schema === input.targetSchema) {
    try {
      const reconfigured = savedState.reconfigure({ plugins: input.targetPlugins });
      entry.editorState = reconfigured;
      return reconfigured;
    } catch {
      entry.editorState = null;
      entry.mode = null;
      entry.retained?.clear();
      return null;
    }
  }

  const rehydrated = rehydrateEditorState(savedState, input.targetSchema, input.targetPlugins);
  if (!rehydrated) {
    entry.editorState = null;
    entry.mode = null;
    entry.retained?.clear();
    return null;
  }
  entry.editorState = rehydrated;
  return rehydrated;
}
