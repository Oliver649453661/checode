import * as Schema from "effect/Schema";
import { ProjectId, ThreadId, RunId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

const FANOUT_THREAD_PREFIX = "fanout-";
export const fanoutMemberThreadId = (uuid: string) => ThreadId.make(FANOUT_THREAD_PREFIX + uuid);
export const isFanoutMemberThreadId = (id: ThreadId) => id.startsWith(FANOUT_THREAD_PREFIX);

export const FanoutMember = Schema.Struct({ threadId: ThreadId, selection: ModelSelection });
export const RegisterFanoutGroup = Schema.Struct({
  groupId: TrimmedNonEmptyString,
  projectId: ProjectId,
  baseBranch: TrimmedNonEmptyString,
  members: Schema.Array(FanoutMember).check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});
export type RegisterFanoutGroup = typeof RegisterFanoutGroup.Type;
export const FanoutLaunchFailure = Schema.Struct({
  groupId: TrimmedNonEmptyString,
  threadId: ThreadId,
  detail: Schema.String.check(Schema.isMaxLength(1024)),
});
export const FanoutResultsRequest = Schema.Struct({ threadId: ThreadId });
export const FanoutResults = Schema.Struct({
  baseBranch: Schema.String,
  members: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      available: Schema.Boolean,
      runId: Schema.NullOr(RunId),
      model: Schema.String,
      status: Schema.String,
      pendingSubagents: Schema.Int,
      pendingBackground: Schema.Int,
      needsResponse: Schema.Boolean,
      detail: Schema.NullOr(Schema.String),
      baseCommit: Schema.NullOr(Schema.String),
      repositories: Schema.Array(
        Schema.Struct({ path: Schema.String, commit: Schema.NullOr(Schema.String) }),
      ),
      branch: Schema.NullOr(Schema.String),
      worktree: Schema.NullOr(Schema.String),
      pullRequest: Schema.NullOr(Schema.String),
      changedFiles: Schema.NullOr(Schema.Number),
      verification: Schema.NullOr(
        Schema.Struct({
          command: Schema.String,
          exitCode: Schema.Int,
          itemId: Schema.String,
          revision: Schema.String,
        }),
      ),
    }),
  ),
});
export type FanoutResults = typeof FanoutResults.Type;
export class FanoutError extends Schema.TaggedError<FanoutError>()("FanoutError", {
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}
