import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Rebuild active shell covering index to include delegatedFrom fields added after migration 098,
  // restoring zero-table-lookup covering scans for listActiveShellIndex and listOlderSettledThreads.
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.sideChat') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.environmentId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.threadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.delegatedFrom.title') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.delegatedFrom') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  `;

  // Index nativeThreadRef.nativeId lookups used inside EventSink write transactions and ACP session ownership checks.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_provider_threads_native_id_idx
    ON orchestration_v2_projection_provider_threads(
      provider_instance_id,
      driver,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END
    )
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.nativeThreadRef.nativeId') END IS NOT NULL
  `;

  // Partial covering index for UsageLimitRecoveryWorker wake-time scans (empty when no threads are armed).
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_limit_recovery_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.resetAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END
    )
    WHERE deleted_at IS NULL
      AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.limitRecovery.autoResume') = 1 ELSE 0 END
  `;

  // Partial index for guest share lookup without scanning every thread payload.
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_threads_guest_share_idx
    ON orchestration_v2_projection_threads(
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END
    )
    WHERE CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.guestShare.id') END IS NOT NULL
  `;

  // Indexes for 15-second workflow mail and signal expiration sweeps.
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_mail_expires_at
    ON workflow_mail (expires_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS workflow_signals_kept_until
    ON workflow_signals (kept_until)
  `;
});
