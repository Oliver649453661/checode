import { Editor, getSchemaByResolvedExtensions, Node, resolveExtensions } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { TaskList } from "@tiptap/extension-task-list";
import { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { collectComposerContextReferences } from "@cheche/shared/composerContextReferences";
import { collapseExpandedComposerCursor } from "./composer-logic";

import {
  buildDocJson,
  ComposerBlockExtensions,
  ComposerCodeBlockExtension,
  ComposerListExtensions,
  ComposerCodeExtension,
  ComposerTaskItemExtension,
  ComposerTaskListExtension,
  flatToMarkdown,
  flatToPm,
  markdownToFlat,
  pmToFlat,
  serializeEditorDoc,
  serializeSelection,
  skillChipReplacements,
} from "./composer-rich-text-doc";

function stubAtom(name: string, attrs: Record<string, { default: unknown }>) {
  return Node.create({
    name,
    group: "inline",
    inline: true,
    atom: true,
    addAttributes: () => attrs,
  });
}

const SKILL_LABEL = (name: string) => ({ label: name, description: null });

const COMPOSER_ATOM_EXTENSIONS = [
  stubAtom("composer-mention", { path: { default: "" }, source: { default: "" } }),
  stubAtom("composer-skill", {
    skillName: { default: "" },
    skillLabel: { default: "" },
    skillDescription: { default: null },
  }),
  stubAtom("composer-model", {
    instanceId: { default: "" },
    model: { default: "" },
    source: { default: "" },
  }),
  stubAtom("composer-citation", {
    citation: { default: null },
    source: { default: "" },
    citeKey: { default: "" },
  }),
  stubAtom("composer-context-reference", {
    kind: { default: "" },
    contextId: { default: "" },
    label: { default: "" },
    source: { default: "" },
  }),
];

const schema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      code: false,
    }),
    ComposerCodeExtension,
    ...COMPOSER_ATOM_EXTENSIONS,
    TaskList,
    ComposerTaskItemExtension,
    ComposerCodeBlockExtension,
    ...ComposerListExtensions,
    ...ComposerBlockExtensions,
  ]),
);

function roundTrip(value: string) {
  const json = buildDocJson(value, SKILL_LABEL);
  const doc = ProseMirrorNode.fromJSON(schema, json);
  // `insertContent` validates every node against the schema; `fromJSON` does not.
  doc.check();
  return serializeEditorDoc(doc);
}

// Plain mode: the same engine with the mark extensions off. Markers stay
// literal characters and task lines stay paragraphs.
const plainSchema = getSchemaByResolvedExtensions(
  resolveExtensions([
    StarterKit.configure({
      blockquote: false,
      bulletList: false,
      codeBlock: false,
      heading: false,
      horizontalRule: false,
      listItem: false,
      orderedList: false,
      dropcursor: false,
      gapcursor: false,
      trailingNode: false,
      bold: false,
      italic: false,
      strike: false,
      code: false,
    }),
    ...COMPOSER_ATOM_EXTENSIONS,
    TaskList,
    ComposerTaskItemExtension,
  ]),
);

describe("literal editor answers", () => {
  const makeDoc = (value: string) =>
    ProseMirrorNode.fromJSON(plainSchema, buildDocJson(value, SKILL_LABEL, { literalText: true }));

  it("preserves the complete answer through selection and serialization", () => {
    const value = "  - [X] done\n\n**keep** €my-skill @README.md  \n";
    const doc = makeDoc(value);
    doc.check();
    const serialized = serializeEditorDoc(doc);
    expect(serialized.value).toBe(value);
    expect(serialized.contextIds).toEqual([]);
    expect(serializeSelection(doc, 1, doc.content.size - 1)).toBe(value);
    for (let offset = 0; offset <= value.length; offset += 1) {
      expect(collapseExpandedComposerCursor(value, flatToMarkdown(serialized, offset), true)).toBe(
        offset,
      );
    }
  });
});

describe("composer rich text document model", () => {
  it("maps cursors from the serialized doc's own context references", () => {
    const chip = (id: string) => `[${id}](che-context://v1/thread/${id})`;
    const source = [
      `Intro ${chip("a")} @src/a.ts $skill`,
      "```ts",
      `const link = "${chip("in-fence")}";`,
      "```",
      `Between ${chip("b")} ${chip("a")} [${chip("c")}]`,
      "~~~",
      "still code",
      "~~~",
      `After ${chip("d")}`,
      "```",
      `unfinished ${chip("e")}`,
    ].join("\n");
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(source, (name) => ({ label: name, description: null })),
    );
    const map = serializeEditorDoc(doc);
    expect(map.contextReferences).toEqual(collectComposerContextReferences(map.value));
    expect(map.contextIds).toEqual(["a", "b", "c", "d", "e"]);
    for (let offset = 0; offset <= map.value.length; offset += 1) {
      expect(collapseExpandedComposerCursor(map.value, offset, false, map.contextReferences)).toBe(
        collapseExpandedComposerCursor(map.value, offset),
      );
    }
  });

  it.each([
    "plain text",
    "hello **bold** world",
    "a *italic* word and `code` here",
    "struck ~~out~~ now",
    "**a `code` c**",
    "line one\nline two",
    "trailing newline\n",
    "1. foo\n2. asdf\n",
    "- [x] done\n- [ ] next",
    "- [ ] parent\n  - [ ] child\n  - [ ] sibling\n- [ ] uncle",
    "para\n- [ ] task\n\npara",
    '@"docs/My File.md" and $my-skill please',
    "snake_case stays literal",
    "**bold** then @README.md then *italic*",
  ])("round-trips %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each(["text\n\n", "para\n- [ ] task\npara", "**before @README.md after**"])(
    "maps editable positions in %s",
    (value) => {
      const doc = ProseMirrorNode.fromJSON(
        schema,
        buildDocJson(value, (name) => ({ label: name, description: null })),
      );
      const map = serializeEditorDoc(doc);
      for (let flat = 0; flat <= map.docLength; flat += 1) {
        const position = flatToPm(map, flat);
        expect(doc.resolve(position).parent.isTextblock).toBe(true);
        expect(pmToFlat(map, position)).toBe(flat);
        expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
      }
    },
  );

  it.each([
    "- one\n- two",
    "* star\n* star two",
    "1. first\n2. second",
    "3. starts at three\n4. four",
    "- parent\n  - child\n  - sibling\n- uncle",
    "1. ordered\n   - bullet child\n2. next",
    "- [ ] task\n- bullet after",
    "para\n- item\n\npara",
    "- item\n\n- after a blank",
    "- item one\n```ts\ncode\n```\n- item two",
  ])("round-trips the list %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each([
    "> line one\n> line two",
    "> **bold** and @README.md inside",
    "before\n> quoted",
    "> quoted\n\ncomment",
  ])("round-trips the quote %s through a real ProseMirror document", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it.each([
    "```ts\nconst a = 1;\n```",
    "before\n```ts\nconst a = 1;\n```\nafter",
    "```ts\n  indented\n    deeper\n```",
    "~~~py\ncode\n~~~",
    "````\n```\n````",
    "```ts\ncode without a closing fence",
    "```ts\n**not bold** and @README.md stay literal\n```",
  ])("round-trips the fenced block %s", (value) => {
    expect(roundTrip(value).value).toBe(value);
  });

  it("writes code holding a closing fence inside a longer fence", () => {
    const doc = ProseMirrorNode.fromJSON(schema, {
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { fence: "```", close: "\n```" },
          content: [{ type: "text", text: "initial\n```\nsecret" }],
        },
      ],
    });
    const stored = serializeEditorDoc(doc).value;
    expect(stored).toBe("````\ninitial\n```\nsecret\n````");
    expect(buildDocJson(stored, () => ({ label: "", description: null })).content).toHaveLength(1);
    expect(roundTrip(stored).value).toBe(stored);
  });

  it("keeps a chip's source in a fence as literal text", () => {
    const value = "```\nsee @b.md and $babysit now model:codex/gpt-6.1 ok\n```\nafter";
    const known = () => ({ label: "Babysit", description: null });
    const anyModel = () => true;
    const doc = ProseMirrorNode.fromJSON(
      schema,
      buildDocJson(value, known, { isKnownModel: anyModel }),
    );
    const map = serializeEditorDoc(doc);
    expect(map.value).toBe(value);
    expect(map.runs.filter((run) => run.kind === "token")).toEqual([]);
    for (let flat = 0; flat <= map.docLength; flat += 1) {
      expect(markdownToFlat(map, flatToMarkdown(map, flat))).toBe(flat);
    }
    // Reconciling against the provider's skills and models leaves the code alone too.
    expect(skillChipReplacements(doc, known, anyModel)).toEqual([]);
  });
});

describe("composer list normalization across draft switches", () => {
  it("forgets pending list positions when the editor switches to another draft", () => {
    const editor = new Editor({
      extensions: [
        StarterKit.configure({
          blockquote: false,
          bulletList: false,
          codeBlock: false,
          heading: false,
          horizontalRule: false,
          listItem: false,
          orderedList: false,
          trailingNode: false,
          listKeymap: false,
        }),
        ComposerCodeBlockExtension,
        ...ComposerBlockExtensions,
        ...ComposerListExtensions,
        ComposerTaskListExtension,
        ComposerTaskItemExtension,
      ],
      content: buildDocJson("12345678901234567\n", (name) => ({ label: name, description: null })),
    });
    editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
    onTestFinished(() => editor.destroy());

    editor.view.dispatch(editor.state.tr.insertText("-"));
    editor.view.updateState(
      EditorState.create({
        doc: editor.schema.nodeFromJSON(
          buildDocJson("", (name) => ({ label: name, description: null })),
        ),
        plugins: editor.state.plugins,
      }),
    );
    expect(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    }).not.toThrow();
    expect(serializeEditorDoc(editor.state.doc).value).toBe("");
  });
});
