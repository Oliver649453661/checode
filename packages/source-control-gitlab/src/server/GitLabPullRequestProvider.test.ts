import { VcsProcessExitError } from "@cheche/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import type * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import { make } from "./GitLabPullRequestProvider.ts";

const makeProvider = (run: SourceControlHost.SourceControlHost["Service"]["process"]["run"]) =>
  make.pipe(
    Effect.provide(
      GitLabPullRequestCli.layer.pipe(
        Layer.provide(GitLabCli.layer),
        Layer.provide(TestSourceControlHost.layer({ process: { run } })),
        Layer.provide(FileSystem.layerNoop({})),
      ),
    ),
  );
const failProc = (
  input: SourceControlHost.SourceControlProcessInput,
  detail: string,
  failureKind: "command-failed" | "rate-limited" | "authentication" = "command-failed",
) =>
  Effect.fail(
    new VcsProcessExitError({
      operation: input.operation,
      command: input.command,
      cwd: input.cwd,
      exitCode: 1,
      detail,
      failureKind,
    }),
  );
const jsonOut = (v: unknown) =>
  Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(v)));
const mrJson = (over: Record<string, unknown> = {}) => ({
  iid: 7,
  title: "MR 7",
  web_url: "https://gitlab.com/acme/web/-/merge_requests/7",
  source_branch: "feat/page",
  target_branch: "main",
  state: "opened",
  draft: false,
  merge_status: "can_be_merged",
  created_at: "2026-07-01T00:00:00Z",
  updated_at: "2026-07-02T00:00:00Z",
  user: { can_merge: true },
  changes_count: "1",
  ...over,
});
const adminFalse = {
  data: { project: { mergeRequest: { userPermissions: { adminMergeRequest: false } } } },
};
const ref = { cwd: "/w", repository: "acme/web", host: "gitlab.com", number: 7 };

describe("GitLabPullRequestProvider", () => {
  it.effect("keeps reads and merges on the selected host when glab prefers another remote", () =>
    Effect.gen(function* () {
      const selectedHost = "gitlab.example.test:8443";
      const readHosts: string[] = [];
      const mergedHosts: string[] = [];
      const p = yield* makeProvider((input) => {
        const host = input.env?.GITLAB_HOST ?? "other.gitlab.test";
        const path = input.args[1];
        const mutation =
          input.args[0] === "mr" || (input.args.includes("POST") && path !== "graphql");
        (mutation ? mergedHosts : readHosts).push(host);
        if (mutation) return jsonOut({});
        if (path === "graphql")
          return jsonOut({
            data: {
              project: {
                mergeRequests: {
                  nodes: [{ iid: "7", diffStatsSummary: { additions: 2, deletions: 1 } }],
                },
                mergeRequest: {
                  userPermissions: { adminMergeRequest: true },
                  diffStatsSummary: { fileCount: 1 },
                  diffStats: [{ path: "src/a.ts", additions: 2, deletions: 1 }],
                },
              },
            },
          });
        if (path?.includes("merge_requests/"))
          return jsonOut(
            mrJson({
              web_url: `https://${host}/acme/web/-/merge_requests/7`,
              diff_refs: {
                head_sha: "a".repeat(40),
                base_sha: "b".repeat(40),
                start_sha: "b".repeat(40),
              },
            }),
          );
        if (path === "user") return jsonOut({ username: "reviewer" });
        return jsonOut(
          path?.includes("/labels?") || path?.includes("/users?")
            ? []
            : { merge_method: "merge", squash_option: "default_off" },
        );
      });
      const r = { cwd: "/repo", repository: "acme/web", host: selectedHost, number: 7 };
      const detail = yield* p.getChangeRequest(r);
      expect([
        detail.additions,
        detail.deletions,
        (yield* p.getChangeRequestSummary!(r)).additions,
      ]).toEqual([2, 1, 2]);
      expect(yield* p.listChangeRequestStats!({ ...r, changeRequests: [r] })).toEqual([
        { repository: "acme/web", number: 7, additions: 2, deletions: 1 },
      ]);
      expect(yield* p.getFileStats!(r)).toEqual({
        files: [{ path: "src/a.ts", additions: 2, deletions: 1 }],
        truncated: false,
      });
      expect(yield* p.getViewer(r)).toBe("reviewer");
      yield* p.runAction({ ...r, action: "merge" });
      expect([readHosts.every((h) => h === selectedHost), mergedHosts]).toEqual([
        true,
        [selectedHost],
      ]);
    }),
  );

  it.effect(
    "reads/retries concrete CI jobs on their project and rejects unsupported or rate-limited jobs",
    () =>
      Effect.gen(function* () {
        const r = {
          cwd: "/repo",
          repository: "target/web",
          host: "gitlab.example.test:8443",
          number: 7,
        };
        const root = `https://${r.host}/gitlab`;
        const job = { name: "test / unit", url: `${root}/fork/team/web/-/jobs/11` };
        const limited = { name: "limited", url: `${root}/target/web/-/jobs/14`, nativeId: "42/14" };
        const rejected = { name: "denied", url: `${root}/target/web/-/jobs/13`, nativeId: "42/13" };
        const commands: Array<{ host: string | undefined; args: ReadonlyArray<string> }> = [];
        let status = "FAILED";
        let jobId = 11;
        const p = yield* makeProvider((input) => {
          const path = input.args[1] ?? "";
          if (path.includes("/jobs/")) {
            commands.push({ host: input.env?.GITLAB_HOST, args: input.args });
            if (path.includes("/14/"))
              return failProc(input, "API rate limit exceeded.", "rate-limited");
            if (path.includes("/13/")) return failProc(input, "Job rejected");
            if (path.endsWith("/retry")) {
              status = "PENDING";
              jobId = 21;
              return jsonOut({ id: 21, status: "pending" });
            }
            return Effect.succeed({
              ...TestSourceControlHost.processOutput("first\nsecond\nthird\n"),
              stdoutTruncated: path.includes("/12/"),
            });
          }
          if (path === "graphql") {
            return jsonOut(
              input.stdin?.includes("stages(first")
                ? {
                    data: {
                      project: {
                        mergeRequest: {
                          headPipeline: {
                            path: "/gitlab/fork/team/web/-/pipelines/9",
                            project: { id: "gid://gitlab/Project/42" },
                            stages: {
                              nodes: [
                                {
                                  name: "test",
                                  status,
                                  jobs: {
                                    nodes: [
                                      {
                                        id: `gid://gitlab/Ci::Build/${jobId}`,
                                        name: "unit",
                                        status,
                                        webPath: `/gitlab/fork/team/web/-/jobs/${jobId}`,
                                      },
                                      {
                                        id: "gid://gitlab/GenericCommitStatus/15",
                                        name: "external",
                                        status: "FAILED",
                                        webPath: "/gitlab/fork/team/web/-/jobs/15",
                                      },
                                    ],
                                  },
                                },
                              ],
                            },
                          },
                        },
                      },
                    },
                  }
                : adminFalse,
            );
          }
          return jsonOut(
            mrJson({
              web_url: `${root}/target/web/-/merge_requests/7`,
              head_pipeline: {
                id: 9,
                project_id: 42,
                status: status.toLowerCase(),
                web_url: `${root}/fork/team/web/-/pipelines/9`,
              },
            }),
          );
        });
        const { checks } = yield* p.getChangeRequestChecks!(r);
        expect(checks).toMatchObject([
          { ...job, status: "failure", nativeId: "42/11" },
          { status: "failure" },
        ]);
        expect(checks[1]).not.toHaveProperty("nativeId");
        const logs = yield* p.getCheckLogs!({
          ...r,
          checks: [
            checks[0]!,
            rejected,
            checks[1]!,
            { name: "bad", url: "https://other.example.test/target/web/-/jobs/11" },
          ],
          tailLines: 2,
        });
        expect(logs[0]).toMatchObject({ log: "second\nthird", truncated: true, detail: null });
        expect(logs.slice(1).every((l) => l.log === null && !("nativeId" in l))).toBe(true);
        const reruns = yield* p.rerunChecks!({ ...r, checks: [checks[0]!, rejected, checks[1]!] });
        expect(reruns.map((i) => i.rerun)).toEqual([true, false, false]);
        expect(commands.every((c) => c.host === r.host)).toBe(true);
        expect(
          yield* Effect.result(p.getCheckLogs!({ ...r, checks: [limited], tailLines: 2 })),
        ).toMatchObject({ _tag: "Failure", failure: { reason: "rate-limited" } });
        expect(yield* Effect.result(p.rerunChecks!({ ...r, checks: [limited] }))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "rate-limited" },
        });
      }),
  );

  it.effect("invalidates MR cache on writes/TTL/forget and answers viewer permissions live", () =>
    Effect.gen(function* () {
      const calls = { detail: 0 };
      const host = { viewerCanMerge: true, isDraft: true };
      const p = yield* makeProvider((input) => {
        const path = input.args[1] ?? "";
        if (input.args[0] === "mr" && input.args.includes("--ready")) {
          host.isDraft = false;
          return Effect.succeed(TestSourceControlHost.processOutput(""));
        }
        if (path === "graphql")
          return jsonOut(
            input.stdin?.includes("adminMergeRequest")
              ? adminFalse
              : {
                  data: {
                    metadata: { enterprise: false },
                    project: { mergeRequests: { nodes: [] } },
                  },
                },
          );
        if (path.includes("/merge_requests/")) {
          calls.detail += 1;
          return jsonOut(
            mrJson({
              iid: Number(/merge_requests\/(\d+)/.exec(path)?.[1] ?? "7"),
              draft: host.isDraft,
              user: { can_merge: host.viewerCanMerge },
            }),
          );
        }
        return jsonOut({ merge_method: "merge", squash_option: "default_off" });
      });
      const sibling = { cwd: "/other", repository: "ACME/Web", host: "GitLab.com", number: 7 };
      const otherRepo = { ...sibling, repository: "acme/api" };
      expect((yield* p.getChangeRequest(ref)).isDraft).toBe(true);
      expect((yield* p.getChangeRequest(sibling)).isDraft).toBe(true);
      expect((yield* p.getChangeRequest(otherRepo)).isDraft).toBe(true);
      yield* p.runAction({ ...ref, action: "ready" });
      expect([
        (yield* p.getChangeRequest(sibling)).isDraft,
        (yield* p.getChangeRequest(otherRepo)).isDraft,
      ]).toEqual([false, true]);
      const beforeTtl = calls.detail;
      yield* TestClock.adjust("61 seconds");
      yield* p.getChangeRequest(ref);
      expect(calls.detail).toBe(beforeTtl + 1);
      host.viewerCanMerge = false;
      expect((yield* p.getViewerPermissions(ref)).actions).not.toContain("merge");
      host.viewerCanMerge = true;
      expect((yield* p.getViewerPermissions(ref)).actions).toContain("merge");
      yield* p.forgetChangeRequestReads!({ repository: "ACME/web", number: 7 });
      yield* p.getChangeRequestChecks!(ref);
      expect(calls.detail).toBe(beforeTtl + 4);
    }),
  );

  it.effect(
    "separates overview vs file threads, detects outdated diffs, fails unauthenticated activity, and keeps core activity on optional failures",
    () =>
      Effect.gen(function* () {
        const refs = { base_sha: "b2", start_sha: "s2", head_sha: "h2" };
        const note = (id: number, body: string) => ({
          id,
          body,
          created_at: "2026-07-01T00:00:00Z",
          author: null,
        });
        const baseAnswer = (path: string, stdin?: string) => {
          if (path.includes("/notes?")) return jsonOut([note(42, "Keep"), note(10, "Overview")]);
          if (path.includes("/commits?"))
            return jsonOut([
              { id: "abc", title: "Commit", committed_date: "2026-07-01T00:00:00Z" },
            ]);
          if (path.includes("/discussions?"))
            return jsonOut([
              { id: "ov", notes: [{ ...note(10, "Overview"), resolvable: true, resolved: false }] },
              {
                id: "cur",
                notes: [
                  {
                    ...note(20, "Line"),
                    resolvable: true,
                    resolved: false,
                    position: {
                      position_type: "text",
                      new_path: "a.ts",
                      old_path: "a.ts",
                      new_line: 3,
                      old_line: null,
                      ...refs,
                    },
                  },
                ],
              },
              {
                id: "old",
                notes: [
                  {
                    ...note(21, "Old"),
                    resolvable: true,
                    resolved: false,
                    position: {
                      position_type: "text",
                      new_path: "a.ts",
                      old_path: "a.ts",
                      new_line: 3,
                      old_line: null,
                      ...refs,
                      head_sha: "h1",
                    },
                  },
                ],
              },
            ]);
          if (path === "graphql")
            return jsonOut(
              stdin?.includes("adminMergeRequest")
                ? adminFalse
                : {
                    data: {
                      currentUser: { username: "j" },
                      project: {
                        mergeRequest: {
                          awardEmoji: { nodes: [] },
                          notes: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                        },
                      },
                    },
                  },
            );
          return jsonOut(mrJson({ diverged_commits_count: 3, diff_refs: refs }));
        };

        const ok = yield* makeProvider((i) => baseAnswer(i.args[1] ?? "", i.stdin));
        assert.strictEqual((yield* ok.getChangeRequest(ref)).behindBy, 3);
        const act = yield* ok.getChangeRequestActivity(ref);
        expect(act.reviewThreads.map((t) => [t.id, t.isOutdated])).toEqual([
          ["cur", false],
          ["old", true],
        ]);
        expect(act.overviewThreads?.map((t) => t.id)).toEqual(["ov"]);

        const unauth = yield* makeProvider((i) =>
          (i.args[1] ?? "").includes("/notes?")
            ? failProc(i, "401 Unauthorized", "authentication")
            : baseAnswer(i.args[1] ?? "", i.stdin),
        );
        expect(yield* Effect.result(unauth.getChangeRequestActivity(ref))).toMatchObject({
          _tag: "Failure",
          failure: { reason: "unauthenticated" },
        });

        const partial = yield* makeProvider((i) =>
          (i.args[1] ?? "").includes("/discussions?") ||
          i.args[1] === "graphql" ||
          (i.args[1] ?? "").includes("/merge_requests/7?")
            ? failProc(i, "down")
            : baseAnswer(i.args[1] ?? "", i.stdin),
        );
        const pAct = yield* partial.getChangeRequestActivity(ref);
        expect([pAct.comments.length, pAct.commits.length, pAct.commentsTruncated]).toEqual([
          2,
          1,
          true,
        ]);
      }),
  );

  it.effect(
    "uses GraphQL list/decisions when supported, falls back to REST on unreadable version, and tolerates failed state reads",
    () =>
      Effect.gen(function* () {
        const listing = {
          cwd: "/w",
          repository: "acme/web",
          host: "gitlab.com",
          state: "open" as const,
          involvement: "all" as const,
          viewer: "j",
          limit: 2,
        };
        const transports: string[] = [];
        let vReads = 0;
        const makeWith = (version: string | "fail", stateFail = false) =>
          makeProvider((i) => {
            const path = i.args[1] ?? "";
            if (path === "graphql" && i.stdin?.includes("metadata { version }")) {
              vReads++;
              return version === "fail"
                ? failProc(i, "no ver")
                : jsonOut({ data: { metadata: { version } } });
            }
            if (path === "graphql" && i.stdin?.includes("pageInfo")) {
              transports.push("graphql");
              return jsonOut({
                data: {
                  metadata: { enterprise: false },
                  project: {
                    mergeRequests: {
                      pageInfo: { hasNextPage: true, endCursor: "c1" },
                      nodes: [
                        {
                          iid: "7",
                          title: "MR 7",
                          webUrl: "https://gitlab.com/acme/web/-/merge_requests/7",
                          state: "opened",
                          draft: false,
                          createdAt: "2026-07-01T00:00:00Z",
                          updatedAt: "2026-07-02T00:00:00Z",
                          sourceBranch: "f",
                          targetBranch: "main",
                          conflicts: false,
                          approved: false,
                          approvedBy: { nodes: [] },
                          reviewers: {
                            nodes: [
                              {
                                username: "j",
                                mergeRequestInteraction: { reviewState: "REQUESTED_CHANGES" },
                              },
                            ],
                          },
                        },
                        {
                          iid: "8",
                          title: "MR 8",
                          webUrl: "https://gitlab.com/acme/web/-/merge_requests/8",
                          state: "opened",
                          draft: false,
                          createdAt: "2026-07-01T00:00:00Z",
                          updatedAt: "2026-07-02T00:00:00Z",
                          sourceBranch: "f2",
                          targetBranch: "main",
                          conflicts: false,
                          approved: false,
                          approvedBy: { nodes: [] },
                        },
                      ],
                    },
                  },
                },
              });
            }
            if (path === "graphql" && i.stdin?.includes("metadata { enterprise }"))
              return stateFail
                ? failProc(i, "states down")
                : jsonOut({
                    data: {
                      metadata: { enterprise: true },
                      project: {
                        mergeRequests: {
                          nodes: [
                            {
                              iid: "7",
                              approved: true,
                              approvedBy: { nodes: [{ username: "j" }] },
                              headPipeline: { status: "FAILED" },
                            },
                          ],
                        },
                      },
                    },
                  });
            if (path.includes("/merge_requests?")) {
              transports.push("rest");
              return jsonOut([mrJson()]);
            }
            return jsonOut(mrJson());
          });
        const gql = yield* makeWith("17.9.0");
        const listed = yield* gql.listChangeRequests(listing);
        expect([listed.resumeAfter, listed.items[0]?.reviewDecision]).toEqual([
          "c1",
          "changes-requested",
        ]);
        const badVer = yield* makeWith("fail");
        vReads = 0;
        yield* badVer.listChangeRequests(listing);
        yield* badVer.listChangeRequests(listing);
        expect([transports, vReads]).toEqual([["graphql", "rest", "rest"], 1]);
        const noStates = yield* makeWith("fail", true);
        expect(
          (yield* noStates.listChangeRequests(listing)).items[0]?.reviewDecision,
        ).toBeUndefined();
      }),
  );
});
