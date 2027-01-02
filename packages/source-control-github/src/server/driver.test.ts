import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpClient, HttpClientResponse } from "effect/http";

import { makeIsRepositoryStarred, makeStarRepository } from "./driver.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";

describe("starred", () => {
  it.effect("checks and stars only a valid repository, true only on 204", () => {
    const paths: Array<string> = [];
    const starred = new Set(["/user/starred/Oliver649453661/checode"]);
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        paths.push(`${request.method} ${path}`);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(null, { status: starred.has(path) ? 204 : 404 }),
          ),
        );
      }),
    );
    const credentials = Layer.succeed(
      GitHubCredentials.GitHubCredentials,
      GitHubCredentials.GitHubCredentials.of({
        get: (host) =>
          Effect.succeed({
            host,
            token: Redacted.make("token"),
            source: "gh" as const,
            fingerprint: `${host}:token`,
          }),
        saved: () => Effect.succeedNone,
        fingerprint: (host, token) => Effect.succeed(`${host}:${token}`),
        invalidate: () => Effect.void,
      }),
    );
    const api = GitHubRest.layer.pipe(
      Layer.provideMerge(
        GitHubAppSignIn.layer.pipe(
          Layer.provide(
            Layer.mergeAll(TestSourceControlHost.layer(), FeatureFlags.layerTest(), http),
          ),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(credentials, http, GitHubQuota.layer, SourceControlRateLimit.layer),
      ),
    );
    return Effect.gen(function* () {
      const isStarred = yield* makeIsRepositoryStarred;
      const star = yield* makeStarRepository;
      assert.isTrue(yield* isStarred("github.com", "Oliver649453661/checode"));
      assert.isFalse(yield* isStarred("github.com", "cheche/uploadthing"));
      assert.isFalse(yield* isStarred("github.com", "Oliver649453661/checode/../../user"));
      assert.isFalse(yield* isStarred("github.com", "../repos"));
      assert.isTrue(yield* star("github.com", "Oliver649453661/checode"));
      assert.isFalse(yield* star("github.com", "cheche/uploadthing"));
      assert.isFalse(yield* star("github.com", "Oliver649453661/checode/../../user"));
      assert.isFalse(yield* star("github.com", "../repos"));
      assert.deepStrictEqual(paths, [
        "GET /user/starred/Oliver649453661/checode",
        "GET /user/starred/cheche/uploadthing",
        "PUT /user/starred/Oliver649453661/checode",
        "PUT /user/starred/cheche/uploadthing",
      ]);
    }).pipe(Effect.provide(api));
  });
});
