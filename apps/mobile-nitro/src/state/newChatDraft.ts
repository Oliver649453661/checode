import { EnvironmentId, ProjectId, ThreadId } from "@cheche/contracts";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";

/** New-thread review drafts need their original id and checkout to reopen after relaunch. */
export const NewChatDraft = Schema.Struct({
  threadId: ThreadId,
  environmentId: Schema.NullOr(EnvironmentId),
  projectId: Schema.NullOr(ProjectId),
  /** Null follows the project's default. */
  workspaceMode: Schema.NullOr(Schema.Literals(["local", "worktree"])),
  /** A new worktree's base branch. Null takes the checkout's current branch. */
  baseBranch: Schema.NullOr(Schema.String),
  startFromOrigin: Schema.NullOr(Schema.Boolean),
  repositories: Schema.NullOr(Schema.Array(Schema.String)),
  pullRequestReference: Schema.optional(Schema.String),
});
export type NewChatDraft = typeof NewChatDraft.Type;

export const newChatDraftAtom = Atom.make<NewChatDraft | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:new-chat-draft"),
);
