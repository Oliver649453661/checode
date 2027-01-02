import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildReviewSubmission,
  decodePullRequestFilesJson,
  decodePullRequestStacksJson,
  LenientPullRequestList,
  referenceSearchQuery,
  reviewThreadConversation,
  toPullRequestActivityPage,
  toPullRequestCore,
  toPullRequestRows,
  toPullRequestWatchFingerprint,
  toRepositoryReferences,
  toReviewerCandidates,
  toReviewThreadCommentsPage,
  toReviewThreadPage,
  toViewerPermissions,
} from "./gitHubPullRequestJson.ts";
import { PullRequestWatchFingerprint } from "./pullRequestBatches.graphql.ts";
import {
  PullRequestActivity,
  PullRequestCore,
  ReviewerCandidates,
  ViewerPermissions,
} from "./pullRequestReads.graphql.ts";
import {
  ReviewThreadComments,
  ReviewThreadPages,
  ReviewThreads,
} from "./pullRequestReviews.graphql.ts";

type Json = Record<string, any>;
const LAST = { hasNextPage: false, endCursor: null };
const ok = <A>(r: Result.Result<A, unknown>): A => {
  expect(Result.isSuccess(r)).toBe(true);
  if (!Result.isSuccess(r)) throw new Error("expected success");
  return r.success;
};
const through =
  <S extends Schema.Codec<unknown, unknown>, A>(schema: S, map: (r: S["Type"]) => A | null) =>
  (raw: string): Result.Result<A, unknown> => {
    const d = Schema.decodeUnknownResult(schema)(
      (JSON.parse(raw) as { readonly data: unknown }).data,
    );
    if (Result.isFailure(d)) return Result.fail(d.failure);
    const m = map(d.success);
    return m === null ? Result.fail("not found") : Result.succeed(m);
  };
const nodes = (c: Json | null | undefined): ReadonlyArray<Json> => c?.["nodes"] ?? [];
const actor = (r: Json | null | undefined) =>
  r ? { __typename: "User", avatarUrl: "", ...r } : null;
const groups = (g: ReadonlyArray<Json> | undefined) =>
  (g ?? []).map(({ reactors, ...rest }) => ({
    viewerHasReacted: false,
    ...rest,
    reactors: { totalCount: 0, ...reactors },
    named: { nodes: nodes(reactors).map((n) => ({ __typename: "User", ...n })) },
  }));
const remark = ({ author, reactionGroups: g, ...r }: Json) => ({
  body: "",
  lastEditedAt: null,
  isMinimized: false,
  url: "https://github.com/acme/web/pull/1#discussion",
  pullRequestReview: null,
  ...r,
  author: actor(author),
  reactionGroups: groups(g),
});
const threadConn = ({ nodes: n, ...c }: Json) => ({
  totalCount: (n ?? []).length,
  pageInfo: LAST,
  ...c,
  nodes: (n ?? []).map(remark),
});

const withReviewDefaults = (raw: string): string => {
  const { data } = JSON.parse(raw) as { data: Json };
  const pr = data["repository"]?.["pullRequest"];
  if (pr?.["reviewThreads"] !== undefined) {
    const {
      reviewThreads,
      author,
      reactionGroups: g,
      comments,
      reviews,
      reviewRequests,
      latestReviews,
      ...rest
    } = pr;
    data["repository"]["pullRequest"] = {
      viewerCanUpdate: true,
      viewerDidAuthor: false,
      reviewDismissals: { pageInfo: LAST, nodes: [] },
      ...rest,
      author: actor(author),
      reactionGroups: groups(g),
      comments: { nodes: nodes(comments).map(remark) },
      reviews: { nodes: nodes(reviews).map(remark) },
      reviewRequests: {
        nodes: nodes(reviewRequests).map((n) => ({
          requestedReviewer: n["requestedReviewer"]
            ? "login" in n["requestedReviewer"]
              ? { name: null, ...actor(n["requestedReviewer"]) }
              : { __typename: "Team", ...n["requestedReviewer"] }
            : null,
        })),
      },
      latestReviews: {
        nodes: nodes(latestReviews).map((n) => ({
          state: "COMMENTED",
          isMinimized: false,
          ...n,
          author: actor(n["author"]),
        })),
      },
      reviewThreads: {
        totalCount: nodes(reviewThreads).length,
        pageInfo: LAST,
        ...reviewThreads,
        nodes: nodes(reviewThreads).map((t) => ({
          isResolved: false,
          isOutdated: false,
          line: null,
          diffSide: "RIGHT",
          ...t,
          comments: threadConn(t["comments"]),
        })),
      },
    };
  }
  if (data["node"])
    data["node"] = {
      __typename: "PullRequestReviewThread",
      ...data["node"],
      comments: threadConn(data["node"]["comments"]),
    };
  data["viewer"] ??= { login: "viewer" };
  return JSON.stringify({ data });
};

const decodeList = through(LenientPullRequestList.result, (r) => {
  const p = toPullRequestRows(r.repository?.pullRequests);
  return {
    items: p.rows.map((x) => ({
      ...x.item,
      ...(x.repository === null ? {} : { repository: x.repository }),
    })),
    rawCount: p.rawCount,
  };
});
const decodeActivity = through(PullRequestActivity.result, toPullRequestActivityPage);
const decodeCore = through(PullRequestCore.result, toPullRequestCore);
const decodeThreads = (raw: string) =>
  through(ReviewThreads.result, toReviewThreadPage)(withReviewDefaults(raw));
const decodeThreadComments = (raw: string) =>
  through(ReviewThreadComments.result, toReviewThreadCommentsPage)(withReviewDefaults(raw));
const decodePerms = through(ViewerPermissions.result, toViewerPermissions);
const decodeReviewers = through(ReviewerCandidates.result, toReviewerCandidates);
const decodeWatchedResult = Schema.decodeUnknownSync(PullRequestWatchFingerprint.result);
const decodeWatched = (pr: object) =>
  decodeWatchedResult({ repository: { pullRequest: pr } }).repository!.pullRequest!;

const user = (login: string) => ({ __typename: "User", login });
const coreOf = (rollup: ReadonlyArray<Record<string, unknown>>, pr: Record<string, unknown> = {}) =>
  ok(
    decodeCore(
      JSON.stringify({
        data: {
          repository: {
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: true,
            autoMergeAllowed: true,
            viewerPermission: "WRITE",
            pullRequest: {
              number: 7,
              title: "Detail",
              url: "https://github.com/acme/web/pull/7",
              body: "Body",
              state: "OPEN",
              isDraft: false,
              mergeable: "MERGEABLE",
              mergeStateStatus: "BLOCKED",
              reviewDecision: null,
              additions: 0,
              deletions: 0,
              changedFiles: 0,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-05T00:00:00Z",
              mergedAt: null,
              mergeCommit: null,
              mergedBy: null,
              closedAt: null,
              headRefName: "feat/detail",
              baseRefName: "main",
              headRefOid: "abc123",
              isCrossRepository: false,
              maintainerCanModify: true,
              headRepositoryOwner: null,
              headRepository: null,
              headRef: null,
              author: null,
              autoMergeRequest: null,
              viewerCanUpdate: true,
              viewerDidAuthor: false,
              viewerCanUpdateBranch: false,
              baseRef: null,
              reviewRequests: { nodes: [] },
              labels: { nodes: [] },
              commits: {
                nodes: [
                  {
                    commit: { statusCheckRollup: { contexts: { nodes: rollup, pageInfo: LAST } } },
                  },
                ],
              },
              ...pr,
            },
          },
        },
      }),
    ),
  );
const check = (f: Record<string, unknown>) => ({
  __typename: "CheckRun",
  name: "",
  status: "COMPLETED",
  conclusion: null,
  startedAt: null,
  completedAt: null,
  detailsUrl: null,
  checkSuite: { workflowRun: null },
  ...f,
});
const inWf = ({
  workflowName,
  workflowId = `W_${String(workflowName)}`,
  event = "pull_request",
  runNumber = 95380,
  ...f
}: Record<string, unknown>) =>
  check({
    ...f,
    checkSuite: {
      workflowRun: { event, runNumber, workflow: { id: workflowId, name: workflowName } },
    },
  });

describe("pull request list and detail decoding", () => {
  it("derives review verdict from latest/opinionated reviews and keeps rawCount for malformed rows", () => {
    const row = (fields: Record<string, unknown>) => ({
      id: "pr1",
      number: 1,
      title: "PR",
      url: "https://github.com/a/b/pull/1",
      author: null,
      headRefName: "feat",
      baseRefName: "main",
      state: "OPEN",
      isDraft: false,
      mergeable: "UNKNOWN",
      reviewDecision: null,
      latestReviews: { nodes: [] },
      latestOpinionatedReviews: { nodes: [] },
      createdAt: "2026-07-01T00:00:00Z",
      updatedAt: "2026-07-02T00:00:00Z",
      mergedAt: null,
      repository: { nameWithOwner: "a/b" },
      reviewRequests: { nodes: [] },
      labels: { nodes: [] },
      commits: { nodes: [] },
      ...fields,
    });
    const list = ok(
      decodeList(
        JSON.stringify({
          data: {
            repository: {
              pullRequests: {
                pageInfo: LAST,
                nodes: [
                  row({
                    reviewDecision: null,
                    latestReviews: {
                      nodes: [{ author: user("bot"), state: "APPROVED", isMinimized: false }],
                    },
                  }),
                  row({
                    reviewDecision: "REVIEW_REQUIRED",
                    latestReviews: {
                      nodes: [
                        { author: user("a"), state: "APPROVED", isMinimized: false },
                        { author: user("b"), state: "CHANGES_REQUESTED", isMinimized: false },
                      ],
                    },
                  }),
                  row({
                    reviewDecision: "APPROVED",
                    latestReviews: {
                      nodes: [
                        { author: user("b"), state: "CHANGES_REQUESTED", isMinimized: false },
                      ],
                    },
                  }),
                  row({
                    reviewDecision: null,
                    latestReviews: {
                      nodes: [
                        { author: user("a"), state: "APPROVED", isMinimized: false },
                        { author: user("d"), state: "CHANGES_REQUESTED", isMinimized: true },
                      ],
                    },
                  }),
                  row({
                    reviewDecision: null,
                    latestReviews: {
                      nodes: [{ author: user("bot"), state: "COMMENTED", isMinimized: false }],
                    },
                    latestOpinionatedReviews: {
                      nodes: [{ state: "APPROVED", isMinimized: false }],
                    },
                  }),
                ],
              },
            },
          },
        }),
      ),
    );
    expect(list.items.map((x) => x.reviewDecision)).toEqual([
      "approved",
      "changes-requested",
      "approved",
      "approved",
      "approved",
    ]);
    const malformed = ok(
      decodeList(
        JSON.stringify({
          data: {
            repository: {
              pullRequests: { pageInfo: LAST, nodes: [row({}), row({ number: "bad" })] },
            },
          },
        }),
      ),
    );
    expect([malformed.items.length, malformed.rawCount]).toEqual([1, 2]);
  });

  it("handles maintainer edits, action-required checks, duplicate running checks, superseded cancelled runs, and activity merging", () => {
    for (const [owner, allowed] of [
      [{ __typename: "User", login: "octo" }, true],
      [{ __typename: "Organization", login: "team" }, false],
    ] as const) {
      const d = coreOf([], {
        maintainerCanModify: false,
        isCrossRepository: true,
        viewerDidAuthor: true,
        headRepositoryOwner: owner,
        headRepository: { nameWithOwner: "octo/repo", viewerPermission: "ADMIN" },
        headRef: { id: "REF" },
      });
      expect([d.maintainerCanModify, d.canEditMaintainerEdits]).toEqual([false, allowed]);
    }
    expect(
      coreOf([
        check({ name: "b", conclusion: "SUCCESS" }),
        check({ name: "a", conclusion: "ACTION_REQUIRED" }),
      ]).checksState,
    ).toBe("pending");
    const fin = {
      name: "check",
      workflowName: "Checks",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      startedAt: "2026-10-08T04:06:10Z",
      completedAt: "2026-10-08T04:18:58Z",
    };
    const run = {
      ...fin,
      status: "IN_PROGRESS",
      conclusion: null,
      completedAt: "0001-01-01T00:00:00Z",
    };
    expect(coreOf([inWf(fin), inWf(run)]).checksState).toBe("pending");
    expect(coreOf([inWf(run), inWf(fin)]).checksState).toBe("pending");

    const oldRun = {
      workflowName: "CI",
      workflowId: "W_CI",
      runNumber: 95379,
      status: "COMPLETED",
      startedAt: "2026-10-30T10:00:00Z",
      completedAt: "2026-10-30T10:00:05Z",
    };
    const newRun = {
      ...oldRun,
      runNumber: 95380,
      conclusion: "SUCCESS",
      startedAt: "2026-10-30T10:00:10Z",
      completedAt: "2026-10-30T10:05:00Z",
    };
    const superseded = coreOf([
      inWf({ ...oldRun, name: "check", conclusion: "CANCELLED" }),
      inWf({ ...newRun, name: "check" }),
    ]);
    expect([superseded.checks.map((c) => [c.name, c.status]), superseded.checksState]).toEqual([
      [["check", "success"]],
      "passing",
    ]);
    expect(
      coreOf([
        inWf({
          name: "old",
          workflowName: "CI",
          runNumber: 41,
          conclusion: "FAILURE",
          isRequired: false,
        }),
        inWf({ name: "new", workflowName: "CI", runNumber: 42, conclusion: "SUCCESS" }),
      ]).checksState,
    ).toBe("failing");

    const act = ok(
      decodeActivity(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                author: null,
                comments: {
                  pageInfo: LAST,
                  nodes: [
                    {
                      id: "c1",
                      body: "second",
                      createdAt: "2026-07-04T00:00:00Z",
                      lastEditedAt: null,
                      url: "u",
                      isMinimized: false,
                      author: null,
                    },
                  ],
                },
                reviews: {
                  pageInfo: LAST,
                  nodes: [
                    {
                      id: "r1",
                      body: "first",
                      state: "CHANGES_REQUESTED",
                      submittedAt: "2026-07-03T00:00:00Z",
                      lastEditedAt: null,
                      url: "u",
                      isMinimized: false,
                      author: null,
                    },
                    {
                      id: "r2",
                      body: "   ",
                      state: "APPROVED",
                      submittedAt: "2026-07-06T00:00:00Z",
                      lastEditedAt: null,
                      url: "u",
                      isMinimized: false,
                      author: null,
                    },
                    {
                      id: "r4",
                      body: "",
                      state: "COMMENTED",
                      submittedAt: "2026-07-07T00:00:00Z",
                      lastEditedAt: null,
                      url: "u",
                      isMinimized: false,
                      author: null,
                    },
                  ],
                },
                commits: { nodes: [] },
              },
            },
          },
        }),
      ),
    );
    expect(
      act.remarks.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt)).map((c) => c.id),
    ).toEqual(["r1", "c1", "r2"]);
  });
});

describe("threads, permissions, submissions, files, stacks, refs, and fingerprints", () => {
  it("decodes review thread replies, anchors, hidden counts, and query cost cap", () => {
    const threads = ok(
      decodeThreads(
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  totalCount: 1,
                  nodes: [
                    {
                      id: "PRRT_1",
                      path: "src/a.ts",
                      line: 42,
                      diffSide: "LEFT",
                      comments: {
                        nodes: [
                          {
                            id: "c1",
                            author: { login: "bilal", avatarUrl: "https://a/b.png" },
                            body: "fix",
                            createdAt: "2026-07-01T00:00:00Z",
                            lastEditedAt: "2026-07-02T00:00:00Z",
                          },
                          {
                            id: "c2",
                            author: { login: "bilal", avatarUrl: "https://a/b.png" },
                            body: "fixed",
                            createdAt: "2026-07-01T01:00:00Z",
                            pullRequestReview: {
                              url: "https://github.com/acme/web/pull/1#pullrequestreview-9",
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    );
    expect(threads.threads[0]?.thread).toMatchObject({ id: "PRRT_1", line: 42, side: "left" });
    expect(reviewThreadConversation(threads.threads.map((e) => e.thread)).map((c) => c.id)).toEqual(
      ["c1", "c2"],
    );
    expect(threads.threads[0]?.thread.comments[1]?.reviewUrl).toContain("#pullrequestreview-9");

    const page = ok(
      decodeThreadComments(
        JSON.stringify({
          data: {
            repository: { pullRequest: { id: "PR_1" } },
            node: {
              pullRequest: { id: "PR_1" },
              comments: {
                pageInfo: { hasNextPage: false, endCursor: "cur" },
                nodes: [
                  { id: "t8", body: "spam", createdAt: "2026-07-01T00:00:00Z", isMinimized: true },
                  { id: "t9", body: "last", createdAt: "2026-07-01T00:00:00Z" },
                ],
              },
            },
          },
        }),
      ),
    );
    expect([page.comments.map((c) => c.id), page.hiddenCount, page.nextCursor]).toEqual([
      ["t9"],
      1,
      null,
    ]);

    const tMatch = ReviewThreads.document.match(
      /reviewThreads\(first:(\d+)[\s\S]*?\.\.\.ThreadComment/u,
    );
    const cMatch = ReviewThreads.document.match(/comments\(first:(\d+)\)\{totalCount/u);
    expect(Number(tMatch?.[1]) * Number(cMatch?.[1])).toBeLessThanOrEqual(1_000);
    expect(ReviewThreads.document.match(/\.\.\.Reactors/gu)).toHaveLength(1);
    expect(ReviewThreadPages.document).not.toContain("...Reactors");
  });

  it("decodes viewer permissions (including GitHub App null) and excludes PR author from reviewers", () => {
    const repoJson = (perm: string | null, pr: unknown = null) =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: pr,
            mergeCommitAllowed: true,
            squashMergeAllowed: false,
            rebaseMergeAllowed: true,
            autoMergeAllowed: true,
            viewerPermission: perm,
          },
        },
      });
    for (const p of ["ADMIN", "MAINTAIN", "WRITE", null])
      expect(ok(decodePerms(repoJson(p))).canWrite).toBe(true);
    for (const p of ["TRIAGE", "READ", "NONE"])
      expect(ok(decodePerms(repoJson(p))).canWrite).toBe(false);
    expect(
      ok(
        decodePerms(
          repoJson("READ", {
            viewerCanUpdate: false,
            viewerDidAuthor: false,
            headRepository: null,
          }),
        ),
      ),
    ).toEqual({
      mergeCapabilities: { merge: true, squash: false, rebase: true },
      autoMergeAllowed: true,
      canWrite: false,
      canTriage: false,
      canUpdate: false,
      didAuthor: false,
      canDeleteBranch: false,
    });

    const reviewers = ok(
      decodeReviewers(
        JSON.stringify({
          data: {
            repository: {
              assignableUsers: {
                pageInfo: { hasNextPage: false },
                nodes: [
                  { login: "bilal", name: null, avatarUrl: "" },
                  { login: "octocat", name: "Octo", avatarUrl: "" },
                ],
              },
              pullRequest: {
                author: { __typename: "User", login: "bilal" },
                reviewRequests: { nodes: [] },
              },
            },
          },
        }),
      ),
    );
    expect(reviewers.candidates.map((c) => c.id)).toEqual(["octocat"]);
  });

  it("builds review submissions, formats diff files/renames/binary markers, and decodes stacks, refs, and fingerprints", () => {
    const sub = buildReviewSubmission({
      verdict: "request-changes",
      body: "Two things.",
      expectedHeadSha: "0a1b",
      comments: [
        {
          path: "src/b.ts",
          startPosition: { kind: "added", newLine: 2 },
          position: { kind: "added", newLine: 2 },
          body: "a",
        },
        { path: "src/b.ts", position: { kind: "added", newLine: 2 }, body: "b" },
        { path: "src/b.ts", position: { kind: "deleted", oldLine: 2 }, body: "old" },
        {
          path: "src/a.ts",
          startPosition: { kind: "context", oldLine: 4, newLine: 5, side: "right" },
          position: { kind: "added", newLine: 9 },
          body: "block",
        },
      ],
    });
    expect(sub).toEqual({
      commit_id: "0a1b",
      event: "REQUEST_CHANGES",
      body: "Two things.",
      comments: [
        { path: "src/b.ts", line: 2, side: "RIGHT", body: "a\n\nb" },
        { path: "src/b.ts", line: 2, side: "LEFT", body: "old" },
        {
          path: "src/a.ts",
          start_line: 5,
          start_side: "RIGHT",
          line: 9,
          side: "RIGHT",
          body: "block",
        },
      ],
    });

    const files = ok(
      decodePullRequestFilesJson(
        JSON.stringify([
          { filename: "src/new.ts", status: "added", patch: "@@ -0,0 +1 @@\n+hi" },
          { filename: "src/gone.ts", status: "removed", patch: "@@ -1 +0,0 @@\n-bye" },
          {
            filename: "src/b.ts",
            status: "renamed",
            previous_filename: "src/a.ts",
            patch: "@@ -1 +1 @@\n-o\n+n",
          },
          { filename: "logo.png", status: "modified", additions: 4, deletions: 2 },
        ]),
      ),
    );
    expect(files.patch).toContain("--- /dev/null\n+++ b/src/new.ts");
    expect(files.patch).toContain("--- a/src/gone.ts\n+++ /dev/null");
    expect(files.patch).toContain("rename from src/a.ts\nrename to src/b.ts");
    expect(files.truncated).toBe(true);

    const stack = ok(
      decodePullRequestStacksJson(
        JSON.stringify([
          {
            id: 42,
            number: 3,
            node_id: "STK",
            url: "https://api.github.com/repos/a/b/stacks/3",
            base: { ref: "main", sha: "abc" },
            open: true,
            created_at: "2026-09-01T00:00:00Z",
            pull_requests: [
              {
                number: 10,
                head: { ref: "f1" },
                state: "closed",
                merged_at: "2026-09-02T00:00:00Z",
              },
              { number: 11, head: { ref: "f2" }, state: "open", merged_at: null },
              { number: 12, head: { ref: "f3" }, state: "closed", merged_at: null },
            ],
          },
        ]),
      ),
    );
    expect(stack?.layers.map((l) => l.state)).toEqual(["merged", "open", "closed"]);

    expect(referenceSearchQuery("o/r", 'say "hi"')).toBe(
      'repo:o/r in:title "say \\"hi\\"" sort:updated-desc',
    );
    expect(
      toRepositoryReferences({
        search: {
          pageInfo: { hasNextPage: true },
          nodes: [
            { __typename: "PullRequest", number: 3, title: "M", pullRequestState: "MERGED" },
            { __typename: "Issue", number: 2, title: "C", issueState: "CLOSED" },
            null,
          ],
        },
        repository: {
          issueOrPullRequest: { __typename: "Issue", number: 1, title: "E", issueState: "OPEN" },
        },
      }).items.map((i) => [i.number, i.state]),
    ).toEqual([
      [1, "open"],
      [3, "merged"],
      [2, "closed"],
    ]);

    const fp = (
      running: number,
      failed: number,
      commentEditedAt: string | null,
      reviews: number,
      removals: number,
      timelineItems: number,
    ) =>
      toPullRequestWatchFingerprint(
        decodeWatched({
          state: "OPEN",
          mergeable: "MERGEABLE",
          headRefOid: "abc",
          comments: { totalCount: 1, nodes: [{ lastEditedAt: commentEditedAt }] },
          reviews: { totalCount: reviews, nodes: [] },
          reviewThreads: { totalCount: 0 },
          mergeQueueRemovals: { totalCount: timelineItems, filteredCount: removals },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      checkRunCountsByState: [
                        { state: "IN_PROGRESS", count: running },
                        { state: "FAILURE", count: failed },
                        { state: "SUCCESS", count: 0 },
                      ],
                      statusContextCountsByState: null,
                    },
                  },
                },
              },
            ],
          },
        }),
      );
    const base = fp(2, 0, null, 1, 0, 3);
    expect(fp(1, 1, null, 1, 0, 3).status).not.toBe(base.status);
    expect(fp(1, 1, null, 1, 0, 3).remarks).toBe(base.remarks);
    expect(fp(2, 0, "2026-10-05T23:47:43Z", 1, 0, 3).remarks).not.toBe(base.remarks);
    expect(fp(2, 0, null, 1, 1, 5).status).not.toBe(base.status);
    expect(fp(2, 0, null, 1, 0, 4).status).toBe(base.status);
  });
});
