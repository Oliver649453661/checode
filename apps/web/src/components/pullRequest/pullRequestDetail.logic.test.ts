import {
  ProjectId,
  SourceControlProviderKind,
  type PullRequestComment,
  type ThreadPullRequestLink,
} from "@cheche/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  appendHandoff,
  latestPullRequestReviewOutcomes,
  mergePullRequestThreadComments,
  pullRequestCheckoutCommand,
  pullRequestPanelContext,
  pullRequestTabUsesActivity,
  resolvePullRequestPrimaryControl,
  samePullRequestReadExceptStamps,
  seenPullRequestHead,
  shouldLoadPullRequestActivity,
  shouldRefreshPullRequestActivityRead,
  threadPullRequestPanelTarget,
} from "./pullRequestDetail.logic";
import type { ReviewCommentContext } from "~/reviewCommentContext";

describe("pull request checkout commands", () => {
  it("quotes shell metacharacters in Forgejo repository URLs", () => {
    expect(
      pullRequestCheckoutCommand(
        SourceControlProviderKind.make("forgejo"),
        42,
        "feature",
        null,
        "https://forgejo.local/maria/repo'$(echo nope)",
      ),
    ).toBe(
      "git fetch 'https://forgejo.local/maria/repo'\\''$(echo nope)' refs/pull/42/head && git checkout -B pulls/42 FETCH_HEAD",
    );
  });
});

describe("review thread comment pages", () => {
  it("appends new comments once and keeps refreshed base comments", () => {
    expect(
      mergePullRequestThreadComments(
        [
          { id: "c1", body: "refreshed" },
          { id: "c2", body: "already in base" },
        ],
        [
          { id: "c2", body: "stale page copy" },
          { id: "c3", body: "next page" },
        ],
      ),
    ).toEqual([
      { id: "c1", body: "refreshed" },
      { id: "c2", body: "already in base" },
      { id: "c3", body: "next page" },
    ]);
  });
});

describe("pull request primary control", () => {
  const open = {
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    checksState: "passing" as const,
    autoMergeEnabled: false,
    hasMergeMethod: true,
    canMerge: true,
    canMarkReady: true,
    canEnableAutoMerge: true,
  };

  // regression: #9188 pending/failing checks offered Merge instead of auto-merge
  it("moves pending and failing checks to auto-merge", () => {
    expect(resolvePullRequestPrimaryControl({ ...open, checksState: "pending" })).toBe(
      "enable-auto-merge",
    );
    expect(resolvePullRequestPrimaryControl({ ...open, checksState: "failing" })).toBe(
      "enable-auto-merge",
    );
  });
});

describe("review verdicts", () => {
  it("keeps each reviewer's last word, whatever order the host returned them in", () => {
    const review = (
      id: string,
      login: string,
      reviewState: string,
      createdAt: string,
    ): PullRequestComment => ({
      id,
      kind: "review",
      author: { login, name: null, avatarUrl: null },
      body: "",
      createdAt,
      url: null,
      path: null,
      reviewState,
    });

    expect(
      latestPullRequestReviewOutcomes([
        review("r3", "bilal", "APPROVED", "2026-07-03T00:00:00Z"),
        review("r1", "bilal", "CHANGES_REQUESTED", "2026-07-01T00:00:00Z"),
        review("r2", "octocat", "CHANGES_REQUESTED", "2026-07-02T00:00:00Z"),
        review("r4", "octocat", "COMMENTED", "2026-07-04T00:00:00Z"),
      ]).map((entry) => [entry.actor?.login, entry.outcome]),
    ).toEqual([
      ["bilal", "approved"],
      ["octocat", "changes-requested"],
    ]);
  });
});

describe("a second handoff into the same composer", () => {
  const chip = (id: string): ReviewCommentContext => ({
    id,
    sectionId: "pull-request:42",
    sectionTitle: "PR #42",
    filePath: "PR #42",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "Add the pull requests page",
    text: "",
    diff: "",
  });
  const ids = (comments: ReadonlyArray<ReviewCommentContext>) => comments.map((c) => c.id);

  it("keeps the earlier findings and their chips", () => {
    const next = appendHandoff(
      {
        prompt: "Fix the first finding.",
        reviewComments: [chip("pull-request-finding:t1")],
      },
      { prompt: "Fix the second finding.", reviewComments: [chip("pull-request-finding:t2")] },
    );
    expect(next.prompt).toBe("Fix the first finding.\n\nFix the second finding.");
    expect(ids(next.reviewComments)).toEqual([
      "pull-request-finding:t1",
      "pull-request-finding:t2",
    ]);
  });

  it("keeps earlier diff selections when another is added", () => {
    const next = appendHandoff(
      {
        prompt: "why this?",
        reviewComments: [
          chip("pull-request-context:42"),
          chip("pull-request-selection:page.tsx:1:2"),
        ],
      },
      {
        prompt: "and this?",
        reviewComments: [
          chip("pull-request-context:42"),
          chip("pull-request-selection:page.tsx:8:9"),
        ],
      },
    );
    expect(next.prompt).toBe("why this?\n\nand this?");
    expect(ids(next.reviewComments)).toEqual([
      "pull-request-context:42",
      "pull-request-selection:page.tsx:1:2",
      "pull-request-selection:page.tsx:8:9",
    ]);
  });

  it("changes nothing when the same handoff lands twice", () => {
    const handoff = {
      prompt: "Fix the review finding attached to this message.  \nThe pull request is #42.",
      reviewComments: [chip("pull-request-finding:t1")],
    };
    const once = appendHandoff({ prompt: "", reviewComments: [] }, handoff);
    expect(appendHandoff(once, handoff)).toEqual(once);
  });

  it("keeps what the reader typed, trailing line breaks aside", () => {
    expect(
      appendHandoff(
        { prompt: "check the migration first\n", reviewComments: [chip("file-comment:3")] },
        { prompt: "", reviewComments: [chip("pull-request-context:42")] },
      ),
    ).toEqual({
      prompt: "check the migration first\n",
      reviewComments: [chip("file-comment:3"), chip("pull-request-context:42")],
    });
    expect(
      appendHandoff(
        { prompt: "check the migration first\n", reviewComments: [] },
        { prompt: "Explain this pull request.", reviewComments: [] },
      ).prompt,
    ).toBe("check the migration first\n\nExplain this pull request.");
  });
});

describe("pull request panel context beside a thread", () => {
  const link = (
    number: number,
    overrides: Partial<ThreadPullRequestLink> = {},
  ): ThreadPullRequestLink => ({
    host: "github.com",
    repository: "Oliver649453661/checode",
    number,
    url: `https://github.com/Oliver649453661/checode/pull/${number}`,
    source: "manual",
    linkedAt: "2026-09-09T00:00:00Z",
    snapshot: null,
    stack: null,
    ...overrides,
  });
  const surface = (
    number: number,
    overrides: Partial<Parameters<typeof pullRequestPanelContext>[1]> = {},
  ) => ({
    projectId: "proj-a",
    host: "github.com",
    repository: "Oliver649453661/checode",
    number,
    ...overrides,
  });
  const stackThread = {
    projectId: "proj-a",
    pullRequests: [
      link(10856),
      link(10832, { source: "stack" }),
      link(10677, { source: "stack" }),
      link(10854, { source: "stack" }),
      link(10855, { source: "stack" }),
    ],
    linkedPullRequest: {
      projectId: "proj-a",
      repository: "Oliver649453661/checode",
      number: 10856,
      url: "https://github.com/Oliver649453661/checode/pull/10856",
    },
  };

  it("treats every layer of the thread's stack as its own, not only the one the legacy field names", () => {
    for (const number of [10856, 10832, 10677, 10854, 10855]) {
      expect(pullRequestPanelContext(stackThread, surface(number)), `#${number}`).toBe("thread");
    }
  });

  // regression: #12320 PR panel actions escaped the current thread
  it("is the page for a pull request the thread is not linked to", () => {
    expect(pullRequestPanelContext(stackThread, surface(12320))).toBe("page");
    expect(pullRequestPanelContext(stackThread, surface(10856, { repository: "acme/web" }))).toBe(
      "page",
    );
  });

  // regression: #12320 PR panel actions escaped the current thread
  it("is the page under another project's checkout of the same repository", () => {
    expect(pullRequestPanelContext(stackThread, surface(10856, { projectId: "proj-b" }))).toBe(
      "page",
    );
  });

  it("recognizes an unsynced manual link, and matches host and repository case-insensitively", () => {
    const thread = { projectId: "proj-a", pullRequests: [link(7, { host: "GitHub.com" })] };
    expect(
      pullRequestPanelContext(thread, surface(7, { repository: "OLIVER649453661/CheCode" })),
    ).toBe("thread");
    expect(pullRequestPanelContext(thread, surface(7, { host: undefined }))).toBe("thread");
    expect(pullRequestPanelContext(thread, surface(7, { host: "gitlab.com" }))).toBe("page");
  });

  it("ignores a dismissed stack member the reader chose not to see", () => {
    const thread = {
      projectId: "proj-a",
      pullRequests: [link(1), link(2, { source: "stack-dismissed" })],
    };
    expect(pullRequestPanelContext(thread, surface(2))).toBe("page");
  });

  it("falls back to the legacy fields only for a thread with no link list and matches the repository case-insensitively", () => {
    const legacy = {
      projectId: "proj-a",
      repository: "Oliver649453661/checode",
      number: 3,
      url: "https://github.com/Oliver649453661/checode/pull/3",
    };
    const mixedCaseLegacy = {
      ...legacy,
      repository: "OLIVER649453661/CheCode",
    };
    expect(
      pullRequestPanelContext({ projectId: "proj-a", linkedPullRequest: legacy }, surface(3)),
    ).toBe("thread");
    expect(
      pullRequestPanelContext({ projectId: "proj-a", branchPullRequest: legacy }, surface(3)),
    ).toBe("thread");
    expect(
      pullRequestPanelContext(
        { projectId: "proj-a", linkedPullRequest: legacy },
        surface(3, { repository: "OLIVER649453661/CheCode" }),
      ),
    ).toBe("thread");
    expect(
      pullRequestPanelContext(
        { projectId: "proj-a", branchPullRequest: mixedCaseLegacy },
        surface(3),
      ),
    ).toBe("thread");
    expect(pullRequestPanelContext({ projectId: "proj-a", pullRequests: [] }, surface(3))).toBe(
      "page",
    );
    expect(pullRequestPanelContext({ projectId: null }, surface(3))).toBe("page");
  });

  describe("the Pull request entry's target", () => {
    const legacy = (number: number) => ({
      projectId: ProjectId.make("proj-a"),
      repository: "Oliver649453661/checode",
      number,
      url: `https://github.com/Oliver649453661/checode/pull/${number}`,
    });

    it("opens a linked pull request the legacy field never named, ahead of the branch PR", () => {
      expect(
        threadPullRequestPanelTarget({
          projectId: "proj-a",
          pullRequests: [link(15046, { source: "agent" })],
          linkedPullRequest: null,
          branchPullRequest: legacy(30),
        }),
      ).toEqual({ ...legacy(15046), host: "github.com" });
    });

    // regression: a Source PR in a GitHub checkout opened as a GitHub PR "not found"
    it("names the linked pull request's host even when the legacy field names the same one", () => {
      const url = "https://source.tanstack.com/@Oliver649453661/checode/pull/49038";
      expect(
        threadPullRequestPanelTarget({
          projectId: "proj-a",
          pullRequests: [link(49038, { host: "source.tanstack.com", url })],
          linkedPullRequest: { ...legacy(49038), url },
        }),
      ).toEqual({ ...legacy(49038), url, host: "source.tanstack.com" });
    });

    // regression: #15061 Pull request panel entry ignored the branch PR
    it("falls back to the branch pull request when the thread holds no link", () => {
      expect(
        threadPullRequestPanelTarget({ projectId: "proj-a", branchPullRequest: legacy(3) }),
      ).toEqual(legacy(3));
      expect(threadPullRequestPanelTarget({ projectId: "proj-a", pullRequests: [] })).toBeNull();
    });
  });
});

describe("seenPullRequestHead", () => {
  it("takes the first settled head and keeps it until another pull request is shown", () => {
    // A stored answer paints before the read settles, and is not what the reader ends up seeing.
    const loading = seenPullRequestHead(null, "pr-1", undefined);
    expect(loading).toEqual({ key: "pr-1", sha: undefined });
    const seen = seenPullRequestHead(loading, "pr-1", "a");
    expect(seen).toEqual({ key: "pr-1", sha: "a" });
    expect(seenPullRequestHead(seen, "pr-1", "b")).toBe(seen);
    expect(seenPullRequestHead(seen, "pr-1", undefined)).toBe(seen);
    expect(seenPullRequestHead(seen, "pr-2", "c")).toEqual({ key: "pr-2", sha: "c" });
  });
});

describe("samePullRequestReadExceptStamps", () => {
  const read = {
    title: "Fix it",
    observedAt: 1,
    checks: [{ name: "ci", state: "success", readAt: 1 }],
    comments: [{ id: "1", body: "ok" }],
  };

  it("treats a refresh that only restamps the read as the same", () => {
    expect(
      samePullRequestReadExceptStamps(read, {
        ...read,
        observedAt: 2,
        checks: [{ ...read.checks[0], readAt: 2 }],
      }),
    ).toBe(true);
  });

  it("sees any other change", () => {
    expect(samePullRequestReadExceptStamps(read, { ...read, title: "Fix it again" })).toBe(false);
    expect(
      samePullRequestReadExceptStamps(read, {
        ...read,
        comments: [...read.comments, { id: "2", body: "more" }],
      }),
    ).toBe(false);
    expect(samePullRequestReadExceptStamps(read, { ...read, draft: true })).toBe(false);
  });
});

describe("shouldLoadPullRequestActivity", () => {
  it("defers activity for tabs that do not use the conversation", () => {
    expect(pullRequestTabUsesActivity("guide")).toBe(false);
    expect(shouldLoadPullRequestActivity({ activeTab: "artifacts" })).toBe(false);
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "guide",
        mountedTabs: new Set(["guide"]),
      }),
    ).toBe(false);
  });

  it("loads activity for tabs that render comments, commits, or threads", () => {
    for (const activeTab of ["summary", "timeline", "code"] as const) {
      expect(pullRequestTabUsesActivity(activeTab)).toBe(true);
      expect(shouldLoadPullRequestActivity({ activeTab })).toBe(true);
    }
  });

  it("loads activity on guide when intent, timeline reveal, or a previously mounted activity tab requests it", () => {
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "guide",
        mountedTabs: new Set(["guide"]),
        activityIntent: true,
      }),
    ).toBe(true);
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "guide",
        mountedTabs: new Set(["guide"]),
        hasTimelineReveal: true,
      }),
    ).toBe(true);
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "guide",
        mountedTabs: new Set(["guide", "summary"]),
      }),
    ).toBe(true);
  });

  it("defers activity while rendered inside a hidden background thread", () => {
    expect(
      shouldLoadPullRequestActivity({
        activeTab: "summary",
        mountedTabs: new Set(["summary", "timeline"]),
        activityIntent: true,
        hasTimelineReveal: true,
        backgroundThread: true,
      }),
    ).toBe(false);
  });
});

describe("shouldRefreshPullRequestActivityRead", () => {
  it("refreshes settled failures and expired successes while reusing fresh or in-flight reads", () => {
    const staleTimeMs = 60_000;
    const now = 100_000;
    const freshSuccess = AsyncResult.success("fresh", { timestamp: now - staleTimeMs + 1 });
    const expiredSuccess = AsyncResult.success("stale", { timestamp: now - staleTimeMs });

    expect(shouldRefreshPullRequestActivityRead(AsyncResult.initial(false), staleTimeMs, now)).toBe(
      false,
    );
    expect(shouldRefreshPullRequestActivityRead(AsyncResult.initial(true), staleTimeMs, now)).toBe(
      false,
    );
    expect(shouldRefreshPullRequestActivityRead(freshSuccess, staleTimeMs, now)).toBe(false);
    expect(shouldRefreshPullRequestActivityRead(expiredSuccess, staleTimeMs, now)).toBe(true);
    expect(
      shouldRefreshPullRequestActivityRead(
        AsyncResult.success("stale", { timestamp: now - staleTimeMs, waiting: true }),
        staleTimeMs,
        now,
      ),
    ).toBe(false);
    expect(
      shouldRefreshPullRequestActivityRead(
        AsyncResult.failure(Cause.fail(new Error("boom"))),
        staleTimeMs,
        now,
      ),
    ).toBe(true);
    expect(
      shouldRefreshPullRequestActivityRead(
        AsyncResult.failure(Cause.fail(new Error("boom")), { waiting: true }),
        staleTimeMs,
        now,
      ),
    ).toBe(false);
  });
});
