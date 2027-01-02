import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Thread reads use idx_orchestration_events_agent_stream_sequence, and pruning uses stream_version.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_stream_sequence`;
  // Lookups always name a command, and streamed provider events have none.
  yield* sql`DROP INDEX IF EXISTS idx_orch_events_command_id`;
  yield* sql`
    CREATE INDEX idx_orch_events_command_id
    ON orchestration_events(command_id)
    WHERE command_id IS NOT NULL
  `;
});
