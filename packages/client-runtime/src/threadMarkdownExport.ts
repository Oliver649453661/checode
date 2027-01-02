import {
  EnvironmentRequestInvalidError,
  type OrchestrationV2ThreadTranscript,
  type ThreadId,
  isCompactionCommandMessage,
  isThreadMoveMessage,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
} from "@cheche/contracts";
import { assistantCitationsToPlainText } from "@cheche/shared/assistantCitations";
import { replaceComposerContextReferences } from "@cheche/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@cheche/shared/composerInlineTokens";
import { createOrchestrationV2TurnItemVisibility } from "@cheche/shared/orchestrationV2Timeline";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

import {
  deferredWorkRequiresDeferredTurnPage,
  type ThreadHistoryMeta,
} from "./state/threadHistoryMerge.ts";
import type { EnvironmentThreadState } from "./state/threadState.ts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "./state/runtime.ts";
import { turnItemIsWithdrawnReply } from "./state/turnItemPresentation.ts";
import { resolveUserMessagePresentation } from "./userMessage.ts";

export type ThreadMarkdownExportScope = "full" | "loaded";

export interface ThreadMarkdownExportInput {
  readonly title: string;
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly runs?:
    | ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status" | "startedAt">>
    | undefined;
  readonly attempts?:
    | ReadonlyArray<Pick<OrchestrationV2RunAttempt, "runId" | "rootNodeId" | "status">>
    | undefined;
  readonly scope?: ThreadMarkdownExportScope | undefined;
  readonly resolve?: M | undefined;
}

export interface ThreadMarkdownExportDocument {
  readonly title: string;
  readonly fileName: string;
  readonly markdown: string;
  readonly messageCount: number;
  readonly omittedMessageCount: number;
  readonly scope: ThreadMarkdownExportScope;
  readonly redactedLinkCount: number;
}

const SENSITIVE_URL_PARAM =
  /^(?:(?:access_|refresh_|id_|auth_|session_)?token|auth|authorization|(?:x-)?api[-_]?key|key|(?:client_)?secret|password|passwd|pwd|sig|signature|x-amz-(?:signature|credential|security-token)|x-goog-signature|ticket|bearer|credentials?|private_key|pairing_?(?:code|url)|jwt|code|sharedaccesssignature|sas)$/i;

function safeParamName(raw: string): string {
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
}

function redactSensitiveUrls(text: string) {
  if (!text.includes("://") && !/data:/i.test(text)) return { text, count: 0 };
  let count = 0;
  // A long dotted file path can otherwise restart the scheme match at every dot.
  const redacted = text.replace(
    /\b(?:data:[\w!#$&^.+-]+\/[\w!#$&^.+-]+|[a-z][\w+.-]{0,31}:\/\/)[^\s<>"')\]]+/gi,
    (match) => {
      let end = match.length;
      while (end > 0 && ".,!?;:".includes(match[end - 1]!)) end--;
      const url = match.slice(0, end);
      let safe: string;
      if (/^data:/i.test(url)) {
        safe = "[redacted data URL]";
      } else if (/^che(?:code(?:-[\w-]+)?)?:\/\/pair(?:[/?#]|$)/i.test(url)) {
        safe = "[redacted pairing link]";
      } else {
        safe = url
          .replace(/^([a-z][\w+.-]{0,31}:\/\/)[^/?#]*@/i, "$1[REDACTED]@")
          .replace(/([?&#])([^?#&=]+)=([^&#]+)/g, (pair, sep: string, key: string) =>
            SENSITIVE_URL_PARAM.test(safeParamName(key)) ? `${sep}${key}=[REDACTED]` : pair,
          );
      }
      if (safe === url) return match;
      count++;
      return safe + match.slice(url.length);
    },
  );
  return { text: redacted, count };
}

function sanitizeFileStem(raw: string) {
  const stem = Array.from(
    raw
      .replace(/[\\/:*?"<>|\p{Cc}\p{Cs}\s]+/gu, " ")
      .trim()
      .replace(/^\.+/, ""),
  )
    .slice(0, 80)
    .join("")
    .replace(/[. ]+$/, "");
  return /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(stem)
    ? `${stem.replace(/\./g, "-")}-export`
    : stem;
}

export function sanitizeThreadExportFileName(title: string, fallbackStem = "Conversation"): string {
  return `${sanitizeFileStem(title) || sanitizeFileStem(fallbackStem) || "Conversation"}.md`;
}

function isConversationMessageItem(
  row: OrchestrationV2ProjectedTurnItem,
): row is OrchestrationV2ProjectedTurnItem & {
  readonly item: Extract<
    OrchestrationV2ProjectedTurnItem["item"],
    { readonly type: "user_message" | "assistant_message" }
  >;
} {
  return (
    row.visibility !== "synthetic" &&
    (row.item.type === "user_message" || row.item.type === "assistant_message")
  );
}

export function hasIncompleteThreadHistory(input: {
  readonly items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>;
  readonly history?: Pick<ThreadHistoryMeta, "hasMoreHistory" | "gaps"> | undefined;
}): boolean {
  if (input.history?.hasMoreHistory === true) return true;
  if ((input.history?.gaps?.length ?? 0) > 0) return true;
  for (const row of input.items) {
    if (
      row.item.deferredWork !== undefined &&
      deferredWorkRequiresDeferredTurnPage(row.item.deferredWork)
    ) {
      return true;
    }
    if (isConversationMessageItem(row) && row.item.textOmitted === true) {
      return true;
    }
  }
  return false;
}

// Context injected for the model is not part of the conversation. Preserve literal
// examples inside fenced code and unmatched opening tags in ordinary prose.
function stripInternalEnvelopes(text: string): string {
  if (!/<(?:che_context|assistant_citations)\b/i.test(text)) return text;
  const lines = text.split(/\r?\n/);
  const ends = new Map<string, number>();
  const pairs = new Map<number, number>();
  for (let i = lines.length - 1; i >= 0; i--) {
    const tag = /^\s*<(\/?)(che_context|assistant_citations)(?:\s[^>]*)?>\s*$/i.exec(lines[i]!);
    if (!tag) continue;
    const name = tag[2]!.toLowerCase();
    if (tag[1]) ends.set(name, i);
    else {
      const end = ends.get(name);
      if (end !== undefined) pairs.set(i, end);
    }
  }
  let fence = "";
  const output: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const end = pairs.get(i);
    if (!fence && end !== undefined) {
      i = end;
      continue;
    }
    const marker = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = "";
    }
    output.push(line);
  }
  return output.join("\n");
}

function cleanMessageBody(
  rawText: string,
  options: { readonly isUser: boolean },
): { readonly text: string; readonly redactedLinkCount: number } {
  let text = stripInternalEnvelopes(rawText);
  if (options.isUser) {
    text = replaceComposerContextReferences(text, (reference) => reference.label);
    text = composerFileLinksToPlainText(text);
  }
  text = assistantCitationsToPlainText(text);
  const redacted = redactSensitiveUrls(text);
  return {
    text: redacted.text.trim(),
    redactedLinkCount: redacted.count,
  };
}

export function formatThreadMarkdown(
  input: ThreadMarkdownExportInput,
): ThreadMarkdownExportDocument {
  const resolve = input.resolve ?? mFallback;
  const scope = input.scope ?? "full";
  const titleResult = redactSensitiveUrls(input.title);
  const title = titleResult.text.replace(/\s+/g, " ").trim();
  const fileName = sanitizeThreadExportFileName(title, resolve(msg("Conversation")));
  const isTimelineVisible =
    input.runs !== undefined || input.attempts !== undefined
      ? createOrchestrationV2TurnItemVisibility({
          runs: input.runs ?? [],
          attempts: input.attempts ?? [],
          items: input.items.map((row) => row.item),
        })
      : () => true;

  const foldedAnswerRunIdByMessageId = new Map<string, string | null>();
  for (const row of input.items) {
    if (row.item.type === "user_input_request" && row.item.questionAnswer) {
      foldedAnswerRunIdByMessageId.set(
        `async-answer:${row.item.questionAnswer.requestId}`,
        row.item.runId,
      );
    }
  }

  const userHeading = resolve(msg("You"));
  const assistantHeading = resolve(msg("Assistant"));
  const attributed = {
    guest: resolve(msg("Guest")),
    automation: resolve(msg("Automation")),
    agent: resolve(msg("Agent")),
    checode: "CheCode",
  };
  const sections: string[] = [];
  if (title.length > 0) {
    sections.push(`# ${title}`);
  }
  if (scope === "loaded") {
    sections.push(`> ${resolve(msg("Partial export. Some messages were unavailable."))}`);
  }

  let messageCount = 0;
  let omittedMessageCount = 0;
  let redactedLinkCount = titleResult.count;

  for (const row of input.items) {
    if (!isConversationMessageItem(row)) continue;
    const item = row.item;
    if (!isTimelineVisible(item)) continue;
    if (turnItemIsWithdrawnReply(item)) continue;

    if (item.textOmitted === true) {
      omittedMessageCount += 1;
      continue;
    }

    let rawText: string;
    let heading = assistantHeading;
    if (item.type === "user_message") {
      if (item.inputIntent === "queued_turn" && item.status === "pending") continue;
      if (foldedAnswerRunIdByMessageId.get(item.messageId) === item.runId) continue;
      if (isThreadMoveMessage({ id: item.messageId, linkedSender: item.linkedSender })) continue;
      if (isCompactionCommandMessage({ role: "user", ...item })) continue;
      // Server-authored user prompts are internal automation/system triggers, not user prose.
      if (
        item.createdBy === "system" ||
        (item.createdBy === "agent" && item.creationSource === "server")
      )
        continue;
      const presentation = resolveUserMessagePresentation({
        id: item.messageId,
        role: "user",
        text: item.text,
        createdBy: item.createdBy,
        creationSource: item.creationSource,
        scheduledTaskId: item.scheduledTaskId,
        context: item.context,
      });
      rawText = presentation.text;
      heading = presentation.attribution ? attributed[presentation.attribution] : userHeading;
    } else {
      rawText = item.text;
    }

    const cleaned = cleanMessageBody(rawText, { isUser: item.type === "user_message" });
    if (cleaned.text.length === 0) continue;
    redactedLinkCount += cleaned.redactedLinkCount;
    messageCount += 1;
    sections.push(`## ${heading}\n\n${cleaned.text}`);
  }

  return {
    title,
    fileName,
    markdown: sections.length > 0 ? `${sections.join("\n\n")}\n` : "",
    messageCount,
    omittedMessageCount,
    scope,
    redactedLinkCount,
  };
}

export type ThreadExportSnapshot = Pick<
  ThreadMarkdownExportInput,
  "items" | "runs" | "attempts"
> & {
  readonly history: Pick<ThreadHistoryMeta, "hasMoreHistory" | "gaps">;
  readonly stale?: boolean;
};

/** Called by the export action, never a subscription to a streaming thread. */
export function threadExportSnapshot(
  result: AsyncResult.AsyncResult<EnvironmentThreadState, unknown>,
): ThreadExportSnapshot | null {
  const state = AsyncResult.getOrElse(result, () => null);
  if (!state || state.status === "deleted" || Option.isNone(state.data)) return null;
  const { visibleTurnItems: items, runs, attempts } = state.data.value;
  return { items, runs, attempts, history: state.history, stale: state.status !== "live" };
}

const invalidRequest = Schema.is(EnvironmentRequestInvalidError);

export async function prepareThreadMarkdown(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly resolve: M;
  readonly canRead: () => boolean;
  readonly signal?: AbortSignal;
  readonly readSnapshot: () => ThreadExportSnapshot | null;
  readonly fetchTranscript: () => Promise<
    AtomCommandResult<OrchestrationV2ThreadTranscript, unknown>
  >;
  readonly confirmPartial: (message: string) => Promise<boolean>;
  readonly onError: (message: string) => void;
}): Promise<ThreadMarkdownExportDocument | null> {
  const { resolve } = input;
  const active = () => !input.signal?.aborted && input.canRead();
  if (!active()) return null;
  const snapshot = input.readSnapshot();
  let source: ThreadMarkdownExportInput | null = snapshot && {
    title: input.title,
    items: snapshot.items,
    runs: snapshot.runs,
    attempts: snapshot.attempts,
  };
  let partial = false;
  if (!snapshot || snapshot.stale || hasIncompleteThreadHistory(snapshot)) {
    const result = await input.fetchTranscript();
    if (!active() || isAtomCommandInterrupted(result)) return null;
    if (result._tag === "Success") {
      const transcript = result.value;
      if (transcript.threadId !== input.threadId) {
        input.onError(resolve(msg("Could not load this conversation.")));
        return null;
      }
      source = { title: transcript.title || input.title, items: transcript.items };
      partial = hasIncompleteThreadHistory(source);
    } else {
      const error = squashAtomCommandFailure(result);
      if (!source) {
        input.onError(
          invalidRequest(error) && error.reason === "thread_transcript_too_large"
            ? resolve(msg("This conversation is too large to export in full."))
            : resolve(msg("Could not load the conversation. Check the connection and try again.")),
        );
        return null;
      }
      partial = true;
    }
  }
  if (!source) return null;
  const document = formatThreadMarkdown({ ...source, resolve, scope: partial ? "loaded" : "full" });
  if (!document.messageCount) {
    input.onError(resolve(msg("There are no visible messages to export.")));
    return null;
  }
  if (
    partial &&
    !(await input.confirmPartial(
      resolve(
        msg("The full conversation could not be loaded. Export only the available messages?"),
      ),
    ))
  )
    return null;
  return active() ? document : null;
}
