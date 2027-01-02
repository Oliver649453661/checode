import { OrchestrationV2TurnItem, RunId, ThreadId, TurnItemId } from "@cheche/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

const MAX_CACHE_ENTRIES = 4_096;

function getLru(cache: Map<string, number>, key: string): number | undefined {
  const value = cache.get(key);
  if (value === undefined) return undefined;
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function setLru(cache: Map<string, number>, key: string, value: number): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

export class TurnItemPositionStoreError extends Schema.TaggedError<TurnItemPositionStoreError>()(
  "TurnItemPositionStoreError",
  {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isTurnItemPositionStoreError = Schema.is(TurnItemPositionStoreError);

export interface TurnItemPositionStoreV2Shape {
  readonly allocate: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly runId: RunId | null;
    readonly runOrdinal?: number;
    // `run_start` takes the run's unused first slot, ahead of its items, and appends once it is taken.
    // `newest_run` puts an item with no run after the items of the newest run that left the queue.
    readonly placement?: "append" | "run_start" | "newest_run";
    // Keep an existing position even when it lies outside the run's range.
    readonly keepExisting?: boolean;
    readonly moveToEnd?: boolean;
  }) => Effect.Effect<number, TurnItemPositionStoreError>;
  readonly normalize: (
    item: OrchestrationV2TurnItem,
    runOrdinal?: number,
    moveToEnd?: boolean,
  ) => Effect.Effect<OrchestrationV2TurnItem, TurnItemPositionStoreError>;
  readonly invalidateThread?: (threadId: ThreadId) => Effect.Effect<void>;
  readonly invalidateItems?: (
    threadId: ThreadId,
    turnItemIds: ReadonlyArray<TurnItemId>,
  ) => Effect.Effect<void>;
  readonly invalidateAll?: () => Effect.Effect<void>;
}

export class TurnItemPositionStoreV2 extends Context.Service<
  TurnItemPositionStoreV2,
  TurnItemPositionStoreV2Shape
>()("che/orchestration-v2/TurnItemPositionStore/TurnItemPositionStoreV2") {}

export const layer: Layer.Layer<TurnItemPositionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  TurnItemPositionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positionCache = new Map<string, number>();
    const runOrdinalCache = new Map<string, number>();
    let cacheGeneration = 0;

    // Defer shared LRU writes until commit inside open transactions so rolled-back rows are never cached.
    const cachePosition = (
      inTransaction: boolean,
      generation: number,
      key: string,
      ordinal: number,
    ) =>
      inTransaction
        ? sql.afterCommit(
            Effect.sync(() => {
              if (cacheGeneration === generation) setLru(positionCache, key, ordinal);
            }),
          )
        : Effect.sync(() => {
            if (cacheGeneration === generation) setLru(positionCache, key, ordinal);
          });

    const cacheRunOrdinal = (
      inTransaction: boolean,
      generation: number,
      key: string,
      ordinal: number,
    ) =>
      inTransaction
        ? sql.afterCommit(
            Effect.sync(() => {
              if (cacheGeneration === generation) setLru(runOrdinalCache, key, ordinal);
            }),
          )
        : Effect.sync(() => {
            if (cacheGeneration === generation) setLru(runOrdinalCache, key, ordinal);
          });

    const invalidateThread = (threadId: ThreadId) =>
      Effect.sync(() => {
        cacheGeneration += 1;
        const prefix = `${threadId}\0`;
        for (const key of positionCache.keys()) {
          if (key.startsWith(prefix)) positionCache.delete(key);
        }
        for (const key of runOrdinalCache.keys()) {
          if (key.startsWith(prefix)) runOrdinalCache.delete(key);
        }
      });

    const invalidateItems = (threadId: ThreadId, turnItemIds: ReadonlyArray<TurnItemId>) =>
      Effect.sync(() => {
        cacheGeneration += 1;
        for (const turnItemId of turnItemIds) {
          positionCache.delete(`${threadId}\0${turnItemId}`);
        }
      });

    const invalidateAll = () =>
      Effect.sync(() => {
        cacheGeneration += 1;
        positionCache.clear();
        runOrdinalCache.clear();
      });

    const allocate: TurnItemPositionStoreV2Shape["allocate"] =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* ({
          threadId,
          turnItemId,
          runId,
          runOrdinal: suppliedRunOrdinal,
          placement = "append",
          keepExisting = false,
          moveToEnd = false,
        }) {
          const inTransaction = Option.isSome(yield* Effect.serviceOption(sql.transactionService));
          const generation = cacheGeneration;
          const positionKey = `${threadId}\0${turnItemId}`;
          let current = getLru(positionCache, positionKey);
          const fromPositionCache = current !== undefined;
          if (current === undefined) {
            const existing = yield* sql<{ readonly ordinal: number }>`
              SELECT ordinal
              FROM orchestration_v2_turn_item_positions
              WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}
              LIMIT 1
            `;
            current = existing[0]?.ordinal;
            if (current !== undefined) {
              yield* cachePosition(inTransaction, generation, positionKey, current);
            }
          }

          if (
            current !== undefined &&
            !moveToEnd &&
            (keepExisting || (runId === null && suppliedRunOrdinal === undefined))
          ) {
            return current;
          }

          let runOrdinal: number | null;
          if (suppliedRunOrdinal !== undefined) {
            runOrdinal = suppliedRunOrdinal;
          } else if (placement === "newest_run") {
            const runRows = yield* sql<{ readonly ordinal: number | null }>`
              SELECT MAX(ordinal) AS ordinal
              FROM orchestration_v2_projection_runs
              WHERE thread_id = ${threadId} AND status <> 'queued'
            `;
            runOrdinal = runRows[0]?.ordinal ?? null;
          } else if (runId === null) {
            runOrdinal = null;
          } else {
            const runKey = `${threadId}\0${runId}`;
            const cachedRunOrdinal = getLru(runOrdinalCache, runKey);
            if (cachedRunOrdinal !== undefined) {
              runOrdinal = cachedRunOrdinal;
            } else {
              const runRows = yield* sql<{ readonly ordinal: number }>`
                SELECT ordinal
                FROM orchestration_v2_projection_runs
                WHERE thread_id = ${threadId} AND run_id = ${runId}
                LIMIT 1
              `;
              const fetched = runRows[0]?.ordinal;
              if (fetched !== undefined) {
                yield* cacheRunOrdinal(inTransaction, generation, runKey, fetched);
                runOrdinal = fetched;
              } else {
                runOrdinal = null;
              }
            }
          }

          const lowerBound = runOrdinal === null ? 0 : runOrdinal * 1_000_000;
          const upperBound = runOrdinal === null ? 999_999 : lowerBound + 999_999;

          if (
            current !== undefined &&
            !moveToEnd &&
            (runOrdinal === null || (current >= lowerBound && current <= upperBound))
          ) {
            return current;
          }

          const nextPosition =
            placement === "run_start"
              ? sql`CASE WHEN COALESCE(MIN(ordinal), ${upperBound}) > ${lowerBound} THEN ${lowerBound} ELSE MAX(ordinal) + 1 END`
              : sql`COALESCE(MAX(ordinal), ${lowerBound}) + 1`;

          let ordinal: number | undefined;
          if (current !== undefined) {
            // Evict before moving inside a transaction so concurrent callers cannot see a stale position.
            if (inTransaction) positionCache.delete(positionKey);
            // A steer that missed its turn starts the next run; it moves into that run's range.
            const updated = yield* sql<{ readonly ordinal: number }>`
              UPDATE orchestration_v2_turn_item_positions
              SET ordinal = (
                SELECT CASE
                  WHEN MAX(ordinal) = ${current} THEN ${current}
                  ELSE ${nextPosition}
                END
                FROM orchestration_v2_turn_item_positions
                WHERE thread_id = ${threadId}
                  AND ordinal >= ${lowerBound}
                  AND ordinal <= ${upperBound}
              )
              WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}
              RETURNING ordinal
            `;
            ordinal = updated[0]?.ordinal;
            if (ordinal === undefined && fromPositionCache) {
              positionCache.delete(positionKey);
              current = undefined;
            }
          }
          if (current === undefined) {
            const inserted = yield* sql<{ readonly ordinal: number }>`
              INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
              SELECT
                ${threadId},
                ${turnItemId},
                ${nextPosition}
              FROM orchestration_v2_turn_item_positions
              WHERE thread_id = ${threadId}
                AND ordinal >= ${lowerBound}
                AND ordinal <= ${upperBound}
              ON CONFLICT(thread_id, turn_item_id) DO NOTHING
              RETURNING ordinal
            `;
            ordinal = inserted[0]?.ordinal;
            if (ordinal === undefined) {
              const rows = yield* sql<{ readonly ordinal: number }>`
                SELECT ordinal
                FROM orchestration_v2_turn_item_positions
                WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}
                LIMIT 1
              `;
              ordinal = rows[0]?.ordinal;
            }
          }
          if (ordinal === undefined) {
            return yield* new TurnItemPositionStoreError({
              threadId,
              turnItemId,
              cause: "Position allocation returned no row.",
            });
          }
          yield* cachePosition(inTransaction, generation, positionKey, ordinal);
          return ordinal;
        },
        (effect, { threadId, turnItemId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isTurnItemPositionStoreError(cause)
                ? cause
                : new TurnItemPositionStoreError({ threadId, turnItemId, cause }),
            ),
          ),
      );

    return TurnItemPositionStoreV2.of({
      allocate,
      // Per-event normalization shares the enclosing orchestration span.
      normalize: Effect.fnUntraced(function* (item, runOrdinal, moveToEnd = false) {
        return yield* allocate({
          threadId: item.threadId,
          turnItemId: item.id,
          runId: item.runId,
          // Queued steers keep their submission order until their run starts (see Orchestrator).
          keepExisting: item.status === "pending",
          moveToEnd,
          ...(runOrdinal === undefined ? {} : { runOrdinal }),
          // A request that belongs to no run, its reply, and a failed delivery of that reply are
          // news. Clients would take a position ahead of the first run for history they have not
          // loaded, and drop it.
          ...(item.runId === null &&
          item.nodeId !== null &&
          (item.type === "approval_request" ||
            item.type === "user_input_request" ||
            item.type === "user_message" ||
            item.type === "error")
            ? { placement: "newest_run" as const }
            : {}),
        }).pipe(Effect.map((ordinal) => (item.ordinal === ordinal ? item : { ...item, ordinal })));
      }),
      invalidateThread,
      invalidateItems,
      invalidateAll,
    });
  }),
);
