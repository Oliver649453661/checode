import { toHtml } from "hast-util-to-html";
import { describe, expect, it } from "vite-plus/test";

import { wordsHast } from "~/markdown/wordsHast";
import {
  applyStreamBlockHeadingIds,
  splitMarkdownBlocks,
  splitStreamingMarkdownBlocks,
} from "./markdownStreamBlocks";

const markdownTree = (source: string, math: boolean, insights = source.includes("★ Insight")) =>
  wordsHast(source, { math, breaks: false, escapeHtml: false, insights, extensions: {} });

// Whitespace between top-level blocks collapses in the rendered message.
const renderTree = (tree: ReturnType<typeof wordsHast>) =>
  toHtml(tree).replace(/>\s+</g, "><").trim();
const renderMarkdown = (source: string, math = false) => renderTree(markdownTree(source, math));
const stripMathOffsets = (markup: string) => markup.replace(/ data-math-(?:start|end)="\d+"/g, "");
const html = (source: string) => renderMarkdown(source);

describe("splitMarkdownBlocks", () => {
  it.each([
    "# Title\n\nFirst paragraph with `code` and **bold**.\n\nSecond [link](https://example.com).",
    "## Step 1: Install\n\n## Step 1: Install\n\n[second](#step-1-install-1)",
    "- one\n- two\n\n- loose three\n\n  continued\n\nAfter the list.",
    "1. first\n\n2. second\n\nText\n\n3) restarted",
    "```ts\nconst a = 1;\n\n\nconst b = 2;\n```\n\nafter\n\n~~~\nx\n\n~~~~\n\ny\n~~~\n\nend",
    "```\nbody\n```\u00a0\n\nafter\n```",
    "alpha\n\u00a0\nbeta",
    "> quote\n\n> another quote\n\n> [!NOTE]\n> alert",
    "| a | b |\n| - | - |\n| 1 | 2 |\n\nAfter the table.",
    "para\n\n    indented code\n\nnext",
    "Setext\n===\n\nnext\n---\n\n- [ ] task\n- [x] done",
    "intro\n\n★ Insight ─────\nfirst\n\n```\n─────\n```\n\n- point\n─────\n\nafter\n\n`★ Insight ─────`\nsecond\n`─────`\n\nend",
    "\\[\nx\n\ny\n\\]",
  ])("renders each block as the whole text renders it, at every streamed prefix: %j", (text) => {
    for (let end = 0; end <= text.length; end++) {
      const source = text.slice(0, end);
      const blocks = splitMarkdownBlocks(source) ?? [source];
      expect(blocks.join("")).toBe(source);
      expect(blocks.map(html).join("")).toBe(html(source));
      expect(blocks.map((block) => renderMarkdown(block, true)).join("")).toBe(
        renderMarkdown(source, true),
      );
    }
  });

  it("splits only between closed blocks", () => {
    expect(splitMarkdownBlocks("a\n\n```\nb\n\nc\n```\n\n- d\n\n- e\n\nf")).toEqual([
      "a\n\n",
      "```\nb\n\nc\n```\n\n- d\n\n- e\n\n",
      "f",
    ]);
    expect(splitMarkdownBlocks("a\n\n---\n\nb")).toEqual(["a\n\n", "---\n\n", "b"]);
  });

  it.each([
    "[ref]\n\n[ref]: /later",
    "<details>\n\nbody\n\n</details>",
    "$$\na\n\nb\n$$",
    "\\[\na\n\nb\n\\]",
  ])("keeps text with document-wide syntax whole: %j", (text) => {
    expect(splitMarkdownBlocks(text)).toBeNull();
  });

  it("keeps splitting when JSX, HTML, regex, or math syntax appears inside fenced code blocks", () => {
    const codingMessage = [
      "## Component update\n\n",
      "Updated the panel renderer:\n\n",
      "```tsx\nexport function Panel() {\n  const re = /[^a-z0-9]/g;\n  const math = '$$x$$';\n  return (\n    <div>\n      <span>hello</span>\n    </div>\n  );\n}\n```\n\n",
      "All checks passed.",
    ].join("");
    const blocks = splitMarkdownBlocks(codingMessage);
    expect(blocks).toEqual([
      "## Component update\n\n",
      "Updated the panel renderer:\n\n",
      "```tsx\nexport function Panel() {\n  const re = /[^a-z0-9]/g;\n  const math = '$$x$$';\n  return (\n    <div>\n      <span>hello</span>\n    </div>\n  );\n}\n```\n\n",
      "All checks passed.",
    ]);
    expect(blocks!.map(html).join("")).toBe(html(codingMessage));
  });

  it("matches full re-splitting across long streamed prefixes using the incremental checkpoint", () => {
    const longStream = Array.from(
      { length: 20 },
      (_, index) =>
        `## Block ${index}\n\nParagraph ${index} with details.\n\n\`\`\`tsx\n<div data-id="${index}">{x.replace(/[^a-z]/g, "")}</div>\n\`\`\`\n\n`,
    ).join("");
    // Stream in increments to exercise the incremental checkpoint cache.
    for (let len = 100; len <= longStream.length; len += 97) {
      const prefix = longStream.slice(0, len);
      const streamed = splitMarkdownBlocks(prefix);
      expect(streamed).not.toBeNull();
      expect(streamed!.join("")).toBe(prefix);
    }
    const finalBlocks = splitMarkdownBlocks(longStream);
    expect(finalBlocks).toHaveLength(60);
    expect(finalBlocks!.map(html).join("")).toBe(html(longStream));
  });

  it("drops the checkpoint when a rewritten tail starts with a BOM", () => {
    const prefix = "A".repeat(270) + "\n\n";
    const text = prefix + "\ufeff## Heading";
    expect(splitMarkdownBlocks(prefix + "draft")).toEqual([prefix, "draft"]);
    expect(splitStreamingMarkdownBlocks(prefix + "draft")).toHaveLength(2);
    expect([splitMarkdownBlocks(text), splitStreamingMarkdownBlocks(text)]).toEqual([
      [text],
      [{ text, headingIds: null }],
    ]);
  });

  it("keeps splitting coding-agent headings with inline code, bold, and snake_case while still bailing on colliding slugs", () => {
    const codingReply = [
      "## 1. Fix `foo_bar` & `baz`\n\n",
      "Updated the parser.\n\n",
      "## 2. **Summary** of `next_step`\n\n",
      "Verified all tests.",
    ].join("");
    const blocks = splitMarkdownBlocks(codingReply);
    expect(blocks).toEqual([
      "## 1. Fix `foo_bar` & `baz`\n\n",
      "Updated the parser.\n\n",
      "## 2. **Summary** of `next_step`\n\n",
      "Verified all tests.",
    ]);
    expect(blocks!.map(html).join("")).toBe(html(codingReply));

    // Headings that normalize to the same slug must still fall back to whole-document rendering.
    expect(splitMarkdownBlocks("## `foo`\n\nBody.\n\n## foo\n\nMore.")).toBeNull();
  });

  it("splits closed display math blocks without bailing out", () => {
    const singleLine = "Intro\n\n$$x^2 + y^2$$\n\nOutro";
    expect(splitMarkdownBlocks(singleLine)).toEqual(["Intro\n\n", "$$x^2 + y^2$$\n\n", "Outro"]);
    const multiLine = "Intro\n\n$$\n\\frac{a}{b}\n$$\n\nOutro";
    expect(splitMarkdownBlocks(multiLine)).toEqual([
      "Intro\n\n",
      "$$\n\\frac{a}{b}\n$$\n\n",
      "Outro",
    ]);
    for (const sample of [singleLine, multiLine]) {
      for (let end = 0; end <= sample.length; end += 1) {
        const source = sample.slice(0, end);
        const blocks = splitMarkdownBlocks(source) ?? [source];
        expect(blocks.join("")).toBe(source);
        expect(blocks.map(html).join("")).toBe(html(source));
        expect(stripMathOffsets(blocks.map((block) => renderMarkdown(block, true)).join(""))).toBe(
          stripMathOffsets(renderMarkdown(source, true)),
        );
      }
    }
  });

  it("tracks duplicate heading slugs and display math with blank lines in splitStreamingMarkdownBlocks", () => {
    const renderStreamed = (source: string, math = false) => {
      const blocks = splitStreamingMarkdownBlocks(source) ?? [{ text: source, headingIds: null }];
      expect(blocks.map((block) => block.text).join("")).toBe(source);
      return blocks
        .map((block) => {
          const tree = markdownTree(block.text, math, source.includes("★ Insight"));
          return renderTree(applyStreamBlockHeadingIds(tree, block.headingIds));
        })
        .join("");
    };

    const samples = [
      "## Step 1: Install\n\n## Step 1: Install\n\n[second](#step-1-install-1)",
      "## `foo`\n\nBody.\n\n## foo\n\nMore.\n\n## Foo\n\nThird.",
      "## Summary\n\n## Summary 1\n\n## Summary\n\nDone.",
      "Intro\n\n$$\na\n\nb\n$$\n\nOutro",
    ];
    for (const sample of samples) {
      expect(splitStreamingMarkdownBlocks(sample)).not.toBeNull();
      for (let end = 0; end <= sample.length; end += 1) {
        const prefix = sample.slice(0, end);
        expect(renderStreamed(prefix, false)).toBe(renderMarkdown(prefix, false));
        expect(stripMathOffsets(renderStreamed(prefix, true))).toBe(
          stripMathOffsets(renderMarkdown(prefix, true)),
        );
      }
    }
    const repeated = splitStreamingMarkdownBlocks("## `foo`\n\nBody.\n\n## foo\n\nMore.");
    expect(repeated).toEqual([
      { text: "## `foo`\n\n", headingIds: null },
      { text: "Body.\n\n", headingIds: null },
      { text: "## foo\n\n", headingIds: ["user-content-foo-1"] },
      { text: "More.", headingIds: null },
    ]);

    const prefix = "P".repeat(270) + "\n\n## Foo 1\n\n";
    expect(splitStreamingMarkdownBlocks(prefix + "## Foo")).toHaveLength(3);
    expect(splitStreamingMarkdownBlocks(prefix + "## Foo\n## Foo")?.at(-1)?.headingIds).toEqual([
      "user-content-foo",
      "user-content-foo-2",
    ]);
  });
});
