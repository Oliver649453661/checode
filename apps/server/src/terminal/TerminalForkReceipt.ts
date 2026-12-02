import { ForkTerminalError, type RunId, type ThreadId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as SqlClient from "effect/sql/SqlClient";

export interface TerminalForkSource {
  threadId: ThreadId;
  runId: RunId;
  original: string;
  instanceId: string;
  binding: string;
  cwd: string;
}
interface StoredFork {
  terminal_id: string;
  native_id: string | null;
  source_native_id: string;
  instance_id: string;
  account_binding: string;
  cwd: string;
}
const fail = (detail: string) => new ForkTerminalError({ detail });

export function makeTerminalForkReceipts(sql: SqlClient.SqlClient) {
  const read = Effect.fn("TerminalForkReceipt.read")(function* (source: TerminalForkSource) {
    const [row] =
      yield* sql<StoredFork>`SELECT terminal_id,native_id,source_native_id,instance_id,account_binding,cwd FROM codex_terminal_forks WHERE thread_id=${source.threadId} AND run_id=${source.runId}`;
    if (
      row &&
      (row.account_binding !== source.binding ||
        row.source_native_id !== source.original ||
        row.cwd !== source.cwd ||
        row.instance_id !== source.instanceId)
    )
      return yield* fail("The account or worktree changed since this terminal copy was created.");
    return row;
  });
  const acquire = Effect.fn("TerminalForkReceipt.acquire")(function* <E, ReleaseError = never>(
    source: TerminalForkSource,
    fork: (
      terminalId: string,
    ) => Effect.Effect<{ nativeId: string; release?: Effect.Effect<void, ReleaseError> }, E>,
  ) {
    const previous = yield* read(source);
    if (previous) {
      if (!previous.native_id)
        return yield* fail(
          "The previous fork has no confirmed result. Check Codex history before creating another copy.",
        );
      return { terminalId: previous.terminal_id, nativeId: previous.native_id };
    }
    const terminalId = "che-codex-fork-" + SecureRandom.uuidV4Unsafe();
    return yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const inserted =
          yield* sql`INSERT INTO codex_terminal_forks(thread_id,run_id,terminal_id,source_native_id,instance_id,account_binding,cwd)
        VALUES(${source.threadId},${source.runId},${terminalId},${source.original},${source.instanceId},${source.binding},${source.cwd})
        ON CONFLICT(thread_id,run_id) DO NOTHING RETURNING terminal_id`;
        if (!inserted.length)
          return yield* fail("A terminal copy is already being prepared. Retry after it finishes.");
        const copy = yield* fork(terminalId);
        if (
          copy.nativeId === source.original ||
          !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(copy.nativeId)
        )
          return yield* fail("Codex did not return an independent session ID.");
        yield* sql`UPDATE codex_terminal_forks SET native_id=${copy.nativeId} WHERE terminal_id=${terminalId}`;
        if (copy.release) yield* copy.release;
        return { terminalId, nativeId: copy.nativeId };
      }),
    );
  });
  return { read, acquire };
}
