import { githubHeadingSlug } from "./markdownFragments";

// Footnotes, raw HTML, container directives and display math can tie blocks together.
// Checked per-line outside code fences so JSX/HTML/regex/math inside fenced code blocks still splits cleanly.
const DOCUMENT_WIDE_SYNTAX_LINE = /^ {0,3}(?:<[A-Za-z!?/]|:::|\$\$|\\\[)|\[\^/;
// Link definitions apply document-wide, even inside quotes or list items and with multiline labels.
const REFERENCE_DEFINITION_PATTERN =
  /^[ \t]*(?:(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))[ \t]*)*\[(?:\\[\s\S]|[^[\]\\])+\]:/m;
// A backtick fence's info string cannot contain a backtick, so "```a``` is inline" is a code span.
const FENCE_PATTERN = /^ {0,3}(`{3,}(?![^`\n]*`)|~{3,})/;
const BLANK_LINE_PATTERN = /^[ \t]*$/;
// After a blank line these still continue the previous block: a list item or indented content.
const CONTINUATION_PATTERN = /^(?:[ \t]|(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$))/;
// Claude insight fences render as one callout, so they stay in one block until the closing rule.
const INSIGHT_OPEN_PATTERN = /^( {0,3})(`?)★ Insight[ \t]+─{3,}\2[ \t]*$/u;
const INSIGHT_CLOSE_PATTERN = /^( {0,3})(`?)─{3,}\2[ \t]*$/u;
// An ATX heading, also inside a list item or blockquote; group 1 is its text.
const ATX_HEADING_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*#{1,6}(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;
// Setext headings may span a paragraph and containers, so leave their parsing to the renderer.
const SETEXT_UNDERLINE_PATTERN =
  /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*(?:=+|-+)[ \t]*$/;

interface StreamingBlockCheckpoint {
  readonly committedPrefix: string;
  readonly committedBlocks: readonly string[];
  readonly committedHeadingKeys: readonly string[];
}

const STREAM_CHECKPOINT_CACHE_LIMIT = 8;
const streamCheckpoints: StreamingBlockCheckpoint[] = [];

function findMatchingCheckpoint(text: string): StreamingBlockCheckpoint | undefined {
  let best: StreamingBlockCheckpoint | undefined;
  for (let index = streamCheckpoints.length - 1; index >= 0; index -= 1) {
    const entry = streamCheckpoints[index]!;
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

function recordCheckpoint(entry: StreamingBlockCheckpoint): void {
  for (let index = streamCheckpoints.length - 1; index >= 0; index -= 1) {
    const existing = streamCheckpoints[index]!;
    if (
      entry.committedPrefix.length >= existing.committedPrefix.length &&
      entry.committedPrefix.startsWith(existing.committedPrefix)
    ) {
      streamCheckpoints.splice(index, 1);
      break;
    }
  }
  streamCheckpoints.push(entry);
  if (streamCheckpoints.length > STREAM_CHECKPOINT_CACHE_LIMIT) {
    streamCheckpoints.shift();
  }
}

/**
 * Cuts Markdown at blank lines that close every open block, so each piece renders exactly as it
 * would inside the whole text. Returns null when the text uses syntax that spans blocks, such as
 * headings with the same slug, whose ids are numbered across the whole text.
 */
export function splitMarkdownBlocks(text: string): string[] | null {
  // remark-parse strips a leading BOM before recognizing the first heading.
  if (text.startsWith("\ufeff")) {
    return null;
  }

  const checkpoint = text.length > 256 ? findMatchingCheckpoint(text) : undefined;
  const initialBlockStart = checkpoint ? checkpoint.committedPrefix.length : 0;
  // The committed checkpoint prefix was already validated free of CR and reference definitions.
  const tailToValidate = initialBlockStart === 0 ? text : text.slice(initialBlockStart);
  if (tailToValidate.includes("\r") || REFERENCE_DEFINITION_PATTERN.test(tailToValidate)) {
    return null;
  }

  const blocks: string[] = checkpoint ? checkpoint.committedBlocks.slice() : [];
  let blockStart = initialBlockStart;
  let lineStart = blockStart;
  let fence: string | null = null;
  let fenceIndent = 0;
  let afterBlankLine = checkpoint !== undefined;
  let insightIndent: string | null = null;
  const headingKeys = new Set<string>(checkpoint?.committedHeadingKeys);
  const headingKeyOrder: string[] = checkpoint ? checkpoint.committedHeadingKeys.slice() : [];
  let committedHeadingKeyCount = headingKeyOrder.length;

  // Strip unambiguous single-backtick code spans and matched bold/strikethrough delimiters so
  // typical coding-agent headings (e.g. "## Fix `foo_bar` & `baz`") keep incremental block
  // splitting instead of degrading to O(N^2) full-message re-parses per token.
  const normalizeSafeHeadingForSlug = (headingText: string): string | null => {
    // Bail on syntax that can change plain-text extraction unpredictably (HTML, links, escapes,
    // entities, math, directives/autolinks, or unmatched emphasis/backticks).
    if (/[[\]<\\!$]|&[#A-Za-z0-9]+;|:(?!\s|$)/.test(headingText)) return null;
    if (headingText.includes("``")) return null;
    let normalized = headingText;
    if (normalized.includes("`")) {
      // Require balanced single-backtick spans.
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
  };

  const needsWholeHeading = (headingText: string | undefined) => {
    if (headingText === undefined) return false;
    const slugSource = /[`*_~[\]<&\\!$]|:(?!\s|$)/.test(headingText)
      ? normalizeSafeHeadingForSlug(headingText)
      : headingText;
    if (slugSource === null) return true;
    const key = githubHeadingSlug(slugSource);
    if (!key) return false;
    if (headingKeys.has(key)) return true;
    headingKeys.add(key);
    headingKeyOrder.push(key);
    return false;
  };
  const headingNeedsWholeDocument = (line: string, mayUnderline = true) =>
    (mayUnderline && SETEXT_UNDERLINE_PATTERN.test(line)) ||
    needsWholeHeading(ATX_HEADING_PATTERN.exec(line)?.[1]);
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
          if (DOCUMENT_WIDE_SYNTAX_LINE.test(restLine) || headingNeedsWholeDocument(restLine)) {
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
    } else if (insightIndent !== null && INSIGHT_CLOSE_PATTERN.exec(line)?.[1] === insightIndent) {
      insightIndent = null;
      afterBlankLine = false;
    } else if (BLANK_LINE_PATTERN.test(line)) {
      afterBlankLine = true;
    } else {
      if (DOCUMENT_WIDE_SYNTAX_LINE.test(line)) return null;
      if (
        afterBlankLine &&
        insightIndent === null &&
        lineStart > blockStart &&
        !CONTINUATION_PATTERN.test(line) &&
        // A block starting with a BOM would treat it as the document's leading one.
        !line.startsWith("\ufeff")
      ) {
        blocks.push(text.slice(blockStart, lineStart));
        blockStart = lineStart;
        committedHeadingKeyCount = headingKeyOrder.length;
      }
      if (headingNeedsWholeDocument(line, mayUnderline)) return null;
      afterContentLine = opener === undefined;
      afterBlankLine = false;
      const insightOpener = INSIGHT_OPEN_PATTERN.exec(line)?.[1];
      if (insightIndent === null) insightIndent = insightOpener ?? null;
      // The renderer skips an opener that isn't a quote's first line and may open this one instead.
      else if (insightOpener !== undefined && insightOpener !== insightIndent) return null;
      fence = opener ?? null;
      if (opener) fenceIndent = line.indexOf(opener);
    }
    if (newlineIndex === -1) break;
    lineStart = newlineIndex + 1;
  }
  if (blockStart > initialBlockStart && blocks.length > 0) {
    recordCheckpoint({
      committedPrefix: text.slice(0, blockStart),
      committedBlocks: blocks.slice(),
      committedHeadingKeys: headingKeyOrder.slice(0, committedHeadingKeyCount),
    });
  }
  blocks.push(text.slice(blockStart));
  return blocks;
}
