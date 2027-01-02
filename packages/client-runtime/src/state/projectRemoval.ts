import { isListedThreadLineage } from "@cheche/contracts";

import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { mFallback, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

export function planProjectRemoval<
  Thread extends Pick<EnvironmentThreadShell, "environmentId" | "projectId" | "lineage">,
>(
  options: {
    readonly members: ReadonlyArray<
      Pick<EnvironmentProject, "id" | "environmentId" | "title" | "workspaceRoot"> & {
        readonly environmentLabel?: string | null;
      }
    >;
    readonly groupMemberCount: number;
    readonly hasOtherMembers: boolean;
    /** Every checkout of the project, `members` included; only `draftMoves` reads it. */
    readonly checkouts?: ReadonlyArray<Pick<EnvironmentProject, "id" | "environmentId">>;
    readonly displayName: string;
    readonly threads: ReadonlyArray<Thread>;
    /** The members' threads this client does not hold: older settled threads its shell left out. */
    readonly unloadedThreadCount?: number;
  },
  resolve: M = mFallback,
) {
  const { members, groupMemberCount, hasOtherMembers, displayName, threads } = options;
  const memberKeys = new Set(members.map((member) => `${member.environmentId}:${member.id}`));
  const projectThreads = threads.filter((thread) =>
    memberKeys.has(`${thread.environmentId}:${thread.projectId}`),
  );
  // Side chats and subagents go with their parent but never show in thread lists.
  const threadCount =
    projectThreads.filter((thread) => isListedThreadLineage(thread.lineage)).length +
    (options.unloadedThreadCount ?? 0);
  const isWholeGroup = members.length === groupMemberCount;
  const targetKind = hasOtherMembers || !isWholeGroup ? "checkout" : "project";
  const singleMember = members.length === 1 ? members[0]! : null;
  const targetLabel = singleMember?.title ?? displayName;
  const confirmationMessage = [
    threadCount > 0
      ? targetKind === "checkout"
        ? resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove checkout "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
        : resolve(
            msg`${plural(
              { count: threadCount },
              {
                one: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} thread?`,
                other: part`Remove project "${{ label: targetLabel }}" and delete its ${{ count: threadCount }} threads?`,
              },
            )}`,
          )
      : targetKind === "checkout"
        ? resolve(msg`Remove checkout "${{ label: targetLabel }}"?`)
        : resolve(msg`Remove project "${{ label: targetLabel }}"?`),
    ...(singleMember
      ? [
          resolve(msg`Path: ${{ path: singleMember.workspaceRoot }}`),
          ...(singleMember.environmentLabel
            ? [resolve(msg`Environment: ${{ environment: singleMember.environmentLabel }}`)]
            : []),
        ]
      : [resolve(msg`This removes ${{ count: members.length }} grouped project entries.`)]),
    ...(threadCount > 0
      ? [
          resolve(
            msg(
              "Those threads and any archived threads are deleted from CheCode. Provider sessions are kept.",
            ),
          ),
        ]
      : [
          resolve(
            msg("Any archived threads are deleted from CheCode. Provider sessions are kept."),
          ),
        ]),
    isWholeGroup && !hasOtherMembers
      ? resolve(msg("This removes only the project entries, not the files on disk."))
      : resolve(msg("Other entries in this grouped project are unaffected.")),
    resolve(msg("This action cannot be undone.")),
  ].join("\n");

  /**
   * Where each removed checkout's unsent work goes, `to` being undefined when none is left. Call
   * once every delete has settled: a draft moved to a checkout that goes next would upload its
   * files there, and one dropped before a later delete fails would be lost for nothing.
   */
  const draftMoves = <Checkout extends Pick<EnvironmentProject, "id" | "environmentId">>(
    removed: ReadonlyArray<Checkout>,
  ) => {
    const checkouts = options.checkouts ?? [];
    const left = checkouts.filter(
      (checkout) =>
        !removed.some(
          (gone) => gone.environmentId === checkout.environmentId && gone.id === checkout.id,
        ),
    );
    return removed.map((from) => ({
      from,
      // Uploads stay usable only on their own machine, so prefer another checkout there.
      to: left.find((checkout) => checkout.environmentId === from.environmentId) ?? left[0],
    }));
  };

  return { projectThreads, isWholeGroup, targetKind, confirmationMessage, draftMoves };
}
