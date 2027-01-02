import { afterEach, assert, describe, expect, it, vi } from "@effect/vitest";
import { VcsProcessExitError } from "@cheche/contracts";
import type * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";

const mockedExecute = vi.fn<SourceControlHost.SourceControlHost["Service"]["process"]["run"]>();

const failCommand = (
  input: SourceControlHost.SourceControlProcessInput,
  detail: string,
  failureKind: "command-failed" | "not-found" = "command-failed",
) => {
  input.classifyFailure?.(detail);
  return Effect.fail(
    new VcsProcessExitError({
      operation: input.operation,
      command: input.command,
      cwd: input.cwd,
      exitCode: 1,
      detail,
      failureKind,
    }),
  );
};

const layer = it.layer(
  GitLabPullRequestCli.layer.pipe(
    Layer.provide(GitLabCli.layer),
    Layer.provide(TestSourceControlHost.layer({ process: { run: mockedExecute } })),
    Layer.provide(FileSystem.layerNoop({})),
  ),
);

const output = (stdout: string, stdoutTruncated = false, stdoutInvalidUtf8 = false) => ({
  ...TestSourceControlHost.processOutput(stdout),
  stdoutTruncated,
  stdoutInvalidUtf8,
});
const json = (value: unknown) => Effect.succeed(output(JSON.stringify(value)));
const ref = { cwd: "/w", repository: "acme/web" };
const mrRef = { ...ref, number: 7 };
const listBase = {
  ...ref,
  state: "open" as const,
  involvement: "all" as const,
  viewer: "bilal",
  limit: 10,
};
const author = { id: 1, username: "bilal" };
const reviewer = { id: 5, username: "octocat" };

const mergeRequests = (count: number, firstNumber: number) =>
  Array.from({ length: count }, (_, i) => ({
    iid: firstNumber + i,
    title: `Merge request ${firstNumber + i}`,
    web_url: `https://gitlab.com/acme/web/-/merge_requests/${firstNumber + i}`,
    source_branch: "feat/page",
    target_branch: "main",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-02T00:00:00Z",
  }));

const diffPage = (firstIndex: number, count = 100) =>
  JSON.stringify(
    Array.from({ length: count }, (_, i) => ({
      old_path: `src/${firstIndex + i}.ts`,
      new_path: `src/${firstIndex + i}.ts`,
      diff: "@@ -1 +1 @@\n-a\n+b\n",
    })),
  );

const mergeRequestJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    iid: 7,
    title: "Merge request 7",
    web_url: "https://gitlab.com/acme/web/-/merge_requests/7",
    source_branch: "feat/page",
    target_branch: "main",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-07-02T00:00:00Z",
    author,
    ...overrides,
  });

const sourceBranchJson = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    data: {
      project: {
        mergeRequest: {
          state: "merged",
          sourceBranch: "feat/page",
          diffHeadSha: "head",
          sourceProject: { fullPath: "acme/web" },
          userPermissions: { removeSourceBranch: true },
          ...overrides,
        },
      },
    },
  });

const graphqlListPage = (
  numbers: ReadonlyArray<number>,
  pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null },
) =>
  JSON.stringify({
    data: {
      metadata: { enterprise: true },
      project: {
        mergeRequests: {
          pageInfo,
          nodes: numbers.map((n) => ({
            iid: String(n),
            title: `Merge request ${n}`,
            webUrl: `https://gitlab.com/acme/web/-/merge_requests/${n}`,
            createdAt: "2026-07-01T00:00:00Z",
            updatedAt: "2026-07-02T00:00:00Z",
            sourceBranch: "feat/page",
            targetBranch: "main",
            approved: true,
            approvedBy: { nodes: [{ username: "julius" }] },
          })),
        },
      },
    },
  });

const labelPermission = output(
  JSON.stringify({
    data: { project: { mergeRequest: { userPermissions: { adminMergeRequest: false } } } },
  }),
);
const callAt = (index: number) => {
  const call = mockedExecute.mock.calls[index];
  assert.isDefined(call);
  return call[0];
};
const argsOfCall = (index: number) => callAt(index).args;
const graphqlRequestOf = (index: number) =>
  JSON.parse(callAt(index).stdin ?? "{}") as {
    readonly query: string;
    readonly variables: Record<string, unknown>;
  };

afterEach(() => {
  mockedExecute.mockReset();
});

layer("GitLabPullRequestCli.layer", (it) => {
  it.effect("batches approval reads at GitLab's page limit and passes GITLAB_HOST", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation(({ stdin }) => {
        const { variables } = JSON.parse(stdin ?? "{}");
        return json({
          data: {
            metadata: { enterprise: true },
            project: {
              mergeRequests: {
                nodes: variables.iids.map((iid: string) => ({
                  iid,
                  approved: true,
                  approvedBy: { nodes: [{ username: "reviewer" }] },
                })),
              },
            },
          },
        });
      });
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      expect(yield* cli.getListStates({ ...ref, host: "gitlab.internal", numbers: [] })).toEqual(
        new Map(),
      );
      expect(mockedExecute).not.toHaveBeenCalled();
      const decisions = yield* cli.getListStates({
        ...ref,
        host: "gitlab.internal",
        numbers: Array.from({ length: 101 }, (_, i) => i + 1),
      });
      expect(decisions.size).toBe(101);
      expect(decisions.get(101)).toEqual({ reviewDecision: "approved", checksState: null });
      expect(callAt(0).env?.GITLAB_HOST).toBe("gitlab.internal");
      expect([0, 1].map((i) => JSON.parse(callAt(i).stdin ?? "{}").variables.iids.length)).toEqual([
        100, 1,
      ]);
      expect(argsOfCall(0)).toEqual([
        "api",
        "graphql",
        "--method",
        "POST",
        "--input",
        "-",
        "--header",
        "Content-Type: application/json",
      ]);
    }),
  );

  it.effect("lists via GraphQL with scoped filters and walks cursor pages", () =>
    Effect.gen(function* () {
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      mockedExecute.mockReturnValue(
        Effect.succeed(output(graphqlListPage([1], { hasNextPage: false, endCursor: null }))),
      );
      yield* cli.listMergeRequests({
        ...listBase,
        query: " page ",
        graphql: true,
        cursor: {
          updatedBefore: "2026-07-03T00:00:00Z",
          delivered: 10,
          resumeAfter: "eyJpZCI6IjEifQ",
        },
        filters: {
          labels: [["bug"], ["size:S", "size:XS"]],
          excludedLabels: ["wontfix"],
          author: "octocat",
          draft: "hide",
          review: "changes-requested",
        },
      });
      expect(graphqlRequestOf(0).variables).toEqual({
        fullPath: "acme/web",
        first: 10,
        after: "eyJpZCI6IjEifQ",
        state: "opened",
        authorUsername: "octocat",
        search: "page",
        labels: ["bug"],
        draft: false,
        reviewStates: ["REQUESTED_CHANGES"],
        notLabels: ["wontfix"],
      });
      yield* cli.listMergeRequests({
        ...listBase,
        involvement: "reviewing",
        graphql: true,
        filters: { review: "changes-requested" },
      });
      expect(graphqlRequestOf(1).variables).not.toHaveProperty("reviewStates");

      mockedExecute.mockReset();
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(output(graphqlListPage([1, 2], { hasNextPage: true, endCursor: "c1" }))),
        )
        .mockReturnValueOnce(
          Effect.succeed(output(graphqlListPage([3], { hasNextPage: true, endCursor: "c2" }))),
        );
      const paged = yield* cli.listMergeRequests({
        ...listBase,
        limit: 3,
        graphql: true,
        filters: { review: "approved" },
      });
      expect(paged).toMatchObject({ truncated: true, cursorAdvance: 3, resumeAfter: "c2" });
      expect(paged.items.map((i) => i.number)).toEqual([1, 2, 3]);
    }),
  );

  it.effect("falls back to REST on initial GraphQL failure but refuses switching mid-cursor", () =>
    Effect.gen(function* () {
      mockedExecute
        .mockReturnValueOnce(json(mergeRequests(1, 1)))
        .mockReturnValueOnce(json({ errors: [{ message: "Field 'search' doesn't exist" }] }))
        .mockReturnValueOnce(json(mergeRequests(1, 1)))
        .mockReturnValueOnce(json({ errors: [] }))
        .mockImplementationOnce((input) => failCommand(input, "glab: HTTP 502 Bad Gateway"))
        .mockReturnValueOnce(json(mergeRequests(1, 2)));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const list = (cursor?: { updatedBefore: string; delivered: number; resumeAfter?: string }) =>
        cli.listMergeRequests({
          ...listBase,
          graphql: cursor?.resumeAfter === undefined,
          ...(cursor ? { cursor } : {}),
        });
      yield* list({ updatedBefore: "2026-07-03T00:00:00Z", delivered: 10 });
      const fellBack = yield* list();
      const resumed = yield* Effect.result(
        list({ updatedBefore: "2026-07-03T00:00:00Z", delivered: 10, resumeAfter: "c1" }),
      );
      const commandFailed = yield* list();
      expect(fellBack).not.toHaveProperty("resumeAfter");
      expect(commandFailed.items.map((i) => i.number)).toEqual([2]);
      expect(resumed).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "GitLabMergeRequestReadError" },
      });
    }),
  );

  it.effect(
    "URL-encodes search queries, resolves !N iids, advances tied cursors, and reads large pages",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
        mockedExecute.mockReturnValueOnce(json([]));
        yield* cli.listMergeRequests({ ...listBase, query: '-a&per_page=1 "b"' });
        const path = argsOfCall(0)[1] ?? "";
        expect(path).toContain("search=-a%26per_page%3D1%20%22b%22");
        expect(path.match(/per_page=/g)?.length).toBe(1);

        mockedExecute.mockReset();
        mockedExecute
          .mockReturnValueOnce(json(mergeRequests(1, 12)))
          .mockReturnValueOnce(
            Effect.succeed(output(graphqlListPage([12], { hasNextPage: false, endCursor: null }))),
          );
        expect(
          (yield* cli.listMergeRequests({ ...listBase, query: " !12 " })).items[0]?.number,
        ).toBe(12);
        expect(argsOfCall(0)[1]).toContain("iids[]=12");
        yield* cli.listMergeRequests({ ...listBase, query: " !12 ", graphql: true });
        expect(graphqlRequestOf(1).variables).toMatchObject({ iids: ["12"] });

        mockedExecute.mockReset();
        mockedExecute
          .mockReturnValueOnce(json(mergeRequests(11, 144)))
          .mockReturnValueOnce(json(mergeRequests(11, 155)));
        const tied = yield* cli.listMergeRequests({
          ...listBase,
          cursor: { updatedBefore: "2026-07-02T00:00:00Z", delivered: 150 },
        });
        expect(tied.items.map((i) => i.number)).toEqual([
          151, 152, 153, 154, 155, 156, 157, 158, 159, 160,
        ]);
        expect(tied.truncated).toBe(true);

        const large = JSON.stringify(
          mergeRequests(100, 1).map((r) => ({ ...r, description: "x".repeat(20_000) })),
        );
        mockedExecute.mockImplementationOnce(({ maxOutputBytes = 1_000_000 }) =>
          Effect.succeed(
            maxOutputBytes >= Buffer.byteLength(large)
              ? output(large)
              : output(large.slice(0, maxOutputBytes), true),
          ),
        );
        expect((yield* cli.listMergeRequests({ ...listBase, limit: 99 })).items).toHaveLength(99);
      }),
  );

  it.effect("keeps the tail of a streamed job trace", () =>
    Effect.gen(function* () {
      mockedExecute.mockImplementationOnce(({ onStdoutChunk }) => {
        const chunk = new Uint8Array(65_536).fill(97);
        for (let i = 0; i < 180; i++) onStdoutChunk?.(chunk);
        const end = new TextEncoder().encode(
          "\r\n2026-07-02T10:00:00.000Z 00O section_start:123:build\r\u001b[0Klast step\r\n" +
            "2026-07-02T10:00:01.000Z 00E 错误\n2026-07-02T10:00:01.001Z 00E+ ❌\r\n",
        );
        onStdoutChunk?.(end.subarray(0, end.length - 4));
        onStdoutChunk?.(end.subarray(end.length - 4));
        return Effect.succeed(output("initial output", true));
      });
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const [result] = yield* cli.readCheckLogs({
        ...ref,
        host: "gitlab.com",
        tailLines: 10,
        checks: [{ name: "build", url: null, nativeId: "9/15" }],
      });
      expect(result).toMatchObject({ log: "last step\n错误 ❌", truncated: true });
    }),
  );

  it.effect.each([
    { action: "merge", autoMerge: "false", mergeMethod: "squash" },
    { action: "enable-auto-merge", autoMerge: "true", mergeMethod: "squash" },
    { action: "merge", autoMerge: "false", mergeMethod: "rebase" },
  ] as const)(
    "$action with $mergeMethod pins the current source SHA",
    ({ action, autoMerge, mergeMethod }) =>
      Effect.gen(function* () {
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
        let currentHeadSha = "current-head";
        mockedExecute.mockImplementation((input) => {
          if (input.args[0] === "mr" && input.args[1] === "rebase") {
            currentHeadSha = "current-head-rebased";
            return Effect.succeed(output(""));
          }
          if (input.args[0] === "api") {
            return Effect.succeed(
              output(
                mergeRequestJson({
                  diff_refs: { base_sha: "base", head_sha: currentHeadSha, start_sha: "start" },
                }),
              ),
            );
          }
          if (
            input.args.includes("--rebase") ||
            input.args[input.args.indexOf("--sha") + 1] !== currentHeadSha
          ) {
            return failCommand(input, "SHA mismatch");
          }
          return Effect.succeed(output(""));
        });
        yield* cli.runMergeRequestAction({ ...mrRef, action, mergeMethod });
        expect(mockedExecute.mock.calls.at(-1)?.[0].args).toEqual([
          "mr",
          "merge",
          "7",
          "--repo",
          "acme/web",
          `--auto-merge=${autoMerge}`,
          "--yes",
          ...(mergeMethod === "squash" ? ["--squash"] : []),
          "--sha",
          currentHeadSha,
        ]);
      }),
  );

  it.effect("pins merges to expectedHeadSha, refuses moved rebase, and strips agent credits", () =>
    Effect.gen(function* () {
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      mockedExecute.mockImplementation(({ args }) =>
        Effect.succeed(
          output(
            args[0] === "api"
              ? mergeRequestJson({
                  diff_refs: { base_sha: "base", head_sha: "pushed-head", start_sha: "start" },
                })
              : "",
          ),
        ),
      );
      yield* cli.runMergeRequestAction({
        ...mrRef,
        action: "merge",
        mergeMethod: "squash",
        expectedHeadSha: "reviewed-head",
      });
      const mergeArgs = mockedExecute.mock.calls.at(-1)?.[0].args ?? [];
      expect(mergeArgs[mergeArgs.indexOf("--sha") + 1]).toBe("reviewed-head");
      mockedExecute.mockClear();
      expect(
        (yield* Effect.flip(
          cli.runMergeRequestAction({
            ...mrRef,
            action: "merge",
            mergeMethod: "rebase",
            expectedHeadSha: "reviewed-head",
          }),
        ))._tag,
      ).toBe("GitLabMutationRefusedError");
      expect(mockedExecute.mock.calls.map(([c]) => c.args[1])).not.toContain("rebase");

      mockedExecute.mockReset();
      mockedExecute.mockImplementation(({ args }) =>
        Effect.succeed(
          output(
            args[1] === "graphql"
              ? JSON.stringify({
                  data: {
                    project: {
                      mergeRequest: {
                        title: "Add thing",
                        squashOnMerge: false,
                        defaultMergeCommitMessage:
                          "Merge\n\nAdd thing\n\nCo-authored-by: Ada <a@x>\nCo-authored-by: Claude <noreply@anthropic.com>",
                        defaultSquashCommitMessage:
                          "Add thing\n\nCo-authored-by: Codex <noreply@openai.com>",
                      },
                    },
                  },
                })
              : args[0] === "api"
                ? mergeRequestJson({
                    diff_refs: { base_sha: "base", head_sha: "head", start_sha: "start" },
                  })
                : "",
          ),
        ),
      );
      yield* cli.runMergeRequestAction({
        ...mrRef,
        action: "merge",
        mergeMethod: "squash",
        removeAgentCreditsOnMerge: true,
      });
      expect(mockedExecute.mock.calls.at(-1)?.[0].args).toEqual([
        "mr",
        "merge",
        "7",
        "--repo",
        "acme/web",
        "--auto-merge=false",
        "--yes",
        "--squash",
        "--sha",
        "head",
        "--message",
        "Merge\n\nAdd thing\n\nCo-authored-by: Ada <a@x>",
        "--squash-message",
        "Add thing",
      ]);
    }),
  );

  it.effect("reverts onto a new branch and cleans it up on failure or interrupt", () =>
    Effect.gen(function* () {
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      const mergeCommit = "dac72fa101758a44b0068a23666559920a74478f";
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(mergeRequestJson({ state: "merged", merge_commit_sha: mergeCommit })),
          ),
        )
        .mockReturnValue(Effect.succeed(output("{}")));
      yield* cli.runMergeRequestAction({ ...mrRef, action: "revert" });
      expect(mockedExecute.mock.calls.map(([c]) => c.args[1])).toEqual([
        "projects/acme%2Fweb/merge_requests/7",
        "projects/acme%2Fweb/repository/branches",
        `projects/acme%2Fweb/repository/commits/${mergeCommit}/revert`,
        "projects/acme%2Fweb/merge_requests",
      ]);

      for (const [failingPath, interrupt] of [
        ["/revert", false],
        ["/merge_requests", false],
        ["/revert", true],
      ] as const) {
        mockedExecute.mockReset();
        mockedExecute.mockImplementation((input) =>
          input.args[1]?.endsWith(failingPath) && input.args.includes("POST")
            ? interrupt
              ? Effect.interrupt
              : failCommand(input, "GitLab rejected the write")
            : Effect.succeed(
                output(
                  mergeRequestJson({
                    state: "merged",
                    merge_commit_sha: null,
                    squash_commit_sha: "abc12345ff",
                  }),
                ),
              ),
        );
        expect(
          (yield* Effect.exit(cli.runMergeRequestAction({ ...mrRef, action: "revert" })))._tag,
        ).toBe("Failure");
        expect(mockedExecute.mock.calls.at(-1)?.[0].args.slice(1, 4)).toEqual([
          "projects/acme%2Fweb/repository/branches/revert-abc12345",
          "--method",
          "DELETE",
        ]);
      }
    }),
  );

  it.effect("sends comment bodies over stdin, never in argv", () =>
    Effect.gen(function* () {
      mockedExecute.mockReturnValueOnce(Effect.succeed(output("")));
      const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
      yield* cli.commentOnMergeRequest({ ...mrRef, body: "true" });
      expect(callAt(0).args).toEqual([
        "api",
        "projects/acme%2Fweb/merge_requests/7/notes",
        "--method",
        "POST",
        "--input",
        "-",
        "--header",
        "Content-Type: application/json",
      ]);
      expect(callAt(0).stdin).toBe('{"body":"true"}');
    }),
  );

  it.effect(
    "pages diffs with 500-only 20-file retry, reads withheld raw diffs, and rejects non-sha commits",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
        mockedExecute
          .mockReturnValueOnce(Effect.succeed(output(diffPage(0, 30))))
          .mockReturnValueOnce(Effect.succeed(output(diffPage(30, 5))));
        const first = yield* cli.getMergeRequestDiff(mrRef);
        const second = yield* cli.getMergeRequestDiff({ ...mrRef, cursor: first.nextCursor! });
        expect(second.nextCursor).toBeNull();
        expect((first.patch + second.patch).match(/^diff --git /gm)).toHaveLength(35);

        mockedExecute.mockReset();
        mockedExecute
          .mockImplementationOnce((input) => failCommand(input, "glab: HTTP 500"))
          .mockReturnValueOnce(Effect.succeed(output(diffPage(20, 20))))
          .mockReturnValueOnce(Effect.succeed(output(diffPage(40, 3))))
          .mockImplementationOnce((input) => failCommand(input, "glab: HTTP 503"));
        const retried = yield* cli.getMergeRequestDiff({ ...mrRef, cursor: "2" });
        const tail = yield* cli.getMergeRequestDiff({ ...mrRef, cursor: retried.nextCursor! });
        expect(retried.patch + tail.patch).toContain("src/30.ts");
        expect(yield* Effect.flip(cli.getMergeRequestDiff(mrRef))).toMatchObject({
          httpStatus: 503,
        });

        mockedExecute.mockReset();
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(
            output(
              "diff --git a/src/a.ts b/src/a.ts\n-a\n+b\ndiff --git a/src/huge.txt b/src/huge.txt\n+one\n",
            ),
          ),
        );
        expect((yield* cli.getMergeRequestDiff({ ...mrRef, path: "src/huge.txt" })).patch).toBe(
          "diff --git a/src/huge.txt b/src/huge.txt\n+one\n",
        );

        mockedExecute.mockReset();
        expect(
          (yield* Effect.flip(
            cli.getMergeRequestDiff({ ...mrRef, commit: "../../merge_requests/8/diffs" }),
          ))._tag,
        ).toBe("GitLabDiffCommitError");
        expect(mockedExecute).not.toHaveBeenCalled();

        mockedExecute
          .mockReturnValueOnce(
            Effect.succeed(
              output(
                mergeRequestJson({ diff_refs: { base_sha: "a", head_sha: "b", start_sha: "a" } }),
              ),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(output("binary\uFFFDcontents", false, true)));
        expect(
          yield* Effect.flip(
            cli.getMergeRequestDiffFileContents({
              ...mrRef,
              changeType: "deleted",
              oldPath: "logo.png",
              newPath: "logo.png",
            }),
          ),
        ).toMatchObject({
          _tag: "GitLabDiffFileContentsUnavailableError",
          reason: "binary",
        });
      }),
  );

  it.effect(
    "reads discussions and submits line-ranged reviews only against the reviewed head",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
        mockedExecute.mockReturnValueOnce(
          json([
            {
              id: "abc123",
              notes: [
                {
                  id: 1,
                  body: "rename",
                  created_at: "2026-07-01T00:00:00Z",
                  resolvable: true,
                  resolved: true,
                  position: {
                    position_type: "text",
                    new_path: "src/a.ts",
                    old_path: "src/a.ts",
                    new_line: 12,
                    old_line: null,
                    base_sha: "base",
                    start_sha: "start",
                    head_sha: "head",
                  },
                },
              ],
            },
            {
              id: "ghi789",
              notes: [
                {
                  id: 4,
                  body: "readme",
                  created_at: "2026-07-01T02:00:00Z",
                  resolvable: true,
                  resolved: false,
                },
              ],
            },
          ]),
        );
        const discussions = yield* cli.listDiscussions(mrRef);
        expect(discussions.overviewFindingIds).toEqual(["4"]);
        expect([...discussions.diffRefsByThreadId]).toEqual([
          ["abc123", { baseSha: "base", startSha: "start", headSha: "head" }],
        ]);

        mockedExecute.mockReset();
        mockedExecute
          .mockReturnValueOnce(
            Effect.succeed(
              output(
                mergeRequestJson({
                  diff_refs: { base_sha: "base", head_sha: "head", start_sha: "start" },
                }),
              ),
            ),
          )
          .mockReturnValueOnce(
            json([
              {
                old_path: "src/a.ts",
                new_path: "src/b.ts",
                renamed_file: true,
                diff: "@@ -8,4 +9,4 @@\n a\n b\n-c\n+d\n+e\n f\n-g\n",
              },
            ]),
          )
          .mockReturnValue(Effect.succeed(output("{}")));
        yield* cli.submitReview({
          ...mrRef,
          verdict: "approve",
          body: "Looks right.",
          comments: [
            {
              path: "src/b.ts",
              oldPath: "src/a.ts",
              position: { kind: "deleted", oldLine: 4 },
              body: "why?",
            },
            {
              path: "src/b.ts",
              oldPath: "src/a.ts",
              startPosition: { kind: "context", oldLine: 9, newLine: 10, side: "right" },
              position: { kind: "added", newLine: 12 },
              body: "block",
            },
          ],
        });
        const fileHash = "e55a8d6c5dd26e72538fd71fb7695dd829c8dab5";
        expect(JSON.parse(callAt(3).stdin ?? "").position).toMatchObject({
          new_line: 12,
          line_range: {
            start: { line_code: `${fileHash}_9_10`, old_line: 9, new_line: 10 },
            end: { line_code: `${fileHash}_11_12`, type: "new", new_line: 12 },
          },
        });
        expect(argsOfCall(4)[1]).toContain("/notes");
        expect(argsOfCall(5)[1]).toContain("/approve");

        mockedExecute.mockReset();
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(
            output(
              mergeRequestJson({
                diff_refs: { base_sha: "base", head_sha: "newer-head", start_sha: "start" },
              }),
            ),
          ),
        );
        const refused = yield* Effect.flip(
          cli.submitReview({
            ...mrRef,
            verdict: "approve",
            body: "ok",
            expectedHeadSha: "reviewed-head",
            comments: [{ path: "src/b.ts", position: { kind: "added", newLine: 12 }, body: "nit" }],
          }),
        );
        expect(refused.message).toContain("newer-head, not reviewed-head");
        expect(mockedExecute).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect(
    "enforces label existence, reviewer preservation, and source-branch deletion safety",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
        mockedExecute.mockImplementation((input) =>
          failCommand(input, "404 Label Not Found", "not-found"),
        );
        expect(
          yield* Effect.flip(cli.setLabels({ ...mrRef, labels: ["bug"], applied: true })),
        ).toMatchObject({ _tag: "GitLabUnknownLabelError", labels: ["bug"] });
        expect(mockedExecute.mock.calls.some(([c]) => c.args.includes("PUT"))).toBe(false);

        mockedExecute.mockReset();
        mockedExecute
          .mockReturnValueOnce(
            Effect.succeed(
              output(mergeRequestJson({ reviewers: [reviewer, { id: 9, username: "hubot" }] })),
            ),
          )
          .mockReturnValueOnce(Effect.succeed(output("{}")));
        yield* cli.setReviewerRequest({ ...mrRef, reviewers: [{ id: "9" }], requested: false });
        expect(JSON.parse(callAt(1).stdin ?? "")).toEqual({ reviewer_ids: [5] });

        mockedExecute.mockReset();
        mockedExecute
          .mockReturnValueOnce(
            Effect.succeed(output(sourceBranchJson({ sourceProject: { fullPath: "fork/web" } }))),
          )
          .mockReturnValueOnce(
            json({
              default: false,
              commit: { id: "head", authored_date: "2026-11-03T20:29:40.000-07:00" },
            }),
          )
          .mockReturnValueOnce(Effect.succeed(output("")));
        yield* cli.runMergeRequestAction({ ...mrRef, action: "delete-branch" });
        expect(argsOfCall(2)).toEqual([
          "api",
          "projects/fork%2Fweb/repository/branches/feat%2Fpage",
          "--method",
          "DELETE",
          "--header",
          "If-Unmodified-Since: Wed, 04 Nov 2026 03:29:40 GMT",
        ]);

        for (const [reason, source, branch] of [
          ["open", { state: "opened" }, undefined],
          ["default-branch", {}, { default: true, commit: { id: "head" } }],
          ["head-changed", {}, { default: false, commit: { id: "newer" } }],
        ] as const) {
          mockedExecute.mockReset();
          mockedExecute.mockReturnValueOnce(Effect.succeed(output(sourceBranchJson(source))));
          if (branch !== undefined) mockedExecute.mockReturnValueOnce(json(branch));
          expect(
            yield* Effect.flip(cli.runMergeRequestAction({ ...mrRef, action: "delete-branch" })),
          ).toMatchObject({
            _tag: "GitLabBranchDeletionRefusedError",
            reason,
          });
          expect(mockedExecute).toHaveBeenCalledTimes(branch === undefined ? 1 : 2);
        }
      }),
  );

  it.effect.each([
    { viewer: "author with push access", username: "bilal", allowed: true },
    { viewer: "target maintainer", username: "octocat", allowed: false },
    {
      viewer: "author on protected branch",
      username: "bilal",
      sourceBranchProtected: true,
      allowed: false,
    },
    {
      viewer: "author on private fork",
      username: "bilal",
      sourceVisibility: "private",
      allowed: false,
    },
    {
      viewer: "host rejecting permission field",
      username: "bilal",
      rejected: true,
      allowed: false,
    },
  ])("computes viewerCanEditMaintainerEdits for $viewer", (row) =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation(({ args }) =>
        Effect.succeed(
          output(
            args[1] === "graphql"
              ? JSON.stringify(
                  row.rejected
                    ? { errors: [{ message: "Field 'pushToSourceBranch' doesn't exist" }] }
                    : {
                        data: {
                          currentUser: { username: row.username },
                          project: {
                            visibility: "public",
                            mergeRequest: {
                              author: { username: "bilal" },
                              userPermissions: { pushToSourceBranch: true },
                              sourceBranchProtected: row.sourceBranchProtected ?? false,
                              sourceProject: { visibility: row.sourceVisibility ?? "public" },
                            },
                          },
                        },
                      },
                )
              : mergeRequestJson({
                  author,
                  source_project_id: 40,
                  target_project_id: 12,
                  allow_collaboration: true,
                }),
          ),
        ),
      );
      const detail =
        yield* (yield* GitLabPullRequestCli.GitLabPullRequestCli).getMergeRequestDetail({
          ...mrRef,
          downstreamChecks: false,
        });
      expect(detail.viewerCanEditMaintainerEdits).toBe(row.allowed);
    }),
  );

  it.effect(
    "reads stage jobs, falls back to pipeline + downstream checks, and batches MR stats",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitLabPullRequestCli.GitLabPullRequestCli;
        const pipeline = {
          id: 9,
          project_id: 12,
          status: "failed",
          web_url: "https://gitlab.com/acme/web/-/pipelines/9",
          source: "merge_request_event",
        };
        const stages = JSON.stringify({
          data: {
            project: {
              mergeRequest: {
                headPipeline: {
                  path: "/acme/web/-/pipelines/9",
                  stages: {
                    nodes: [
                      { name: "build", status: "success", detailedStatus: { label: "passed" } },
                      {
                        name: "deploy",
                        status: "success",
                        jobs: {
                          nodes: [
                            {
                              name: "child-pipeline",
                              status: "SUCCESS",
                              webPath: null,
                              downstreamPipeline: {
                                status: "FAILED",
                                path: "/acme/child/-/pipelines/10",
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
          },
        });
        const setup = (failStages: boolean) =>
          mockedExecute.mockImplementation((input) =>
            input.args[1] === "graphql"
              ? input.stdin?.includes("adminMergeRequest")
                ? Effect.succeed(labelPermission)
                : failStages
                  ? failCommand(input, "graphql unavailable")
                  : Effect.succeed(output(stages))
              : input.args[1]?.includes("/bridges")
                ? json([
                    {
                      name: "child-pipeline",
                      status: "success",
                      downstream_pipeline: {
                        status: "failed",
                        web_url: "https://gitlab.com/acme/child/-/pipelines/10",
                      },
                    },
                  ])
                : Effect.succeed(output(mergeRequestJson({ head_pipeline: pipeline }))),
          );
        setup(false);
        expect(
          (yield* cli.getMergeRequestDetail({
            ...mrRef,
            repository: "group/acme/web",
            downstreamChecks: true,
          })).checks,
        ).toEqual([
          {
            name: "build",
            status: "success",
            description: "passed",
            url: "https://gitlab.com/acme/web/-/pipelines/9",
          },
          {
            name: "deploy / child-pipeline",
            status: "failure",
            description: "Downstream pipeline",
            url: "https://gitlab.com/acme/child/-/pipelines/10",
          },
        ]);
        setup(true);
        expect(
          (yield* cli.getMergeRequestDetail({
            ...mrRef,
            repository: "group/acme/web",
            downstreamChecks: true,
          })).checks,
        ).toEqual([
          {
            name: "Pipeline",
            status: "failure",
            description: "merge_request_event",
            url: "https://gitlab.com/acme/web/-/pipelines/9",
          },
          {
            name: "child-pipeline",
            status: "failure",
            description: "Downstream pipeline",
            url: "https://gitlab.com/acme/child/-/pipelines/10",
          },
        ]);

        mockedExecute.mockReset();
        mockedExecute.mockImplementation((request) => {
          const { fullPath, iids } = JSON.parse(request.stdin ?? "{}").variables as {
            fullPath: string;
            iids: ReadonlyArray<string>;
          };
          return json(
            fullPath === "acme/api"
              ? { errors: [{ message: "Query timed out" }] }
              : {
                  data: {
                    project: {
                      mergeRequests: {
                        nodes: iids
                          .filter((i) => i !== "3")
                          .map((iid) => ({
                            iid,
                            diffStatsSummary: { additions: Number(iid), deletions: 1 },
                          })),
                      },
                    },
                  },
                },
          );
        });
        const stats = yield* cli.listMergeRequestStats({
          cwd: "/w",
          changeRequests: [
            ...Array.from({ length: 150 }, (_, i) => ({ repository: "acme/web", number: i + 1 })),
            { repository: "acme/api", number: 9 },
          ],
        });
        expect(stats).toHaveLength(149);
        expect(stats.some((s) => s.number === 3 || s.repository === "acme/api")).toBe(false);
      }),
  );
});

describe("referenceSearches", () => {
  it("maps numeric, prefixed, and text queries", () => {
    const recent = [
      ["order_by", "updated_at"],
      ["sort", "desc"],
    ];
    expect(GitLabPullRequestCli.referenceSearches(" !12 ")).toEqual([
      { kind: "change-request", params: [["iids[]", "12"]] },
    ]);
    expect(GitLabPullRequestCli.referenceSearches("12", "!")).toEqual([
      { kind: "change-request", params: [["iids[]", "12"]] },
      { kind: "change-request", params: recent },
    ]);
    expect(GitLabPullRequestCli.referenceSearches("crash")).toEqual([
      { kind: "issue", params: [...recent, ["search", "crash"], ["in", "title"]] },
      { kind: "change-request", params: [...recent, ["search", "crash"], ["in", "title"]] },
    ]);
  });
});
