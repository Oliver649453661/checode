import { Editor, Node, type Extensions, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TextSelection } from "@tiptap/pm/state";
import { expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "../composer-rich-text-doc";
import { formatInlineContextReference } from "../lib/composerContextReferences";
import { captureComposerAttachmentInsertion } from "./composerAttachmentInsertion";

const image = { kind: "image", contextId: "image_pending", label: "picture.png" } as const;

function createEditor(content: JSONContent, extensions: Extensions = []) {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      Node.create({
        name: "composer-context-reference",
        group: "inline",
        inline: true,
        atom: true,
        addAttributes: () => ({
          kind: { default: "" },
          contextId: { default: "" },
          label: { default: "" },
          source: { default: "" },
        }),
      }),
      ...extensions,
    ],
    content,
  });
  editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
  return editor;
}

it("keeps the paste point and current caret after continued typing", () => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Before " }] }],
  });
  try {
    // Headless Tiptap has no mounted view, so its lifecycle getter reports destroyed.
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 8)));
    const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
    editor.view.dispatch(editor.state.tr.insertText("yaz"));
    expect(insertion.insert([image])).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toContain(
      formatInlineContextReference(image),
    );
    insertion.dispose();
    editor.view.dispatch(editor.state.tr.insertText("maya"));

    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      `Before ${formatInlineContextReference(image)} yazmaya`,
    );
  } finally {
    editor.destroy();
  }
});
