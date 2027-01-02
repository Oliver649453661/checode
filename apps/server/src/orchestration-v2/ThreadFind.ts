import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2ProjectedTurnItem,
  OrchestrationV2SearchThreadInput,
  type OrchestrationV2SearchThreadResult,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import { claudeResumeCompactionAge } from "@cheche/shared/claudeCompaction";
import { composerContextProviderTextForDisplay } from "@cheche/shared/composerContextReferences";
import { countThreadSearchOccurrences } from "@cheche/shared/threadSearch";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@cheche/shared/toolOutput";
import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as MutableHashMap from "effect/MutableHashMap";
import * as Option from "effect/Option";
import * as RcRef from "effect/RcRef";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import { JAVASCRIPT_TRIM_WHITESPACE } from "./deferredCommandMessage.ts";
import {
  ProjectionStoreReadError,
  ProjectionStoreThreadNotFoundError,
  type ProjectionStoreV2Error,
} from "./ProjectionStore.ts";

// Match the option labels and context references that the answered card displays.
function answerText(value: unknown, question?: OrchestrationV2UserInputQuestion): string {
  if (typeof value === "string") {
    const option = question?.options.find((candidate) => candidate.value === value);
    return option?.label ?? composerContextProviderTextForDisplay(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => answerText(entry, question))
      .filter(Boolean)
      .join(", ");
  }
  return value && typeof value === "object" && "answers" in value
    ? answerText(value.answers, question)
    : "";
}

interface FindRow {
  readonly position: number;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
  readonly sourceThreadId: ThreadId;
  readonly sourceItemId: TurnItemId;
}
interface FindPayload extends FindRow {
  readonly payload: string;
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly type: OrchestrationV2TurnItem["type"];
  readonly emptyText: boolean;
}
interface FindDocument extends FindRow {
  readonly entryId: string;
  readonly runId: OrchestrationV2TurnItem["runId"];
  readonly count: number;
}
interface ScanDocument extends Omit<FindDocument, "count"> {
  /** Unlikely messages keep their source until a later query needs the rendered segments. */
  readonly content: readonly string[] | TextKey;
  readonly sourceLength: number;
}
type CompletedScans = Map<
  string,
  {
    sequence: number;
    itemCount: number;
    documents: readonly FindDocument[];
  }
>;
// Segments may retain slices of their source text, so the budget includes both.
interface RenderedSnapshot {
  current:
    | {
        key: string;
        sequence: number;
        itemCount: number;
        documents: readonly ScanDocument[];
      }
    | undefined;
}
class TextKey extends Data.Class<{
  text: string;
  role: "user" | "assistant" | "plan";
  streaming: boolean;
  hasContext: boolean;
  cwd: string | undefined;
  skills: NonNullable<OrchestrationV2SearchThreadInput["skills"]>;
  theme: OrchestrationV2SearchThreadInput["theme"];
}> {}

function textKey(
  item: OrchestrationV2TurnItem,
  cwd: string | undefined,
  skills: TextKey["skills"],
  theme: TextKey["theme"],
) {
  return new TextKey({
    text:
      item.type === "proposed_plan"
        ? item.markdown
        : item.type === "user_message" || item.type === "assistant_message"
          ? item.text
          : "",
    role:
      item.type === "proposed_plan" ? "plan" : item.type === "user_message" ? "user" : "assistant",
    streaming: item.type === "assistant_message" && item.streaming,
    hasContext: item.type === "user_message" && item.context !== undefined,
    cwd,
    skills,
    theme,
  });
}

type ThreadFindTextModule = typeof import("@cheche/shared/threadFindText");

// The Markdown pipeline is a large import graph that most boots never search.
const loadThreadFindText = Effect.promise(() => import("@cheche/shared/threadFindText"));

function parseText(threadFindText: ThreadFindTextModule, key: TextKey): readonly string[] {
  return key.role === "plan"
    ? threadFindText.searchablePlanSegments(key.text, key.cwd, key.theme)
    : (threadFindText.searchableMessageSegments(
        {
          role: key.role,
          text: key.text,
          streaming: key.streaming,
          context: key.hasContext ? { version: 1, records: [] } : undefined,
        },
        key.cwd,
        key.skills,
        key.theme,
      ) ?? []);
}

function documentFor(row: OrchestrationV2ProjectedTurnItem, count: number): FindDocument {
  return {
    position: row.position,
    visibility: row.visibility,
    sourceThreadId: row.sourceThreadId,
    sourceItemId: row.sourceItemId,
    entryId:
      row.item.type === "user_message" || row.item.type === "assistant_message"
        ? row.item.messageId
        : row.item.id,
    runId: row.item.runId,
    count,
  };
}

const LARGE_TEXT_CAPACITY = 32;
const LARGE_TEXT_THRESHOLD = 32_768;
const RENDERED_SCAN_BATCH_LENGTH = 65_536;

function countSegments(segments: readonly string[], query: string) {
  return segments.reduce((sum, text) => sum + countThreadSearchOccurrences(text, query), 0);
}

function selectMatch(
  documents: readonly FindDocument[],
  input: Pick<OrchestrationV2SearchThreadInput, "index" | "start" | "offset">,
) {
  const totalMatches = documents.reduce((sum, doc) => sum + doc.count, 0);
  let requestedIndex = input.index ?? 0;
  if (input.index === undefined && input.start) {
    const startIndex = documents.findIndex((doc) => doc.entryId === input.start?.entryId);
    if (startIndex >= 0) {
      requestedIndex =
        documents.slice(0, startIndex).reduce((sum, doc) => sum + doc.count, 0) +
        Math.min(input.start.occurrence, documents[startIndex]!.count);
      if (requestedIndex >= totalMatches) requestedIndex = 0;
    }
  }
  const activeIndex =
    input.index === undefined && totalMatches > 0
      ? (((requestedIndex + (input.offset ?? 0)) % totalMatches) + totalMatches) % totalMatches
      : Math.min(requestedIndex, Math.max(0, totalMatches - 1));
  let occurrence = activeIndex;
  for (const document of documents) {
    if (occurrence < document.count) return { totalMatches, activeIndex, document, occurrence };
    occurrence -= document.count;
  }
  return { totalMatches, activeIndex, document: null, occurrence: 0 };
}

function resultForSelection(
  selected: ReturnType<typeof selectMatch>,
  documents: readonly FindDocument[],
  snapshotSequence: number,
): OrchestrationV2SearchThreadResult {
  let startIndex = 0;
  const entries = documents.flatMap(({ entryId, runId, count }) => {
    const entry = { entryId, runId, count, startIndex };
    startIndex += count;
    return count > 0 ? [entry] : [];
  });
  const selectedEntry = entries.findIndex((entry) => entry.entryId === selected.document?.entryId);
  const navigation =
    entries.length <= 17
      ? entries
      : Array.from(
          { length: 17 },
          (_, i) => entries[(selectedEntry + i - 8 + entries.length) % entries.length]!,
        );
  return {
    snapshotSequence,
    totalMatches: selected.totalMatches,
    activeIndex: selected.activeIndex,
    navigation,
    match:
      selected.document === null
        ? null
        : {
            entryId: selected.document.entryId,
            runId: selected.document.runId,
            occurrence: selected.occurrence,
          },
  };
}

export const makeThreadFind = Effect.fn("makeThreadFind")(function* (
  readIndex: (threadId: ThreadId) => Effect.Effect<
    readonly (Omit<FindRow, "position"> & {
      readonly item: Pick<OrchestrationV2TurnItem, "type" | "runId">;
    })[],
    ProjectionStoreV2Error
  >,
) {
  const sql = yield* SqlClient.SqlClient;
  const encodeCacheKey = Schema.encodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        threadId: ThreadId,
        cwd: Schema.optional(Schema.String),
        query: Schema.optional(Schema.String),
        skills: OrchestrationV2SearchThreadInput.fields.skills,
        theme: OrchestrationV2SearchThreadInput.fields.theme,
      }),
    ),
  );
  const encodeSources = Schema.encodeEffect(
    Schema.fromJsonString(Schema.Array(Schema.Struct({ threadId: ThreadId, id: TurnItemId }))),
  );
  const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(OrchestrationV2TurnItemJson));
  const isSnapshotError = Schema.is(
    Schema.Union([ProjectionStoreReadError, ProjectionStoreThreadNotFoundError]),
  );
  const load = Effect.fn("ThreadFind.load")(function* (
    threadId: ThreadId,
    rows: readonly FindRow[],
  ) {
    if (rows.length === 0) return [];
    const sources = yield* encodeSources(
      rows.map((row) => ({ threadId: row.sourceThreadId, id: row.sourceItemId })),
    ).pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));
    const payloads = yield* sql<{
      thread_id: string;
      turn_item_id: string;
      payload_json: string;
      entry_id: string;
      run_id: OrchestrationV2TurnItem["runId"];
      item_type: OrchestrationV2TurnItem["type"];
      empty_text: number | null;
    }>`
      SELECT item.thread_id, item.turn_item_id, item.payload_json,
        COALESCE(json_extract(item.payload_json, '$.messageId'), item.turn_item_id) AS entry_id,
        json_extract(item.payload_json, '$.runId') AS run_id,
        json_extract(item.payload_json, '$.type') AS item_type,
        trim(json_extract(item.payload_json, '$.text'), ${JAVASCRIPT_TRIM_WHITESPACE}) = '' AS empty_text
      FROM orchestration_v2_projection_turn_items AS item
      JOIN json_each(${sources}) AS wanted
        ON item.thread_id = json_extract(wanted.value, '$.threadId')
          AND item.turn_item_id = json_extract(wanted.value, '$.id')
    `.pipe(Effect.mapError((cause) => new ProjectionStoreReadError({ threadId, cause })));
    const byThread = new Map<string, Map<string, (typeof payloads)[number]>>();
    for (const row of payloads) {
      let items = byThread.get(row.thread_id);
      if (!items) byThread.set(row.thread_id, (items = new Map()));
      items.set(row.turn_item_id, row);
    }
    return yield* Effect.forEach(rows, (row) => {
      const payload = byThread.get(row.sourceThreadId)?.get(row.sourceItemId);
      return payload === undefined
        ? Effect.fail(new ProjectionStoreReadError({ threadId }))
        : Effect.succeed({
            ...row,
            payload: payload.payload_json,
            entryId: payload.entry_id,
            runId: payload.run_id,
            type: payload.item_type,
            emptyText: payload.empty_text === 1,
          });
    });
  });
  const parse = (key: TextKey) =>
    loadThreadFindText.pipe(
      Effect.map((threadFindText) => parseText(threadFindText, key)),
      Effect.tap(() => Effect.yieldNow),
    );
  const makeTextCache = (capacity: number) => Cache.make({ capacity, lookup: parse });
  // Text keys are message content, so entries never go stale. Cache TTL only expires on access
  // and would keep the last searched threads forever. Each search borrows this for its whole
  // stream, and all of it is dropped once Find is idle.
  const findCaches = yield* RcRef.make({
    acquire: Effect.all({
      // Scans visit every message; a cache smaller than the thread churns without hits.
      text: makeTextCache(8192),
      // Bounded separately because each entry can hold a large body; typing reuses the parse.
      largeText: makeTextCache(LARGE_TEXT_CAPACITY),
      scans: Effect.sync((): CompletedScans => new Map()),
      rendered: Effect.sync((): RenderedSnapshot => ({ current: undefined })),
    }),
    idleTimeToLive: "1 minute",
  });
  const snapshot = Effect.fn("ThreadFind.snapshot")(
    function* (
      input: OrchestrationV2SearchThreadInput,
      scans: CompletedScans,
      renderedSnapshot: RenderedSnapshot,
    ) {
      const { threadId, theme } = input;
      // The newest event and retained item total of the thread and its fork sources identify the
      // snapshot, so step retention prunes invalidate cached hits without a new event sequence.
      const active = yield* sql<{ cwd: string | null; sequence: number; item_count: number }>`
      WITH RECURSIVE source_threads(thread_id) AS (
        SELECT ${threadId}
        UNION
        SELECT CASE WHEN json_valid(source.payload_json)
          THEN json_extract(source.payload_json, '$.forkedFrom.threadId') END
        FROM orchestration_v2_projection_threads source
        JOIN source_threads s ON s.thread_id = source.thread_id
        WHERE (CASE WHEN json_valid(source.payload_json)
          THEN json_extract(source.payload_json, '$.forkedFrom.type') END) = 'run'
      )
      SELECT COALESCE(json_extract(t.payload_json, '$.worktreePath'), p.workspace_root) AS cwd, (
        SELECT COALESCE(MAX(sequence), 0) FROM orchestration_events
        -- The planner otherwise walks every V2 event backwards from the newest,
        -- which takes seconds for a thread that has been idle a long time.
        INDEXED BY idx_orchestration_events_agent_stream_sequence
        WHERE application_event_version = 2 AND aggregate_kind = 'thread'
          AND stream_id IN (SELECT thread_id FROM source_threads)
      ) AS sequence,
      COALESCE((
        SELECT SUM(item_count) FROM orchestration_v2_projection_thread_item_counts
        WHERE thread_id IN (SELECT thread_id FROM source_threads)
      ), 0) AS item_count
      FROM orchestration_v2_projection_threads t JOIN projection_projects p ON p.project_id = t.project_id
      WHERE t.thread_id = ${threadId} AND t.deleted_at IS NULL AND p.deleted_at IS NULL
    `;
      if (!active[0]) return yield* new ProjectionStoreThreadNotFoundError({ threadId });
      const { sequence, item_count: itemCount } = active[0];
      const cwd = active[0].cwd ?? undefined;
      const cacheKey = yield* encodeCacheKey({
        threadId,
        cwd,
        query: input.query,
        skills: input.skills ?? [],
        ...(theme === undefined ? {} : { theme }),
      });
      const cached = scans.get(cacheKey);
      if (cached?.sequence === sequence && cached.itemCount === itemCount) {
        const selected = selectMatch(cached.documents, input);
        scans.delete(cacheKey);
        scans.set(cacheKey, cached);
        return { result: resultForSelection(selected, cached.documents, cached.sequence) };
      }
      const documentKey = yield* encodeCacheKey({
        threadId,
        cwd,
        skills: input.skills ?? [],
        ...(theme === undefined ? {} : { theme }),
      });
      const rendered = renderedSnapshot.current;
      if (
        rendered?.key === documentKey &&
        rendered.sequence === sequence &&
        rendered.itemCount === itemCount
      )
        return { rendered: rendered.documents, cwd, sequence, itemCount, cacheKey, documentKey };
      const index = yield* readIndex(threadId);
      const candidates = index
        .map((row, position) => ({ ...row, position }))
        .filter((row) =>
          ["user_message", "assistant_message", "proposed_plan", "user_input_request"].includes(
            row.item.type,
          ),
        );
      const loadAll = Effect.fnUntraced(function* (rows: readonly FindRow[]) {
        const loaded: FindPayload[] = [];
        for (let start = 0; start < rows.length; start += 128) {
          loaded.push(...(yield* load(threadId, rows.slice(start, start + 128))));
        }
        return loaded;
      });
      const payloads = yield* loadAll(candidates);
      // Only runs with an empty reply can hide its fallback, so other tool payloads stay unread.
      const emptyReplyRunIds = new Set(
        payloads.flatMap((row) =>
          row.type === "assistant_message" && row.emptyText && row.runId !== null
            ? [row.runId]
            : [],
        ),
      );
      const toolPayloads = yield* loadAll(
        index
          .map((row, position) => ({ ...row, position }))
          .filter(
            (row) =>
              row.item.type === "dynamic_tool" &&
              row.item.runId !== null &&
              emptyReplyRunIds.has(row.item.runId),
          ),
      );
      const compactedRunIds = new Set(
        index.flatMap((row) =>
          row.item.type === "compaction" && row.item.runId !== null ? [row.item.runId] : [],
        ),
      );
      return {
        payloads,
        toolPayloads,
        compactedRunIds,
        cwd,
        sequence,
        itemCount,
        cacheKey,
        documentKey,
      };
    },
    (effect) => sql.withTransaction(effect).pipe(NodeSqliteClient.readOnly),
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isSnapshotError(cause)
            ? cause
            : new ProjectionStoreReadError({ threadId: input.threadId, cause }),
        ),
      ),
  );
  const searchThreadStream = (input: OrchestrationV2SearchThreadInput) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const { scans, rendered: renderedSnapshot, ...textCache } = yield* RcRef.get(findCaches);
        // Release SQLite before decoding and parsing. Both frames describe one snapshot.
        const data = yield* snapshot(input, scans, renderedSnapshot);
        if (data.result) return Stream.succeed(data.result);
        const { cwd, sequence, itemCount, cacheKey, documentKey } = data;
        const payloads = data.payloads ?? [];
        const toolPayloads = data.toolPayloads ?? [];
        const decode = (row: FindPayload) =>
          decodeItem(row.payload).pipe(
            Effect.map((item) => ({ ...row, item })),
            Effect.mapError(
              (cause) => new ProjectionStoreReadError({ threadId: input.threadId, cause }),
            ),
          );
        // An answered question card shows its questions and answers, including an answer sent
        // during the same run, which must not match again as its own message.
        const foldedAnswerRunIds = new Map<string, OrchestrationV2TurnItem["runId"]>();
        const answeredCards = new Map<number, ScanDocument>();
        for (const payload of payloads) {
          if (payload.type !== "user_input_request") continue;
          const decoded = yield* decode(payload);
          const { item } = decoded;
          if (item.type !== "user_input_request" || !item.questionAnswer) continue;
          foldedAnswerRunIds.set(`async-answer:${item.questionAnswer.requestId}`, item.runId);
          // The timeline replaces an answered Claude resume prompt with its run's compaction.
          if (
            item.runId !== null &&
            data.compactedRunIds?.has(item.runId) &&
            claudeResumeCompactionAge(item.questionAnswer) !== null
          )
            continue;
          const answer = item.questionAnswer;
          const ids = new Set([
            ...Object.keys(answer.questionTextById ?? {}),
            ...Object.keys(answer.answers),
            ...Object.keys(answer.attachmentsByQuestionId),
          ]);
          const segments = [...ids].flatMap((id) => {
            const question = item.questions.find((candidate) => candidate.id === id);
            return [
              answer.questionTextById?.[id] || question?.question,
              answerText(answer.answers[id], question),
            ].filter((text): text is string => Boolean(text));
          });
          answeredCards.set(payload.position, {
            ...documentFor(decoded, 0),
            content: segments,
            sourceLength: segments.reduce((sum, text) => sum + text.length, 0),
          });
        }
        // The timeline hides an empty reply's fallback when its run shows an HTML render or MCP app.
        const embeddedResultRunIds = new Set<OrchestrationV2TurnItem["runId"]>();
        for (const payload of toolPayloads) {
          const { item } = yield* decode(payload);
          if (
            item.type === "dynamic_tool" &&
            ((item.status === "completed" && htmlRenderFromToolItem(item)) ||
              mcpAppFromToolItem(item))
          )
            embeddedResultRunIds.add(item.runId);
        }
        const rows =
          data.rendered ??
          payloads.filter(
            (row) =>
              (row.type !== "user_input_request" || answeredCards.has(row.position)) &&
              !(row.type === "user_message" && foldedAnswerRunIds.get(row.entryId) === row.runId),
          );
        const documents = new Map<number, FindDocument & ScanDocument>();
        // Large bodies this scan resolved; the first LARGE_TEXT_CAPACITY stay in the LRU so
        // additional large messages do not evict earlier ones and cause thrashing on every keystroke.
        const largeSeen = MutableHashMap.empty<TextKey, readonly string[]>();
        const largeSegments = Effect.fnUntraced(function* (key: TextKey) {
          const seen = MutableHashMap.get(largeSeen, key);
          if (Option.isSome(seen)) return seen.value;
          const held = yield* Cache.getOption(textCache.largeText, key);
          const segments = Option.isSome(held)
            ? held.value
            : MutableHashMap.size(largeSeen) >= LARGE_TEXT_CAPACITY
              ? yield* parse(key)
              : yield* Cache.get(textCache.largeText, key);
          MutableHashMap.set(largeSeen, key, segments);
          return segments;
        });
        let selectSource: ReturnType<ThreadFindTextModule["threadFindSourceSelector"]> | undefined;
        let scannedLength = 0;
        const count = Effect.fnUntraced(function* (row: FindPayload | ScanDocument) {
          const cached = documents.get(row.position);
          if (cached) return cached;
          let source: ScanDocument;
          if ("content" in row) {
            source = row;
          } else if (row.type === "user_input_request") {
            source = answeredCards.get(row.position)!;
          } else {
            const decoded = yield* decode(row);
            const key = textKey(decoded.item, cwd, input.skills ?? [], input.theme);
            const hidden =
              decoded.item.type === "assistant_message" &&
              row.emptyText &&
              embeddedResultRunIds.has(decoded.item.runId);
            source = {
              ...documentFor(decoded, 0),
              content: hidden ? [] : key,
              sourceLength: key.text.length,
            };
          }
          const { content } = source;
          let segments: readonly string[] = [];
          if (content instanceof TextKey) {
            selectSource ??= (yield* loadThreadFindText).threadFindSourceSelector(
              input.query,
              cwd,
              content.skills.length > 0,
            );
            const text =
              content.role === "plan"
                ? content.text
                : selectSource(
                    content.text,
                    content.role === "assistant" && content.text.length <= LARGE_TEXT_THRESHOLD,
                  );
            if (text !== undefined) {
              const key = text === content.text ? content : new TextKey({ ...content, text });
              segments =
                text.length <= LARGE_TEXT_THRESHOLD
                  ? yield* Cache.get(textCache.text, key)
                  : yield* largeSegments(key);
              // A section answers this query only. Keep the original source for later words.
              if (key === content) source = { ...source, content: segments };
            }
          } else {
            segments = content;
          }
          const document = {
            ...source,
            count: countSegments(segments, input.query),
          };
          documents.set(row.position, document);
          // Cache misses yield in parse. Bound scans of both tiny and large skipped rows.
          scannedLength += document.sourceLength;
          if (scannedLength >= RENDERED_SCAN_BATCH_LENGTH || documents.size % 128 === 0) {
            scannedLength = 0;
            yield* Effect.yieldNow;
          }
          return document;
        });
        const finish = Effect.gen(function* () {
          for (const row of rows) yield* count(row);
          const ordered = rows.map((row) => documents.get(row.position)!);
          renderedSnapshot.current =
            ordered.length <= 8192 &&
            ordered.reduce(
              (size, doc) =>
                size +
                doc.sourceLength +
                (doc.content instanceof TextKey
                  ? 0
                  : doc.content.reduce((sum, text) => sum + text.length, 0)),
              0,
            ) <= 2_097_152
              ? { key: documentKey, sequence, itemCount, documents: ordered }
              : undefined;
          scans.delete(cacheKey);
          scans.set(cacheKey, {
            sequence,
            itemCount,
            documents: ordered.map(
              ({ content: _content, sourceLength: _sourceLength, ...document }) => document,
            ),
          });
          if (scans.size > 8) {
            const oldest = scans.keys().next().value;
            if (oldest !== undefined) scans.delete(oldest);
          }
          return resultForSelection(selectMatch(ordered, input), ordered, sequence);
        });
        if (input.index !== undefined || (input.offset ?? 0) !== 0)
          return Stream.fromEffect(finish);
        const anchor = Math.max(
          0,
          rows.findIndex((row) => row.entryId === input.start?.entryId),
        );
        for (let step = 0; step <= rows.length; step++) {
          const index = (anchor + step) % rows.length;
          const row = rows[index];
          if (!row) break;
          const document = yield* count(row);
          const occurrence =
            step === 0 && row.entryId === input.start?.entryId
              ? Math.min(input.start.occurrence, document.count)
              : 0;
          if (occurrence >= document.count) continue;
          const first: OrchestrationV2SearchThreadResult = {
            complete: false,
            snapshotSequence: sequence,
            totalMatches: 1,
            activeIndex: 0,
            match: { entryId: document.entryId, runId: document.runId, occurrence },
          };
          return Stream.concat(Stream.succeed(first), Stream.fromEffect(finish));
        }
        return Stream.fromEffect(finish);
      }),
    );
  return {
    searchThreadStream,
    searchThread: (input: OrchestrationV2SearchThreadInput) =>
      searchThreadStream(input).pipe(
        Stream.runCollect,
        Effect.map((results) => results[results.length - 1]!),
      ),
  };
});
