import { Extension } from "@tiptap/core";
import { DOMSerializer, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { type EditorState, Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type NodeViewConstructor } from "@tiptap/pm/view";

import { textDirection, type TextDirection } from "~/textDirection";

interface ComposerTextDirections {
  /** One entry per top-level block. */
  readonly blocks: ReadonlyArray<TextDirection | null>;
  readonly decorations: DecorationSet;
}

// Nodes are immutable and blocks are shared between documents, so a keystroke
// only recounts the block it changed, and every reader of one document shares
// one result.
const blockDirections = new WeakMap<ProseMirrorNode, TextDirection | null>();

interface RenderDirections {
  readonly value: ComposerTextDirections;
  readonly paragraphStarts: ReadonlySet<number>;
  readonly rendered: DecorationSet;
}

const docDirections = new WeakMap<ProseMirrorNode, RenderDirections>();

function proseText(block: ProseMirrorNode): string {
  let text = "";
  block.descendants((node) => {
    if (node.isText) {
      text += node.marks.some((mark) => mark.type.spec.code) ? " " : node.text;
    } else if (node.isBlock || node.isAtom) {
      text += " ";
    }
  });
  return text;
}

function blockDirection(block: ProseMirrorNode): TextDirection | null {
  let direction = blockDirections.get(block);
  if (direction === undefined) {
    direction = textDirection(proseText(block)) ?? null;
    blockDirections.set(block, direction);
  }
  return direction;
}

/**
 * Lines inside a list or quote follow the block around them, which keeps the
 * bullets and the quote rule on the same side as the text. A line without
 * letters yet continues the one above, so a new line after Arabic starts on
 * the right. Code blocks stay left to right.
 */
function renderDirections(doc: ProseMirrorNode): RenderDirections {
  const cached = docDirections.get(doc);
  if (cached) return cached;
  const blocks: Array<TextDirection | null> = [];
  const decorations: Decoration[] = [];
  // A node can be reused at different depths. Only a top-level paragraph owns its direction.
  const paragraphStarts = new Set<number>();
  let previous: TextDirection | null = null;
  doc.forEach((block, offset) => {
    if (block.type.spec.code) {
      blocks.push("ltr");
      return;
    }
    const own = blockDirection(block);
    const dir = own ?? previous;
    blocks.push(dir);
    if (block.type.name === "paragraph") {
      paragraphStarts.add(offset);
      // An otherwise unchanged paragraph must still update if the preceding line flips.
      if (!own && dir) {
        decorations.push(
          Decoration.node(offset, offset + block.nodeSize, {}, { composerInheritedDir: dir }),
        );
      }
    } else if (dir) {
      decorations.push(Decoration.node(offset, offset + block.nodeSize, { dir }));
    }
    previous = dir;
  });
  let full: DecorationSet | undefined;
  // ProseMirror searches the top-level decorations for each child. Keep the full set
  // lazy so a draft of ordinary paragraphs does not pay for a quadratic scan per edit.
  const value: ComposerTextDirections = {
    blocks,
    get decorations() {
      if (full) return full;
      const all: Decoration[] = [];
      doc.forEach((block, offset, index) => {
        const dir = blocks[index];
        if (dir && !block.type.spec.code) {
          all.push(Decoration.node(offset, offset + block.nodeSize, { dir }));
        }
      });
      full = DecorationSet.create(doc, all);
      return full;
    },
  };
  const directions = { value, paragraphStarts, rendered: DecorationSet.create(doc, decorations) };
  docDirections.set(doc, directions);
  return directions;
}

export function composerTextDirections(doc: ProseMirrorNode): ComposerTextDirections {
  return renderDirections(doc).value;
}

// Use the schema's DOM and let ProseMirror manage its content and selection.
const paragraphView: NodeViewConstructor = (node, view, getPos, decorations) => {
  const spec = DOMSerializer.renderSpec(view.dom.ownerDocument, node.type.spec.toDOM!(node));
  const pos = getPos();
  if (pos === undefined || !renderDirections(view.state.doc).paragraphStarts.has(pos)) {
    return spec;
  }
  const { dom } = spec;
  let current = node;
  function render(block: ProseMirrorNode, outer: readonly Decoration[]) {
    const dir =
      blockDirection(block) ??
      outer.find((d) => d.spec.composerInheritedDir)?.spec.composerInheritedDir ??
      null;
    if (dom.getAttribute("dir") === dir) return;
    if (dir) dom.setAttribute("dir", dir);
    else dom.removeAttribute("dir");
  }
  render(node, decorations);
  return {
    ...spec,
    update(next, outer) {
      if (!current.sameMarkup(next)) return false;
      current = next;
      render(next, outer);
      return true;
    },
  };
};

export function caretLineDirection(state: EditorState): TextDirection | null {
  return composerTextDirections(state.doc).blocks[state.selection.$head.index(0)] ?? null;
}

export const ComposerTextDirectionExtension = Extension.create<{
  /** Only enable when the editor owns both the paragraph view and its dir attribute. */
  ownParagraphDirection: boolean;
}>({
  name: "composer-text-direction",
  addOptions() {
    return { ownParagraphDirection: false };
  },
  addProseMirrorPlugins() {
    const { editor, options } = this;
    return [
      new Plugin({
        key: new PluginKey("composer-text-direction"),
        props: {
          ...(options.ownParagraphDirection ? { nodeViews: { paragraph: paragraphView } } : {}),
          decorations(state) {
            const directions = renderDirections(state.doc);
            if (!options.ownParagraphDirection) return directions.value.decorations;
            // A competing paragraph renderer owns its DOM. Keep native decorations there.
            const active =
              !editor.isDestroyed && editor.view.someProp("nodeViews", (views) => views.paragraph);
            return active && active !== paragraphView
              ? directions.value.decorations
              : directions.rendered;
          },
          // On Chrome, ProseMirror reads the arrow keys' direction from the
          // editor root, so the root follows the line holding the caret.
          attributes: (state): Record<string, string> => {
            const dir = caretLineDirection(state);
            return dir ? { dir } : {};
          },
        },
      }),
    ];
  },
});
