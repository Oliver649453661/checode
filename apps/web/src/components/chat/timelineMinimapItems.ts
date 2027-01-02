import {
  assistantCitationsToPlainText,
  splitsSurrogatePair,
} from "@cheche/shared/assistantCitations";
import { parseThreadLinkHref } from "@cheche/shared/threadLinks";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@cheche/shared/composerContextReferences";
import type { Nodes } from "hast";

import { markdownTree } from "~/markdown/wordsHast";

import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

export interface TimelineMinimapItem {
  readonly id: string;
  readonly rowIndex: number;
  readonly userText: string | null;
  readonly assistantText: string | null;
}

export interface TimelineMinimapProjection {
  readonly items: TimelineMinimapItem[];
  readonly rowIndices: number[];
}

type MessageRow = Extract<MessagesTimelineRow, { kind: "message" }>;

interface MinimapTurnSource {
  readonly userRow: MessageRow;
  readonly rowIndex: number;
  assistantRow: MessageRow | null;
}

const EMPTY_MINIMAP_PROJECTION: TimelineMinimapProjection = Object.freeze({
  items: [],
  rowIndices: [],
});

/** Single-pass minimap derivation that preserves references when only work rows update. */
export function createTimelineMinimapProjector() {
  let previousRows: ReadonlyArray<MessagesTimelineRow> | null = null;
  let previousSources: MinimapTurnSource[] = [];
  let previousResult: TimelineMinimapProjection = EMPTY_MINIMAP_PROJECTION;

  return (rows: ReadonlyArray<MessagesTimelineRow>): TimelineMinimapProjection => {
    if (rows === previousRows) return previousResult;
    const sources: MinimapTurnSource[] = [];
    let currentSource: MinimapTurnSource | null = null;
    let sameSources = true;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (row?.kind !== "message") continue;
      if (row.message.role === "user") {
        const turnIndex = sources.length;
        const prior = previousSources[turnIndex];
        if (!prior || prior.userRow !== row || prior.rowIndex !== index) sameSources = false;
        currentSource = { userRow: row, rowIndex: index, assistantRow: null };
        sources.push(currentSource);
      } else if (row.message.role === "assistant" && currentSource !== null) {
        currentSource.assistantRow = row;
      }
    }
    if (sameSources && sources.length === previousSources.length) {
      for (let i = 0; i < sources.length; i += 1) {
        if (sources[i]!.assistantRow !== previousSources[i]!.assistantRow) {
          sameSources = false;
          break;
        }
      }
      if (sameSources) {
        previousRows = rows;
        return previousResult;
      }
    }
    if (sources.length === 0) {
      previousRows = rows;
      previousSources = sources;
      previousResult = EMPTY_MINIMAP_PROJECTION;
      return previousResult;
    }
    const items: TimelineMinimapItem[] = [];
    const rowIndices: number[] = [];
    let allItemsUnchanged = sources.length === previousResult.items.length;
    for (let i = 0; i < sources.length; i += 1) {
      const source = sources[i]!;
      const priorSource = previousSources[i];
      const priorItem = previousResult.items[i];
      const userText =
        priorSource?.userRow === source.userRow && priorItem !== undefined
          ? priorItem.userText
          : isAttachmentOnlyBootstrapPrompt(source.userRow.message.text)
            ? ""
            : source.userRow.message.text;
      const assistantText = source.assistantRow ? (source.assistantRow.message.text ?? null) : null;
      const item =
        priorItem !== undefined &&
        priorItem.id === source.userRow.id &&
        priorItem.rowIndex === source.rowIndex &&
        priorItem.userText === userText &&
        priorItem.assistantText === assistantText
          ? priorItem
          : {
              id: source.userRow.id,
              rowIndex: source.rowIndex,
              userText,
              assistantText,
            };
      if (item !== priorItem) allItemsUnchanged = false;
      items.push(item);
      rowIndices.push(source.rowIndex);
    }
    previousRows = rows;
    previousSources = sources;
    if (allItemsUnchanged) return previousResult;
    previousResult = { items, rowIndices };
    return previousResult;
  };
}

// Elements whose children run together; every other element is separated by a space.
// A tight list item holds its text bare, without the paragraph a loose one wraps it in.
const INLINE_PARENTS = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "td",
  "th",
  "em",
  "strong",
  "del",
  "a",
  "code",
  "span",
  "sup",
  "sub",
]);

function markdownNodeText(node: Nodes): string {
  if (node.type === "text") return node.value;
  if (node.type === "element" && node.tagName === "br") return " ";
  if (node.type === "element" && node.tagName === "img") return String(node.properties.alt ?? "");
  if (node.type !== "element" && node.type !== "root") return "";
  // Footnote markers and the footnote list are not part of the message's prose.
  if (
    node.type === "element" &&
    (node.properties.dataFootnotes !== undefined || node.properties.dataFootnoteRef !== undefined)
  )
    return "";
  const separator = node.type === "element" && INLINE_PARENTS.has(node.tagName) ? "" : " ";
  const text = node.children.map(markdownNodeText).join(separator);
  // A thread autolink's only text is its URL.
  return node.type === "element" && node.tagName === "a" && parseThreadLinkHref(text) !== null
    ? "a thread"
    : text;
}

/** Markdown as one line of the text it renders, without markup or link targets. */
export function markdownPlainText(
  markdown: string,
  options?: { escapeHtml?: boolean; singleTilde?: boolean },
): string {
  return markdownNodeText(markdownTree(markdown, options)).replace(/\s+/g, " ").trim();
}

// The tooltip shows a few lines; bound parsing work for long messages and streaming responses.
function markdownMinimapPreview(
  markdown: string | null,
  options?: { escapeHtml?: boolean; singleTilde?: boolean },
) {
  if (markdown === null) return null;
  const compact = markdownPlainText(
    markdown.slice(0, splitsSurrogatePair(markdown, 1_500) ? 1_499 : 1_500),
    options,
  );
  return compact.length > 0 ? compact : null;
}

export function resolveTimelineMinimapPreview(
  item: TimelineMinimapItem | null,
): TimelineMinimapItem | null {
  return item === null
    ? null
    : {
        ...item,
        // Before markdown parsing, which would reduce a citation link to "Assistant quote".
        userText: markdownMinimapPreview(
          item.userText === null
            ? null
            : assistantCitationsToPlainText(
                replaceComposerContextReferences(item.userText, (reference) => reference.label),
              ),
          // As the bubble reads it: a single `~` stays text.
          { escapeHtml: true, singleTilde: false },
        ),
        assistantText: markdownMinimapPreview(item.assistantText),
      };
}
