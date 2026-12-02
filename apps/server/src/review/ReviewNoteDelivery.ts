import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  CommandId,
  MessageId,
  ReviewDeliveryError,
  ReviewCommentContextRecord,
  OrchestrationMessageContext,
  type SaveReviewNotes,
  type DeliverReviewNotes,
  type SharedReviewNote,
  type ThreadId,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import { sameProjectWorktree } from "@cheche/shared/path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";
import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

const isReviewError = Schema.is(ReviewDeliveryError);
const decodeMessageContext = Schema.decodeEffect(OrchestrationMessageContext);
const error = (detail: string) => new ReviewDeliveryError({ detail });
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(ReviewCommentContextRecord));
const encodeRecord = Schema.encodeSync(Schema.fromJsonString(ReviewCommentContextRecord));
const encodeBatch = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

type ReviewThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "projectId" | "worktreePath" | "archivedAt" | "deletedAt"
>;
interface ReviewThreads {
  getThreadShell(id: ThreadId): Effect.Effect<ReviewThread | null, { readonly _tag: string }>;
  sendToThread(
    input: Parameters<ThreadManagementService["Service"]["sendToThread"]>[0],
  ): Effect.Effect<unknown, { readonly message: string }>;
}
export function makeReviewNoteDelivery(
  sql: SqlClient.SqlClient,
  threads: ReviewThreads,
  digestService: Digest.Digest["Service"],
) {
  const available = Effect.fnUntraced(function* (id: ThreadId) {
    const shell = yield* threads
      .getThreadShell(id)
      .pipe(Effect.mapError(() => error("Could not read the thread.")));
    if (!shell || shell.deletedAt || shell.archivedAt)
      return yield* error("The review thread is unavailable.");
    return shell;
  });
  const list = Effect.fn("ReviewNotes.list")(
    function* (id: ThreadId) {
      yield* available(id);
      const rows = yield* sql<{
        revision: string;
        record_json: string;
      }>`SELECT revision, record_json FROM thread_review_notes WHERE thread_id=${id} AND delivered=0 ORDER BY rowid`;
      return yield* Effect.forEach(rows, (r) =>
        decodeRecord(r.record_json).pipe(
          Effect.map((record) => ({ record, revision: r.revision })),
        ),
      );
    },
    Effect.mapError(() => error("Could not read shared review notes.")),
  );
  const save = Effect.fn("ReviewNotes.save")(
    function* (input: typeof SaveReviewNotes.Type) {
      yield* available(input.threadId);
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const notes: SharedReviewNote[] = [];
          for (const { previous, record } of input.notes) {
            const encoded = encodeRecord(record);
            const [current] = yield* sql<{
              revision: string;
              record_json: string;
            }>`SELECT revision, record_json FROM thread_review_notes WHERE thread_id=${input.threadId} AND context_id=${record.contextId}`;
            if (current && current.record_json === encoded) {
              notes.push({ record, revision: current.revision });
              continue;
            }
            if ((current?.revision ?? null) !== previous)
              return yield* error(
                "This review note changed on another device. Refresh before saving.",
              );
            const revision = SecureRandom.uuidV4Unsafe();
            yield* sql`INSERT INTO thread_review_notes (thread_id,context_id,revision,record_json,delivered) VALUES (${input.threadId},${record.contextId},${revision},${encoded},0)
          ON CONFLICT(thread_id,context_id) DO UPDATE SET revision=excluded.revision,record_json=excluded.record_json,delivered=0`;
            yield* sql`INSERT INTO thread_review_note_versions(thread_id,context_id,revision,record_json) VALUES (${input.threadId},${record.contextId},${revision},${encoded})`;
            notes.push({ record, revision });
          }
          return notes;
        }),
      );
    },
    Effect.mapError((cause) =>
      isReviewError(cause) ? cause : error("Could not save review notes."),
    ),
  );
  const deliver = Effect.fn("ReviewNotes.deliver")(
    function* (input: typeof DeliverReviewNotes.Type) {
      const source = yield* available(input.sourceThreadId);
      const target = yield* available(input.targetThreadId);
      if (!sameProjectWorktree(source, target))
        return yield* error("Choose a thread in the same project and worktree.");
      const notes = [...input.notes].sort((a, b) =>
        a.record.contextId < b.record.contextId
          ? -1
          : a.record.contextId > b.record.contextId
            ? 1
            : 0,
      );
      for (const note of notes) {
        const rows =
          yield* sql`SELECT 1 FROM thread_review_note_versions WHERE thread_id=${source.id}
        AND context_id=${note.record.contextId} AND revision=${note.revision} AND record_json=${encodeRecord(note.record)}`;
        if (!rows.length)
          return yield* error("This review version does not belong to the source thread.");
      }
      const digest = yield* digestService
        .digest(Digest.sha256, new TextEncoder().encode(encodeBatch([source.id, target.id, notes])))
        .pipe(Effect.map(Hex.encode));
      const context = yield* decodeMessageContext({
        version: 1,
        records: notes.map((n) => n.record),
      }).pipe(
        Effect.mapError(() => error("The selected review notes exceed the message context limit.")),
      );
      yield* threads
        .sendToThread({
          projectId: target.projectId,
          threadId: target.id,
          commandId: CommandId.make("review-send-" + digest),
          messageId: MessageId.make("review-" + digest),
          text: notes
            .map(({ record }) => record.filePath + " " + record.rangeLabel + "\n" + record.text)
            .join("\n\n"),
          context,
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.mapError((cause) => error(cause.message)));
      yield* sql.withTransaction(
        Effect.forEach(
          notes,
          (n) =>
            sql`UPDATE thread_review_notes SET delivered=1 WHERE thread_id=${source.id} AND context_id=${n.record.contextId} AND revision=${n.revision} AND record_json=${encodeRecord(n.record)}`,
          { discard: true },
        ),
      );
    },
    Effect.mapError((cause) =>
      isReviewError(cause) ? cause : error("Could not confirm delivery of the review notes."),
    ),
  );
  return { list, save, deliver };
}
