import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Partial indexes for effect outbox claims/pruning, aged compaction lookup,
 * pending merge-back lineage checks, and project-scoped active thread pages.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_pending_type_idx
    ON orchestration_v2_effect_outbox (effect_type, available_at, created_at, effect_id)
    WHERE status = 'pending'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_effect_outbox_settled_completed_idx
    ON orchestration_v2_effect_outbox (completed_at)
    WHERE status IN ('succeeded', 'cancelled')
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_turn_items_compaction_idx
    ON orchestration_v2_projection_turn_items (thread_id, provider_thread_id, ordinal)
    WHERE type = 'compaction' AND status = 'completed'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_context_transfers_pending_merge_idx
    ON orchestration_v2_projection_context_transfers (target_thread_id, source_thread_id)
    WHERE type = 'merge_back' AND status = 'pending'
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_project_active_shell_idx
    ON orchestration_v2_projection_threads (project_id, updated_at DESC, thread_id)
    WHERE deleted_at IS NULL
      AND archived_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END IS NOT 1
  `;
});
