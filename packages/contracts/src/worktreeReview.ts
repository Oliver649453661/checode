import * as Schema from "effect/Schema";
import { ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { COMPOSER_CONTEXT_MAX_RECORDS, ReviewCommentContextRecord } from "./composerContext.ts";

export const SharedReviewNote = Schema.Struct({
  revision: TrimmedNonEmptyString,
  record: ReviewCommentContextRecord,
});
export type SharedReviewNote = typeof SharedReviewNote.Type;
export const ListReviewNotes = Schema.Struct({ threadId: ThreadId });
export const SaveReviewNotes = Schema.Struct({
  threadId: ThreadId,
  notes: Schema.Array(
    Schema.Struct({
      previous: Schema.NullOr(TrimmedNonEmptyString),
      record: ReviewCommentContextRecord,
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(COMPOSER_CONTEXT_MAX_RECORDS)),
});
export const DeliverReviewNotes = Schema.Struct({
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  notes: Schema.Array(SharedReviewNote).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(COMPOSER_CONTEXT_MAX_RECORDS),
  ),
});
export class ReviewDeliveryError extends Schema.TaggedError<ReviewDeliveryError>()(
  "ReviewDeliveryError",
  { detail: Schema.String },
) {
  override get message() {
    return this.detail;
  }
}
