import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BitbucketApi from "./BitbucketApi.ts";
import * as BitbucketPullRequestApi from "./BitbucketPullRequestApi.ts";
import { bitbucketViewerPermissions, make } from "./BitbucketPullRequestProvider.ts";

const API_BASE = "https://api.bitbucket.org/2.0";

const PULL_REQUEST_JSON = {
  id: 1,
  title: "Check polling",
  state: "OPEN",
  source: { branch: { name: "feature" } },
  destination: { branch: { name: "main" } },
  created_on: "2026-09-16T00:00:00Z",
  updated_on: "2026-09-16T00:00:00Z",
  links: { html: { href: "https://bitbucket.org/acme/web/pull-requests/1" } },
};

function makeHarness(
  respond: (pathname: string) => Response,
  env: Record<string, string> = {
    CHECODE_BITBUCKET_API_BASE_URL: API_BASE,
    CHECODE_BITBUCKET_ACCESS_TOKEN: "test-token",
  },
) {
  const paths: Array<string> = [];
  const configLayer = ConfigProvider.layer(ConfigProvider.fromEnv({ env }));
  const layer = BitbucketPullRequestApi.layer.pipe(
    Layer.provide(BitbucketApi.layer),
    Layer.provide(SourceControlRateLimit.layer),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const url = new URL(request.url);
          const pathname = url.pathname.replace(/^\/2\.0/u, "");
          paths.push(pathname);
          return Effect.succeed(HttpClientResponse.fromWeb(request, respond(pathname)));
        }),
      ),
    ),
    Layer.provideMerge(configLayer),
    Layer.provide(TestSourceControlHost.layer()),
    Layer.provide(NodeServices.layer),
  );
  return { layer, paths, configLayer };
}

function defaultResponse(pathname: string): Response {
  if (pathname.endsWith("/diffstat")) return Response.json({ values: [] });
  if (pathname.endsWith("/conflicts")) return Response.json({ values: [] });
  if (pathname.endsWith("/statuses")) return Response.json({ values: [] });
  if (pathname.endsWith("/comments")) return Response.json({ values: [] });
  if (pathname.endsWith("/commits")) return Response.json({ values: [] });
  if (pathname.includes("/permissions/repositories"))
    return Response.json({ values: [{ type: "repository_permission", permission: "write" }] });
  return Response.json(PULL_REQUEST_JSON);
}

it.effect.each([
  { state: "MERGED", mergedAt: "2025-06-16T23:40:46.222Z", closedAt: null },
  { state: "DECLINED", mergedAt: null, closedAt: "2025-06-16T23:40:46.222Z" },
])("reads the $state time from closed_on", ({ state, mergedAt, closedAt }) =>
  Effect.gen(function* () {
    const { layer } = makeHarness((pathname) =>
      pathname.endsWith("/pullrequests/52")
        ? Response.json({
            id: 52,
            title: "Release",
            state,
            source: { branch: { name: "release" } },
            destination: { branch: { name: "master" } },
            created_on: "2025-06-16T06:20:58.415108+00:00",
            // Comments after merging move this timestamp.
            updated_on: "2025-06-20T10:00:00.000000+00:00",
            closed_on: "2025-06-16T23:40:46.222238+00:00",
            links: { html: { href: "https://bitbucket.org/acme/web/pull-requests/52" } },
          })
        : defaultResponse(pathname),
    );
    const provider = yield* make.pipe(Effect.provide(layer));
    const detail = yield* provider.getChangeRequest({
      cwd: "/repo",
      repository: "acme/web",
      host: "bitbucket.org",
      number: 52,
    });

    expect({ mergedAt: detail.mergedAt, closedAt: detail.closedAt }).toEqual({
      mergedAt,
      closedAt,
    });
  }),
);

it.effect.each([
  { operation: "getMergeability", match: "/conflicts", activity: false },
  { operation: "listChecks", match: "/statuses", activity: false },
  { operation: "getRepositoryPermission", match: "/permissions/repositories", activity: false },
  { operation: "listComments", match: "/comments", activity: true },
  { operation: "listCommits", match: "/commits", activity: true },
] as const)(
  "preserves rate limits from $operation while recovering other optional-read failures",
  ({ match, activity }) =>
    Effect.gen(function* () {
      const reference = {
        cwd: "/repo",
        repository: "acme/web",
        number: 1,
        host: "bitbucket.org",
      };
      for (const status of [429, 403]) {
        const { layer } = makeHarness((pathname) =>
          pathname.includes(match)
            ? new Response("", {
                status,
                ...(status === 429 ? { headers: { "retry-after": "120" } } : {}),
              })
            : defaultResponse(pathname),
        );
        const provider = yield* make.pipe(Effect.provide(layer));
        const result = yield* activity
          ? Effect.result(provider.getChangeRequestActivity(reference))
          : Effect.result(provider.getChangeRequest(reference));
        if (status === 429) {
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { reason: "rate-limited", retryAt: 120_000 },
          });
        } else {
          expect(result._tag).toBe("Success");
        }
      }
    }),
);

it.effect("reads checks and PR state without diff, mergeability, or permission requests", () =>
  Effect.gen(function* () {
    let limited = false;
    const { layer, paths } = makeHarness((pathname) =>
      pathname.endsWith("/statuses")
        ? limited
          ? new Response("", { status: 429, headers: { "retry-after": "120" } })
          : Response.json({ values: [{ name: "build", state: "FAILED" }] })
        : defaultResponse(pathname),
    );
    const provider = yield* make.pipe(Effect.provide(layer));
    const read = provider.getChangeRequestChecks;
    if (read === undefined) return yield* Effect.die("checks read missing");
    const input = { cwd: "/repo", repository: "acme/web", host: "bitbucket.org", number: 1 };
    expect((yield* read(input)).checks[0]?.status).toBe("failure");
    expect(paths.toSorted()).toEqual([
      "/repositories/acme/web/pullrequests/1",
      "/repositories/acme/web/pullrequests/1/statuses",
    ]);
    limited = true;
    expect(yield* Effect.flip(read(input))).toMatchObject({
      reason: "rate-limited",
      retryAt: 120_000,
    });
  }),
);

it.effect.each([
  { state: "INPROGRESS", checksState: "pending" },
  { state: "SUCCESSFUL", checksState: "passing" },
  { state: "FAILED", checksState: "failing" },
] as const)("rolls up a $state check into the detail's checksState", ({ state, checksState }) =>
  Effect.gen(function* () {
    const { layer } = makeHarness((pathname) =>
      pathname.endsWith("/statuses")
        ? Response.json({ values: [{ name: "build", state }] })
        : defaultResponse(pathname),
    );
    const provider = yield* make.pipe(Effect.provide(layer));
    const detail = yield* provider.getChangeRequest({
      cwd: "/repo",
      repository: "acme/web",
      host: "bitbucket.org",
      number: 1,
    });

    expect(detail.checksState).toBe(checksState);
  }),
);

it.effect("serves only Bitbucket Cloud hosts unless an API base url is configured", () =>
  Effect.gen(function* () {
    const servedHosts = (env: Record<string, string>) => {
      const { layer, configLayer } = makeHarness(defaultResponse, env);
      return make.pipe(
        Effect.map(({ servesHost }) =>
          ["bitbucket.org", "altssh.bitbucket.org", "bitbucket.example.com"].filter(
            (host) => servesHost?.(host) === true,
          ),
        ),
        Effect.provide(Layer.merge(layer, configLayer)),
      );
    };

    expect(yield* servedHosts({})).toEqual(["bitbucket.org", "altssh.bitbucket.org"]);
    expect(
      yield* servedHosts({ CHECODE_BITBUCKET_API_BASE_URL: "https://bitbucket.example.com/api" }),
    ).toEqual(["bitbucket.org", "altssh.bitbucket.org", "bitbucket.example.com"]);
  }),
);

describe("bitbucketViewerPermissions", () => {
  it("keeps merge from credentials that can only read the repository", () => {
    expect(bitbucketViewerPermissions({ canWrite: false })).toEqual({
      actions: ["close"],
      comment: true,
      resolve: true,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: true,
    });
  });
});
