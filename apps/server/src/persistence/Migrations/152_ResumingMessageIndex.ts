import { IDLE_COMPACTION_TEXT } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Every settlement check reads when a person or an MCP agent last wrote to the thread.
// Keep aligned with latest_resuming_message_at in ProjectionStore.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_resuming_idx
    ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
    WHERE role = 'user'
      AND json_valid(payload_json)
      AND NOT (
        lower(trim(json_extract(payload_json, '$.text'),
          char(9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195,
            8196, 8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279)
        )) = '${IDLE_COMPACTION_TEXT.replaceAll("'", "''")}'
        AND coalesce(json_array_length(payload_json, '$.attachments'), 0) = 0
        AND (
          json_extract(payload_json, '$.idleCompaction') IS NOT NULL
          OR (
            json_extract(payload_json, '$.createdBy') = 'agent'
            AND json_extract(payload_json, '$.creationSource') = 'server'
          )
        )
      )
      AND (
        json_extract(payload_json, '$.createdBy') = 'user'
        OR (
          json_extract(payload_json, '$.createdBy') = 'agent'
          AND json_extract(payload_json, '$.creationSource') = 'mcp'
        )
      )
  `);
});
