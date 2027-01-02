import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse, type HttpClientRequest } from "effect/http";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import { gitHubViewerPermissions, make } from "./GitHubPullRequestProvider.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

interface RecordedRequest {
  readonly url: string;
  readonly path: string;
  readonly query: string;
  readonly operation: string;
  readonly variables: Readonly<Record<string, unknown>>;
  readonly authorization: string | undefined;
}

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });

const lastPage = { hasNextPage: false, endCursor: null };

const decodeRequest = (request: HttpClientRequest.HttpClientRequest): RecordedRequest => {
  const url = new URL(request.url);
  const raw = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
  const parsed =
    url.pathname.endsWith("/graphql") && raw !== ""
      ? (JSON.parse(raw) as {
          readonly query?: string;
          readonly variables?: Readonly<Record<string, unknown>>;
        })
      : {};
  const query = parsed.query ?? "";
  const operation = query.match(/(?:query|mutation)\s+(\w+)/)?.[1] ?? "";
  return {
    url: request.url,
    path: `${url.pathname}${url.search}`,
    query,
    operation,
    variables: parsed.variables ?? {},
    authorization: request.headers["authorization"],
  };
};

const makeProviderLayer = (respond: (request: RecordedRequest) => Response) => {
  const requests: Array<RecordedRequest> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const recorded = decodeRequest(request);
        requests.push(recorded);
        return HttpClientResponse.fromWeb(request, respond(recorded));
      }),
    ),
  );
  const credentials = Layer.succeed(
    GitHubCredentials.GitHubCredentials,
    GitHubCredentials.GitHubCredentials.of({
      get: (host) =>
        Effect.succeed({
          host,
          token: Redacted.make("test"),
          source: "gh" as const,
          fingerprint: `${host}:test`,
        }),
      saved: () => Effect.succeedNone,
      fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
      invalidate: () => Effect.void,
    }),
  );
  const host = TestSourceControlHost.layer();
  const layer = GitHubPullRequestApi.layer.pipe(
    Layer.provideMerge(GitHubAppAccess.layer),
    Layer.provideMerge(
      GitHubRest.layer.pipe(
        Layer.provideMerge(
          GitHubAppSignIn.layer.pipe(
            Layer.provide(Layer.mergeAll(host, FeatureFlags.layerTest(), http)),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(credentials, http, GitHubQuota.layer, SourceControlRateLimit.layer),
        ),
      ),
    ),
    Layer.provide(host),
    Layer.provide(NodeServices.layer),
  );
  return { layer, requests };
};

const checkRun = (fields: Readonly<Record<string, unknown>>) => ({
  __typename: "CheckRun",
  name: "",
  status: "COMPLETED",
  conclusion: null,
  startedAt: null,
  completedAt: null,
  detailsUrl: null,
  checkSuite: { workflowRun: null },
  ...fields,
});

const coreResponse = (
  pullRequest: Readonly<Record<string, unknown>> = {},
  repository: Readonly<Record<string, unknown>> = {},
  errors?: ReadonlyArray<Readonly<Record<string, unknown>>>,
) => ({
  data: {
    repository: {
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: true,
      autoMergeAllowed: true,
      viewerPermission: "WRITE",
      ...repository,
      pullRequest: {
        number: 7,
        title: "Pull request 7",
        url: "https://github.com/acme/web/pull/7",
        body: "",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: null,
        additions: 1,
        deletions: 1,
        changedFiles: 1,
        mergedAt: null,
        mergeCommit: null,
        mergedBy: null,
        closedAt: null,
        isCrossRepository: true,
        maintainerCanModify: true,
        headRepositoryOwner: { __typename: "User", login: "octocat" },
        headRepository: null,
        headRef: null,
        author: null,
        autoMergeRequest: null,
        headRefName: "feat/page",
        baseRefName: "main",
        headRefOid: "abc123",
        state: "OPEN",
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-02T00:00:00Z",
        viewerCanUpdate: true,
        viewerDidAuthor: false,
        viewerCanUpdateBranch: true,
        baseRef: { compare: { behindBy: 0 } },
        reviewRequests: { nodes: [] },
        labels: { nodes: [] },
        commits: {
          nodes: [
            {
              commit: {
                statusCheckRollup: {
                  contexts: { nodes: [], pageInfo: lastPage },
                },
              },
            },
          ],
        },
        ...pullRequest,
      },
    },
  },
  ...(errors === undefined ? {} : { errors }),
});

const headsResponse = (isCrossRepository: boolean, owner: string) => ({
  data: {
    repository: {
      pullRequests: {
        pageInfo: lastPage,
        nodes: [
          {
            number: 7,
            headRefOid: "abc123",
            isCrossRepository,
            headRepositoryOwner: { __typename: "User", login: owner },
          },
        ],
      },
    },
  },
});

const row = (
  repository: string,
  overrides: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> => ({
  id: `pr-${repository}-1`,
  number: 1,
  title: "Change",
  url: `https://github.com/${repository}/pull/1`,
  author: null,
  headRefName: "feature",
  baseRefName: "main",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
  reviewDecision: null,
  latestReviews: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  mergedAt: null,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  reviewRequests: { nodes: [] },
  labels: { nodes: [] },
  commits: { nodes: [] },
  statusCheckRollup: null,
  repository: { nameWithOwner: repository },
  ...overrides,
});

const unresolvedPullRef = {
  type: "NOT_FOUND",
  message: "Could not resolve head ref 'refs/pull/7/head'.",
  path: ["repository", "pullRequest", "baseRef", "compare"],
};

it.effect("maps credential verification failures without relabeling operation failures", () => {
  let verificationFails = true;
  let operations = 0;
  const { layer } = makeProviderLayer(() =>
    verificationFails
      ? json({ message: "Unavailable" }, { status: 500 })
      : json({ id: 123, login: "viewer" }),
  );
  return Effect.gen(function* () {
    const provider = yield* make;
    const verify = provider.withVerifiedCredential;
    expect(verify).toBeDefined();
    const input = { cwd: "/w", host: "github.com" };
    const operation = () =>
      Effect.sync(() => {
        operations++;
      }).pipe(Effect.andThen(Effect.fail("operation-failed")));
    expect(yield* verify!(input, operation).pipe(Effect.flip)).toMatchObject({
      _tag: "PullRequestProviderError",
      operation: "routeIdentity",
    });
    expect(operations).toBe(0);
    verificationFails = false;
    expect(yield* verify!(input, operation).pipe(Effect.flip)).toBe("operation-failed");
    expect(operations).toBe(1);
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  { status: 403, errors: undefined, reason: "forbidden" },
  { status: 503, errors: undefined, reason: "failed" },
  { status: 200, errors: [{ type: "FORBIDDEN", message: "Forbidden" }], reason: "forbidden" },
])("classifies GitHub response $status as $reason", ({ status, errors, reason }) => {
  const { layer } = makeProviderLayer(() =>
    errors === undefined
      ? json({ message: "Error" }, { status })
      : json({ data: null, errors }, { status }),
  );
  return Effect.gen(function* () {
    const provider = yield* make;
    const error = yield* provider
      .getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      })
      .pipe(Effect.flip);
    expect(error.reason).toBe(reason);
  }).pipe(Effect.provide(layer));
});

describe("gitHubViewerPermissions", () => {
  it("offers everything to a viewer who can write to the repository", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: true,
        canDeleteBranch: true,
        canTriage: true,
        canUpdate: true,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [
        "delete-branch",
        "merge",
        "enable-auto-merge",
        "disable-auto-merge",
        "revert",
        "approve-workflows",
        "ready",
        "draft",
        "close",
        "reopen",
      ],
      comment: true,
      resolve: true,
      stackRebase: true,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: true,
      labels: true,
    });
  });

  it("leaves a passer-by on a repository they can only read nothing but the review", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: false,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [],
      comment: true,
      resolve: false,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: false,
      labels: false,
    });
  });

  it("keeps an author's own pull request theirs to close, with read access and no more", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: true,
        didAuthor: true,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: ["ready", "draft", "close", "reopen"],
      comment: true,
      resolve: true,
      verdicts: ["comment"],
      requestReviewers: false,
      labels: false,
    });
  });

  it.effect("uses the permissions carried by the core read without a second request", () => {
    const { layer } = makeProviderLayer((request) =>
      json(
        coreResponse(
          {
            isCrossRepository: true,
            headRepositoryOwner: null,
            baseRef: { compare: null },
          },
          {
            viewerPermission: "READ",
            squashMergeAllowed: request.authorization !== "Bearer restricted",
          },
          [unresolvedPullRef],
        ),
      ),
    );
    return Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(detail.viewerPermissions).toEqual({
        maintainerEdits: false,
        actions: ["ready", "draft", "close", "reopen"],
        comment: true,
        resolve: false,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: false,
        labels: false,
      });
      expect(detail.workflowApprovalsRequired).toBeUndefined();
      expect(detail.checks).toContainEqual({
        name: "Workflow approval status",
        status: "action-required",
        description: "GitHub could not determine whether workflows are awaiting approval.",
        url: null,
        placeholder: true,
      });
      for (const fingerprint of ["broad", "restricted", "broad"]) {
        const scoped = yield* provider
          .getChangeRequest({
            cwd: "/w",
            repository: "acme/web",
            host: "github.com",
            number: 7,
          })
          .pipe(
            Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
              host: "github.com",
              token: Redacted.make(fingerprint),
              credentialFingerprint: fingerprint,
            }),
          );
        expect(scoped.mergeCapabilities.squash).toBe(fingerprint !== "restricted");
      }
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps fork workflows awaiting approval out of the passing state", () => {
    const { layer } = makeProviderLayer((request) => {
      if (request.operation === "PullRequestCore") {
        return json(
          coreResponse({
            isCrossRepository: true,
            headRepositoryOwner: { __typename: "User", login: "octocat" },
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        nodes: [
                          checkRun({
                            name: "manual gate",
                            conclusion: "ACTION_REQUIRED",
                            detailsUrl: "https://example.com/manual-gate",
                          }),
                          checkRun({ name: "build", conclusion: "SUCCESS" }),
                        ],
                        pageInfo: lastPage,
                      },
                    },
                  },
                },
              ],
            },
          }),
        );
      }
      if (request.operation === "PullRequestHeads") {
        return json(headsResponse(true, "octocat"));
      }
      if (request.path.includes("status=action_required")) {
        return json({
          workflow_runs: [
            {
              id: 123,
              name: "contributor tests",
              html_url: "https://github.com/acme/web/actions/runs/123",
              pull_requests: [{ number: 7 }],
            },
          ],
        });
      }
      return json({ workflow_runs: [] });
    });
    return Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      const readChecks = provider.getChangeRequestChecks;
      expect(readChecks).toBeDefined();
      expect(
        yield* readChecks!({ cwd: "/w", repository: "acme/web", host: "github.com", number: 7 }),
      ).toEqual({ state: detail.state, checks: detail.checks, workflowApprovalsRequired: 1 });
      expect(detail.workflowApprovalsRequired).toBe(1);
      expect(detail.checks).toEqual([
        {
          name: "manual gate",
          status: "action-required",
          description: null,
          url: "https://example.com/manual-gate",
        },
        {
          name: "build",
          status: "success",
          description: null,
          url: null,
        },
        {
          name: "contributor tests",
          status: "action-required",
          description: "A maintainer must approve this workflow before it can run.",
          url: "https://github.com/acme/web/actions/runs/123",
        },
      ]);
    }).pipe(Effect.provide(layer));
  });
});

it.effect("adds unstarted same-repository workflow runs as pending, not as approvals", () => {
  const { layer } = makeProviderLayer((request) => {
    if (request.operation === "PullRequestCore") {
      return json(
        coreResponse({
          isCrossRepository: false,
          headRepositoryOwner: { __typename: "User", login: "acme" },
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: {
                      nodes: [
                        checkRun({ name: "CodeRabbit", conclusion: "SKIPPED" }),
                        checkRun({
                          name: "lint",
                          status: "IN_PROGRESS",
                          detailsUrl: "https://github.com/acme/web/actions/runs/201/job/1",
                        }),
                      ],
                      pageInfo: lastPage,
                    },
                  },
                },
              },
            ],
          },
        }),
      );
    }
    if (request.operation === "PullRequestHeads") {
      return json(headsResponse(false, "acme"));
    }
    if (request.path.includes("status=action_required")) {
      return json({ workflow_runs: [] });
    }
    return json({
      workflow_runs: [
        {
          id: 201,
          name: "Lint",
          html_url: "https://github.com/acme/web/actions/runs/201",
          status: "in_progress",
          pull_requests: [],
        },
        {
          id: 202,
          name: "CI",
          html_url: "https://github.com/acme/web/actions/runs/202",
          status: "queued",
          pull_requests: [],
        },
      ],
    });
  });
  return Effect.gen(function* () {
    const provider = yield* make;
    const detail = yield* provider.getChangeRequest({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });

    expect(detail.workflowApprovalsRequired).toBe(0);
    expect(detail.checks).toEqual([
      { name: "CodeRabbit", status: "skipped", description: null, url: null },
      {
        name: "lint",
        status: "pending",
        description: null,
        url: "https://github.com/acme/web/actions/runs/201/job/1",
      },
      {
        name: "CI",
        status: "pending",
        description: "This workflow run has not finished.",
        url: "https://github.com/acme/web/actions/runs/202",
      },
    ]);
  }).pipe(Effect.provide(layer));
});

describe("getViewerPermissions", () => {
  it.effect("answers access and update-branch from the one detail read", () => {
    const { layer, requests } = makeProviderLayer(() =>
      json(
        coreResponse({
          baseRef: { compare: { behindBy: 3 } },
          viewerCanUpdateBranch: true,
        }),
      ),
    );
    return Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(permissions.actions).toContain("merge");
      expect(permissions.actions).toContain("update-branch");
      expect(permissions.updateMethods).toEqual(["merge", "rebase"]);
      expect(requests.map((request) => request.operation)).toEqual(["PullRequestCore"]);
    }).pipe(Effect.provide(layer));
  });
});

describe("getChangeRequestActivity", () => {
  const retryAt = 1_900_000_000_000;
  const emptyActivity = {
    data: {
      repository: {
        pullRequest: {
          author: null,
          comments: { nodes: [], pageInfo: lastPage },
          reviews: { nodes: [], pageInfo: lastPage },
          commits: { nodes: [] },
        },
      },
    },
  };
  const readActivity = Effect.gen(function* () {
    const provider = yield* make;
    return yield* provider.getChangeRequestActivity({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });
  });

  it.effect.each(["rate limit", "rate-limit pause"] as const)(
    "fails rate-limited when the review-thread read hits a %s",
    (mode) => {
      const { layer } = makeProviderLayer((request) => {
        if (request.operation === "PullRequestActivity") return json(emptyActivity);
        return json(
          { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] },
          {
            headers: {
              "x-ratelimit-resource": "graphql",
              "x-ratelimit-limit": "5000",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(retryAt / 1000),
            },
          },
        );
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(retryAt - 60_000);
        if (mode === "rate-limit pause") {
          // First request records the pause under this credential's graphql quota.
          yield* Effect.flip(readActivity);
        }
        const failure = yield* Effect.flip(readActivity);
        expect(failure).toMatchObject({
          reason: "rate-limited",
          retryAt,
          rateLimitResource: "graphql",
        });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "keeps activity with truncated threads when the review-thread read fails otherwise",
    () => {
      const { layer } = makeProviderLayer((request) =>
        request.operation === "PullRequestActivity"
          ? json(emptyActivity)
          : json({ message: "Server Error" }, { status: 500 }),
      );
      return readActivity.pipe(
        Effect.map((activity) => {
          expect(activity.reviewThreads).toEqual([]);
          expect(activity.reviewThreadsTruncated).toBe(true);
        }),
        Effect.provide(layer),
      );
    },
  );
});

describe("listChangeRequests", () => {
  it.effect("counts a team review request as the viewer's only on search rows", () => {
    const teamOnly = row("acme/web", {
      reviewRequests: {
        nodes: [
          { requestedReviewer: { __typename: "User", login: "someone-else" } },
          { requestedReviewer: { __typename: "Team", slug: "platform", name: "Platform" } },
        ],
      },
    });
    const list = (continues: boolean, involvement: "all" | "reviewing") => {
      const { layer } = makeProviderLayer((request) => {
        if (request.operation === "PullRequestSearch") {
          return continues
            ? json({ data: { search: { pageInfo: lastPage, nodes: [teamOnly] } } })
            : json({ message: "Bad gateway" }, { status: 502 });
        }
        return json({
          data: {
            repository: {
              pullRequests: { pageInfo: lastPage, nodes: [teamOnly] },
            },
          },
        });
      });
      return make.pipe(
        Effect.flatMap((provider) =>
          provider.listChangeRequests({
            cwd: "/w",
            host: "github.com",
            repository: "acme/web",
            state: "open",
            involvement,
            viewer: "Viewer",
            limit: 50,
          }),
        ),
        Effect.provide(layer),
      );
    };
    return Effect.gen(function* () {
      const searched = yield* list(true, "reviewing");
      expect(searched.items[0]!.reviewRequestLogins).toEqual(["someone-else", "Viewer"]);
      const all = yield* list(true, "all");
      expect(all.items[0]!.reviewRequestLogins).toEqual(["someone-else"]);
      // The listing fallback keeps any team's request; it cannot say the team is the viewer's.
      const listed = yield* list(false, "reviewing");
      expect(listed.items[0]!.reviewRequestLogins).toEqual(["someone-else"]);
    });
  });
});

describe("listChangeRequestsAcross", () => {
  const across = {
    cwd: "/w",
    host: "github.com",
    repositories: ["acme/web", "acme/docs"],
    state: "open" as const,
    involvement: "all" as const,
    viewer: "viewer",
    limit: 50,
  };
  const providerAnswering = (input: {
    readonly pages: Array<{
      readonly repositories: ReadonlyArray<string>;
      readonly truncated: boolean;
    }>;
    readonly covered: (repository: string, authorization: string | undefined) => boolean;
    readonly checks?: Array<string>;
  }) => {
    const { layer } = makeProviderLayer((request) => {
      const search = String(request.variables["q"] ?? "");
      if (search.includes("is:open")) {
        const page = input.pages.shift()!;
        return json({
          data: {
            search: {
              pageInfo: { hasNextPage: page.truncated, endCursor: page.truncated ? "next" : null },
              nodes: page.repositories.map((repository) => row(repository)),
            },
          },
        });
      }
      const repository = /repo:(\S+)/.exec(search)![1]!;
      input.checks?.push(repository);
      return json({
        data: {
          search: {
            pageInfo: lastPage,
            nodes: input.covered(repository, request.authorization) ? [row(repository)] : [],
          },
        },
      });
    });
    return { layer };
  };

  it.effect("believes silence about a repository search covers, and checks it once", () => {
    const checks: Array<string> = [];
    const { layer } = providerAnswering({
      pages: [
        { repositories: ["acme/web"], truncated: false },
        { repositories: ["acme/web"], truncated: false },
      ],
      covered: () => true,
      checks,
    });
    return Effect.gen(function* () {
      const read = (yield* make).listChangeRequestsAcross!;
      expect((yield* read(across)).unresolved).toEqual([]);
      expect((yield* read(across)).unresolved).toEqual([]);
      expect(checks).toEqual(["acme/docs"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("leaves a repository search does not cover to be read on its own", () => {
    const { layer } = providerAnswering({
      pages: [{ repositories: ["acme/web"], truncated: false }],
      covered: (repository) => repository !== "acme/docs",
    });
    return Effect.gen(function* () {
      const read = (yield* make).listChangeRequestsAcross!;
      expect((yield* read(across)).unresolved).toEqual(["acme/docs"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("vouches for no silent repository in a truncated first slice", () => {
    const { layer } = providerAnswering({
      pages: [{ repositories: ["acme/web"], truncated: true }],
      covered: () => true,
    });
    return Effect.gen(function* () {
      const read = (yield* make).listChangeRequestsAcross!;
      expect((yield* read(across)).unresolved).toEqual(["acme/docs"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("isolates negative search coverage by credential fingerprint", () => {
    const checks: Array<string> = [];
    const { layer } = providerAnswering({
      pages: [
        { repositories: ["acme/web"], truncated: false },
        { repositories: ["acme/web"], truncated: false },
      ],
      covered: (_repository, authorization) => authorization === "Bearer full-access-token",
      checks,
    });
    return Effect.gen(function* () {
      const read = (yield* make).listChangeRequestsAcross!;
      const readWith = (fingerprint: string) =>
        read(across).pipe(
          Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
            host: "github.com",
            token: Redacted.make(fingerprint),
            credentialFingerprint: fingerprint,
          }),
        );

      expect((yield* readWith("restricted-token")).unresolved).toEqual(["acme/docs"]);
      expect((yield* readWith("full-access-token")).unresolved).toEqual([]);
      expect(checks).toEqual(["acme/docs", "acme/docs"]);
    }).pipe(Effect.provide(layer));
  });
});
