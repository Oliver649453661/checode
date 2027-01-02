import { OrchestrationV2TurnItemJson, ThreadId, TurnItemId } from "@cheche/contracts";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION } from "./ProjectionStore.ts";
import { DEFERRED_WORK_ITEM_TYPES, STEP_NODE_ITEM_TYPES } from "./threadHistoryPaging.ts";
import { expireToolItemOutput } from "./toolItemStorage.ts";
import type { TurnItemPositionStoreV2Shape } from "./TurnItemPositionStore.ts";

// A subagent's answer is stored in its parent, so its own steps age out first.
const SUBAGENT_IDLE_DAYS = 2;
const THREAD_IDLE_DAYS = 30;
// Agents still look up output from just before a compaction for some hours after it.
const COMPACTED_OUTPUT_DAYS = 2;

const THREAD_PAGE_SIZE = 500;
// Bounds how long one statement holds the writer; see PURGE_BATCH_SIZE in ProjectionMaintenance.
const STEP_BATCH_SIZE = 50;
const NODE_PAGE_SIZE = 200;
// Each of these rows can hold megabytes, and a page is parsed in one go.
const OUTPUT_PAGE_SIZE = 10;
// Smaller rows save less than the write costs.
const MIN_EXPIRED_ITEM_BYTES = 4 * 1024;

const decodeItem = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2TurnItemJson));
const encodeItem = Schema.encodeSync(Schema.fromJsonString(OrchestrationV2TurnItemJson));

const EXPIRED_OUTPUT_PREFIX = "expired-output:";

/** Names the row that holds the newest compaction whose earlier output is already gone. */
const expiredOutputMark = (threadId: string, providerThreadId: string | null = null) =>
  `${EXPIRED_OUTPUT_PREFIX}${threadId}:${providerThreadId ?? ""}`;

/** Matches all legacy and per-provider compaction watermarks belonging to `threadId`. */
export const expiredOutputMarkMatch = (sql: SqlClient.SqlClient, threadId: string) => sql`(
  projection_name = ${`${EXPIRED_OUTPUT_PREFIX}${threadId}`}
  OR (
    projection_name >= ${`${EXPIRED_OUTPUT_PREFIX}${threadId}:`}
    AND projection_name < ${`${EXPIRED_OUTPUT_PREFIX}${threadId};`}
  )
)`;

/** CTE of threads whose history a live run fork, or a fork of it, still shows, or a pending merge-back reads. */
export const shownThreads = (sql: SqlClient.SqlClient) => sql`shown(thread_id) AS (
    SELECT CASE WHEN json_valid(payload_json)
      THEN json_extract(payload_json, '$.forkedFrom.threadId') END
    FROM orchestration_v2_projection_threads
    WHERE deleted_at IS NULL
      AND (CASE WHEN json_valid(payload_json)
        THEN json_extract(payload_json, '$.forkedFrom.type') END) = 'run'
    UNION
    SELECT transfer.source_thread_id
    FROM orchestration_v2_projection_context_transfers AS transfer
    JOIN orchestration_v2_projection_threads AS target
      ON target.thread_id = transfer.target_thread_id
    WHERE transfer.type = 'merge_back' AND transfer.status = 'pending'
      AND target.deleted_at IS NULL
    UNION
    SELECT CASE WHEN json_valid(fork.payload_json)
      THEN CASE WHEN json_extract(fork.payload_json, '$.forkedFrom.type') = 'run'
        THEN json_extract(fork.payload_json, '$.forkedFrom.threadId') END
      -- A damaged fork row no longer names its source, but the transfer that made the fork does.
      ELSE (
        SELECT transfer.source_thread_id
        FROM orchestration_v2_projection_context_transfers AS transfer
        WHERE transfer.type = 'fork' AND transfer.target_thread_id = fork.thread_id
      ) END
    FROM shown
    JOIN orchestration_v2_projection_threads AS fork ON fork.thread_id = shown.thread_id
  )`;

/**
 * Deletes tool calls, their output and reasoning that nobody reads anymore. Messages, answers,
 * failed steps, checkpoints and anything the timeline shows inline stay.
 */
export const makeStepRetention = (
  sql: SqlClient.SqlClient,
  turnItemPositions?: TurnItemPositionStoreV2Shape,
) => {
  const stepTypes = sql.in(DEFERRED_WORK_ITEM_TYPES);
  // Both rules check this again in their write, since a pass runs for hours beside new forks.
  const protectedThread = sql`(
    -- Restoring files checks a side chat's steps to learn whether it touched them.
    -- A damaged row may be a side chat.
    CASE WHEN json_valid(thread.payload_json)
      THEN json_extract(thread.payload_json, '$.lineage.sideChat') IS 1 ELSE 1 END
    OR thread.thread_id IN (
      WITH RECURSIVE ${shownThreads(sql)}
      SELECT thread_id FROM shown WHERE thread_id IS NOT NULL
    )
  )`;
  // A provider's own subagent works in turns without a run.
  const working = sql`(
    EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs AS run
      WHERE run.thread_id = thread.thread_id
        AND run.status IN ('preparing', 'queued', 'starting', 'running', 'waiting')
    )
    OR EXISTS (
      SELECT 1 FROM orchestration_v2_projection_nodes AS root
        INDEXED BY orchestration_v2_projection_nodes_live_idx
      WHERE root.thread_id = thread.thread_id AND root.kind = 'root_turn' AND root.run_id IS NULL
        AND root.status IN ('pending', 'starting', 'running', 'waiting')
    )
  )`;

  // Deleting a thread frees the recording that a preview_recording_stop result names.
  const unread = sql`status IN ('completed', 'interrupted', 'cancelled')
    AND inline_work_output = 0
    AND NOT (type = 'dynamic_tool'
      AND CASE WHEN json_valid(payload_json)
        THEN COALESCE(json_extract(payload_json, '$.toolName'), '') LIKE '%preview_recording_stop'
        ELSE 1 END)`;

  const unreferencedNode = sql`
    NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_nodes AS child
      WHERE child.parent_node_id = node.node_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_subagents AS subagent
      WHERE subagent.parent_node_id = node.node_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_provider_threads AS provider_thread
      WHERE provider_thread.owner_node_id = node.node_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runtime_requests AS request
      WHERE request.node_id = node.node_id
    )`;

  const deleteIdleSteps = Effect.fnUntraced(function* (
    now: DateTime.Utc,
    betweenPages: Effect.Effect<void>,
  ) {
    const idleSince = (days: number) => DateTime.formatIso(DateTime.subtract(now, { days }));
    let deleted = 0;
    for (let cursor = 0; ;) {
      const threads = yield* sql<{
        readonly row_id: number;
        readonly thread_id: string;
        readonly updated_at: string;
        readonly idle: number;
      }>`
        SELECT thread.rowid AS row_id, thread.thread_id, thread.updated_at,
          thread.deleted_at IS NULL
            AND thread.updated_at <= CASE
              WHEN (CASE WHEN json_valid(thread.payload_json)
                  THEN json_extract(thread.payload_json, '$.lineage.relationshipToParent') END) = 'subagent'
                OR (CASE WHEN json_valid(thread.payload_json)
                  THEN json_type(thread.payload_json, '$.delegatedFrom') END) = 'object'
              THEN ${idleSince(SUBAGENT_IDLE_DAYS)} ELSE ${idleSince(THREAD_IDLE_DAYS)}
            END
            AND NOT ${protectedThread} AND NOT ${working}
            -- Most idle threads were emptied by an earlier pass; do not open a write for them.
            AND EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items
                INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
              WHERE thread_id = thread.thread_id AND type IN ${stepTypes} AND ${unread}
            ) AS idle
        FROM orchestration_v2_projection_threads AS thread
        WHERE thread.rowid > ${cursor}
        ORDER BY thread.rowid LIMIT ${THREAD_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly);
      yield* betweenPages;
      for (const thread of threads) {
        if (thread.idle !== 1) continue;
        for (;;) {
          // Keep invalidation attached to commit so turning deleteOldToolCalls off cannot leave stale cache entries.
          const removedIds = yield* Effect.uninterruptibleMask((restore) =>
            restore(
              sql.withTransaction(
                Effect.gen(function* () {
                  const rows = yield* sql<{ readonly id: string; readonly node_id: string | null }>`
                    DELETE FROM orchestration_v2_projection_turn_items
                    WHERE rowid IN (
                      SELECT rowid FROM orchestration_v2_projection_turn_items
                        INDEXED BY orchestration_v2_projection_turn_items_thread_type_idx
                      WHERE thread_id = ${thread.thread_id} AND type IN ${stepTypes} AND ${unread}
                      LIMIT ${STEP_BATCH_SIZE}
                    )
                      -- The thread may have woken or been forked since it was read.
                      AND EXISTS (
                        SELECT 1 FROM orchestration_v2_projection_threads AS thread
                        WHERE thread.thread_id = ${thread.thread_id}
                          AND thread.updated_at = ${thread.updated_at}
                          AND NOT ${protectedThread} AND NOT ${working}
                      )
                    RETURNING turn_item_id AS id, node_id
                  `;
                  if (rows.length === 0) return [] as ReadonlyArray<TurnItemId>;
                  const itemIds = rows.map((row) => TurnItemId.make(row.id));
                  const nodeIds = rows.flatMap((row) => row.node_id ?? []);
                  yield* sql`
                    DELETE FROM orchestration_v2_turn_item_positions
                    WHERE thread_id = ${thread.thread_id}
                      AND turn_item_id IN ${sql.in(itemIds)}
                  `;
                  if (nodeIds.length > 0) {
                    yield* sql`
                      DELETE FROM orchestration_v2_projection_nodes AS node
                      WHERE node.node_id IN ${sql.in(nodeIds)}
                        AND node.kind IN ('tool_call', 'reasoning')
                        AND NOT EXISTS (
                          SELECT 1 FROM orchestration_v2_projection_turn_items AS item
                            INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
                          WHERE item.node_id = node.node_id
                        )
                        AND ${unreferencedNode}
                    `;
                  }
                  return itemIds;
                }),
              ),
            ).pipe(
              Effect.tap((ids) =>
                ids.length > 0
                  ? (turnItemPositions?.invalidateItems?.(ThreadId.make(thread.thread_id), ids) ??
                    Effect.void)
                  : Effect.void,
              ),
            ),
          );
          deleted += removedIds.length;
          yield* Effect.yieldNow;
          yield* betweenPages;
          if (removedIds.length < STEP_BATCH_SIZE) break;
        }
      }
      const last = threads.at(-1);
      if (last === undefined || threads.length < THREAD_PAGE_SIZE) return deleted;
      cursor = last.row_id;
    }
  });

  const expireCompactedOutput = Effect.fnUntraced(function* (
    now: DateTime.Utc,
    betweenPages: Effect.Effect<void>,
  ) {
    const cutoff = DateTime.formatIso(DateTime.subtract(now, { days: COMPACTED_OUTPUT_DAYS }));
    const oldCompaction = sql`
      compaction.type = 'compaction' AND compaction.status = 'completed'
      AND compaction.updated_at <= ${cutoff}
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs AS run
        WHERE run.run_id = compaction.run_id AND run.status = 'rolled_back'
      )`;
    // A scheduled task or another provider compacts only its own conversation.
    const compactedPast = sql`EXISTS (
      SELECT 1 FROM orchestration_v2_projection_turn_items AS compaction
        INDEXED BY orchestration_v2_projection_turn_items_compaction_idx
      WHERE compaction.thread_id = item.thread_id AND ${oldCompaction}
        AND compaction.provider_thread_id IS item.provider_thread_id
        AND compaction.ordinal > item.ordinal
        -- A command can start before a compaction and print its result after it.
        AND compaction.updated_at >= item.updated_at
    )`;
    // Track compaction watermarks per (thread_id, provider_thread_id) so one provider
    // compacting never advances past another provider's uncompacted tool outputs.
    const candidates = yield* sql<{
      readonly thread_id: string;
      readonly provider_thread_id: string | null;
      readonly after: number;
      readonly before: number;
    }>`
      SELECT * FROM (
        SELECT
          thread.thread_id,
          compaction.provider_thread_id,
          COALESCE((
            SELECT last_sequence FROM orchestration_v2_projection_metadata
            WHERE projection_name = ${EXPIRED_OUTPUT_PREFIX} || thread.thread_id || ':' || COALESCE(compaction.provider_thread_id, '')
          ), -1) AS after,
          MAX(compaction.ordinal) AS before
        FROM orchestration_v2_projection_threads AS thread
        JOIN orchestration_v2_projection_turn_items AS compaction
          INDEXED BY orchestration_v2_projection_turn_items_compaction_idx
          ON compaction.thread_id = thread.thread_id AND ${oldCompaction}
        WHERE thread.deleted_at IS NULL AND NOT ${protectedThread}
        GROUP BY thread.thread_id, compaction.provider_thread_id
      ) WHERE before > after
    `.pipe(NodeSqliteClient.readOnly);
    let expired = 0;
    for (const {
      thread_id: threadId,
      provider_thread_id: providerThreadId,
      after,
      before,
    } of candidates) {
      yield* betweenPages;
      // Hold the watermark before any late-finishing item whose output updated after the compaction,
      // so the next aged compaction still revisits and expires it.
      const [deferredRow] = yield* sql<{ readonly first_deferred: number | null }>`
        SELECT MIN(item.ordinal) AS first_deferred
        FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
        WHERE item.thread_id = ${threadId}
          AND item.ordinal > ${after}
          AND item.ordinal < ${before}
          AND item.provider_thread_id IS ${providerThreadId}
          AND item.inline_work_output >= 0
          AND item.type IN ('command_execution', 'dynamic_tool')
          AND octet_length(item.payload_json) > ${MIN_EXPIRED_ITEM_BYTES}
          AND ${unread}
          AND NOT ${compactedPast}
      `.pipe(NodeSqliteClient.readOnly);
      const maxMark =
        deferredRow?.first_deferred == null
          ? before
          : Math.min(before, deferredRow.first_deferred - 1);
      const mark = (ordinal: number) => sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (
          ${expiredOutputMark(threadId, providerThreadId)}, ${ORCHESTRATION_V2_PROJECTION_SCHEMA_VERSION},
          ${ordinal}, ${DateTime.formatIso(now)}
        )
        ON CONFLICT (projection_name) DO UPDATE SET
          last_sequence = excluded.last_sequence, updated_at = excluded.updated_at
      `;
      let savedMark = after;
      for (let cursor = after; ;) {
        const rows = yield* sql<{
          readonly row_id: number;
          readonly ordinal: number;
          readonly payload_json: string;
        }>`
          SELECT rowid AS row_id, ordinal, payload_json
          FROM orchestration_v2_projection_turn_items AS item
            INDEXED BY orchestration_v2_projection_turn_items_window_ordinal_idx
          WHERE thread_id = ${threadId} AND ordinal > ${cursor} AND ordinal < ${before}
            AND provider_thread_id IS ${providerThreadId}
            AND inline_work_output >= 0
            AND type IN ('command_execution', 'dynamic_tool')
            AND octet_length(payload_json) > ${MIN_EXPIRED_ITEM_BYTES} AND ${unread}
            AND ${compactedPast}
          ORDER BY ordinal LIMIT ${OUTPUT_PAGE_SIZE}
        `.pipe(NodeSqliteClient.readOnly);
        const updates = rows.flatMap((row) => {
          const item = decodeItem(row.payload_json);
          if (item._tag === "None") return [];
          if (item.value.type !== "command_execution" && item.value.type !== "dynamic_tool")
            return [];
          const payload = encodeItem(expireToolItemOutput(item.value));
          if (payload === row.payload_json) return [];
          return [
            sql`
            UPDATE orchestration_v2_projection_turn_items AS item SET payload_json = ${payload}
            WHERE item.rowid = ${row.row_id} AND item.thread_id = ${threadId}
              AND item.payload_json = ${row.payload_json} AND ${compactedPast}
            RETURNING 1
          `,
          ];
        });
        const done = rows.length < OUTPUT_PAGE_SIZE;
        cursor = rows.at(-1)?.ordinal ?? cursor;
        const nextMark = Math.min(done ? before : cursor, maxMark);
        const shouldMark = nextMark > savedMark;
        // Check protectedThread once per page transaction instead of once per updated row.
        const pageExpired =
          updates.length === 0 && !shouldMark
            ? 0
            : yield* sql.withTransaction(
                Effect.gen(function* () {
                  const unprotected = yield* sql`
                    SELECT 1 FROM orchestration_v2_projection_threads AS thread
                    WHERE thread.thread_id = ${threadId} AND thread.deleted_at IS NULL
                      AND NOT ${protectedThread}
                    LIMIT 1
                  `;
                  if (unprotected.length === 0) return -1;
                  const statements = shouldMark ? [...updates, mark(nextMark)] : updates;
                  const results = yield* sql.batch(statements);
                  let updatedCount = 0;
                  for (let index = 0; index < updates.length; index++) {
                    updatedCount += results[index]?.length ?? 0;
                  }
                  return updatedCount;
                }),
              );
        if (pageExpired < 0) break;
        if (shouldMark) savedMark = nextMark;
        expired += pageExpired;
        yield* Effect.yieldNow;
        yield* betweenPages;
        if (done) break;
      }
    }
    return expired;
  });

  // withStepNodes rebuilds a run's step under its last attempt. Wait for the run to finish
  // because a steer can still start another attempt.
  const deleteStepNodes = Effect.fnUntraced(function* (betweenPages: Effect.Effect<void>) {
    const rebuilt = sql`
      node.kind IN ('tool_call', 'assistant_message', 'reasoning')
      AND node.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
      AND (node.run_id IS NULL OR node.parent_node_id IS node.root_node_id)
      AND node.runtime_request_id IS NULL
      AND node.checkpoint_scope_id IS NULL
      AND json_valid(node.payload_json)
      AND COALESCE(json_extract(node.payload_json, '$.countsForRun'), 0) = 0
      AND json_extract(node.payload_json, '$.runtimeRequestId') IS NULL
      AND json_extract(node.payload_json, '$.checkpointScopeId') IS NULL
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_turn_items AS item
          INDEXED BY orchestration_v2_projection_turn_items_node_ordinal_idx
        WHERE item.node_id = node.node_id AND item.run_id IS node.run_id
          AND item.status = node.status
          AND item.type IN ${sql.in(STEP_NODE_ITEM_TYPES)}
      )
      AND ${unreferencedNode}
      AND (node.run_id IS NULL OR (
        EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs AS run
          WHERE run.run_id = node.run_id
            AND run.status IN ('completed', 'interrupted', 'failed', 'cancelled', 'rolled_back')
        )
        AND node.root_node_id = (
          SELECT root_node_id FROM orchestration_v2_projection_run_attempts AS attempt
          WHERE attempt.run_id = node.run_id
          ORDER BY attempt.attempt_ordinal DESC LIMIT 1
        )
      ))`;
    let deleted = 0;
    for (let cursor = Number.MAX_SAFE_INTEGER; ;) {
      const nodes = yield* sql<{
        readonly row_id: number;
        readonly node_id: string;
        readonly rebuilt: number;
      }>`
        SELECT node.rowid AS row_id, node.node_id, ${rebuilt} AS rebuilt
        FROM orchestration_v2_projection_nodes AS node
        WHERE node.rowid < ${cursor}
        ORDER BY node.rowid DESC LIMIT ${NODE_PAGE_SIZE}
      `.pipe(NodeSqliteClient.readOnly);
      const nodeIds = nodes.filter((node) => node.rebuilt === 1).map((node) => node.node_id);
      yield* Effect.yieldNow;
      if (nodeIds.length > 0) {
        // Other writes ran since the read, and a new node can hold a deleted one's rowid.
        const rows = yield* sql`
          DELETE FROM orchestration_v2_projection_nodes AS node
          WHERE node.node_id IN ${sql.in(nodeIds)} AND ${rebuilt}
          RETURNING 1
        `;
        deleted += rows.length;
        yield* Effect.yieldNow;
      }
      yield* betweenPages;
      const last = nodes.at(-1);
      if (last === undefined || nodes.length < NODE_PAGE_SIZE) return deleted;
      cursor = last.row_id;
    }
  });

  return { deleteIdleSteps, expireCompactedOutput, deleteStepNodes };
};
