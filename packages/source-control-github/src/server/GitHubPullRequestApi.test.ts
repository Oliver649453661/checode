import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, assert, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import { KnownWorkflowRuns, makeChecksRevalidator } from "./gitHubConditionalChecks.ts";
import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const json = (value: unknown, headers: Readonly<Record<string, string>> = {}, status = 200) =>
  Effect.succeed(output(encodeJson(value), false, false, headers, status));

const appSignedOut = (http: Layer.Layer<HttpClient.HttpClient>) =>
  GitHubAppSignIn.layer.pipe(
    Layer.provide(Layer.mergeAll(TestSourceControlHost.layer(), FeatureFlags.layerTest(), http)),
  );

const refusedReviewer = {
  type: "FORBIDDEN",
  message: "Resource not accessible by integration",
  path: ["repository", "pullRequest", "reviewRequests", "nodes", 0, "requestedReviewer"],
};
const pullRequestInput = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
const lastPage = { hasNextPage: false, endCursor: null };

const coreResponse = (pullRequest: Readonly<Record<string, unknown>> = {}) => ({
  data: {
    repository: {
      mergeCommitAllowed: true,
      squashMergeAllowed: false,
      rebaseMergeAllowed: true,
      autoMergeAllowed: true,
      viewerPermission: "WRITE",
      pullRequest: {
        number: 7,
        title: "Pull request 7",
        url: "https://github.com/acme/web/pull/7",
        body: "",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "BLOCKED",
        reviewDecision: null,
        additions: 0,
        deletions: 0,
        changedFiles: 0,
        mergedAt: null,
        mergeCommit: null,
        mergedBy: null,
        closedAt: null,
        isCrossRepository: false,
        maintainerCanModify: true,
        headRepositoryOwner: null,
        headRepository: null,
        headRef: null,
        author: null,
        autoMergeRequest: null,
        headRefName: "feature",
        baseRefName: "main",
        headRefOid: "abc123",
        state: "OPEN",
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-02T00:00:00Z",
        viewerCanUpdate: true,
        viewerDidAuthor: false,
        viewerCanUpdateBranch: true,
        baseRef: { compare: { behindBy: 2 } },
        reviewRequests: { nodes: [] },
        labels: { nodes: [] },
        commits: { nodes: [] },
        ...pullRequest,
      },
    },
  },
});

type ApiCall =
  | {
      readonly kind: "graphql";
      readonly authorization: string | undefined;
      readonly partial?: boolean;
      readonly operationName?: string;
      readonly host: string;
      readonly operation: string;
      readonly query: string;
      readonly variables?: Readonly<Record<string, unknown>>;
    }
  | ({ readonly kind: "rest" } & GitHubRest.GitHubRestInput);

type ApiAnswer = Effect.Effect<GitHubRest.GitHubRestResponse, GitHubRequestPolicy.GitHubApiError>;

const mockedExecute = vi.fn<(call: ApiCall) => ApiAnswer>();
const defaultCredential = (host: string) =>
  Effect.succeed({ token: Redacted.make("token"), fingerprint: `${host}:token` });
const mockedCredential =
  vi.fn<
    (
      host: string,
    ) => Effect.Effect<GitHubRequestPolicy.GitHubHeldCredential, GitHubRequestPolicy.GitHubApiError>
  >(defaultCredential);
const mockedStackMemberships = vi.fn<(call: ApiCall) => ApiAnswer>(() =>
  Effect.succeed(output('{"data":{}}')),
);

const mockApi = Layer.succeed(
  GitHubRest.GitHubRest,
  GitHubRest.GitHubRest.of({
    rest: (input) => mockedExecute({ kind: "rest", ...input }),
    credential: (host) => mockedCredential(host),
    appCredential: () => Effect.succeedNone,
    withRepositoryAccount: (_input, effect) => effect,
  }),
);

const mockHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.gen(function* () {
      const host = new URL(request.url).hostname.replace(/^api\./, "");
      const sent =
        request.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(request.body.body)) as {
              readonly query: string;
              readonly operationName: string;
              readonly variables: Readonly<Record<string, unknown>>;
            })
          : { query: "", operationName: "", variables: {} };
      const call: ApiCall = {
        kind: "graphql",
        authorization: request.headers["authorization"],
        host,
        operation: "batch",
        operationName: sent.operationName,
        query: sent.query,
        variables: sent.variables,
        partial: true,
      };
      const answer = yield* (
        sent.query.startsWith("query PullRequestStackMembership(")
          ? mockedStackMemberships
          : mockedExecute
      )(call).pipe(
        Effect.catchTags({
          GitHubApiResponseError: (error) =>
            Effect.succeed(output('{"message":"Bad gateway"}', false, false, {}, error.status)),
        }),
        Effect.orDie,
      );
      const body =
        answer.body === "{}" && sent.query.startsWith("mutation ")
          ? encodeJson(mutationAnswer(sent.query))
          : answer.body;
      return HttpClientResponse.fromWeb(
        request,
        new Response(body, {
          status: answer.status,
          headers: { "content-type": "application/json", ...answer.headers },
        }),
      );
    }),
  ),
);

const layer = it.layer(
  GitHubPullRequestApi.layer.pipe(
    Layer.provideMerge(GitHubAppAccess.layer),
    Layer.provideMerge(mockApi),
    Layer.provideMerge(GitHubRequestPolicy.layer),
    Layer.provideMerge(appSignedOut(mockHttp)),
    Layer.provideMerge(GitHubQuota.layer),
    Layer.provideMerge(SourceControlRateLimit.layer),
    Layer.provideMerge(mockHttp),
    Layer.provideMerge(
      Layer.succeed(GitHubCredentials.GitHubCredentials, {
        get: (host) =>
          mockedCredential(host).pipe(
            Effect.map((held) => ({ source: "gh" as const, ...held, host })),
            Effect.mapError(() => new GitHubCredentials.GitHubCliMissingError({ host })),
          ),
        saved: () => Effect.succeedNone,
        fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(TestSourceControlHost.layer()),
    Layer.provide(NodeServices.layer),
  ),
);

function output(
  body: string,
  truncated = false,
  invalidUtf8 = false,
  headers: Readonly<Record<string, string>> = {},
  status = 200,
): GitHubRest.GitHubRestResponse {
  return { status, headers, body, truncated, invalidUtf8 };
}

const graphqlQuota = (remaining: number, resetAt = "2099-08-13T14:00:00Z") => ({
  "x-ratelimit-resource": "graphql",
  "x-ratelimit-limit": "5000",
  "x-ratelimit-remaining": String(remaining),
  "x-ratelimit-reset": String(Date.parse(resetAt) / 1000),
});

const rowDefaults = {
  author: null,
  state: "OPEN",
  isDraft: false,
  mergeable: "UNKNOWN",
  reviewDecision: null,
  latestReviews: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  mergedAt: null,
  reviewRequests: { nodes: [] },
  labels: { nodes: [] },
  commits: { nodes: [] },
  statusCheckRollup: null,
};

function rows(
  count: number,
  firstNumber: number,
  overrides: (number: number) => Readonly<Record<string, unknown>> = () => ({}),
): ReadonlyArray<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => {
    const number = firstNumber + index;
    const { reviewRequests, checks, ...rest } = overrides(number) as {
      reviewRequests?: ReadonlyArray<Record<string, string>>;
      checks?: string;
    } & Record<string, unknown>;
    return {
      ...rowDefaults,
      id: `pr-${number}`,
      number,
      title: `Pull request ${number}`,
      url: `https://github.com/acme/web/pull/${number}`,
      headRefName: "feat/page",
      baseRefName: "main",
      createdAt: "2026-07-01T00:00:00Z",
      updatedAt: "2026-07-02T00:00:00Z",
      repository: { nameWithOwner: "acme/web" },
      ...(reviewRequests === undefined
        ? {}
        : {
            reviewRequests: {
              nodes: reviewRequests.map((requestedReviewer) => ({
                requestedReviewer: {
                  __typename: "slug" in requestedReviewer ? "Team" : "User",
                  ...requestedReviewer,
                },
              })),
            },
          }),
      ...(checks === undefined
        ? {}
        : {
            commits: { nodes: [{ commit: { statusCheckRollup: { state: checks } } }] },
            statusCheckRollup: { state: checks },
          }),
      ...rest,
    };
  });
}

const pullRequests = (
  count: number,
  firstNumber: number,
  overrides?: (number: number) => Readonly<Record<string, unknown>>,
) =>
  encodeJson({
    data: { search: { pageInfo: lastPage, nodes: rows(count, firstNumber, overrides) } },
  });

const listedPullRequests = (
  count: number,
  firstNumber: number,
  overrides?: (number: number) => Readonly<Record<string, unknown>>,
) =>
  encodeJson({
    data: {
      repository: {
        pullRequests: { pageInfo: lastPage, nodes: rows(count, firstNumber, overrides) },
      },
    },
  });

const emptySearch = () => output(pullRequests(0, 1));
const emptyList = () => output(listedPullRequests(0, 1));

const pullRequestFiles = (count: number, firstIndex: number) =>
  encodeJson(
    Array.from({ length: count }, (_, index) => ({
      filename: `src/file${firstIndex + index}.ts`,
      status: "modified",
      patch: "@@ -1 +1 @@\n-old\n+new",
    })),
  );

const threadComments = (
  ids: ReadonlyArray<string>,
  endCursor: string | null,
  totalCount = ids.length,
  author: Readonly<Record<string, unknown>> | null = null,
) => ({
  totalCount,
  pageInfo: { hasNextPage: endCursor !== null, endCursor },
  nodes: ids.map((id) => ({
    id,
    author,
    body: id,
    createdAt: "2026-07-01T00:00:00Z",
    lastEditedAt: null,
    url: `https://github.com/acme/web/pull/7#discussion_${id}`,
    isMinimized: false,
    pullRequestReview: null,
    reactionGroups: [],
  })),
});

const thread = (id: string, ...commentIds: ReadonlyArray<string>) => ({
  id,
  path: "src/a.ts",
  line: 1,
  diffSide: "RIGHT",
  isResolved: false,
  isOutdated: false,
  comments: threadComments(commentIds, null),
});

const reviewThreadsPage = (
  nodes: ReadonlyArray<Record<string, unknown>>,
  endCursor: string | null,
  requestedReviewers: ReadonlyArray<Record<string, unknown>> = [],
) =>
  encodeJson({
    data: {
      viewer: { login: "viewer" },
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount: nodes.length,
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
            nodes,
          },
          viewerCanUpdate: true,
          viewerDidAuthor: false,
          author: null,
          reactionGroups: [],
          comments: { nodes: [] },
          reviews: { nodes: [] },
          reviewRequests: {
            nodes: requestedReviewers.map((requestedReviewer) => ({ requestedReviewer })),
          },
          latestReviews: { nodes: [] },
          reviewDismissals: { pageInfo: lastPage, nodes: [] },
        },
      },
    },
  });

const diffRefused = new GitHubRequestPolicy.GitHubApiResponseError({
  host: "github.com",
  operation: "getPullRequestDiff",
  status: 406,
});

function callAt(index: number): ApiCall {
  const call = mockedExecute.mock.calls[index];
  assert.isDefined(call);
  return call[0];
}
function varsAt(index: number): Readonly<Record<string, unknown>> {
  const call = callAt(index);
  assert.strictEqual(call.kind, "graphql");
  return call.kind === "graphql" ? (call.variables ?? {}) : {};
}
const queryAt = (index: number) => {
  const call = callAt(index);
  return call.kind === "graphql" ? call.query : "";
};
const pathAt = (index: number) => {
  const call = callAt(index);
  return call.kind === "rest" ? call.path : "";
};
const searchOfCall = (index: number) => {
  const q = callAt(index).kind === "graphql" ? varsAt(index)["q"] : undefined;
  return typeof q === "string" ? q : undefined;
};
const matches = (call: ApiCall, needle: string) =>
  call.kind === "graphql"
    ? call.operationName === needle || call.query.includes(needle)
    : call.path.includes(needle);
const mutationAnswer = (query: string) => {
  const root = /\)\{(\w+)(?:\(|\{|@)/.exec(query)?.[1];
  return { data: root === undefined ? {} : { [root]: null } };
};
const route = (...routes: ReadonlyArray<readonly [needle: string, body: unknown]>) =>
  mockedExecute.mockImplementation((call) => {
    const match = routes.find(([needle]) => matches(call, needle));
    return Effect.succeed(
      output(
        match !== undefined
          ? encodeJson(match[1])
          : call.kind === "graphql" && call.query.startsWith("mutation ")
            ? encodeJson(mutationAnswer(call.query))
            : "{}",
      ),
    );
  });
const variablesOf = (needle: string) =>
  mockedExecute.mock.calls.flatMap(([call]) =>
    call.kind === "graphql" && matches(call, needle) ? [call.variables ?? {}] : [],
  );
const restCallsTo = (needle: string) =>
  mockedExecute.mock.calls.flatMap(([call]) =>
    call.kind === "rest" && call.path.includes(needle) ? [call] : [],
  );

const SUBJECT_SCOPE_QUERY = "PullRequestSubject";
const NODE_ID_QUERY = "PullRequestNodeId";
const nodeIdAnswer = (id: string) => ({ data: { repository: { pullRequest: { id } } } });
const checkRun = (fields: Record<string, unknown>) => ({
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
const checkContextsPage = (
  nodes: ReadonlyArray<Record<string, unknown>>,
  endCursor: string | null,
) =>
  encodeJson({
    data: {
      repository: {
        pullRequest: {
          headRefOid: "abc123",
          commits: {
            nodes: [
              {
                commit: {
                  statusCheckRollup: {
                    contexts: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } },
                  },
                },
              },
            ],
          },
        },
      },
    },
  });
const workflowApprovalDetail = (headRefOid = "abc123", isCrossRepository = true) =>
  coreResponse({
    headRefName: "feat/page",
    headRefOid,
    isCrossRepository,
    headRepositoryOwner: { __typename: "User", login: isCrossRepository ? "octocat" : "acme" },
  });
const heads = (numbers: ReadonlyArray<number>, isCrossRepository = true) => ({
  data: {
    repository: {
      pullRequests: {
        pageInfo: lastPage,
        nodes: numbers.map((number) => ({
          number,
          headRefOid: "abc123",
          isCrossRepository,
          headRepositoryOwner: {
            __typename: "User",
            login: isCrossRepository ? "octocat" : "acme",
          },
        })),
      },
    },
  },
});
const workflowRuns = (ids: ReadonlyArray<number>) => ({
  workflow_runs: ids.map((id) => ({
    id,
    name: id === 10 ? "build" : `run ${id}`,
    html_url: `https://example.com/${id}`,
    pull_requests: [{ number: id === 12 ? 8 : 7 }],
  })),
});
const workflowApprovalRoutes = (detail: () => unknown, headsAnswer: unknown, runsAnswer: unknown) =>
  mockedExecute.mockImplementation((call) =>
    Effect.sync(() =>
      output(
        call.kind === "rest"
          ? call.path.endsWith("/approve")
            ? ""
            : encodeJson(runsAnswer)
          : call.operationName === "PullRequestHeads"
            ? encodeJson(headsAnswer)
            : encodeJson(detail()),
      ),
    ),
  );
const actionState = (pullRequest: Readonly<Record<string, unknown>> = {}) => ({
  data: {
    repository: {
      pullRequest: {
        id: "PR_7",
        headRefOid: "abc123",
        isMergeQueueEnabled: false,
        mergeStateStatus: "BLOCKED",
        baseRef: { compare: { behindBy: 2 } },
        ...pullRequest,
      },
    },
  },
});
const branchToDelete = (pullRequest: Readonly<Record<string, unknown>> = {}) => ({
  data: {
    repository: {
      pullRequest: {
        state: "MERGED",
        headRefName: "feat/delete",
        baseRefName: "main",
        headRefOid: "abc123",
        headRepository: { id: "FORK_REPO" },
        ...pullRequest,
      },
    },
  },
});
const sourceBranch = (repository: Readonly<Record<string, unknown>> = {}) => ({
  data: {
    node: {
      __typename: "Repository",
      defaultBranchRef: { name: "main" },
      ref: { target: { __typename: "Commit", oid: "abc123" } },
      ...repository,
    },
  },
});
const listInput = {
  cwd: "/w",
  repository: "acme/web",
  host: "github.com",
  state: "open" as const,
  involvement: "all" as const,
  viewer: "bilal",
  limit: 10,
};
const searchInput = {
  cwd: "/w",
  host: "github.com",
  repositories: ["acme/web"],
  state: "open" as const,
  involvement: "all" as const,
  viewer: "bilal",
  limit: 10,
};

afterEach(() => {
  mockedExecute.mockReset();
  mockedStackMemberships.mockReset();
  mockedCredential.mockReset();
  mockedCredential.mockImplementation(defaultCredential);
});

it.effect(
  "keeps a verified credential through an auth switch and separates token fingerprints",
  () =>
    Effect.gen(function* () {
      let activeToken = "broad-credential";
      const requests: Array<{ readonly url: string; readonly authorization: string | undefined }> =
        [];
      const credentials = Layer.succeed(
        GitHubCredentials.GitHubCredentials,
        GitHubCredentials.GitHubCredentials.of({
          get: (host) =>
            Effect.sync(() => ({
              host,
              token: Redacted.make(activeToken),
              source: "gh" as const,
              fingerprint: `${host}:${activeToken.length}${activeToken.at(-1)}`,
            })),
          saved: () => Effect.succeedNone,
          fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
          invalidate: () => Effect.void,
        }),
      );
      const http = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            requests.push({ url: request.url, authorization: request.headers["authorization"] });
            const body = request.url.endsWith("/user")
              ? { id: 123, login: "same-account" }
              : {
                  data: {
                    repository: { pullRequest: { id: "PR_1" } },
                    addComment: { clientMutationId: null },
                  },
                };
            return HttpClientResponse.fromWeb(
              request,
              new Response(encodeJson(body), { headers: { "content-type": "application/json" } }),
            );
          }),
        ),
      );
      const cli = yield* GitHubPullRequestApi.make.pipe(
        Effect.provide(
          GitHubAppAccess.layer.pipe(
            Layer.provideMerge(GitHubRest.layer),
            Layer.provideMerge(Layer.mergeAll(credentials, http, appSignedOut(http))),
            Layer.provideMerge(GitHubQuota.layer),
            Layer.provideMerge(SourceControlRateLimit.layer),
            Layer.merge(TestSourceControlHost.layer()),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      );
      const input = { cwd: "/repo", host: "github.com" };
      const first = yield* cli.withVerifiedCredential(input, (identity) =>
        Effect.gen(function* () {
          activeToken = "restricted-credential";
          expect(yield* cli.getViewerLogin(input)).toBe("same-account");
          yield* cli.commentOnPullRequest({
            ...input,
            repository: "owner/repo",
            number: 1,
            body: "comment",
          });
          return identity;
        }),
      );
      const second = yield* cli.withVerifiedCredential(input, Effect.succeed);
      expect(first.accountId).toBe(second.accountId);
      expect(first.credentialFingerprint).not.toBe(second.credentialFingerprint);
      expect(encodeJson([first, second])).not.toContain("broad-credential");
      expect(encodeJson([first, second])).not.toContain("restricted-credential");
      expect(
        requests.filter((r) => r.url.endsWith("/graphql")).map((r) => r.authorization),
      ).toEqual(["Bearer broad-credential", "Bearer broad-credential"]);
      expect(requests.filter((r) => r.url.endsWith("/user")).map((r) => r.authorization)).toEqual([
        "Bearer broad-credential",
        "Bearer restricted-credential",
      ]);
      expect(yield* cli.getRoutingIdentity(input)).toEqual({
        accountId: "123",
        viewer: "same-account",
      });
    }),
);

layer("GitHubPullRequestApi.layer", (it) => {
  it.effect("tails Actions job logs and re-runs a run's failed jobs together", () =>
    Effect.gen(function* () {
      const runOf: Record<string, number> = {
        "11": 10,
        "12": 10,
        "21": 20,
        "41": 40,
        "42": 40,
        "51": 50,
        "52": 50,
      };
      const runJobs: Record<string, Array<{ id: number; conclusion: string }>> = {
        "10": [
          { id: 11, conclusion: "failure" },
          { id: 12, conclusion: "cancelled" },
        ],
        "40": [
          { id: 41, conclusion: "success" },
          { id: 42, conclusion: "failure" },
          { id: 43, conclusion: "failure" },
        ],
        "50": [
          { id: 51, conclusion: "failure" },
          { id: 52, conclusion: "failure" },
        ],
      };
      mockedExecute.mockImplementation((call) => {
        if (call.kind !== "rest") return Effect.succeed(output("{}"));
        const log = /actions\/jobs\/(\d+)\/logs$/.exec(call.path);
        if (log?.[1] === "13") return Effect.succeed(output("one long line", true));
        if (log?.[1] === "15") return Effect.succeed(output("x".repeat(100_000)));
        if (log?.[1] === "14") {
          return Effect.fail(
            new GitHubRequestPolicy.GitHubApiAuthenticationError({
              host: "github.com",
              operation: "readCheckLog",
            }),
          );
        }
        if (log?.[1] === "16") {
          return Effect.fail(
            new GitHubRequestPolicy.GitHubApiNotFoundError({
              host: "github.com",
              operation: "readCheckLog",
            }),
          );
        }
        if (/check-runs\/16\/annotations/.test(call.path)) {
          return json([
            {
              annotation_level: "failure",
              message: "The job was not started because of a billing problem.",
            },
          ]);
        }
        if (log) return Effect.succeed(output("setup\nbuild\nError: boom\n"));
        const job = /actions\/jobs\/(\d+)$/.exec(call.path);
        if (job) return json({ run_id: runOf[job[1]!] });
        const run = /actions\/runs\/(\d+)\/jobs\?/.exec(call.path);
        if (run) {
          const jobs = runJobs[run[1]!] ?? [];
          return json({ total_count: run[1] === "50" ? 150 : jobs.length, jobs });
        }
        return Effect.succeed(output("{}"));
      });
      const api = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const job = (id: number, run: number) => ({
        name: `job ${id}`,
        url: `https://github.com/octo/repo/actions/runs/${run}/job/${id}`,
      });
      const external = { name: "Vercel", url: "https://vercel.com/octo/repo/deployments/1" };
      const capped = { host: "github.com", repository: "octo/repo", tailLines: 5 };
      expect(
        yield* api.readCheckLogs({ ...capped, tailLines: 2, checks: [job(11, 10), external] }),
      ).toMatchObject([
        { name: "job 11", log: "build\nError: boom", truncated: true, detail: null },
        { name: "Vercel", log: null },
      ]);
      expect(yield* api.readCheckLogs({ ...capped, checks: [job(13, 30)] })).toMatchObject([
        { log: "one long line", truncated: true },
      ]);
      expect(
        (yield* Effect.flip(api.readCheckLogs({ ...capped, checks: [job(14, 30)] })))._tag,
      ).toBe("GitHubApiAuthenticationError");
      expect((yield* api.readCheckLogs({ ...capped, checks: [job(16, 30)] }))[0]?.detail).toContain(
        "billing problem",
      );
      const [huge] = yield* api.readCheckLogs({ ...capped, checks: [job(15, 30)] });
      expect(huge?.log?.length).toBe(32_000);
      expect(huge?.truncated).toBe(true);
      const reruns = yield* api.rerunChecks({
        host: "github.com",
        repository: "octo/repo",
        checks: [
          job(11, 10),
          job(12, 10),
          { name: "solo", url: "https://github.com/octo/repo/runs/21" },
          external,
          job(41, 40),
          { name: "job 42", url: "https://github.com/octo/repo/actions/runs/40/jobs/42" },
          job(51, 50),
          job(52, 50),
        ],
      });
      expect(reruns.map(({ name, rerun }) => [name, rerun])).toEqual([
        ["job 11", true],
        ["job 12", true],
        ["solo", true],
        ["Vercel", false],
        ["job 41", true],
        ["job 42", false],
        ["job 51", true],
        ["job 52", false],
      ]);
      expect(
        mockedExecute.mock.calls.flatMap(([c]) =>
          c.kind === "rest" && c.method === "POST" ? [c.path] : [],
        ),
      ).toEqual([
        "repos/octo/repo/actions/runs/10/rerun-failed-jobs",
        "repos/octo/repo/actions/jobs/21/rerun",
        "repos/octo/repo/actions/jobs/41/rerun",
        "repos/octo/repo/actions/jobs/51/rerun",
      ]);
    }),
  );

  it.effect.each(["mixed", "merges", "unavailable"] as const)(
    "reads stats only for displayed non-merge commits, and complete ones once (%s)",
    (kind) =>
      Effect.gen(function* () {
        const oids = kind === "merges" ? ["merge"] : ["regular", "merge"];
        const page = {
          repository: {
            pullRequest: {
              author: null,
              comments: { nodes: [], pageInfo: lastPage },
              reviews: { nodes: [], pageInfo: lastPage },
              commits: {
                nodes: oids.map((oid) => ({
                  commit: {
                    id: `${kind}-${oid}`,
                    oid,
                    messageHeadline: oid,
                    committedDate: "2026-07-05T00:00:00Z",
                    parents: { totalCount: oid === "merge" ? 2 : 1 },
                    authors: { nodes: [] },
                  },
                })),
              },
            },
          },
        };
        const stats = {
          nodes: [
            {
              __typename: "Commit",
              oid: "regular",
              additions: 18,
              deletions: 7,
              changedFilesIfAvailable: 12,
            },
          ],
        };
        mockedExecute.mockReturnValueOnce(json({ data: page }));
        if (kind === "unavailable") mockedExecute.mockReturnValueOnce(json({}, {}, 503));
        else if (kind !== "merges") mockedExecute.mockReturnValueOnce(json({ data: stats }));
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const activity = yield* cli.getPullRequestActivity(pullRequestInput);
        expect(activity.commits.find((c) => c.oid === "merge")).not.toHaveProperty("additions");
        if (kind === "mixed")
          expect(activity.commits[0]).toMatchObject({
            additions: 18,
            deletions: 7,
            changedFiles: 12,
          });
        if (kind === "unavailable") expect(activity.commits[0]).not.toHaveProperty("additions");
        expect(variablesOf("PullRequestCommitStats")).toEqual(
          kind === "merges" ? [] : [{ ids: [`${kind}-regular`] }],
        );
        mockedExecute.mockReturnValueOnce(json({ data: page }));
        if (kind === "unavailable") mockedExecute.mockReturnValueOnce(json({ data: stats }));
        const again = yield* cli.getPullRequestActivity(pullRequestInput);
        if (kind !== "merges") expect(again.commits[0]).toMatchObject({ changedFiles: 12 });
        expect(variablesOf("PullRequestCommitStats")).toHaveLength(
          { mixed: 1, merges: 0, unavailable: 2 }[kind],
        );
      }),
  );

  it.effect(
    "lets another identity reader continue when the first verification is interrupted",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        let verifications = 0;
        mockedExecute.mockImplementation(() =>
          ++verifications === 1
            ? Deferred.succeed(firstStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(output('{"id":123,"login":"viewer"}')),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const input = { cwd: "/w", host: "github.identity-cancel.test" };
        const first = yield* cli.getRoutingIdentity(input).pipe(Effect.forkChild);
        yield* Deferred.await(firstStarted);
        const second = yield* cli.getRoutingIdentity(input).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(first);
        expect(yield* Fiber.join(second)).toEqual({ accountId: "123", viewer: "viewer" });
        expect(verifications).toBe(2);
      }),
  );

  it.effect("batches linked PR reads and isolates a single NOT_FOUND failure", () =>
    Effect.gen(function* () {
      const node = (number: number) => ({
        number,
        title: `Pull request ${number}`,
        url: `https://github.com/acme/web/pull/${number}`,
        author: {
          __typename: "User",
          login: "octocat",
          name: "Octo Cat",
          avatarUrl: "https://avatars/1",
        },
        baseRefName: "main",
        headRefName: `feat/${number}`,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        reviewDecision: null,
        latestOpinionatedReviews: { nodes: [] },
        latestReviews: {
          nodes: [
            {
              state: "APPROVED",
              isMinimized: false,
              author: { __typename: "User", login: "reviewer" },
            },
          ],
        },
        additions: 12,
        deletions: 3,
        changedFiles: 2,
        updatedAt: "2026-08-24T12:34:56.000Z",
        mergedAt: null,
        closedAt: null,
        commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
        stack: null,
        stackEntry: null,
      });
      mockedExecute.mockReturnValueOnce(
        json({
          data: { _0_repository: { pullRequest: null }, _1_repository: { pullRequest: node(8) } },
          errors: [
            { type: "NOT_FOUND", path: ["_0_repository", "pullRequest"], message: "Missing #7" },
          ],
        }),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const reads = yield* Effect.forEach(
        [7, 8],
        (number) => cli.getPullRequestSummary({ ...pullRequestInput, number }).pipe(Effect.result),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 millis");
      const [seven, eight] = yield* Fiber.join(reads);
      expect(Result.isFailure(seven!) ? seven.failure._tag : null).toBe("GitHubApiNotFoundError");
      expect(Result.isSuccess(eight!) ? eight.success : null).toMatchObject({
        number: 8,
        headBranch: "feat/8",
        reviewDecision: "approved",
        checksState: "passing",
      });
      expect(mockedExecute).toHaveBeenCalledOnce();
      expect(callAt(0)).toMatchObject({ kind: "graphql", partial: true });
      expect(varsAt(0)).toMatchObject({
        _0_owner: "acme",
        _0_name: "web",
        _0_number: 7,
        _0_stacks: true,
        _1_number: 8,
      });
    }),
  );

  it.effect("pins an unversioned artifact read to the PR head and rejects stale rows", () =>
    Effect.gen(function* () {
      const sha = "b".repeat(40);
      const row = {
        name: "Preview",
        updated_by_actor: null,
        updated_at: "2026-12-15T12:00:00Z",
        type: "generic",
        body: "Passed",
      };
      mockedExecute.mockReturnValueOnce(json({ head: { sha } })).mockReturnValueOnce(
        json([
          { ...row, number: 1, commit_oid: "a".repeat(40) },
          { ...row, number: 2, commit_oid: sha },
        ]),
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const page = yield* cli.getPullRequestArtifacts({ ...pullRequestInput, page: 1 });
      expect(pathAt(0)).toBe("repos/acme/web/pulls/7");
      expect(pathAt(1)).toContain("commit_oid=" + sha);
      expect(page.items.map(({ number }) => number)).toEqual([2]);
    }),
  );

  it.effect("keeps complete HTML previews separate from bounded agent output", () =>
    Effect.gen(function* () {
      const base = {
        name: "Report",
        updated_by_actor: { login: "octocat" },
        commit_oid: null,
        updated_at: "2026-12-15T12:00:00Z",
      };
      const html = "<canvas/>".padEnd(2 * 1024 * 1024, "\\");
      const artifactRows = [
        { ...base, number: 1, type: "generic", body: "**Passed**" },
        { ...base, number: 2, type: "embedded_html", body: html },
        { ...base, number: 3, type: "generic", body: "x".repeat(100_000) },
      ];
      const rest = yield* GitHubRest.make;
      mockedExecute
        .mockImplementationOnce((call) => {
          assert(call.kind === "rest");
          return rest.rest(call);
        })
        .mockReturnValueOnce(json(artifactRows, { link: '<url>; rel="next"' }));
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const result = yield* cli.getPullRequestArtifacts({
        ...pullRequestInput,
        headSha: "a".repeat(40),
        page: 2,
      });
      expect(result.hasNextPage).toBe(true);
      expect(result.items.map((r) => r.markdown)).toEqual(["**Passed**", null, null]);
      expect(result.items[1]).toMatchObject({ type: "embedded_html", html, truncated: true });
      expect(result.items[1]?.body).toHaveLength(32_000);
      expect(result.items[2]?.truncated).toBe(true);
    }),
  );

  it.effect(
    "reads and revalidates stacks per credential without leaking pins to app fallback",
    () =>
      Effect.gen(function* () {
        const listing = [
          {
            number: 4,
            url: "https://api.github.com/repos/acme/poll/stacks/4",
            base: { ref: "main" },
            pull_requests: [
              { number: 9, head: { ref: "feat/nine" }, state: "open", merged_at: null },
            ],
          },
        ];
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const target = { cwd: "/w", repository: "acme/poll", host: "github.com", number: 9 };
        mockedExecute
          .mockReturnValueOnce(json(listing, { etag: 'W/"v1"' }))
          .mockReturnValueOnce(Effect.succeed(output("", false, false, {}, 304)));
        const first = yield* cli.getPullRequestStack(target);
        const second = yield* cli.getPullRequestStack(target);
        mockedCredential.mockImplementationOnce(() =>
          Effect.succeed({ token: Redacted.make("other"), fingerprint: "github.com:other" }),
        );
        mockedExecute.mockReturnValueOnce(json(listing));
        yield* cli.getPullRequestStack(target);
        assert.deepStrictEqual(second, first);
        expect(callAt(0)).not.toHaveProperty("ifNoneMatch");
        expect(callAt(1)).toMatchObject({ ifNoneMatch: 'W/"v1"' });
        expect(callAt(2)).not.toHaveProperty("ifNoneMatch");

        const seenPins: Array<unknown> = [];
        mockedExecute.mockImplementation(() =>
          Effect.gen(function* () {
            const pinned = yield* GitHubRequestPolicy.PinnedGitHubCredential;
            seenPins.push(
              pinned === null
                ? null
                : {
                    host: pinned.host,
                    credentialFingerprint: pinned.credentialFingerprint,
                    source: pinned.source,
                  },
            );
            return output(encodeJson(listing), false, false, { etag: 'W/"v1"' });
          }),
        );
        mockedCredential.mockReturnValue(
          Effect.succeed({
            token: Redacted.make("app"),
            fingerprint: "github.com:app",
            source: "app" as const,
          }),
        );
        yield* cli.getPullRequestStack({ ...target, repository: "acme/reval-app", number: 11 });
        yield* cli.getPullRequestStack({ ...target, repository: "acme/reval-app", number: 11 });
        mockedCredential.mockReturnValue(
          Effect.succeed({
            token: Redacted.make("gh"),
            fingerprint: "github.com:gh",
            source: "gh" as const,
          }),
        );
        yield* cli.getPullRequestStack({ ...target, repository: "acme/reval-gh", number: 12 });
        expect(seenPins).toEqual([
          null,
          null,
          { host: "github.com", credentialFingerprint: "github.com:gh", source: "gh" },
        ]);
        expect(callAt(4)).not.toHaveProperty("ifNoneMatch");
      }),
  );

  it.effect.each([
    {
      label: "multi-repo qualifiers and cursor",
      run: (cli: GitHubPullRequestApi.GitHubPullRequestApi["Service"]) =>
        cli.searchPullRequests({
          ...searchInput,
          repositories: ["acme/web", "Oliver649453661/checode"],
          state: "closed",
          involvement: "reviewing",
          query: "pull requests page",
          cursor: { updatedBefore: "2026-07-02T00:00:00Z", delivered: 10 },
        }),
      expected:
        'is:pr is:closed is:unmerged review-requested:bilal "pull requests page" updated:<=2026-07-02T00:00:00Z sort:updated-desc repo:acme/web repo:Oliver649453661/checode',
    },
    {
      label: "escapes injected qualifiers inside phrase",
      run: (cli: GitHubPullRequestApi.GitHubPullRequestApi["Service"]) =>
        cli.searchPullRequests({ ...searchInput, query: 'x" is:merged repo:evil/repo' }),
      expected: 'is:pr is:open "x\\" is:merged repo:evil/repo" sort:updated-desc repo:acme/web',
    },
    {
      label: "filters and resolves author me",
      run: (cli: GitHubPullRequestApi.GitHubPullRequestApi["Service"]) =>
        cli.listPullRequests({
          ...listInput,
          filters: {
            draft: "hide",
            review: "changes-requested",
            checks: "failing",
            labels: [["needs design"], ['quo"te']],
            excludedLabels: ["wip"],
            author: "me",
          },
        }),
      expected:
        'is:pr is:open label:"needs design" label:"quote" -label:"wip" author:"bilal" draft:false review:changes_requested status:failure sort:updated-desc repo:acme/web',
    },
  ])("builds safe GitHub search queries ($label)", ({ run, expected }) =>
    Effect.gen(function* () {
      mockedExecute.mockImplementation((call) =>
        Effect.succeed(
          call.kind === "graphql" && call.operationName === "PullRequestList"
            ? emptyList()
            : emptySearch(),
        ),
      );
      yield* run(yield* GitHubPullRequestApi.GitHubPullRequestApi);
      expect(searchOfCall(0)).toBe(expected);
    }),
  );

  it.effect("isolates cached search rows per credential and propagates GraphQL FORBIDDEN", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-07-02T23:00:00Z"));
      const date = "Fri, 03 Jul 2026 00:00:00 GMT";
      let label = "before";
      let checks = "PENDING";
      let updatedAt = "2026-07-02T23:30:00Z";
      let reviews: ReadonlyArray<object> = [
        { state: "APPROVED", isMinimized: false, author: { __typename: "User", login: "octocat" } },
      ];
      let forbidMoved = false;
      const row = (number: number) => ({
        ...rows(1, number, () => ({
          updatedAt,
          latestReviews: { nodes: reviews },
          labels: { nodes: [{ name: label, color: "ff0000", description: null }] },
          checks,
        }))[0],
        __typename: "PullRequest",
        stack: null,
        stackEntry: null,
      });
      const asked: Array<string | undefined> = [];
      mockedExecute.mockImplementation((call) => {
        assert(call.kind === "graphql");
        const op = call.operationName?.replace("PullRequestSearch", "");
        asked.push(op);
        if (forbidMoved && op === "Moved") {
          return json(
            {
              data: null,
              errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
            },
            { date },
          );
        }
        return json(
          {
            data: {
              search: { pageInfo: lastPage, nodes: [row(1), row(2)] },
              moved: { nodes: [row(1)] },
            },
          },
          { date },
        );
      });
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const read = Effect.gen(function* () {
        asked.length = 0;
        const { items } = yield* cli.searchPullRequests({
          ...searchInput,
          repositories: ["acme/moves"],
          limit: 99,
        });
        return items.map((item) => [item.labels[0]?.name, item.reviewDecision, item.checksState]);
      });
      expect(yield* read).toEqual([
        ["before", "approved", "pending"],
        ["before", "approved", "pending"],
      ]);
      checks = "SUCCESS";
      label = "after";
      expect(yield* read).toEqual([
        ["after", "approved", "passing"],
        ["before", "approved", "passing"],
      ]);
      expect(asked).toEqual(["Moved"]);
      const other = yield* read.pipe(
        Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
          host: "github.com",
          credentialFingerprint: "other-account",
          token: Redacted.make("other-token"),
        }),
      );
      expect(other[1]?.[0]).toBe("after");
      reviews = [];
      updatedAt = "2026-07-02T23:50:00Z";
      expect((yield* read)[1]).toEqual(["after", null, "passing"]);
      expect(asked).toEqual(["Moved", "WithStacks"]);
      forbidMoved = true;
      expect(
        (yield* Effect.flip(
          read.pipe(Effect.provideService(SourceControlRateLimit.Interactive, true)),
        ))._tag,
      ).toBe("GitHubApiResponseError");
      expect(asked).toEqual(["Moved"]);
      forbidMoved = false;
      label = "renamed";
      yield* cli.forgetPullRequestLists;
      expect((yield* read)[1]?.[0]).toBe("renamed");
      yield* TestClock.adjust("30 minutes");
      yield* read;
      expect(asked).toEqual(["WithStacks"]);
    }),
  );

  it.effect(
    "batches membership and stats reads, keeping successful chunks on partial failure",
    () =>
      Effect.gen(function* () {
        mockedExecute.mockReturnValueOnce(Effect.succeed(output(pullRequests(27, 1))));
        mockedStackMemberships.mockImplementation((input) =>
          input.kind === "graphql" && Object.values(input.variables ?? {}).includes(26)
            ? Effect.fail(
                new GitHubRequestPolicy.GitHubApiResponseError({
                  host: "github.com",
                  operation: "listPullRequestStackMemberships",
                  status: 502,
                }),
              )
            : json({
                data: Object.fromEntries(
                  Object.keys(input.kind === "graphql" ? (input.variables ?? {}) : {})
                    .filter((name) => name.endsWith("_number"))
                    .map((name, index) => [
                      name.replace(/number$/, "repository"),
                      {
                        pullRequest:
                          index === 0
                            ? {
                                stack: { number: 3, size: 2, baseRefName: "main" },
                                stackEntry: { position: 1 },
                              }
                            : { stack: null, stackEntry: null },
                      },
                    ]),
                ),
              }),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const batch = yield* cli.listPullRequests({ ...listInput, limit: 26 });
        expect(batch.items.map((item) => item.number)).toEqual(
          Array.from({ length: 26 }, (_, i) => i + 1),
        );
        expect(batch.items[0]?.stack).toEqual({ number: 3, size: 2, base: "main", position: 1 });
        expect(batch.items[25]?.stack).toBeUndefined();
        expect(mockedStackMemberships).toHaveBeenCalledTimes(2);

        mockedExecute.mockReset();
        mockedExecute.mockImplementation((call) =>
          json({
            data: Object.fromEntries(
              Object.keys(call.kind === "graphql" ? (call.variables ?? {}) : {})
                .filter((name) => name.endsWith("_number"))
                .map((name, index) => [
                  name.replace(/number$/, "repository"),
                  { pullRequest: index === 0 ? { additions: 4, deletions: 1 } : null },
                ]),
            ),
          }),
        );
        const stats = yield* cli.listPullRequestStats({
          cwd: "/w",
          host: "github.com",
          changeRequests: Array.from({ length: 26 }, (_, i) => ({
            repository: "acme/web",
            number: i + 1,
          })),
        });
        expect(stats).toEqual([
          { repository: "acme/web", number: 1, additions: 4, deletions: 1 },
          { repository: "acme/web", number: 26, additions: 4, deletions: 1 },
        ]);
        expect(mockedExecute).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect("skips rows already delivered at a tied boundary before applying the limit", () =>
    Effect.gen(function* () {
      const repository = { nameWithOwner: "acme/web" };
      const all = [
        ...rows(20, 1, () => ({ repository })),
        ...rows(5, 21, () => ({ updatedAt: "2026-07-01T00:00:00Z", repository })),
      ];
      mockedExecute.mockImplementation((call) => {
        const variables = call.kind === "graphql" ? (call.variables ?? {}) : {};
        const bound = /updated:<=(\S+)/.exec(String(variables["q"] ?? ""))?.[1];
        const matching = all.filter(
          (row) => bound === undefined || String(row["updatedAt"]) <= bound,
        );
        const start = variables["after"] == null ? 0 : Number(variables["after"]);
        const end = start + Number(variables["first"]);
        return json({
          data: {
            search: {
              pageInfo: {
                hasNextPage: end < matching.length,
                endCursor: end < matching.length ? String(end) : null,
              },
              nodes: matching.slice(start, end),
            },
          },
        });
      });
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const seen = Array.from({ length: 10 }, (_, i) => i + 1);
      const listed = yield* cli.listPullRequests({
        ...listInput,
        cursor: { updatedBefore: "2026-07-02T00:00:00Z", delivered: 10, seenAt: seen },
      });
      const searched = yield* cli.searchPullRequests({
        ...searchInput,
        cursor: {
          updatedBefore: "2026-07-02T00:00:00Z",
          delivered: 10,
          seenAt: seen.map((number) => ({ repository: "acme/web", number })),
        },
      });
      expect(listed.items.map((item) => item.number)).toEqual([
        11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      ]);
      expect(searched.items.map((item) => item.number)).toEqual([
        11, 12, 13, 14, 15, 16, 17, 18, 19, 20,
      ]);
      const pastMoved = yield* cli.listPullRequests({
        ...listInput,
        limit: 3,
        cursor: { updatedBefore: "2026-07-01T00:00:00Z", delivered: 10, seenAt: seen },
      });
      expect(pastMoved.items.map((item) => item.number)).toEqual([21, 22, 23]);
      expect(pastMoved.truncated).toBe(true);
    }),
  );

  it.effect("falls back to filtered repository listing on 502 unless search covers it", () =>
    Effect.gen(function* () {
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      mockedExecute.mockImplementation((call) =>
        Effect.succeed(
          matches(call, "PullRequestSearch")
            ? output('{"message":"Server Error"}', false, false, {}, 502)
            : output(listedPullRequests(2, 1)),
        ),
      );
      expect((yield* cli.listPullRequests(listInput)).items.map((i) => i.number)).toEqual([1, 2]);

      mockedExecute.mockReset();
      mockedExecute.mockReturnValueOnce(Effect.succeed(emptySearch())).mockReturnValueOnce(
        Effect.succeed(
          output(
            listedPullRequests(4, 1, (n) => ({
              state: n === 4 ? "OPEN" : "CLOSED",
              ...(n === 3 ? { mergedAt: "2026-07-03T00:00:00Z" } : {}),
              reviewRequests:
                n === 2 ? [{ slug: "platform", name: "Platform" }] : [{ login: "bilal" }],
            })),
          ),
        ),
      );
      const filtered = yield* cli.listPullRequests({
        ...listInput,
        state: "closed",
        involvement: "reviewing",
      });
      expect(filtered.items.map((i) => i.number)).toEqual([1, 2]);
      expect(searchOfCall(1)).toBeUndefined();

      mockedExecute.mockReset();
      mockedExecute.mockReturnValueOnce(Effect.succeed(emptySearch()));
      expect(
        yield* cli.listPullRequests({
          ...listInput,
          involvement: "authored",
          searchCovers: Effect.succeed(true),
        }),
      ).toEqual({
        items: [],
        truncated: false,
        continues: true,
      });
      expect(mockedExecute).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect.each([
    { queued: false, field: "mergePullRequest", state: "MERGED", autoMergeRequest: null },
    {
      queued: true,
      field: "enablePullRequestAutoMerge",
      state: "OPEN",
      autoMergeRequest: { mergeMethod: "MERGE" },
    },
  ] as const)(
    "returns the pull request from GitHub's $field reply",
    ({ queued, field, state, autoMergeRequest }) =>
      Effect.gen(function* () {
        const mergedAt = state === "MERGED" ? "2026-10-27T11:59:00Z" : null;
        route(
          ["query PullRequestActionState", actionState({ isMergeQueueEnabled: queued })],
          [
            field + "(",
            {
              data: {
                [field]: {
                  pullRequest: {
                    number: 7,
                    title: "Pull request 7",
                    url: "https://github.com/acme/web/pull/7",
                    headRefName: "feat/page",
                    baseRefName: "main",
                    state,
                    isDraft: false,
                    updatedAt: "2026-10-27T12:00:00Z",
                    mergedAt,
                    closedAt: mergedAt,
                    headRefOid: "response-head",
                    author: { __typename: "User", login: "alice", avatarUrl: "", name: null },
                    autoMergeRequest,
                  },
                },
              },
            },
          ],
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        expect(
          yield* cli.runPullRequestAction({ ...pullRequestInput, action: "merge" }),
        ).toMatchObject({
          state: state.toLowerCase(),
          headSha: "response-head",
          autoMergeEnabled: queued,
          ...(queued ? { autoMergeMethod: "merge" } : {}),
        });
        expect(mockedExecute).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect.each([
    { basePermission: "WRITE", sourcePermission: "READ", expected: false },
    { basePermission: "READ", sourcePermission: "WRITE", expected: true },
  ])(
    "uses source branch access for canDeleteBranch ($basePermission/$sourcePermission)",
    ({ basePermission, sourcePermission, expected }) =>
      Effect.gen(function* () {
        const answer = coreResponse({
          headRepository: { nameWithOwner: "acme/web", viewerPermission: sourcePermission },
          headRef: { id: "REF" },
        });
        answer.data.repository.viewerPermission = basePermission;
        mockedExecute.mockReturnValue(json(answer));
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        expect((yield* cli.getViewerAccess(pullRequestInput)).canDeleteBranch).toBe(expected);
        expect(
          (yield* cli.getPullRequestDetail(pullRequestInput)).viewerAccess.canDeleteBranch,
        ).toBe(expected);
      }),
  );

  it.effect("deletes only an unchanged remote fork branch of a MERGED PR", () =>
    Effect.gen(function* () {
      route(
        ["PullRequestBranchToDelete", branchToDelete()],
        ["PullRequestSourceBranch", sourceBranch()],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* cli.runPullRequestAction({
        ...pullRequestInput,
        host: "github.enterprise.test",
        action: "delete-branch",
      });
      expect(variablesOf("updateRefs(")).toEqual([
        {
          input: {
            repositoryId: "FORK_REPO",
            refUpdates: [
              { name: "refs/heads/feat/delete", beforeOid: "abc123", afterOid: "0".repeat(40) },
            ],
          },
        },
      ]);
      expect(mockedExecute.mock.calls.at(-1)?.[0].host).toBe("github.enterprise.test");
    }),
  );

  it.effect.each([
    { label: "open PR", head: { state: "OPEN" }, source: {} },
    { label: "base branch", head: { headRefName: "main" }, source: {} },
    { label: "default branch", head: {}, source: { defaultBranchRef: { name: "feat/delete" } } },
    {
      label: "changed head",
      head: {},
      source: { ref: { target: { __typename: "Commit", oid: "new-commit" } } },
    },
  ])("refuses to delete $label", ({ head, source }) =>
    Effect.gen(function* () {
      route(
        ["PullRequestBranchToDelete", branchToDelete(head)],
        ["PullRequestSourceBranch", sourceBranch(source)],
      );
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const error = yield* Effect.flip(
        cli.runPullRequestAction({ ...pullRequestInput, action: "delete-branch" }),
      );
      expect(error._tag).toBe("GitHubBranchDeletionRefusedError");
      expect(variablesOf("updateRefs(")).toEqual([]);
    }),
  );

  it.effect(
    "arms/cancels stack auto-merge, strips agent credits, and merges immediately when CLEAN",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        route(
          [
            "stacks?pull_request=7",
            [
              {
                number: 3,
                url: "https://api.github.com/repos/acme/web/stacks/3",
                base: { ref: "main" },
                pull_requests: [
                  { number: 6, head: { ref: "one", sha: "aaa" }, state: "open", draft: false },
                  { number: 7, head: { ref: "two", sha: "bbb" }, state: "open", draft: false },
                ],
              },
            ],
          ],
          [NODE_ID_QUERY, nodeIdAnswer("PR_7")],
        );
        yield* cli.runPullRequestAction({
          ...pullRequestInput,
          action: "enable-auto-merge",
          mergeMethod: "squash",
          stackNumber: 3,
          expectedStackHeads: [
            { number: 6, headSha: "aaa" },
            { number: 7, headSha: "bbb" },
          ],
        });
        yield* cli.runPullRequestAction({
          ...pullRequestInput,
          action: "disable-auto-merge",
          stackNumber: 3,
        });
        expect(variablesOf("enablePullRequestAutoMerge(")).toEqual([
          {
            input: {
              pullRequestId: "PR_7",
              mergeMethod: "SQUASH",
              expectedHeadOid: "bbb",
              includeStack: true,
            },
          },
        ]);
        expect(variablesOf("DisableStackAutoMerge")).toEqual([{ pullRequestId: "PR_7" }]);

        mockedExecute.mockReset();
        route(
          [
            "query PullRequestMergeMessage",
            {
              data: {
                repository: {
                  pullRequest: {
                    isMergeQueueEnabled: false,
                    headRefOid: "abc123",
                    viewerMergeBodyText:
                      "Details\n\nCo-authored-by: Alice <a@x>\nCo-authored-by: Claude <noreply@anthropic.com>",
                  },
                },
              },
            },
          ],
          ["query PullRequestActionState", actionState()],
        );
        yield* cli.runPullRequestAction({
          ...pullRequestInput,
          action: "merge",
          mergeMethod: "squash",
          removeAgentCreditsOnMerge: true,
        });
        expect(variablesOf("mergePullRequest(")).toEqual([
          {
            input: {
              pullRequestId: "PR_7",
              mergeMethod: "SQUASH",
              expectedHeadOid: "abc123",
              commitBody: "Details\n\nCo-authored-by: Alice <a@x>",
            },
          },
        ]);

        mockedExecute.mockReset();
        route(["query PullRequestActionState", actionState({ mergeStateStatus: "CLEAN" })]);
        yield* cli.runPullRequestAction({
          ...pullRequestInput,
          action: "enable-auto-merge",
          mergeMethod: "squash",
        });
        expect(variablesOf("mergePullRequest(")).toEqual([
          { input: { pullRequestId: "PR_7", mergeMethod: "SQUASH" } },
        ]);
        expect(variablesOf("enablePullRequestAutoMerge(")).toEqual([]);
      }),
  );

  it.effect.each([true, false])(
    "approves waiting workflows and enforces empty PR association rules (fork: %s)",
    (isCrossRepository) =>
      Effect.gen(function* () {
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        workflowApprovalRoutes(
          () => workflowApprovalDetail("abc123", isCrossRepository),
          heads([7], isCrossRepository),
          workflowRuns([10, 11, 12]),
        );
        yield* cli.runPullRequestAction({ ...pullRequestInput, action: "approve-workflows" });
        expect(restCallsTo("/approve").map((c) => c.path)).toEqual([
          "repos/acme/web/actions/runs/10/approve",
          "repos/acme/web/actions/runs/11/approve",
        ]);

        mockedExecute.mockReset();
        workflowApprovalRoutes(
          () => workflowApprovalDetail("abc123", isCrossRepository),
          heads([7], isCrossRepository),
          { workflow_runs: [{ ...workflowRuns([10]).workflow_runs[0], pull_requests: [] }] },
        );
        const res = yield* Effect.result(
          cli.runPullRequestAction({ ...pullRequestInput, action: "approve-workflows" }),
        );
        expect(res._tag).toBe(isCrossRepository ? "Success" : "Failure");
        expect(restCallsTo("/approve")).toHaveLength(isCrossRepository ? 1 : 0);
      }),
  );

  it.effect("refuses stale or ambiguous workflow approvals", () =>
    Effect.gen(function* () {
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      let reads = 0;
      workflowApprovalRoutes(
        () => workflowApprovalDetail(++reads === 1 ? "abc123" : "def456", true),
        heads([7], true),
        workflowRuns([10]),
      );
      expect(
        (yield* Effect.flip(
          cli.runPullRequestAction({ ...pullRequestInput, action: "approve-workflows" }),
        ))._tag,
      ).toBe("GitHubWorkflowApprovalHeadChangedError");
      expect(restCallsTo("/approve")).toEqual([]);

      mockedExecute.mockReset();
      workflowApprovalRoutes(
        () => workflowApprovalDetail("abc123", true),
        heads([7, 8], true),
        workflowRuns([]),
      );
      expect(
        yield* Effect.flip(
          cli.listWorkflowRunsRequiringApproval({
            ...pullRequestInput,
            headSha: "abc123",
            headBranch: "feat/page",
            headRepositoryOwner: "octocat",
            isCrossRepository: true,
          }),
        ),
      ).toMatchObject({
        _tag: "GitHubWorkflowApprovalRefusedError",
        reason: "head-not-unique",
        observedCount: 2,
      });
    }),
  );

  it.effect("revalidates same-repository workflow changes without a new head", () =>
    Effect.gen(function* () {
      const sha = "a".repeat(40);
      let runsChanged = false;
      let checkRunsVersion = 0;
      let reads = 0;
      let lastKnownRuns: ReadonlyArray<unknown> | undefined;
      mockedExecute.mockImplementation((call) => {
        if (call.kind !== "rest") return Effect.die("Expected REST");
        const isRuns = call.path.includes("actions/runs?");
        const isCheckRuns = call.path.includes("/check-runs?");
        const changed = (isRuns && runsChanged) || (isCheckRuns && checkRunsVersion > 0);
        if (call.ifNoneMatch && !changed) return Effect.succeed(output("", false, false, {}, 304));
        const body = call.path.endsWith("/pulls/7")
          ? { head: { sha, repo: { id: 1 } }, base: { repo: { id: 1 } } }
          : isRuns
            ? { workflow_runs: runsChanged ? workflowRuns([10]).workflow_runs : [] }
            : {};
        return json(body, {
          etag: isCheckRuns ? `checks-${checkRunsVersion}` : changed ? "new" : "old",
        });
      });
      const revalidate = yield* makeChecksRevalidator;
      const read = Effect.gen(function* () {
        reads++;
        const known = yield* KnownWorkflowRuns;
        lastKnownRuns = known?.runs;
        return {
          state: "open" as const,
          checks: [],
          headSha: sha,
          workflowApprovalsRequired: known?.runs.length ?? 0,
        };
      });
      yield* revalidate(pullRequestInput, read);
      yield* revalidate(pullRequestInput, read);
      expect(reads).toBe(1);
      runsChanged = true;
      yield* revalidate(pullRequestInput, read);
      expect(reads).toBe(2);
      const cachedRun = lastKnownRuns?.[0];
      runsChanged = false;
      checkRunsVersion = 1;
      yield* revalidate(pullRequestInput, read);
      expect(reads).toBe(3);
      expect(lastKnownRuns?.[0]).toBe(cachedRun);
    }).pipe(
      Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
        host: "github.com",
        token: Redacted.make("token"),
        credentialFingerprint: "same-repository-cache",
      }),
    ),
  );

  it.effect("sends a comment body as a variable, never inside the document", () =>
    Effect.gen(function* () {
      route([NODE_ID_QUERY, nodeIdAnswer("PR_7")]);
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      yield* cli.commentOnPullRequest({ ...pullRequestInput, body: "Looks good." });
      expect(variablesOf("addComment(")).toEqual([{ subjectId: "PR_7", body: "Looks good." }]);
      expect(queryAt(mockedExecute.mock.calls.length - 1)).not.toContain("Looks good.");
    }),
  );

  it.effect(
    "pages refused or oversized diffs, extracts withheld files, and rejects invalid commit SHAs",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        mockedExecute
          .mockReturnValueOnce(Effect.fail(diffRefused))
          .mockReturnValueOnce(Effect.succeed(output(pullRequestFiles(30, 0))));
        const paged = yield* cli.getPullRequestDiff(pullRequestInput);
        expect(paged.nextCursor).not.toBeNull();
        expect(pathAt(1)).toBe("repos/acme/web/pulls/7/files?per_page=30&page=1");

        mockedExecute
          .mockReturnValueOnce(Effect.succeed(output("diff --git a/a b/a\n@@ -1 +1 @@", true)))
          .mockReturnValueOnce(Effect.succeed(output(pullRequestFiles(1, 1))));
        const oversized = yield* cli.getPullRequestDiff(pullRequestInput);
        expect(oversized.withheldFilesReadable).toBe(true);
        expect(oversized.patch).toContain("src/file1.ts");

        const sdk = "diff --git a/patches/sdk.patch b/patches/sdk.patch\n@@ -1 +1 @@\n-old\n+new\n";
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(output(`diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n${sdk}`)),
        );
        expect(
          yield* cli.getPullRequestDiff({ ...pullRequestInput, path: "patches/sdk.patch" }),
        ).toEqual({ patch: sdk, truncated: false, nextCursor: null });

        mockedExecute.mockReturnValueOnce(Effect.succeed(output(sdk, true)));
        expect(
          (yield* Effect.flip(
            cli.getPullRequestDiff({ ...pullRequestInput, path: "patches/sdk.patch" }),
          ))._tag,
        ).toBe("GitHubPullRequestReadError");

        const sha = "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0";
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(output(`{"files":${pullRequestFiles(1, 1)}}`)),
        );
        yield* cli.getPullRequestDiff({ ...pullRequestInput, commit: sha });
        expect(pathAt(mockedExecute.mock.calls.length - 1)).toBe(
          `repos/acme/web/commits/${sha}?per_page=30&page=1`,
        );

        const callsBeforeBadCommit = mockedExecute.mock.calls.length;
        expect(
          (yield* Effect.flip(
            cli.getPullRequestDiff({ ...pullRequestInput, commit: "../../pulls/8/files" }),
          ))._tag,
        ).toBe("GitHubDiffCommitError");
        expect(mockedExecute.mock.calls.length).toBe(callsBeforeBadCommit);
      }),
  );

  it.effect("expands diff files from merge base and caches immutable refs and blobs", () =>
    Effect.gen(function* () {
      const answers: Record<string, string> = {
        "repos/acme/diff-cache/pulls/77": encodeJson({
          base: { sha: "a1b2c3d" },
          head: { sha: "b1c2d3e" },
        }),
        "repos/acme/diff-cache/compare/a1b2c3d...b1c2d3e?per_page=1&page=2": encodeJson({
          merge_base_commit: { sha: "c1d2e3f" },
        }),
        "repos/acme/diff-cache/contents/src/a.ts?ref=a1b2c3d": "base tip\n",
        "repos/acme/diff-cache/contents/src/a.ts?ref=c1d2e3f": "merge base\n",
        "repos/acme/diff-cache/contents/src/a.ts?ref=b1c2d3e": "head\n",
      };
      const paths: Array<string> = [];
      mockedExecute.mockImplementation((call) => {
        assert(call.kind === "rest");
        paths.push(call.path);
        return Effect.succeed(output(answers[call.path] ?? ""));
      });
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      const base = {
        cwd: "/w",
        repository: "acme/diff-cache",
        host: "github.com",
        number: 77,
        changeType: "change" as const,
        oldPath: "src/a.ts",
        newPath: "src/a.ts",
      };
      expect(yield* cli.getPullRequestDiffFileContents(base)).toEqual({
        oldContents: "merge base\n",
        newContents: "head\n",
      });
      expect(yield* cli.getPullRequestDiffFileContents(base)).toEqual({
        oldContents: "merge base\n",
        newContents: "head\n",
      });
      expect(paths.filter((p) => p === "repos/acme/diff-cache/pulls/77")).toHaveLength(1);
      expect(paths.filter((p) => p.includes("/compare/"))).toHaveLength(1);
      expect(paths.filter((p) => p.includes("/contents/src/a.ts"))).toHaveLength(2);
    }),
  );

  it.effect(
    "verifies REST-forbidden accounts via GraphQL with pinned credential and quota scope",
    () =>
      Effect.gen(function* () {
        const input = { cwd: "/w", host: "github.identity-fallback.test" };
        const original = {
          token: Redacted.make("original-token"),
          fingerprint: `${input.host}:original`,
        };
        mockedCredential.mockReturnValue(Effect.succeed(original));
        mockedExecute.mockImplementation((call) =>
          Effect.gen(function* () {
            expect(yield* SourceControlRateLimit.CredentialScope).toBe(original.fingerprint);
            if (call.kind === "rest") {
              mockedCredential.mockReturnValue(
                Effect.succeed({
                  token: Redacted.make("replacement-token"),
                  fingerprint: `${input.host}:replacement`,
                }),
              );
              return yield* new GitHubRequestPolicy.GitHubApiResponseError({
                host: input.host,
                operation: "getRoutingIdentity",
                status: 403,
                githubErrors: ["Resource not accessible by integration"],
              });
            }
            expect(call.authorization).toBe("Bearer original-token");
            return output(
              '{"data":{"viewer":{"databaseId":789,"login":"acme-app[bot]"}}}',
              false,
              false,
              graphqlQuota(0),
            );
          }),
        );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const quota = yield* GitHubQuota.GitHubQuota;
        yield* quota
          .observe(input.host, graphqlQuota(1))
          .pipe(
            Effect.provideService(SourceControlRateLimit.CredentialScope, original.fingerprint),
          );
        expect(yield* cli.getRoutingIdentity(input)).toEqual({
          accountId: "789",
          viewer: "acme-app[bot]",
        });
        expect(
          (yield* quota
            .admit(input.host, "graphql")
            .pipe(
              Effect.provideService(SourceControlRateLimit.CredentialScope, original.fingerprint),
              Effect.flip,
            ))._tag,
        ).toBe("SourceControlRateLimitPausedError");
        yield* quota
          .admit(input.host, "graphql")
          .pipe(
            Effect.provideService(
              SourceControlRateLimit.CredentialScope,
              `${input.host}:replacement`,
            ),
          );
      }),
  );

  it.effect(
    "caches verified credentials and refuses an unverified replacement without leaking tokens",
    () =>
      Effect.gen(function* () {
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const input = { cwd: "/w", host: "github.identity-cache.test" };
        mockedCredential.mockImplementation((host) =>
          Effect.succeed({ token: Redacted.make("test-credential-a"), fingerprint: `${host}:a` }),
        );
        mockedExecute.mockReturnValueOnce(
          Effect.succeed(output('{"id":123,"login":"maria-rcks"}')),
        );
        expect(yield* cli.getRoutingIdentity(input)).toEqual({
          accountId: "123",
          viewer: "maria-rcks",
        });
        expect(yield* cli.getRoutingIdentity(input)).toEqual({
          accountId: "123",
          viewer: "maria-rcks",
        });
        mockedCredential.mockImplementation((host) =>
          Effect.succeed({ token: Redacted.make("test-credential-b"), fingerprint: `${host}:b` }),
        );
        mockedExecute.mockReturnValueOnce(
          Effect.fail(
            new GitHubRequestPolicy.GitHubApiResponseError({
              host: "github.com",
              operation: "getRoutingIdentity",
              status: 502,
            }),
          ),
        );
        const failure = yield* Effect.flip(cli.getRoutingIdentity(input));
        expect(failure._tag).toBe("GitHubApiResponseError");
        expect(String(failure)).not.toContain("test-credential-b");
      }),
  );

  it.effect("enforces pull request subject scope before reactions and review thread writes", () =>
    Effect.gen(function* () {
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      route([
        SUBJECT_SCOPE_QUERY,
        {
          data: {
            repository: { pullRequest: { id: "PR_kwDOA" } },
            node: { __typename: "IssueComment", id: "IC_1", pullRequest: { id: "PR_kwDOA" } },
          },
        },
      ]);
      yield* cli.setReaction({
        ...pullRequestInput,
        subjectId: "IC_1",
        content: "heart",
        reacted: true,
      });
      expect(variablesOf("addReaction(")).toEqual([{ subjectId: "IC_1", content: "HEART" }]);

      mockedExecute.mockReset();
      route([
        SUBJECT_SCOPE_QUERY,
        {
          data: {
            repository: { pullRequest: { id: "PR_thisOne" } },
            node: {
              __typename: "IssueComment",
              id: "IC_99",
              pullRequest: { id: "PR_someOtherOne" },
            },
          },
        },
      ]);
      expect(
        (yield* Effect.flip(
          cli.setReaction({
            ...pullRequestInput,
            subjectId: "IC_99",
            content: "heart",
            reacted: true,
          }),
        ))._tag,
      ).toBe("GitHubSubjectScopeError");
      expect(mockedExecute).toHaveBeenCalledTimes(1);

      // regression: #41735 a thread id from another pull request is refused before any write
      for (const write of [
        { mutation: "AddReviewThreadReply", body: "hello" },
        { mutation: "ResolveReviewThread", resolved: true },
      ]) {
        mockedExecute.mockReset();
        route([
          SUBJECT_SCOPE_QUERY,
          {
            data: {
              repository: { pullRequest: { id: "PR_thisOne" } },
              node: {
                __typename: "PullRequestReviewThread",
                id: "PRRT_other",
                threadPullRequest: { id: "PR_someOtherOne" },
              },
            },
          },
        ]);
        const error = yield* Effect.flip(
          write.body === undefined
            ? cli.setReviewThreadResolution({
                ...pullRequestInput,
                threadId: "PRRT_other",
                resolved: write.resolved,
              })
            : cli.replyToReviewThread({
                ...pullRequestInput,
                threadId: "PRRT_other",
                body: write.body,
              }),
        );
        expect(error._tag).toBe("GitHubSubjectScopeError");
        expect(variablesOf(write.mutation)).toEqual([]);
      }
    }),
  );

  it.effect.each([false, true])(
    "decodes checks across pages and remembers reviewer refusal (%s)",
    (refused) =>
      Effect.gen(function* () {
        if (refused)
          mockedExecute.mockReturnValueOnce(json({ ...coreResponse(), errors: [refusedReviewer] }));
        mockedExecute
          .mockReturnValueOnce(
            json(
              coreResponse({
                reviewRequests: {
                  nodes: [
                    { requestedReviewer: { __typename: "User", login: "reviewer", name: null } },
                  ],
                },
                labels: { nodes: [{ name: "bug", color: "ff0000", description: "Broken" }] },
                commits: {
                  nodes: [
                    {
                      commit: {
                        statusCheckRollup: {
                          contexts: {
                            nodes: [checkRun({ name: "first", conclusion: "SUCCESS" })],
                            pageInfo: { hasNextPage: true, endCursor: "c1" },
                          },
                        },
                      },
                    },
                  ],
                },
              }),
            ),
          )
          .mockReturnValueOnce(
            Effect.succeed(
              output(checkContextsPage([checkRun({ name: "last", conclusion: "FAILURE" })], null)),
            ),
          );
        const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
        const read = cli.getPullRequestDetail({
          ...pullRequestInput,
          repository: `acme/refused-checks-${refused}`,
        });
        const detail = yield* read;
        expect(detail.checks.map((c) => c.name).sort()).toEqual(["first", "last"]);
        expect(detail.checksState).toBe("failing");
        if (refused) {
          expect(variablesOf("PullRequestCore").map((v) => v["requestedReviewers"])).toEqual([
            100, 0,
          ]);
          mockedExecute.mockReturnValueOnce(json(coreResponse()));
          yield* read;
          expect(variablesOf("PullRequestCore").at(-1)).toMatchObject({ requestedReviewers: 0 });
        } else {
          expect(detail.reviewRequestLogins).toEqual(["reviewer"]);
          expect(detail.labels).toEqual([{ name: "bug", color: "ff0000", description: "Broken" }]);
        }
      }),
  );

  it.effect("pages review threads and fetches reactor names only for non-viewer reactions", () =>
    Effect.gen(function* () {
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              reviewThreadsPage([thread("PRRT_1", "c1")], "Y3Vyc29yOjE", [
                { __typename: "User", login: "prior", name: null, avatarUrl: "https://avatars/p" },
              ]),
            ),
          ),
        )
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              reviewThreadsPage(
                [
                  {
                    ...thread("PRRT_2", "c2"),
                    comments: threadComments(["c2"], null, 1, {
                      __typename: "Bot",
                      login: "later-bot",
                      avatarUrl: "https://avatars/later-bot",
                    }),
                  },
                ],
                null,
              ),
            ),
          ),
        );
      const conversation = yield* cli.listReviewThreadComments(pullRequestInput);
      const later = callAt(1);
      assert(later.kind === "graphql");
      expect(later).toMatchObject({
        operationName: "ReviewThreadPages",
        variables: { after: "Y3Vyc29yOjE" },
      });
      expect(conversation.comments.map((c) => c.id)).toEqual(["c1", "c2"]);
      expect(conversation.botLogins.has("later-bot")).toBe(true);

      mockedExecute.mockReset();
      const comments = threadComments(["others", "viewer"], null);
      const [others, viewer] = comments.nodes;
      mockedExecute
        .mockReturnValueOnce(
          Effect.succeed(
            output(
              reviewThreadsPage(
                [
                  {
                    ...thread("PRRT_1"),
                    comments: {
                      ...comments,
                      nodes: [
                        {
                          ...others,
                          reactionGroups: [
                            {
                              content: "HEART",
                              viewerHasReacted: true,
                              reactors: { totalCount: 2 },
                            },
                          ],
                        },
                        {
                          ...viewer,
                          reactionGroups: [
                            {
                              content: "HEART",
                              viewerHasReacted: true,
                              reactors: { totalCount: 1 },
                            },
                          ],
                        },
                      ],
                    },
                  },
                ],
                null,
              ),
            ),
          ),
        )
        .mockReturnValueOnce(
          json({
            data: {
              viewer: { login: "viewer" },
              nodes: [
                {
                  __typename: "PullRequestReviewComment",
                  id: "others",
                  reactionGroups: [
                    {
                      content: "HEART",
                      viewerHasReacted: true,
                      reactors: { totalCount: 2 },
                      named: {
                        nodes: ["octocat", "viewer"].map((login) => ({
                          __typename: "User",
                          login,
                        })),
                      },
                    },
                  ],
                },
              ],
            },
          }),
        );
      const reacted = yield* cli.listReviewThreadComments(pullRequestInput);
      expect(variablesOf("ReactorNames")).toEqual([{ ids: ["others"] }]);
      expect(reacted.reactionsById.get("others") ?? reacted.comments[0]?.reactions).toEqual([
        { content: "heart", count: 2, viewerHasReacted: true, actors: ["octocat"] },
      ]);
    }),
  );

  it.effect("encodes removed labels and retries node id lookup after failure", () =>
    Effect.gen(function* () {
      const cli = yield* GitHubPullRequestApi.GitHubPullRequestApi;
      mockedExecute.mockReturnValue(Effect.succeed(output("[]")));
      yield* cli.setLabels({
        ...pullRequestInput,
        labels: ["good first issue", "area/web"],
        applied: false,
      });
      expect(callAt(0)).toMatchObject({
        method: "DELETE",
        path: "repos/acme/web/issues/7/labels/good%20first%20issue",
      });
      expect(callAt(1)).toMatchObject({
        method: "DELETE",
        path: "repos/acme/web/issues/7/labels/area%2Fweb",
      });

      mockedExecute.mockReset();
      mockedExecute
        .mockReturnValueOnce(Effect.succeed(output('{"message":"not found"}')))
        .mockReturnValueOnce(json(nodeIdAnswer("PR_25")))
        .mockReturnValueOnce(Effect.succeed(output("{}")));
      const write = () =>
        cli.setPullRequestFilesViewed({
          ...pullRequestInput,
          number: 25,
          files: [{ path: "src/a.ts", viewed: true }],
        });
      expect((yield* Effect.flip(write()))._tag).toBe("GitHubPullRequestReadError");
      yield* write();
      expect(varsAt(2)["_0_pullRequestId"]).toEqual("PR_25");
    }),
  );
});
