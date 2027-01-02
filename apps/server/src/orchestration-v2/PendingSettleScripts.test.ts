import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";

const restart = Effect.service(PendingSettleScripts.PendingSettleScripts).pipe(
  Effect.provide(PendingSettleScripts.layer),
);

describe("PendingSettleScripts", () => {
  it.effect(
    "keeps protecting worktrees when dequeue fails, across restarts, and under out-of-order writes",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const t1 = DateTime.makeUnsafe("2026-01-02T00:00:00.000Z");
        const t2 = DateTime.makeUnsafe("2026-01-03T00:00:00.000Z");
        const queued = ThreadId.make("queued");
        const resettled = ThreadId.make("resettled");
        const initial = yield* restart;
        yield* initial.enqueue(queued, t1);
        yield* initial.enqueue(resettled, t1);
        yield* initial.enqueue(resettled, t2);
        yield* initial.settle(resettled, t1);

        const afterRestart = yield* restart;
        assert.deepEqual(
          afterRestart.unstarted.map((s) => [s.threadId, DateTime.formatIso(s.settledAt)]),
          [
            [queued, DateTime.formatIso(t1)],
            [resettled, DateTime.formatIso(t2)],
          ],
        );
        yield* afterRestart.track(queued)(Effect.void);
        assert.isTrue(afterRestart.has(queued));

        yield* sql`CREATE TRIGGER reject_dequeue BEFORE DELETE ON pending_settle_scripts BEGIN SELECT RAISE(ABORT, 'dequeue failed'); END`;
        yield* afterRestart.settle(queued, t1);
        assert.isTrue(afterRestart.has(queued));
        assert.lengthOf(
          yield* sql`SELECT 1 FROM pending_settle_scripts WHERE thread_id = ${queued}`,
          1,
        );

        yield* sql`DROP TRIGGER reject_dequeue`;
        yield* afterRestart.settle(queued, t1);
        assert.isFalse(afterRestart.has(queued));

        const race = ThreadId.make("race");
        yield* Effect.all([afterRestart.enqueue(race, t2), afterRestart.enqueue(race, t1)], {
          concurrency: "unbounded",
        });
        yield* afterRestart.settle(race, t1);
        assert.isTrue(afterRestart.has(race));
        yield* sql`UPDATE pending_settle_scripts SET settled_at = ${DateTime.formatIso(t1)} WHERE thread_id = ${race}`;
        yield* afterRestart.settle(race, t2);
        assert.isFalse(afterRestart.has(race));
        assert.lengthOf(
          yield* sql`SELECT 1 FROM pending_settle_scripts WHERE thread_id = ${race}`,
          0,
        );
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
});
