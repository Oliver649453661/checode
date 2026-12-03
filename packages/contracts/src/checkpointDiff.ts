import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import * as Struct from "effect/Struct";
import { PullRequestChangeBreakdown } from "./pullRequest.ts";

import {
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";

/** Ends a checkpoint diff the server cut off at its output size limit. */
export const CHECKPOINT_DIFF_TRUNCATED_MARKER = "\n\n[truncated]";

export const TurnCountRange = Schema.Struct({
  fromTurnCount: NonNegativeInt,
  toTurnCount: NonNegativeInt,
}).check(
  Schema.makeFilter(
    (input) =>
      input.fromTurnCount <= input.toTurnCount ||
      new SchemaIssue.InvalidValue({
        message: "fromTurnCount must be less than or equal to toTurnCount",
      }),
    { identifier: "OrchestrationTurnDiffRange" },
  ),
);

/** One tracked repository's patch in a thread that reaches several. */
export const ThreadTurnRepositoryDiff = Schema.Struct({
  name: TrimmedNonEmptyString,
  /** The project's tracked path; matches the checkpoint scope's `repositoryPath`. */
  repositoryPath: TrimmedNonEmptyString,
  /** The repository folder from the thread's cwd, `/`-separated; may start with `../`. */
  relativePath: Schema.String,
  /** Paths are relative to the repository, as Git prints them. */
  diff: Schema.String,
});
export type ThreadTurnRepositoryDiff = typeof ThreadTurnRepositoryDiff.Type;

export const ThreadTurnDiff = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    /** The thread folder's own patch; empty when that folder is not a Git repository. */
    diff: Schema.String,
    /** Tracked repositories that changed in the range. Absent when the thread has none. */
    repositories: Schema.optionalKey(Schema.Array(ThreadTurnRepositoryDiff)),
  }),
  { unsafePreserveChecks: true },
);

export const OrchestrationGetTurnDiffInput = TurnCountRange.mapFields(
  Struct.assign({
    threadId: ThreadId,
    ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
  }),
  { unsafePreserveChecks: true },
);
export type OrchestrationGetTurnDiffInput = typeof OrchestrationGetTurnDiffInput.Type;

export const OrchestrationGetTurnDiffResult = ThreadTurnDiff;
export type OrchestrationGetTurnDiffResult = typeof OrchestrationGetTurnDiffResult.Type;

export const OrchestrationGetFullThreadDiffInput = Schema.Struct({
  threadId: ThreadId,
  toTurnCount: NonNegativeInt,
  ignoreWhitespace: Schema.optionalKey(Schema.Boolean),
});
export type OrchestrationGetFullThreadDiffInput = typeof OrchestrationGetFullThreadDiffInput.Type;

export const OrchestrationGetFullThreadDiffResult = ThreadTurnDiff;
export type OrchestrationGetFullThreadDiffResult = typeof OrchestrationGetFullThreadDiffResult.Type;

/** A recorded file edit, or the checkpoint that covers its turn and path. */
export const ThreadChangeEntry = Schema.Struct({
  path: Schema.NonEmptyString,
  runId: RunId,
  turn: PositiveInt,
  additions: Schema.NullOr(NonNegativeInt),
  deletions: Schema.NullOr(NonNegativeInt),
  source: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("tool"), itemId: TurnItemId, revision: Schema.String }),
    Schema.Struct({ kind: Schema.Literal("checkpoint"), filePath: Schema.NonEmptyString }),
  ]),
});
export type ThreadChangeEntry = typeof ThreadChangeEntry.Type;

export const OrchestrationGetThreadChangesInput = Schema.Struct({
  threadId: ThreadId,
  /** Omit for totals alone. A detail page contains at most 100 entries, newest turns first. */
  offset: Schema.optionalKey(NonNegativeInt),
});
export type OrchestrationGetThreadChangesInput = typeof OrchestrationGetThreadChangesInput.Type;
export const OrchestrationGetThreadChangesResult = Schema.Struct({
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  fileCount: NonNegativeInt,
  entryCount: NonNegativeInt,
  breakdown: PullRequestChangeBreakdown,
  incomplete: Schema.Boolean,
  entries: Schema.Array(ThreadChangeEntry),
});
export type OrchestrationGetThreadChangesResult = typeof OrchestrationGetThreadChangesResult.Type;

export class OrchestrationGetTurnDiffError extends Schema.TaggedError<OrchestrationGetTurnDiffError>()(
  "OrchestrationGetTurnDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class OrchestrationGetFullThreadDiffError extends Schema.TaggedError<OrchestrationGetFullThreadDiffError>()(
  "OrchestrationGetFullThreadDiffError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
