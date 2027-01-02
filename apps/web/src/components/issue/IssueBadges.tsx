import type { IssueLinkMetadata, IssueState } from "@cheche/contracts";
import { part, plural, T, useGT } from "gt-react";

import { PullRequestLabelChip } from "../pullRequest/pullRequestPresentation";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type IssueBadgeSubject = IssueLinkMetadata & { readonly state?: IssueState };

export function IssueBlockedBadge({ issue }: { issue: IssueBadgeSubject }) {
  const gt = useGT();
  const count = issue.openBlockerCount;
  if (
    issue.state?.category === "closed" ||
    issue.blocked === false ||
    count === 0 ||
    (!count && !issue.blocked)
  )
    return null;
  const description = count
    ? gt`${plural(
        { count },
        {
          one: part`Blocked by ${{ count }} open issue`,
          other: part`Blocked by ${{ count }} open issues`,
        },
      )}`
    : gt`Blocked by another open issue`;
  return (
    <SharedTooltipTrigger label={description} render={<Badge size="sm" variant="warning" />}>
      <span aria-hidden>
        <T context="issue dependency status">Blocked</T>
      </span>
      <span className="sr-only">{description}</span>
    </SharedTooltipTrigger>
  );
}

export function IssueBadges({ issue }: { issue: IssueBadgeSubject }) {
  const labels = issue.labels ?? [];
  return (
    <>
      <IssueBlockedBadge issue={issue} />
      {labels.slice(0, 4).map((label) => (
        <PullRequestLabelChip key={label.name} label={label} />
      ))}
      {labels.length > 4 ? (
        <span className="shrink-0 text-xs text-muted-foreground">+{labels.length - 4}</span>
      ) : null}
    </>
  );
}
