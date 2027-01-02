import type { ElementContent, Root, RootContent } from "hast";

import { githubHeadingSlug } from "./markdownFragments";

const SANITIZED_FRAGMENT_PREFIX = "user-content-";

// Footnotes, raw HTML, container directives and `\[` display math can tie blocks together.
// Checked per-line outside code fences so JSX/HTML/regex/math inside fenced code blocks still splits cleanly.
const DOCUMENT_WIDE_SYNTAX_LINE = /^ {0,3}(?:<[A-Za-z!?/]|:::|\\\[)|\[\^/;
// Display math `$$` fences keep math blocks whole without invalidating prior streamed blocks.
const DISPLAY_MATH_FENCE_PATTERN = /^ {0,3}\$\$[ \t]*$/;
const DISPLAY_MATH_SAME_LINE_OPEN_PATTERN = /^ {0,3}\$\$(?!\$)/;
const DISPLAY_MATH_TRIPLE_DOLLAR_PATTERN = /^ {0,3}\${3,}/;
const DISPLAY_MATH_CLOSING_TAIL_PATTERN = /\$\$[ \t]*$/;
// Link definitions apply document-wide, even inside quotes or list items and with multiline labels.
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_PATTERN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// After a blank line these still continue the previous block: a list item or indented content.
// A block starting with a BOM would treat it as the document's leading one.
const CONTINUATION_PATTERN = /^(?:[ \t\ufeff]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
// Claude insight fences render as one callout, so they stay in one block until the closing rule.
const INSIGHT_OPEN_PATTERN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSE_PATTERN = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;
// An ATX heading, also inside a list item or blockquote; group 1 is its text.
const ATX_HEADING_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
// Setext headings may span a paragraph and containers, so leave their parsing to the renderer.
const SETEXT_UNDERLINE_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(?:=+|-+)[ \t]*$/;

export interface MarkdownStreamBlock {
  readonly text: string;
  /** Exact whole-document heading ids for blocks with duplicate-slug headings, or null when block-local ids match. */
  readonly headingIds: ReadonlyArray<string | null> | null;
}

interface StreamingBlockCheckpoint<TBlock> {
  readonly committedPrefix: string;
  readonly committedBlocks: readonly TBlock[];
  readonly committedTakenSlugs: readonly string[];
  readonly committedNextSlugSuffix: readonly (readonly [string, number])[];
}

const STREAM_CHECKPOINT_CACHE_LIMIT = 8;
const plainCheckpoints: StreamingBlockCheckpoint<string>[] = [];
const richCheckpoints: StreamingBlockCheckpoint<MarkdownStreamBlock>[] = [];

function findMatchingCheckpoint<TBlock>(
  cache: readonly StreamingBlockCheckpoint<TBlock>[],
  text: string,
): StreamingBlockCheckpoint<TBlock> | undefined {
  let best: StreamingBlockCheckpoint<TBlock> | undefined;
  for (let index = cache.length - 1; index >= 0; index -= 1) {
    const entry = cache[index]!;
    const prefixLen = entry.committedPrefix.length;
    if (
      prefixLen > 0 &&
      text.length > prefixLen &&
      (best === undefined || prefixLen > best.committedPrefix.length) &&
      text.charCodeAt(prefixLen - 1) === 10 &&
      text.startsWith(entry.committedPrefix)
    ) {
      // Ensure the line immediately after the checkpoint is still a valid non-blank, non-continuation start.
      const nextNewline = text.indexOf("\n", prefixLen);
      const firstLine =
        nextNewline === -1 ? text.slice(prefixLen) : text.slice(prefixLen, nextNewline);
      if (!BLANK_LINE_PATTERN.test(firstLine) && !CONTINUATION_PATTERN.test(firstLine)) {
        best = entry;
      }
    }
  }
  return best;
}

function recordCheckpoint<TBlock>(
  cache: StreamingBlockCheckpoint<TBlock>[],
  entry: StreamingBlockCheckpoint<TBlock>,
  matched: StreamingBlockCheckpoint<TBlock> | undefined,
): void {
  for (let index = cache.length - 1; index >= 0; index -= 1) {
    const existing = cache[index]!;
    if (existing === matched || entry.committedPrefix.startsWith(existing.committedPrefix)) {
      cache.splice(index, 1);
      break;
    }
  }
  cache.push(entry);
  if (cache.length > STREAM_CHECKPOINT_CACHE_LIMIT) {
    cache.shift();
  }
}

// Strip unambiguous single-backtick code spans and matched bold/strikethrough delimiters so
// typical coding-agent headings (e.g. "## Fix `foo_bar` & `baz`") keep incremental block
// splitting instead of degrading to O(N^2) full-message re-parses per token.
function normalizeSafeHeadingForSlug(headingText: string): string | null {
  // Bail on syntax that can change plain-text extraction unpredictably (HTML, links, escapes,
  // entities, math, directives/autolinks, or unmatched emphasis/backticks).
  if (/[[\]<\\!$]|&[#A-Za-z0-9]+;|:(?!\s|$)/.test(headingText)) return null;
  if (headingText.includes("``")) return null;
  let normalized = headingText;
  if (normalized.includes("`")) {
    let backticks = 0;
    for (let i = 0; i < normalized.length; i += 1) {
      if (normalized.charCodeAt(i) === 96) backticks += 1;
    }
    if (backticks % 2 !== 0) return null;
    normalized = normalized.replace(/`([^`]+)`/g, "$1");
  }
  // Strip matched **bold** and ~~del~~; bail on remaining *, ~, or non-intraword _.
  normalized = normalized.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/~~([^~]+)~~/g, "$1");
  if (/[*~]|(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/.test(normalized)) return null;
  return normalized;
}

function splitBlocksCore<TBlock>(
  text: string,
  cache: StreamingBlockCheckpoint<TBlock>[],
  rich: boolean,
  makeBlock: (text: string, headingIds: MarkdownStreamBlock["headingIds"]) => TBlock,
): TBlock[] | null {
  // remark-parse strips a leading BOM before recognizing the first heading.
  if (text.startsWith("\ufeff")) {
    return null;
  }

  const checkpoint = text.length > 256 ? findMatchingCheckpoint(cache, text) : undefined;
  const initialBlockStart = checkpoint?.committedPrefix.length ?? 0;
  // The committed checkpoint prefix was already validated free of CR and reference definitions.
  const tailToValidate = initialBlockStart === 0 ? text : text.slice(initialBlockStart);
  if (tailToValidate.includes("\r") || REFERENCE_DEFINITION_PATTERN.test(tailToValidate)) {
    return null;
  }

  const blocks = checkpoint?.committedBlocks.slice() ?? [];
  let blockStart = initialBlockStart;
  let lineStart = blockStart;
  let fence: string | null = null;
  let fenceIndent = 0;
  let displayMathMode: "none" | "fence" | "inline" = "none";
  let afterBlankLine = checkpoint !== undefined;
  let insightIndent: string | null = null;

  let takenSlugs = checkpoint && new Set(checkpoint.committedTakenSlugs);
  let nextSlugSuffix = checkpoint && new Map(checkpoint.committedNextSlugSuffix);
  // Stage each reserved slug and its last suffix until the block closes. The tail stays editable.
  let blockSlugs: Map<string, number> | undefined;
  let blockHeadingIds: Array<string | null> = [];
  let blockHasShiftedHeadingId = false;

  const commitBlock = (endOffset: number) => {
    blocks.push(
      makeBlock(
        text.slice(blockStart, endOffset),
        blockHasShiftedHeadingId ? blockHeadingIds : null,
      ),
    );
    blockStart = endOffset;
    if (!blockSlugs || endOffset === text.length) return;
    takenSlugs ??= new Set();
    for (const [slug, count] of blockSlugs) {
      takenSlugs.add(slug);
      if (count > 0) {
        nextSlugSuffix ??= new Map();
        nextSlugSuffix.set(slug, count);
      }
    }
    blockSlugs.clear();
    blockHeadingIds = [];
    blockHasShiftedHeadingId = false;
  };

  const headingNeedsWholeDocument = (line: string, mayUnderline = true) => {
    if (mayUnderline && SETEXT_UNDERLINE_PATTERN.test(line)) return true;
    const match = ATX_HEADING_PATTERN.exec(line);
    if (!match) return false;
    const headingText = match[1] ?? "";
    const slugSource = /[`*_~[\]<&\\!$]|:(?!\s|$)/.test(headingText)
      ? normalizeSafeHeadingForSlug(headingText)
      : headingText;
    if (slugSource === null) return true;
    const baseSlug = githubHeadingSlug(slugSource);
    blockSlugs ??= new Map();
    if (!baseSlug) {
      blockHeadingIds.push(null);
      return false;
    }
    let docCount = blockSlugs.get(baseSlug) ?? nextSlugSuffix?.get(baseSlug) ?? 0;
    let docSlug = baseSlug;
    while (takenSlugs?.has(docSlug) || blockSlugs.has(docSlug)) {
      if (!rich) return true;
      // Local numbering agrees until a slug from an earlier block forces a skip.
      if (takenSlugs?.has(docSlug)) blockHasShiftedHeadingId = true;
      docCount += 1;
      docSlug = `${baseSlug}-${docCount}`;
    }
    if (docSlug !== baseSlug) blockSlugs.set(baseSlug, docCount);
    blockSlugs.set(docSlug, 0);
    if (rich) blockHeadingIds.push(`${SANITIZED_FRAGMENT_PREFIX}${docSlug}`);
    return false;
  };
  // Only a line right after paragraph text can underline it; elsewhere "---" is a thematic break.
  let afterContentLine = false;
  const textLength = text.length;
  while (lineStart <= textLength) {
    const newlineIndex = text.indexOf("\n", lineStart);
    const lineEnd = newlineIndex === -1 ? textLength : newlineIndex;
    const line = text.slice(lineStart, lineEnd);
    const opener = FENCE_PATTERN.exec(line)?.[1];
    const mayUnderline = afterContentLine;
    afterContentLine = false;
    if (fence !== null) {
      // A line left of an indented fence may end the list item holding it, which isn't tracked.
      if (/\S/.test(line.slice(0, fenceIndent))) {
        let restStart = lineStart;
        while (restStart <= textLength) {
          const restNl = text.indexOf("\n", restStart);
          const restEnd = restNl === -1 ? textLength : restNl;
          const restLine = text.slice(restStart, restEnd);
          if (
            DOCUMENT_WIDE_SYNTAX_LINE.test(restLine) ||
            DISPLAY_MATH_SAME_LINE_OPEN_PATTERN.test(restLine) ||
            DISPLAY_MATH_TRIPLE_DOLLAR_PATTERN.test(restLine) ||
            headingNeedsWholeDocument(restLine)
          ) {
            return null;
          }
          if (restNl === -1) break;
          restStart = restNl + 1;
        }
        break;
      }
      if (
        opener &&
        opener[0] === fence[0] &&
        opener.length >= fence.length &&
        BLANK_LINE_PATTERN.test(line.slice(line.indexOf(opener) + opener.length))
      ) {
        fence = null;
      }
    } else if (displayMathMode !== "none") {
      if (BLANK_LINE_PATTERN.test(line)) {
        if (!rich || displayMathMode !== "fence") return null;
      } else if (
        displayMathMode === "fence"
          ? DISPLAY_MATH_FENCE_PATTERN.test(line)
          : DISPLAY_MATH_CLOSING_TAIL_PATTERN.test(line)
      ) {
        displayMathMode = "none";
        afterContentLine = true;
      } else if (
        DOCUMENT_WIDE_SYNTAX_LINE.test(line) ||
        SETEXT_UNDERLINE_PATTERN.test(line) ||
        ATX_HEADING_PATTERN.test(line)
      ) {
        return null;
      }
      afterBlankLine = false;
    } else if (insightIndent !== null && INSIGHT_CLOSE_PATTERN.exec(line)?.[1] === insightIndent) {
      insightIndent = null;
      afterBlankLine = false;
    } else if (BLANK_LINE_PATTERN.test(line)) {
      afterBlankLine = true;
    } else {
      if (DOCUMENT_WIDE_SYNTAX_LINE.test(line) || DISPLAY_MATH_TRIPLE_DOLLAR_PATTERN.test(line)) {
        return null;
      }
      if (
        afterBlankLine &&
        insightIndent === null &&
        lineStart > blockStart &&
        !CONTINUATION_PATTERN.test(line)
      ) {
        commitBlock(lineStart);
      }
      if (headingNeedsWholeDocument(line, mayUnderline)) return null;
      afterContentLine = opener === undefined;
      afterBlankLine = false;
      const insightOpener = INSIGHT_OPEN_PATTERN.exec(line)?.[1];
      if (insightIndent === null) insightIndent = insightOpener ?? null;
      // The renderer skips an opener that isn't a quote's first line and may open this one instead.
      else if (insightOpener !== undefined && insightOpener !== insightIndent) return null;
      fence = opener ?? null;
      if (opener) {
        fenceIndent = line.indexOf(opener);
      } else if (DISPLAY_MATH_FENCE_PATTERN.test(line)) {
        displayMathMode = "fence";
      } else if (
        DISPLAY_MATH_SAME_LINE_OPEN_PATTERN.test(line) &&
        !DISPLAY_MATH_CLOSING_TAIL_PATTERN.test(line.slice(line.indexOf("$$") + 2))
      ) {
        displayMathMode = "inline";
      }
    }
    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }
  if (blockStart > initialBlockStart) {
    recordCheckpoint(
      cache,
      {
        committedPrefix: text.slice(0, blockStart),
        committedBlocks: blocks.slice(),
        committedTakenSlugs: takenSlugs ? [...takenSlugs] : [],
        committedNextSlugSuffix: nextSlugSuffix ? [...nextSlugSuffix.entries()] : [],
      },
      checkpoint,
    );
  }
  commitBlock(textLength);
  return blocks;
}

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders identically
 * in isolation. Returns null when syntax spans blocks or duplicate heading slugs require
 * cross-block numbering.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  return splitBlocksCore(text, plainCheckpoints, false, (value) => value);
}

/**
 * Cuts streamed Markdown into independently renderable blocks while tracking duplicate heading
 * slug counters and closed `$$...$$` display math blocks across prefixes so finished blocks stay
 * mounted without full-document reparses.
 */
export function splitStreamingMarkdownBlocks(text: string): MarkdownStreamBlock[] | null {
  return splitBlocksCore(text, richCheckpoints, true, (text, headingIds) => ({ text, headingIds }));
}

const headingAdjustedTrees = new WeakMap<Root, Map<string, Root>>();

/**
 * Rewrites generated heading ids on a cached hast tree to match whole-document duplicate slug
 * numbering without mutating the shared tree.
 */
export function applyStreamBlockHeadingIds(
  tree: Root,
  headingIds: ReadonlyArray<string | null> | null,
): Root {
  if (headingIds === null || headingIds.length === 0) return tree;
  const cacheKey = headingIds.map((id) => id ?? "").join("\0");
  let byKey = headingAdjustedTrees.get(tree);
  const cached = byKey?.get(cacheKey);
  if (cached !== undefined) return cached;

  let headingIndex = 0;
  const rewriteChildren = (children: ReadonlyArray<RootContent>): RootContent[] | null => {
    let nextChildren: RootContent[] | null = null;
    for (let index = 0; index < children.length; index += 1) {
      const child = children[index]!;
      const nextChild = rewriteNode(child);
      if (nextChild !== child) {
        nextChildren ??= children.slice();
        nextChildren[index] = nextChild;
      }
    }
    return nextChildren;
  };
  const rewriteNode = (node: RootContent): RootContent => {
    if (node.type !== "element") return node;
    if (/^h[1-6]$/.test(node.tagName)) {
      const desiredId = headingIds[headingIndex];
      headingIndex += 1;
      if (desiredId !== undefined && desiredId !== null && node.properties.id !== desiredId) {
        return { ...node, properties: { ...node.properties, id: desiredId } };
      }
      return node;
    }
    const nextChildren = rewriteChildren(node.children);
    return nextChildren ? { ...node, children: nextChildren as ElementContent[] } : node;
  };

  const nextChildren = rewriteChildren(tree.children);
  const result = nextChildren ? { ...tree, children: nextChildren } : tree;
  if (!byKey) {
    byKey = new Map();
    headingAdjustedTrees.set(tree, byKey);
  }
  byKey.set(cacheKey, result);
  return result;
}
