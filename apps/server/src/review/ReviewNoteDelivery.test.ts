import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  ComposerContextId,
  ProjectId,
  ThreadId,
  type ReviewCommentContextRecord,
} from "@cheche/contracts";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Digest from "effect/crypto/Digest";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import createNotes from "../persistence/Migrations/122_ReviewNotes.ts";
import { makeReviewNoteDelivery } from "./ReviewNoteDelivery.ts";

it.effect("delivers the captured versions once and preserves an edit from another client", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE orchestration_v2_projection_threads(thread_id TEXT PRIMARY KEY)`;
    yield* sql`INSERT INTO orchestration_v2_projection_threads VALUES ('source'),('target')`;
    yield* createNotes;
    const source = ThreadId.make("source"),
      target = ThreadId.make("target");
    const project = ProjectId.make("project");
    const sent = new Map<CommandId, string>();
    let targetWorktree = "/repo/feature";
    const api = makeReviewNoteDelivery(
      sql,
      {
        getThreadShell: (id) =>
          Effect.succeed({
            id,
            projectId: project,
            worktreePath: id === target ? targetWorktree : "/repo/feature",
            deletedAt: null,
            archivedAt: null,
          }),
        sendToThread: (input) =>
          Effect.sync(() => {
            sent.set(input.commandId, input.text);
          }),
      },
      yield* Digest.Digest,
    );
    const record = (id: string, text: string): ReviewCommentContextRecord => ({
      version: 1,
      kind: "review-comment",
      contextId: ComposerContextId.make(id),
      label: "file.ts",
      sectionId: "branch",
      sectionTitle: "Branch",
      filePath: "file.ts",
      startIndex: 0,
      endIndex: 0,
      rangeLabel: "L1",
      text,
      diff: "+const x=1",
    });
    const a = record("review-a", "first"),
      b = record("review-b", "second");
    const captured = yield* api.save({
      threadId: source,
      notes: [
        { previous: null, record: a },
        { previous: null, record: b },
      ],
    });
    const edited = yield* api.save({
      threadId: source,
      notes: [{ previous: captured[0]!.revision, record: { ...a, text: "updated on mobile" } }],
    });
    const delivery = { sourceThreadId: source, targetThreadId: target, notes: captured };
    yield* api.deliver(delivery);
    yield* api.deliver(delivery);
    expect([...sent.values()]).toEqual(["file.ts L1\nfirst\n\nfile.ts L1\nsecond"]);
    expect(yield* api.list(source)).toEqual(edited);
    expect(
      (yield* Effect.result(
        api.save({
          threadId: source,
          notes: [{ previous: captured[0]!.revision, record: { ...a, text: "stale" } }],
        }),
      ))._tag,
    ).toBe("Failure");
    targetWorktree = "/repo/other";
    expect((yield* Effect.result(api.deliver({ ...delivery, notes: edited })))._tag).toBe(
      "Failure",
    );
    expect(sent.size).toBe(1);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeCrypto.layer, NodeSqliteClient.layer({ filename: ":memory:" })),
    ),
  ),
);
