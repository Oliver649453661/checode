import * as HostProcess from "@cheche/shared/HostProcess";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as TanStackSourceApi from "./TanStackSourceApi.ts";
import * as Credentials from "./TanStackSourceCredentials.ts";
import * as TanStackSourcePullRequestProvider from "./TanStackSourcePullRequestProvider.ts";

const HOST = "source.tanstack.com";

/**
 * Shaped like `GET /pulls/{n}` of a private pull request: its head is `owner:branch` in the
 * companion repository, and Source has stored no file or line counts for it.
 */
const PRIVATE_PULL = {
  number: 42,
  title: "Fix the thing",
  state: "open",
  visibility: "private",
  draft: false,
  author: "bob",
  head: "acme:fix/thing",
  createdAt: 1_000,
  body: null,
  base: "main",
  headRepo: "acme/web.private",
  headSha: "c".repeat(40),
  baseSha: "b".repeat(40),
  mergeCommitSha: null,
  mergedAt: null,
  mergedBy: null,
  mergeable: null,
  changedFiles: null,
  changedLines: null,
};

const FILES = {
  baseSha: "b".repeat(40),
  headSha: "c".repeat(40),
  mergeBaseSha: "b".repeat(40),
  available: true,
  truncated: false,
  files: [
    { path: "a.ts", status: "modified", additions: 3, deletions: 1 },
    { path: "b.ts", status: "added", additions: 4, deletions: 0 },
  ],
};

const RESPONSES: Record<string, unknown> = {
  "/repos/acme/web/pulls/42": PRIVATE_PULL,
  "/repos/acme/web/pulls/42/files": FILES,
  "/repos/acme/web/pulls/42/checks": { checks: [], upToDate: null, mayMerge: true },
  "/repos/acme/web/pulls/42/stack": { members: [] },
  [`/repos/acme/web/check-runs?sha=${"c".repeat(40)}`]: [],
  "/repos/acme/web/ci/runs?pull=42&limit=30": { items: [], next: null },
  "/repos/acme/web/issues/42": {
    timeline: [
      { id: 1, comment: "Looks good", author: "alice", at: 2_000 },
      { event: "head_updated", actor: "bob", at: 3_000 },
    ],
    next: null,
  },
  "/repos/acme/web/pulls/42/comments": [],
  "/repos/acme/web/pulls/42/commits": {
    baseSha: null,
    headSha: null,
    mergeBaseSha: null,
    available: true,
    commits: [],
  },
  "/user": { username: "alice" },
};

const httpClientLayer = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) => {
    const url = new URL(request.url);
    const route = `${url.pathname.slice("/api/v1".length)}${url.search}`;
    if (!(route in RESPONSES)) return Effect.die(`unexpected ${route}`);
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(RESPONSES[route])));
  }),
);

const credentialsLayer = Credentials.layer.pipe(
  Layer.provide(TestSourceControlHost.layer()),
  Layer.provide(Layer.succeed(HostProcess.Environment, { SRC_TOKEN: "test-token" })),
  Layer.provide(Layer.succeed(HostProcess.WorkingDirectory, "/server")),
);

const providerLayer = Layer.mergeAll(
  TanStackSourceApi.layer.pipe(Layer.provide(credentialsLayer), Layer.provide(httpClientLayer)),
  credentialsLayer,
  httpClientLayer,
);

const provider = TanStackSourcePullRequestProvider.make.pipe(Effect.provide(providerLayer));

describe("TanStackSourcePullRequestProvider.getChangeRequest", () => {
  // A client without this host's definition percent-encodes the owner's `@`; stored links
  // keep the web's own spelling, and older ones name the companion that holds the branch.
  it.effect.each(["acme/web", "acme/web.private"])(
    "reads a private pull request of %s",
    (repository) =>
      Effect.gen(function* () {
        const detail = yield* (yield* provider).getChangeRequest({
          host: HOST,
          repository,
          number: 42,
          cwd: "/repo",
        });
        assert.strictEqual(detail.url, `https://${HOST}/@acme/web/pull/42`);
        assert.strictEqual(detail.visibility, "private");
        assert.strictEqual(detail.headBranch, "fix/thing");
        assert.strictEqual(detail.headRepositoryNameWithOwner, "acme/web.private");
        // Source stores no counts for it, so they come from its files.
        assert.deepStrictEqual(
          [detail.changedFiles, detail.additions, detail.deletions],
          [2, 7, 1],
        );
      }),
  );
});

describe("TanStackSourcePullRequestProvider.getChangeRequestActivity", () => {
  it.effect("reads the comments of a timeline that also holds events", () =>
    Effect.gen(function* () {
      const activity = yield* (yield* provider).getChangeRequestActivity({
        host: HOST,
        repository: "acme/web",
        number: 42,
        cwd: "/repo",
      });
      assert.deepStrictEqual(
        activity.comments.map((comment) => comment.body),
        ["Looks good"],
      );
    }),
  );
});
