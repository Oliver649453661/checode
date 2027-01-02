import { closeHistory, history, redo, undo } from "@tiptap/pm/history";
import { Schema } from "@tiptap/pm/model";
import { EditorState, Plugin, TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { ComposerMarkdownSourceExtension } from "../../composer-markdown-source";
import { MARKDOWN_SOURCE_MARK } from "../../composer-rich-text";
import { serializeEditorDoc } from "../../composer-rich-text-doc";
import {
  cacheComposerDraftEditorState,
  clearAllComposerDraftHistory,
  getCachedComposerDraft,
} from "./composerDraftCache";
import {
  restoreComposerDraftEditorState,
  saveComposerDraftEditorState,
} from "./composerDraftHistory";

function makeSchema() {
  return new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "text*" },
      text: {},
    },
    marks: {
      bold: {},
      [MARKDOWN_SOURCE_MARK]: { inclusive: false },
    },
  });
}

function serialize(state: EditorState): string {
  return state.doc.textContent;
}

describe("composerDraftHistory", () => {
  afterEach(() => {
    clearAllComposerDraftHistory();
  });

  it("rehydrates undo/redo across schemas without invoking stale appendTransaction plugins", () => {
    const oldSchema = makeSchema();
    const newSchema = makeSchema();
    let editorDestroyed = false;

    const crashingAppendPlugin = new Plugin({
      appendTransaction() {
        if (editorDestroyed) {
          throw new Error("saved editor is destroyed");
        }
        return null;
      },
    });

    let savedState = EditorState.create({
      doc: oldSchema.node("doc", null, [
        oldSchema.node("paragraph", null, [oldSchema.text("Draft B")]),
      ]),
      plugins: [history(), crashingAppendPlugin],
    });
    // Delete all text, then undo so redo must replay the clear-document step.
    savedState = savedState.apply(
      closeHistory(savedState.tr.delete(1, savedState.doc.content.size - 1)),
    );
    expect(serialize(savedState)).toBe("");
    undo(savedState, (tr) => {
      savedState = savedState.apply(tr);
    });
    expect(serialize(savedState)).toBe("Draft B");

    saveComposerDraftEditorState("draft-b", savedState, "rich");
    editorDestroyed = true;

    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-b",
      mode: "rich",
      expectedValue: "Draft B",
      serialize,
      targetSchema: newSchema,
      targetPlugins: [history()],
    });
    expect(restored).not.toBeNull();
    expect(serialize(restored!)).toBe("Draft B");

    let redone: EditorState | null = null;
    expect(
      redo(restored!, (tr) => {
        redone = restored!.apply(tr);
      }),
    ).toBe(true);
    expect(redone).not.toBeNull();
    expect(serialize(redone!)).toBe("");
  });

  it("collapses revealed detached markdown source without invoking stale appendTransaction plugins", () => {
    const oldSchema = makeSchema();
    const newSchema = makeSchema();
    const markdownSourcePlugins =
      ComposerMarkdownSourceExtension.config.addProseMirrorPlugins!.call({
        type: oldSchema.marks[MARKDOWN_SOURCE_MARK]!,
      } as never);
    let editorDestroyed = false;

    const crashingAppendPlugin = new Plugin({
      appendTransaction() {
        if (editorDestroyed) {
          throw new Error("saved editor is destroyed");
        }
        return null;
      },
    });

    let savedState = EditorState.create({
      doc: oldSchema.node("doc", null, [
        oldSchema.node("paragraph", null, [
          oldSchema.text("bold", [oldSchema.marks.bold!.create()]),
          oldSchema.text(" hello world"),
        ]),
      ]),
      plugins: [history(), ...markdownSourcePlugins, crashingAppendPlugin],
    });
    // Keep the caret away from the styled span while recording the edit so bold stays styled in history.
    const endPos = savedState.doc.content.size - 1;
    savedState = savedState.apply(
      closeHistory(
        savedState.tr
          .setSelection(TextSelection.create(savedState.doc, endPos))
          .delete(endPos - 6, endPos),
      ),
    );
    expect(savedState.doc.textContent).toBe("bold hello");
    undo(savedState, (tr) => {
      savedState = savedState.apply(tr);
    });
    expect(savedState.doc.textContent).toBe("bold hello world");
    // Moving the caret into the styled span in detached mode reveals markdown source outside history.
    savedState = savedState.apply(
      savedState.tr.setSelection(TextSelection.create(savedState.doc, 2)),
    );
    expect(savedState.doc.textContent).toBe("**bold** hello world");

    const serializeMarkdown = (state: EditorState) => serializeEditorDoc(state.doc).value;
    const expectedValue = serializeMarkdown(savedState);
    saveComposerDraftEditorState("draft-revealed", savedState, "rich");
    editorDestroyed = true;

    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-revealed",
      mode: "rich",
      expectedValue,
      serialize: serializeMarkdown,
      targetSchema: newSchema,
      targetPlugins: [history()],
    });
    expect(restored).not.toBeNull();
    expect(restored!.doc.textContent).toBe("bold hello world");
    expect(serializeMarkdown(restored!)).toBe("**bold** hello world");

    let redone: EditorState | null = null;
    expect(
      redo(restored!, (tr) => {
        redone = restored!.apply(tr);
      }),
    ).toBe(true);
    expect(redone).not.toBeNull();
    expect(redone!.doc.textContent).toBe("bold hello");
  });

  it("returns null gracefully when rehydrating a malformed saved state", () => {
    const newSchema = makeSchema();
    const malformedState = {
      schema: makeSchema(),
      plugins: [
        new Plugin({
          filterTransaction() {
            throw new Error("corrupt plugin state");
          },
        }),
      ],
      reconfigure() {
        throw new Error("malformed editor state");
      },
    } as unknown as EditorState;

    cacheComposerDraftEditorState("draft-malformed", malformedState, "rich");
    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-malformed",
      mode: "rich",
      expectedValue: "anything",
      serialize: () => "anything",
      targetSchema: newSchema,
      targetPlugins: [history()],
    });
    expect(restored).toBeNull();
  });

  it("strips editor-instance closure plugins on save and updates entry.editorState on restore", () => {
    const schema = makeSchema();
    const closureHeavyPlugin = new Plugin({
      props: {
        attributes: { "data-editor-instance": "leaked-editor-1" },
      },
    });
    const freshEditorPlugin = new Plugin({
      props: {
        attributes: { "data-editor-instance": "live-editor-2" },
      },
    });

    let state = EditorState.create({
      doc: schema.node("doc", null, [schema.node("paragraph", null, [schema.text("Hello")])]),
      plugins: [history(), closureHeavyPlugin],
    });
    state = state.apply(closeHistory(state.tr.insertText(" world", state.doc.content.size - 1)));

    saveComposerDraftEditorState("draft-closure-strip", state, "rich");
    const cachedAfterSave = getCachedComposerDraft("draft-closure-strip");
    expect(cachedAfterSave?.editorState?.plugins).toHaveLength(1);
    expect(cachedAfterSave?.editorState?.plugins).not.toContain(closureHeavyPlugin);

    const targetPlugins = [history(), freshEditorPlugin];
    const restored = restoreComposerDraftEditorState({
      draftKey: "draft-closure-strip",
      mode: "rich",
      expectedValue: "Hello world",
      serialize,
      targetSchema: schema,
      targetPlugins,
    });
    expect(restored).not.toBeNull();
    expect(restored!.plugins).toContain(freshEditorPlugin);
    expect(getCachedComposerDraft("draft-closure-strip")?.editorState).toBe(restored);
  });
});
