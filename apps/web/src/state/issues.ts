import {
  createIssueEnvironmentAtoms,
  createMergedIssueCandidatesAtoms,
  createMergedIssueListAtoms,
  type IssueCandidatesTarget,
  type IssueListTarget,
  type MergedIssueList,
} from "@cheche/client-runtime/state/issues";
import { useAtomValue } from "@effect/atom-react";
import { selectEnvironmentQueryData } from "@cheche/client-runtime/state/runtime";
import type { EnvironmentId, IssueState, ThreadIssueLink } from "@cheche/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";

export type { IssueListTarget };

export const issueEnvironment = createIssueEnvironmentAtoms(connectionAtomRuntime);

const linkedIssueRef = ({ projectId, tracker, host, scope, key }: ThreadIssueLink) => ({
  projectId,
  tracker,
  host,
  scope,
  key,
});

const environmentIssuesSupportedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .issues === true,
  ).pipe(Atom.withLabel(`environment-issues-supported:${environmentId}`)),
);
const emptyIssuesSupportedAtom = Atom.make(false);

export function useLinkedIssueDetail(
  environmentId: EnvironmentId,
  link: ThreadIssueLink | undefined,
  mountScope?: "sidebar" | "thread-details" | "linked-items" | "sidebar-tooltip",
) {
  const issuesSupported = useAtomValue(
    link !== undefined ? environmentIssuesSupportedAtom(environmentId) : emptyIssuesSupportedAtom,
  );
  return useEnvironmentQuery(
    link && issuesSupported
      ? issueEnvironment.detail({ environmentId, input: linkedIssueRef(link) }, mountScope)
      : null,
  ).data;
}

const SIDEBAR_PENDING_DETAILS = 4;
const emptySidebarIssueState = Atom.make<IssueState | null>(null);

const sidebarLinkedIssueStateFamily = Atom.family((key: string) => {
  const [environmentId, links] = JSON.parse(key) as [EnvironmentId, ReadonlyArray<ThreadIssueLink>];
  return Atom.make((get): IssueState | null => {
    if (!get(environmentIssuesSupportedAtom(environmentId))) return null;
    let pending = 0;
    let missing = false;
    let first: IssueState | undefined;
    let incomplete: IssueState | undefined;
    // Stay subscribed through the first open issue; closing it resumes the scan.
    for (const link of links) {
      const result = get(
        issueEnvironment.detail({ environmentId, input: linkedIssueRef(link) }, "sidebar"),
      );
      const state = selectEnvironmentQueryData(result)?.state;
      if (state?.category === "open") return state;
      if (!state) {
        missing = true;
        if (AsyncResult.isInitial(result) && ++pending === SIDEBAR_PENDING_DETAILS) return null;
      } else {
        if (!first) first = state;
        if (!incomplete && state.closeReason && state.closeReason !== "completed")
          incomplete = state;
      }
    }
    return missing ? null : (incomplete ?? first ?? null);
  });
});

export function useSidebarLinkedIssueState(
  environmentId: EnvironmentId,
  links: ReadonlyArray<ThreadIssueLink> | undefined,
) {
  const aggregate = links?.length
    ? sidebarLinkedIssueStateFamily(JSON.stringify([environmentId, links.map(linkedIssueRef)]))
    : emptySidebarIssueState;
  return useAtomValue(aggregate);
}

const mergedIssueLists = createMergedIssueListAtoms(issueEnvironment, formatEnvironmentQueryError);

/** The same listing read across every connected environment, as the pull-request page does. */
export function useIssueList(targets: ReadonlyArray<IssueListTarget>): MergedIssueList & {
  readonly readAnswers: () => MergedIssueList["answers"];
  readonly refresh: () => void;
  readonly reload: () => void;
  readonly retry: () => void;
} {
  const list = mergedIssueLists.atom(targets);
  const view = useAtomValue(list);
  return {
    ...view,
    readAnswers: () => appAtomRegistry.get(list).answers,
    refresh: () => mergedIssueLists.refresh(appAtomRegistry, targets, "manual"),
    reload: () => mergedIssueLists.refresh(appAtomRegistry, targets, "background"),
    retry: () => mergedIssueLists.retry(appAtomRegistry, targets),
  };
}

/** After a write made beside the list, such as a state change in the detail panel. */
export function refreshIssueLists(environmentId: EnvironmentId) {
  mergedIssueLists.refreshEnvironment(appAtomRegistry, environmentId);
}

const mergedIssueCandidates = createMergedIssueCandidatesAtoms(
  issueEnvironment.candidates,
  formatEnvironmentQueryError,
);

/** The labels and people of every scope a list filter covers; no targets reads nothing. */
export function useIssueFilterCandidates(targets: ReadonlyArray<IssueCandidatesTarget>) {
  return useAtomValue(mergedIssueCandidates.atom(targets));
}
