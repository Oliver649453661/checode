import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import { SourceControlProviderKind } from "@cheche/contracts";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import { rateLimitTag } from "./GitHubRequestPolicy.ts";

describe("rateLimitTag", () => {
  it("does not classify a clean HTTP 200 GraphQL response with remaining 0 as rate-limited", () => {
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-resource": "graphql" };
    expect(rateLimitTag({ status: 200, headers })).toBeUndefined();
    expect(rateLimitTag({ status: 200, headers, graphqlErrors: [] })).toBeUndefined();
  });

  it("classifies an HTTP 200 GraphQL response with remaining 0 and untyped or RATE_LIMITED errors as RateLimited", () => {
    const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-resource": "graphql" };
    expect(
      rateLimitTag({
        status: 200,
        headers,
        graphqlErrors: [{ message: "Something went wrong" }],
      }),
    ).toBe("RateLimited");
    expect(
      rateLimitTag({
        status: 200,
        headers,
        graphqlErrors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }],
      }),
    ).toBeUndefined();
    expect(
      rateLimitTag({
        status: 200,
        headers,
        graphqlErrors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
      }),
    ).toBeUndefined();
  });

  it("classifies typed or secondary GraphQL rate-limit errors accurately", () => {
    expect(
      rateLimitTag({
        status: 200,
        headers: { "x-ratelimit-remaining": "10" },
        graphqlErrors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
      }),
    ).toBe("RateLimited");
    expect(
      rateLimitTag({
        status: 200,
        headers: { "x-ratelimit-remaining": "0", "retry-after": "60" },
        graphqlErrors: [{ message: "You have exceeded a secondary rate limit." }],
      }),
    ).toBe("SecondaryRateLimited");
  });

  it("classifies HTTP 200 GraphQL secondary rate-limit and abuse errors even with remaining primary quota", () => {
    const headers = { "x-ratelimit-remaining": "4950", "x-ratelimit-resource": "graphql" };
    expect(
      rateLimitTag({
        status: 200,
        headers,
        graphqlErrors: [{ message: "You have exceeded a secondary rate limit." }],
      }),
    ).toBe("SecondaryRateLimited");
    expect(
      rateLimitTag({
        status: 200,
        headers,
        graphqlErrors: [{ message: "You have triggered an abuse detection mechanism." }],
      }),
    ).toBe("SecondaryRateLimited");
  });

  it("still classifies HTTP 403 and 429 limit responses without GraphQL errors", () => {
    expect(
      rateLimitTag({
        status: 403,
        headers: { "x-ratelimit-remaining": "0" },
        graphqlErrors: [],
      }),
    ).toBe("RateLimited");
    expect(rateLimitTag({ status: 429, headers: {} })).toBe("RateLimited");
  });
});

describe("GitHubRequestPolicy secondary rate-limit scoping", () => {
  it.effect(
    "records secondary rate-limit pauses under the credential fingerprint without globally pausing other tokens",
    () => {
      let activeToken = "token-a";
      const layer = GitHubRequestPolicy.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(GitHubCredentials.GitHubCredentials, {
              get: (host) =>
                Effect.sync(() => ({
                  host,
                  token: Redacted.make(activeToken),
                  source: "gh" as const,
                  fingerprint: `${host}:${activeToken}`,
                })),
              saved: () => Effect.succeedNone,
              fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
              invalidate: () => Effect.void,
            }),
            GitHubAppSignIn.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  TestSourceControlHost.layer(),
                  FeatureFlags.layerTest(),
                  Layer.succeed(
                    HttpClient.HttpClient,
                    HttpClient.make((request) =>
                      Effect.succeed(
                        HttpClientResponse.fromWeb(request, new Response(null, { status: 500 })),
                      ),
                    ),
                  ),
                ),
              ),
            ),
            GitHubQuota.layer,
            SourceControlRateLimit.layer,
          ),
        ),
      );
      return Effect.gen(function* () {
        const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
        const limits = yield* SourceControlRateLimit.SourceControlRateLimit;

        const failed = yield* Effect.flip(
          policy.request<string, never, never>(
            {
              host: "github.com",
              operation: "search",
              resource: "graphql",
              allowReserve: false,
            },
            () =>
              Effect.succeed({
                _tag: "SecondaryRateLimited" as const,
                status: 429,
                headers: { "retry-after": "60" },
              }),
          ),
        );
        expect(failed).toMatchObject({
          _tag: "GitHubApiRateLimitError",
          rateLimitRecorded: true,
        });

        // Unscoped host check stays unpaused, and token-b succeeds immediately.
        yield* limits.check({
          provider: SourceControlProviderKind.make("github"),
          host: "github.com",
        });
        activeToken = "token-b";
        const ok = yield* policy.request(
          {
            host: "github.com",
            operation: "search",
            resource: "graphql",
            allowReserve: false,
          },
          () => Effect.succeed({ _tag: "Ok" as const, value: "ok", status: 200, headers: {} }),
        );
        expect(ok).toBe("ok");
      }).pipe(Effect.provide(layer));
    },
  );
});
