import { expect, it } from "@effect/vitest";
import { ForkTerminalError, RunId, ThreadId } from "@cheche/contracts";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import createReceipts from "../persistence/Migrations/123_TerminalForks.ts";
import { makeTerminalForkReceipts } from "./TerminalForkReceipt.ts";

it.effect(
  "keeps an independent copy across launch failure and rejects another account or the original ID",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY)`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('source')`;
      yield* createReceipts;
      const receipts = makeTerminalForkReceipts(sql);
      const source = {
        threadId: ThreadId.make("source"),
        runId: RunId.make("boundary"),
        original: "00000000-0000-4000-8000-000000000001",
        instanceId: "codex",
        binding: "account-one",
        cwd: "/work",
      };
      let calls = 0;
      const nativeId = "00000000-0000-4000-8000-000000000002";
      const fork = () =>
        Effect.sync(() => {
          calls++;
          return {
            nativeId,
            release: Effect.fail(new ForkTerminalError({ detail: "lost after fork" })),
          };
        });
      expect((yield* Effect.result(receipts.acquire(source, fork)))._tag).toBe("Failure");
      expect((yield* receipts.acquire(source, fork)).nativeId).toBe(nativeId);
      expect(calls).toBe(1);
      expect(
        (yield* Effect.result(receipts.acquire({ ...source, binding: "account-two" }, fork)))._tag,
      ).toBe("Failure");
      const invalid = { ...source, runId: RunId.make("different-boundary") };
      expect(
        (yield* Effect.result(
          receipts.acquire(invalid, () => Effect.succeed({ nativeId: source.original })),
        ))._tag,
      ).toBe("Failure");
      expect((yield* Effect.result(receipts.acquire(invalid, fork)))._tag).toBe("Failure");
      expect(calls).toBe(1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
