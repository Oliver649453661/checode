import {
  isCompactionCommandMessage,
  type OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffByteCap,
  handoffCoverage,
  historicalMessage,
  limitCommandOutput,
  renderHistory,
  selectHistory,
} from "@cheche/provider-core/server/handoffBudget";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import { createOrchestrationV2TurnItemVisibility } from "@cheche/shared/orchestrationV2Timeline";
import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import type { ProjectionStoreV2Shape, ProviderSwitchHistoryItem } from "./ProjectionStore.ts";

export class ContextHandoffPrepareError extends Schema.TaggedError<ContextHandoffPrepareError>()(
  "ContextHandoffPrepareError",
  {
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to prepare context handoff for run ${this.targetRunId} in thread ${this.threadId}.`;
  }
}

export const ContextHandoffServiceV2Error = Schema.Union([ContextHandoffPrepareError]);
export type ContextHandoffServiceV2Error = typeof ContextHandoffServiceV2Error.Type;

export interface ContextHandoffServiceV2Shape {
  readonly prepareLegacyImport: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly toProviderThreadId: ProviderThreadId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareForkDelta: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareProviderHandoff: (input: {
    readonly threadId: ThreadId;
    /** Thread that shows the items, when `threadId` does not (a side chat's parent). */
    readonly sourceThreadId?: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly items: ReadonlyArray<ProviderSwitchHistoryItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Parent activity after the fork point, prepended to a side chat's first provider turn. */
  readonly prepareSideChatContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
}

export class ContextHandoffServiceV2 extends Context.Service<
  ContextHandoffServiceV2,
  ContextHandoffServiceV2Shape
>()("che/orchestration-v2/ContextHandoffService/ContextHandoffServiceV2") {}

function sliceWellFormedPrefix(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  if (maxUnits <= 0) return "";
  const last = text.charCodeAt(maxUnits - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? maxUnits - 1 : maxUnits);
}

/**
 * Formats delta / side-chat item text without flattening fenced code blocks, stack traces,
 * or Unified Diff hunks onto a single unreadable line.
 */
function formatStructuredDeltaText(text: string, maxLength = 1_600): string {
  const normalizedNewlines = text.replace(/\r\n?/g, "\n").trim();
  if (normalizedNewlines.length === 0 || maxLength <= 0) return "";
  if (maxLength <= 4) {
    return sliceWellFormedPrefix(normalizedNewlines, maxLength);
  }

  const hasStructuredBlocks =
    normalizedNewlines.includes("```") ||
    /(?:^|\n)(?:\s{2,}at\s+\S+|Traceback \(most recent call last\):|@@\s+-\d+|\s*[-+*]\s+\S+|\s*\d+\.\s+\S+)/.test(
      normalizedNewlines,
    );

  if (!hasStructuredBlocks) {
    const compacted = normalizedNewlines.replace(/\s+/g, " ").trim();
    if (compacted.length <= maxLength) return compacted;
    return `${sliceWellFormedPrefix(compacted, maxLength - 3)}...`;
  }

  // Compact prose runs outside fenced code blocks while keeping fenced blocks & structured lines intact.
  const segments = normalizedNewlines.split(/(```[\s\S]*?```)/g);
  const formatted = segments
    .map((segment) => {
      if (segment.startsWith("```")) {
        return segment.replace(/\n{4,}/g, "\n\n\n");
      }
      return segment
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .replace(/([^\n \t])[ \t]{2,}/g, "$1 ");
    })
    .join("")
    .trim();

  if (formatted.length <= maxLength) {
    return formatted;
  }

  const reserve = 12;
  if (maxLength <= reserve + 4) {
    return `${sliceWellFormedPrefix(formatted, Math.max(1, maxLength - 3))}...`;
  }
  const prefix = sliceWellFormedPrefix(formatted, Math.max(1, maxLength - reserve));
  const fenceCount = (prefix.match(/```/g) ?? []).length;
  if (fenceCount % 2 === 1) {
    return `${prefix.trimEnd()}\n...\n\`\`\``;
  }
  return `${prefix.trimEnd()}...`;
}

/**
 * Scales the per-item summary cap dynamically based on total available characters and item count:
 * - Few items (e.g. 1-4 large code blocks or diffs) receive up to 12,000 chars each instead of
 *   truncating at 1,600 chars while 85% of the 16k budget sits unused.
 * - Large histories naturally step back down to the 1,600-char floor so recent turns stay diverse.
 */
function computeDynamicItemCharBudget(availableChars: number, itemCount: number): number {
  if (itemCount <= 0) return 1_600;
  const share = Math.floor(availableChars / itemCount);
  return Math.max(1_600, Math.min(12_000, share));
}

/**
 * Ensures an oversized newest line (e.g. a 25k raw digest string or a single massive code block)
 * is sliced cleanly to fit `maxChars` rather than being dropped to empty.
 */
function fitOversizedNewestLine(line: string, maxChars: number): string | null {
  if (maxChars < 24) return null;
  const prefixMatch = /^(- [A-Za-z0-9 ()_-]+:\s*)/.exec(line);
  const bulletPrefix = prefixMatch?.[1] ?? "- ";
  const body = prefixMatch ? line.slice(bulletPrefix.length) : line;
  const bodyBudget = maxChars - bulletPrefix.length;
  if (bodyBudget < 8) return null;
  const formattedBody = formatStructuredDeltaText(body, bodyBudget);
  if (formattedBody.length === 0) return null;
  const combined = `${bulletPrefix}${formattedBody}`;
  return combined.length <= maxChars ? combined : sliceWellFormedPrefix(combined, maxChars);
}

export function visibleDeltaRunOrdinals(
  projection: { readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">> },
  items: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId">>,
): OrchestrationV2ContextHandoff["coveredRunOrdinals"] {
  const ordinalByRunId = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  let from = Infinity;
  let to = -Infinity;
  for (const item of items) {
    const ordinal = item.runId === null ? undefined : ordinalByRunId.get(item.runId);
    if (ordinal === undefined) continue;
    from = Math.min(from, ordinal);
    to = Math.max(to, ordinal);
  }
  return from === Infinity ? { from: 1, to: 1 } : { from, to };
}

/** Drops rolled-back runs and cancelled queued messages, which are not part of the conversation. */
export function visibleConversationItems(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const visible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items,
  });
  return items.filter(visible);
}

type ForkHistoryStore = Pick<
  ProjectionStoreV2Shape,
  "getThreadRecords" | "getForkSourceRunIds" | "getHandoffItems"
>;
type ForkHistorySource = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts">;

/** Visible rows of `source`'s own runs through `throughRun` since its latest `/clear` boundary. */
const readOwnHistoryItems = Effect.fn("orchestrationV2.contextHandoff.readOwnHistoryItems")(
  function* (
    projectionStore: ForkHistoryStore,
    source: ForkHistorySource,
    throughRun: Pick<OrchestrationV2Run, "ordinal">,
    fork: OrchestrationV2AppThread,
  ) {
    const inheritedRunIds = fork.lineage.sideChat
      ? null
      : new Set(yield* projectionStore.getForkSourceRunIds(fork.id));
    const throughRuns = source.runs
      .filter((run) => run.ordinal <= throughRun.ordinal && (inheritedRunIds?.has(run.id) ?? true))
      .map((run) =>
        run.status === "rolled_back" && inheritedRunIds !== null
          ? {
              ...run,
              status: run.startedAt === null ? ("cancelled" as const) : ("completed" as const),
            }
          : run,
      );
    const turnItems = yield* projectionStore.getHandoffItems(source.thread.id, [
      ...throughRuns.map((run) => run.id),
      ...(source.thread.historyOrigin === "v1_import" ? [null] : []),
    ]);
    const bounded = turnItemsSinceContextBoundary({ runs: throughRuns, turnItems });
    return {
      items: visibleConversationItems(
        { runs: throughRuns, attempts: source.attempts },
        bounded.turnItems,
      ),
      cleared: bounded.boundary > 0,
    };
  },
);

/** History `thread` shows from its fork ancestors, oldest first. Side chats inherit no rows. */
export const readInheritedHandoffItems = Effect.fn(
  "orchestrationV2.contextHandoff.readInheritedHandoffItems",
)(function* (projectionStore: ForkHistoryStore, thread: OrchestrationV2AppThread) {
  const segments: Array<ReadonlyArray<OrchestrationV2TurnItem>> = [];
  const seen = new Set([thread.id]);
  let current = thread;
  while (
    current.forkedFrom?.type === "run" &&
    current.lineage.sideChat !== true &&
    !seen.has(current.forkedFrom.threadId)
  ) {
    const { threadId, runId } = current.forkedFrom;
    seen.add(threadId);
    const source = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "attempts"], {
        throughRunId: runId,
        supersededAttemptsOnly: true,
      })
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    const forkRun = source?.runs.find((run) => run.id === runId);
    if (source === null || forkRun === undefined) break;
    const own = yield* readOwnHistoryItems(projectionStore, source, forkRun, current);
    segments.unshift(own.items);
    if (own.cleared) break;
    current = source.thread;
  }
  return segments.flat();
});

/** What a portable fork from `throughRun` of `source` carries: inherited rows, then its own. */
export const readForkHistoryItems = Effect.fn(
  "orchestrationV2.contextHandoff.readForkHistoryItems",
)(function* (
  projectionStore: ForkHistoryStore,
  source: ForkHistorySource,
  throughRun: Pick<OrchestrationV2Run, "ordinal">,
  fork: OrchestrationV2AppThread,
) {
  const own = yield* readOwnHistoryItems(projectionStore, source, throughRun, fork);
  if (own.cleared) return own.items;
  return [...(yield* readInheritedHandoffItems(projectionStore, source.thread)), ...own.items];
});

function summarizeDeltaItem(item: OrchestrationV2TurnItem, itemCharBudget = 1_600): string | null {
  const secondaryBudget = Math.max(800, Math.floor(itemCharBudget * 0.75));
  switch (item.type) {
    case "user_message":
      return `- User: ${formatStructuredDeltaText(item.text, itemCharBudget)}`;
    case "assistant_message":
      return `- Assistant: ${formatStructuredDeltaText(item.text, itemCharBudget)}`;
    case "proposed_plan":
      return `- Proposed plan: ${formatStructuredDeltaText(item.markdown, Math.max(2_000, itemCharBudget))}`;
    case "command_execution": {
      const statusSuffix =
        item.exitCode !== undefined && item.exitCode !== 0
          ? ` (exit ${item.exitCode})`
          : item.outputIndicatesFailure
            ? " (failed)"
            : "";
      return `- Command${statusSuffix}: ${formatStructuredDeltaText(item.input, secondaryBudget)}`;
    }
    case "file_change":
      return `- File change: ${formatStructuredDeltaText(
        item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName,
        secondaryBudget,
      )}`;
    case "error":
      return `- Error (${item.failure.class}): ${formatStructuredDeltaText(item.failure.message, secondaryBudget)}`;
    case "checkpoint":
      return `- Checkpoint: ${item.files.length} files`;
    case "handoff":
      return `- Handoff: ${formatStructuredDeltaText(item.summary ?? item.strategy, secondaryBudget)}`;
    default:
      return null;
  }
}

const FORK_DELTA_SUMMARY_MAX_CHARS = 16_000;

function makeForkDeltaSummary(input: {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const headerLines = [
    "Merge-back context from forked conversation.",
    `Source thread: ${input.sourceThreadId}`,
    `Target thread: ${input.targetThreadId}`,
    `Covered fork runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`,
    "",
    "Fork delta:",
  ];
  const firstUserIndex = input.deltaItems.findIndex((item) => item.type === "user_message");
  const firstUserItem = firstUserIndex >= 0 ? input.deltaItems[firstUserIndex] : undefined;
  const anchorLine =
    firstUserItem?.type === "user_message"
      ? `- Initial fork goal: ${formatStructuredDeltaText(firstUserItem.text, 600)}`
      : null;

  const truncated = "- Earlier items truncated.";
  const kept: Array<string> = [];
  let omitted = false;
  let includedFirstUser = false;
  const anchorReserve = anchorLine !== null ? anchorLine.length + 1 : 0;
  let remaining =
    FORK_DELTA_SUMMARY_MAX_CHARS - [...headerLines, truncated].join("\n").length - anchorReserve;
  const itemCharBudget = computeDynamicItemCharBudget(remaining, input.deltaItems.length);

  for (let index = input.deltaItems.length - 1; index >= 0; index--) {
    const line = summarizeDeltaItem(input.deltaItems[index]!, itemCharBudget);
    if (line === null) continue;
    if (line.length + 1 > remaining) {
      if (kept.length === 0) {
        const fitted = fitOversizedNewestLine(line, remaining - 1);
        if (fitted !== null) {
          if (index === firstUserIndex) {
            includedFirstUser = true;
          }
          kept.unshift(fitted);
          remaining -= fitted.length + 1;
        }
      }
      omitted = true;
      break;
    }
    if (index === firstUserIndex) {
      includedFirstUser = true;
    }
    kept.unshift(line);
    remaining -= line.length + 1;
  }

  const prefixLines = omitted
    ? [...(!includedFirstUser && anchorLine !== null ? [anchorLine] : []), truncated]
    : [];

  return [
    ...headerLines,
    ...(kept.length === 0 && !omitted
      ? ["- No user-visible delta items."]
      : [...prefixLines, ...kept]),
  ].join("\n");
}

const SIDE_CHAT_CONTEXT_MAX_CHARS = 16_000;

/** Oldest first; raw parent items are summarized only until the context cap is reached. */
export function makeSideChatContext(input: {
  readonly parentThreadId: ThreadId;
  readonly digest: ReadonlyArray<string | OrchestrationV2TurnItem>;
}): string {
  const framing =
    "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
  const header = "Main thread activity since this side chat's starting point:";
  const truncated = "- Earlier items truncated.";
  const footer = `Use che_thread_read on thread ${input.parentThreadId} to see the main thread's live state.`;
  const kept: Array<string> = [];
  let omitted = false;
  // The cap covers the whole block, so the fixed lines are reserved before any digest line.
  let remaining =
    SIDE_CHAT_CONTEXT_MAX_CHARS - [framing, "", header, truncated, "", footer].join("\n").length;
  const itemCharBudget = computeDynamicItemCharBudget(remaining, input.digest.length);

  for (let index = input.digest.length - 1; index >= 0; index--) {
    const item = input.digest[index]!;
    const line = typeof item === "string" ? item : summarizeDeltaItem(item, itemCharBudget);
    if (line === null) continue;
    if (line.length + 1 > remaining) {
      if (kept.length === 0) {
        const fitted = fitOversizedNewestLine(line, remaining - 1);
        if (fitted !== null) {
          kept.unshift(fitted);
          remaining -= fitted.length + 1;
        }
      }
      omitted = true;
      break;
    }
    kept.unshift(line);
    remaining -= line.length + 1;
  }
  return [
    framing,
    ...(kept.length === 0 && !omitted
      ? []
      : ["", header, ...(omitted ? [truncated] : []), ...kept]),
    "",
    footer,
  ].join("\n");
}

/** Side chat context is prepended to the provider prompt, never replayed as budgeted history. */
export const isSideChatContextHandoff = (handoff: OrchestrationV2ContextHandoff): boolean =>
  handoff.strategy === "manual_context" && handoff.transferId != null;

function makeLegacyImportSummary(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const sections = items.flatMap((item) => {
    switch (item.type) {
      case "user_message":
        return [{ label: "User", body: item.text }];
      case "assistant_message":
        return [{ label: "Assistant", body: item.text }];
      default:
        return [];
    }
  });
  const header =
    "Imported conversation history from before this thread ran here. Use it as context; do not repeat it unless the user asks.";
  const maxChars = 32_000;
  const selected: Array<string> = [];
  let remaining = maxChars - header.length - 2;
  for (const section of sections.toReversed()) {
    if (remaining <= 0) break;
    const fullSection = `${section.label}:\n${section.body}`;
    if (fullSection.length <= remaining) {
      selected.unshift(fullSection);
      remaining -= fullSection.length + 2;
      continue;
    }

    const prefix = `${section.label}:\n... `;
    const bodyBudget = remaining - prefix.length;
    if (bodyBudget <= 0) break;

    const initialStart = section.body.length - bodyBudget;
    let bodyStart = Math.max(0, initialStart);
    if (
      bodyStart > 0 &&
      !/\s/.test(section.body[bodyStart - 1] ?? "") &&
      !/\s/.test(section.body[bodyStart] ?? "")
    ) {
      const nextWhitespace = section.body.slice(bodyStart).search(/\s/);
      if (nextWhitespace !== -1) {
        bodyStart += nextWhitespace;
      }
    }
    const codeUnitAtStart = section.body.charCodeAt(bodyStart);
    const codeUnitBeforeStart = section.body.charCodeAt(bodyStart - 1);
    if (
      codeUnitAtStart >= 0xdc00 &&
      codeUnitAtStart <= 0xdfff &&
      codeUnitBeforeStart >= 0xd800 &&
      codeUnitBeforeStart <= 0xdbff
    ) {
      bodyStart += 1;
    }
    const bodySuffix = section.body.slice(bodyStart).trimStart();
    if (bodySuffix.length > 0) selected.unshift(`${prefix}${bodySuffix}`);
    break;
  }
  return [header, ...selected].join("\n\n");
}

// History drops attachments. Classify a bare command while we can still tell it from a prompt with files.
function handoffMessage(item: OrchestrationV2TurnItem) {
  const message = historicalMessage(limitCommandOutput(item));
  if (message === null || item.type !== "user_message" || !isCompactionCommandMessage(message)) {
    return message;
  }
  return item.attachments.length === 0
    ? { ...message, kind: "compaction", compactionCommand: true }
    : { ...message, compactionCommand: false };
}

const makeContextHandoffService = Effect.fn("orchestrationV2.ContextHandoffService.layer")(
  function* () {
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const historyBudget = handoffByteCap(
      yield* handoffTokenCapConfig.pipe(Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP)),
    );

    const prepareLegacyImport = Effect.fn("orchestrationV2.contextHandoff.prepareLegacyImport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly targetRunId: RunId;
        readonly toProviderThreadId: ProviderThreadId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: ProviderInstanceId.make("legacy"),
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: [],
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({ ...input, coveredRunOrdinals: { from: 1, to: 1 } });
        const selected = selectHistory({
          messages: input.items.flatMap((item) => {
            const message = handoffMessage(item);
            return message === null ? [] : [message];
          }),
          coverage,
          budget: historyBudget,
        });
        return {
          id: handoffId,
          transferId: null,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeLegacyImportSummary(input.items),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareForkDelta = Effect.fn("orchestrationV2.contextHandoff.prepareForkDelta")(
      function* (input: {
        readonly sourceThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
        readonly targetRunId: RunId;
        readonly transferId: OrchestrationV2ContextHandoff["transferId"];
        readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
        readonly toProviderThreadId: ProviderThreadId;
        readonly fromProviderInstanceId: ProviderInstanceId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
        readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.targetThreadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.targetThreadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({
          threadId: input.sourceThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          items: input.deltaItems,
        });
        const selected = selectHistory({
          messages: input.deltaItems.flatMap((item) => {
            const message = handoffMessage(item);
            return message === null ? [] : [message];
          }),
          coverage,
          budget: historyBudget,
        });
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.targetThreadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: "fork_delta_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeForkDeltaSummary(input),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareProviderHandoff = Effect.fn(
      "orchestrationV2.contextHandoff.prepareProviderHandoff",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly sourceThreadId?: ThreadId;
      readonly targetRunId: RunId;
      readonly transferId: OrchestrationV2ContextHandoff["transferId"];
      readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly toProviderThreadId: ProviderThreadId;
      readonly fromProviderInstanceId: ProviderInstanceId;
      readonly toProviderInstanceId: ProviderInstanceId;
      readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
      readonly strategy: Extract<
        OrchestrationV2ContextHandoff["strategy"],
        "delta_since_target_last_seen" | "full_thread_summary"
      >;
      readonly items: ReadonlyArray<ProviderSwitchHistoryItem>;
      readonly createdAt: DateTime.Utc;
    }) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      const runStatuses = new Map(input.runs?.map((run) => [run.id, run.status]));
      const coverage = handoffCoverage({
        ...input,
        threadId: input.sourceThreadId ?? input.threadId,
      });
      const selected = selectHistory({
        messages: input.items.flatMap((item) => {
          if ("skipped" in item) return [];
          const message = handoffMessage(item);
          return message === null
            ? []
            : [
                {
                  ...message,
                  ...(item.runId === null ? {} : { runStatus: runStatuses.get(item.runId) }),
                },
              ];
        }),
        coverage,
        budget: historyBudget,
      });
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: input.strategy,
        status: "ready",
        summaryMessageId: null,
        summaryText: renderHistory(selected.messages, selected.context),
        history: {
          messages: selected.messages,
          coverage,
          omittedItems: selected.omittedItems,
          omittedItemIds: selected.omittedItemIds,
        },
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareSideChatContext = Effect.fn(
      "orchestrationV2.contextHandoff.prepareSideChatContext",
    )(function* (input: Parameters<ContextHandoffServiceV2Shape["prepareSideChatContext"]>[0]) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: [],
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText: makeSideChatContext({
          parentThreadId: input.parentThreadId,
          digest: input.parentItems,
        }),
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    return ContextHandoffServiceV2.of({
      prepareLegacyImport,
      prepareForkDelta,
      prepareProviderHandoff,
      prepareSideChatContext,
    });
  },
);

export const layer: Layer.Layer<ContextHandoffServiceV2, never, IdAllocator.IdAllocatorV2> =
  Layer.effect(ContextHandoffServiceV2, makeContextHandoffService());
