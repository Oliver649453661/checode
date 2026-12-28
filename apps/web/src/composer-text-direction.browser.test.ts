import { Editor } from "@tiptap/core";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { expect, it } from "vite-plus/test";

import { ComposerTextDirectionExtension, composerTextDirections } from "./composer-text-direction";

function createEditor(
  content: string,
  { paragraph = Paragraph.extend({ selectable: false }), ownParagraphDirection = false } = {},
) {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({ paragraph: false, trailingNode: false }),
      paragraph,
      ownParagraphDirection
        ? ComposerTextDirectionExtension.configure({ ownParagraphDirection: true })
        : ComposerTextDirectionExtension,
    ],
    content,
  });
  return Object.assign(editor, { [Symbol.dispose]: () => editor.destroy() });
}

it("updates inherited direction and undo without marking every paragraph", () => {
  using editor = createEditor("<p>مرحبا</p><p>123</p><p>Hello</p>", {
    ownParagraphDirection: true,
  });
  const lines = () => Array.from(editor.view.dom.children, (line) => line.getAttribute("dir"));
  expect(lines()).toEqual(["rtl", "rtl", "ltr"]);
  const inherited = editor.state.doc.child(1);
  editor.view.dispatch(editor.state.tr.insertText("Hello", 1, 6));
  expect(editor.state.doc.child(1)).toBe(inherited);
  expect(lines()).toEqual(["ltr", "ltr", "ltr"]);
  editor.commands.undo();
  expect(lines()).toEqual(["rtl", "rtl", "ltr"]);

  // Only the line without letters needs a dependency on the preceding paragraph.
  let count = 0;
  editor.view.someProp("decorations", (read) => {
    read(editor.state)?.forEachSet((set) => {
      count += set.find().length;
    });
    return undefined;
  });
  expect(count).toBe(1);
  expect(composerTextDirections(editor.state.doc).decorations.find()).toHaveLength(3);
});

it("leaves nested paragraphs under their block direction", () => {
  using editor = createEditor("<blockquote><p>مرحبا</p><p>Hello</p></blockquote><p>Hello</p>", {
    ownParagraphDirection: true,
  });
  const quote = editor.view.dom.querySelector("blockquote")!;
  expect(quote.getAttribute("dir")).toBe("rtl");
  expect(quote.querySelectorAll("p[dir]")).toHaveLength(0);
  expect(editor.view.dom.lastElementChild?.getAttribute("dir")).toBe("ltr");
});

it("keeps direction decorations when another paragraph view owns the DOM", () => {
  const custom = Paragraph.extend({
    addNodeView() {
      return () => {
        const dom = document.createElement("section");
        return { dom, contentDOM: dom };
      };
    },
  });
  using editor = createEditor("<p>مرحبا</p><p>123</p>", {
    paragraph: custom,
    ownParagraphDirection: true,
  });
  const lines = () => Array.from(editor.view.dom.querySelectorAll("section"), (line) => line.dir);
  expect(lines()).toEqual(["rtl", "rtl"]);
  editor.view.dispatch(editor.state.tr.insertText("Hello", 1, 6));
  expect(lines()).toEqual(["ltr", "ltr"]);
});

it("lets a plugin installed after mount take over ordinary paragraphs", () => {
  using editor = createEditor("<p>مرحبا</p>");
  const key = new PluginKey("alternateParagraph");
  editor.registerPlugin(
    new Plugin({
      key,
      props: {
        nodeViews: {
          paragraph: () => {
            const dom = document.createElement("section");
            return { dom, contentDOM: dom };
          },
        },
      },
    }),
  );
  expect(editor.view.dom.querySelector("section")?.dir).toBe("rtl");
  editor.unregisterPlugin(key);
  expect(editor.view.dom.querySelector("p")?.dir).toBe("rtl");
});

it("restores a paragraph direction after an external decoration is removed", () => {
  using editor = createEditor("<p>مرحبا</p><p>Hello</p>");
  const key = new PluginKey("temporaryDirection");
  editor.registerPlugin(
    new Plugin({
      key,
      props: {
        decorations({ doc }) {
          return DecorationSet.create(doc, [
            Decoration.node(0, doc.child(0).nodeSize, { dir: "ltr" }),
          ]);
        },
      },
    }),
  );
  editor.unregisterPlugin(key);
  expect(editor.view.dom.querySelector("p")?.dir).toBe("rtl");
});

it("keeps a schema-defined direction on a neutral paragraph", () => {
  using editor = createEditor("<p>123</p>", {
    paragraph: Paragraph.configure({ HTMLAttributes: { dir: "auto" } }),
  });
  expect(editor.view.dom.querySelector("p")?.dir).toBe("auto");
});
