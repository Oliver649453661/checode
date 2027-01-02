import type { IssueDetail, ThreadIssueLink } from "@cheche/contracts";

export function issueDisplayKey({ scope, displayKey }: Pick<IssueDetail, "scope" | "displayKey">) {
  return displayKey.startsWith(`${scope}-`) ? displayKey : `${scope} ${displayKey}`;
}

export function issueChoiceLabels(issues: ReadonlyArray<ThreadIssueLink>) {
  const sameScope = issues.every((issue) => issue.scope === issues[0]?.scope);
  return issues.map(
    (issue) => `${sameScope ? issue.displayKey : issueDisplayKey(issue)} · ${issue.title}`,
  );
}
