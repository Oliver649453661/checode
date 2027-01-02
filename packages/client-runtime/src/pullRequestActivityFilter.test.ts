import { describe, expect, it } from "vite-plus/test";
import { IsoDateTime, type PullRequestActivity, type PullRequestActor } from "@cheche/contracts";
import { DEFAULT_ACTIVITY_FILTER, filterPullRequestActivity } from "./pullRequestActivityFilter.ts";

const date = IsoDateTime.make("2026-10-11T00:00:00.000Z");
const bot: PullRequestActor = { login: "reviewer[bot]", name: null, avatarUrl: null, isBot: true };
const comment = (id: string, reviewState: string | null) => ({
  id,
  author: bot,
  reviewState,
  kind: "issue-comment" as const,
  body: "A comment",
  createdAt: date,
  url: null,
  path: null,
});

describe("mobile activity filters", () => {
  it("keeps bot review verdicts when bot comments are hidden", () => {
    const activity: PullRequestActivity = {
      comments: [
        comment("approved", "APPROVED"),
        comment("changes", "CHANGES_REQUESTED"),
        comment("commented", "COMMENTED"),
      ],
      commentCount: 3,
      commentsTruncated: false,
      commits: [],
      reviewThreads: [],
    };
    const result = filterPullRequestActivity(activity, DEFAULT_ACTIVITY_FILTER);
    expect(result.activity.comments.map((entry) => entry.id)).toEqual(["approved", "changes"]);
  });
});
