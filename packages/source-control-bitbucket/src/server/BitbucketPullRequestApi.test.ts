import * as NodeServices from "@effect/platform-node/NodeServices";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import { assert, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BitbucketApi from "./BitbucketApi.ts";
import * as BitbucketPullRequestApi from "./BitbucketPullRequestApi.ts";

const API_BASE = "https://api.bitbucket.org/2.0";

interface RecordedCall {
  readonly method: string;
  readonly url: string;
  readonly body: string | undefined;
}

type Reply = string | Response;

function makeHarness(
  respond: (call: RecordedCall, index: number) => Reply,
  env: Record<string, string> = {
    CHECODE_BITBUCKET_API_BASE_URL: API_BASE,
    CHECODE_BITBUCKET_ACCESS_TOKEN: "test-token",
  },
) {
  const calls: Array<RecordedCall> = [];
  const layer = BitbucketPullRequestApi.layer.pipe(
    Layer.provide(BitbucketApi.layer),
    Layer.provide(SourceControlRateLimit.layer),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const url = request.url.startsWith(API_BASE)
            ? request.url.slice(API_BASE.length)
            : request.url;
          const body =
            request.body._tag === "Uint8Array"
              ? new TextDecoder().decode(request.body.body)
              : undefined;
          const call: RecordedCall = { method: request.method, url, body };
          const index = calls.length;
          calls.push(call);
          const reply = respond(call, index);
          const response = reply instanceof Response ? reply : new Response(reply, { status: 200 });
          return Effect.succeed(HttpClientResponse.fromWeb(request, response));
        }),
      ),
    ),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
    Layer.provide(TestSourceControlHost.layer()),
    Layer.provide(NodeServices.layer),
  );
  const callAt = (index: number) => {
    const call = calls[index];
    assert.isDefined(call);
    return call;
  };
  const filterOfCall = (index: number): string | null => {
    const url = callAt(index).url;
    return new URLSearchParams(url.slice(url.indexOf("?") + 1)).get("q");
  };
  return { layer, calls, callAt, filterOfCall };
}

function page(count: number, firstNumber: number, next?: string): string {
  return JSON.stringify({
    pagelen: 50,
    size: count,
    values: Array.from({ length: count }, (_, index) => ({
      id: firstNumber + index,
      title: `Pull request ${firstNumber + index}`,
      state: "OPEN",
      created_on: "2026-06-16T05:04:32+00:00",
      updated_on: "2026-06-16T05:04:33+00:00",
      source: { branch: { name: "feat/page" } },
      destination: { branch: { name: "master" } },
      links: { html: { href: `https://bitbucket.org/acme/web/pull-requests/${firstNumber}` } },
    })),
    ...(next === undefined ? {} : { next }),
  });
}

function valuePage(values: ReadonlyArray<unknown>, next?: string): string {
  return JSON.stringify({ values, ...(next === undefined ? {} : { next }) });
}

const bilal = { uuid: "{bilal}", nickname: "bilal" };
const octocat = { uuid: "{octocat}", nickname: "octocat" };
const hubot = { uuid: "{hubot}", nickname: "hubot", account_id: "557058:hubot" };

function pullRequestJson(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    id: 7,
    title: "Pull request 7",
    state: "OPEN",
    author: bilal,
    created_on: "2026-06-16T05:04:32+00:00",
    updated_on: "2026-06-16T05:04:33+00:00",
    source: { branch: { name: "feat/page" } },
    destination: { branch: { name: "master" } },
    links: { html: { href: "https://bitbucket.org/acme/web/pull-requests/7" } },
    ...overrides,
  });
}

it.effect("follows the cursor Bitbucket sends rather than counting offsets", () => {
  const next = `${API_BASE}/repositories/acme/web/pullrequests?page=2`;
  const { layer, callAt } = makeHarness((_call, index) =>
    index === 0 ? page(50, 1, next) : page(50, 51),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    const batch = yield* api.listPullRequests({
      repository: "acme/web",
      state: "open",
      limit: 100,
    });

    assert.strictEqual(batch.items.length, 100);
    assert.isFalse(batch.truncated);
    assert.strictEqual(`${API_BASE}${callAt(1).url}`, next);
  }).pipe(Effect.provide(layer));
});

it.effect("counts the rows it walked past as more to come", () => {
  const next = `${API_BASE}/repositories/acme/web/pullrequests?page=2`;
  const { layer } = makeHarness((_call, index) => (index === 0 ? page(50, 1, next) : page(50, 51)));
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    const batch = yield* api.listPullRequests({
      repository: "acme/web",
      state: "open",
      limit: 99,
    });

    assert.strictEqual(batch.items.length, 99);
    assert.isTrue(batch.truncated);
  }).pipe(Effect.provide(layer));
});

it.effect("narrows by the reader's words and by where it left off at once", () => {
  const { layer, filterOfCall } = makeHarness(() => page(0, 1));
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    yield* api.listPullRequests({
      repository: "acme/web",
      state: "open",
      limit: 50,
      query: "page",
      cursor: { updatedBefore: "2026-07-02T00:00:00+00:00", delivered: 50 },
    });

    expect(filterOfCall(0)).toBe(
      '(title ~ "page" OR description ~ "page") AND updated_on < 2026-07-02T00:00:00.001Z',
    );
  }).pipe(Effect.provide(layer));
});

it.effect("narrows by author and draft state in the same query", () => {
  const { layer, filterOfCall } = makeHarness(() => page(0, 1));
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    yield* api.listPullRequests({
      repository: "acme/web",
      state: "open",
      limit: 50,
      author: 'ana"',
      draft: false,
    });

    expect(filterOfCall(0)).toBe(
      '(author.nickname = "ana\\"" OR author.display_name = "ana\\"") AND draft = false',
    );
  }).pipe(Effect.provide(layer));
});

it.effect("refuses a commit that is not a sha rather than reading it into a URL", () => {
  const { layer, calls } = makeHarness(() => "{}");
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    const error = yield* Effect.flip(
      api.getPullRequestDiff({
        repository: "acme/web",
        number: 7,
        commit: "../../acme/other/diff/deadbeef",
      }),
    );

    assert.strictEqual(error._tag, "BitbucketDiffCommitError");
    assert.strictEqual(calls.length, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("reads every file version the patch states, not only the paths asked about", () => {
  const { layer, callAt } = makeHarness(() =>
    [
      "diff --git a/a.ts b/a.ts",
      "index 1111111..2222222 100644",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "diff --git a/b.ts b/b.ts",
      "index 3333333..4444444 100644",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1 +1 @@",
      "-c",
      "+d",
      "",
    ].join("\n"),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    const revisions = yield* api.getFileRevisions({
      repository: "acme/web",
      number: 71,
      paths: ["a.ts", "missing.ts"],
    });

    assert.deepStrictEqual(
      [...revisions.revisions],
      [
        ["a.ts", "2222222"],
        ["b.ts", "4444444"],
        ["missing.ts", ""],
      ],
    );
    assert.strictEqual(revisions.complete, true);
    expect(callAt(0)).toMatchObject({ url: "/repositories/acme/web/pullrequests/71/diff" });
  }).pipe(Effect.provide(layer));
});

it.effect("returns the complete commit timeline oldest first across pages", () => {
  const next = `${API_BASE}/commits?page=2`;
  const { layer, callAt } = makeHarness((_call, index) =>
    index === 0
      ? valuePage(
          [
            { hash: "ddd", message: "fourth", date: "2026-07-04T00:00:00Z" },
            { hash: "ccc", message: "third", date: "2026-07-03T00:00:00Z" },
          ],
          next,
        )
      : valuePage([
          { hash: "bbb", message: "second", date: "2026-07-02T00:00:00Z" },
          { hash: "aaa", message: "first", date: "2026-07-01T00:00:00Z" },
        ]),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    const commits = yield* api.listCommits({ repository: "acme/web", number: 7 });

    expect(commits.map((commit) => commit.oid)).toEqual(["aaa", "bbb", "ccc", "ddd"]);
    expect(`${API_BASE}${callAt(1).url}`).toBe(next);
  }).pipe(Effect.provide(layer));
});

it.effect("posts a comment as a JSON document, so the body stays text", () => {
  const { layer, callAt } = makeHarness(() => "{}");
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    yield* api.comment({ repository: "acme/web", number: 7, body: "true" });

    expect(callAt(0)).toMatchObject({
      method: "POST",
      url: "/repositories/acme/web/pullrequests/7/comments",
      body: '{"content":{"raw":"true"}}',
    });
  }).pipe(Effect.provide(layer));
});

it.effect("reassembles a thread from the flat comment list, replies included", () => {
  const { layer } = makeHarness(() =>
    JSON.stringify({
      values: [
        {
          id: 10,
          content: { raw: "rename this" },
          user: { nickname: "bilal" },
          created_on: "2026-06-16T05:04:32+00:00",
          inline: { path: "src/a.ts", to: 12, from: null },
          resolution: { type: "pullrequest_comment_resolution" },
        },
        {
          id: 11,
          content: { raw: "done" },
          user: { nickname: "julius" },
          created_on: "2026-06-16T06:04:32+00:00",
          parent: { id: 10 },
        },
        {
          id: 12,
          content: { raw: "thanks" },
          user: { nickname: "bilal" },
          created_on: "2026-06-16T07:04:32+00:00",
          parent: { id: 11 },
        },
        {
          id: 13,
          content: { raw: "ship it" },
          user: { nickname: "bilal" },
          created_on: "2026-06-16T08:04:32+00:00",
        },
      ],
    }),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    const { threads } = yield* api.listComments({ repository: "acme/web", number: 7 });

    assert.strictEqual(threads.length, 1);
    expect(threads[0]).toMatchObject({
      id: "10",
      path: "src/a.ts",
      line: 12,
      side: "right",
      isResolved: true,
    });
    expect(threads[0]?.comments.map((comment) => comment.id)).toEqual(["10", "11", "12"]);
  }).pipe(Effect.provide(layer));
});

it.effect("asks for the credentials' permission on this repository, and nobody else's", () => {
  const { layer, callAt, filterOfCall } = makeHarness(() =>
    JSON.stringify({ values: [{ type: "repository_permission", permission: "read" }] }),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    assert.isFalse(yield* api.getRepositoryPermission({ repository: "acme/web" }));

    expect(new URL(callAt(0).url, API_BASE).pathname).toBe(
      "/user/workspaces/acme/permissions/repositories",
    );
    assert.strictEqual(filterOfCall(0), 'repository.full_name="acme/web"');
  }).pipe(Effect.provide(layer));
});

it.effect("reads HTTP 403 from the permissions endpoint as an unknown permission", () => {
  const { layer } = makeHarness(() => new Response("", { status: 403 }));
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    assert.isTrue(yield* api.getRepositoryPermission({ repository: "acme/web" }));
  }).pipe(Effect.provide(layer));
});

it.effect("reads the workspace's people and marks whoever is already a reviewer", () => {
  const { layer, callAt } = makeHarness((call) =>
    call.url.startsWith("/workspaces/")
      ? JSON.stringify({ values: [{ user: bilal }, { user: octocat }, { user: hubot }] })
      : pullRequestJson({ reviewers: [octocat] }),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    const list = yield* api.listReviewerCandidates({ repository: "acme/web", number: 7 });

    expect(callAt(1).url).toBe("/workspaces/acme/members?pagelen=50");
    expect(list.candidates.map((candidate) => [candidate.id, candidate.isRequested])).toEqual([
      ["{octocat}", true],
      ["{hubot}", false],
    ]);
    assert.isFalse(list.truncated);
  }).pipe(Effect.provide(layer));
});

it.effect("writes the reviewer set back with the one being asked added to it", () => {
  const { layer, callAt } = makeHarness((call) =>
    call.method === "PUT" ? "{}" : pullRequestJson({ reviewers: [octocat] }),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    yield* api.setReviewerRequest({
      repository: "acme/web",
      number: 7,
      reviewers: [{ id: "{hubot}" }],
      requested: true,
    });

    const call = callAt(1);
    expect(call.method).toBe("PUT");
    expect(call.url).toBe("/repositories/acme/web/pullrequests/7");
    expect(JSON.parse(call.body ?? "")).toEqual({
      reviewers: [{ uuid: "{octocat}" }, { uuid: "{hubot}" }],
    });
  }).pipe(Effect.provide(layer));
});

const headSha = "9f3a7c2d8b1e6f045a9c3d7e2b8f1a6c0d4e5f93";
const pipelineCheck = (name: string, buildNumber: number) => ({
  name,
  url: `https://bitbucket.org/acme/web/pipelines/results/${buildNumber}`,
  nativeId: headSha,
});
const pullRequestTarget = {
  type: "pipeline_pullrequest_target",
  source: "feat/page",
  destination: "master",
  destination_commit: { hash: "0d4e5f939f3a" },
  commit: { hash: headSha },
  pullrequest: { id: 7 },
  selector: { type: "pull-requests", pattern: "**" },
};
const pipelineJson = (commit = headSha) =>
  JSON.stringify({
    uuid: "{pipe}",
    state: { name: "COMPLETED" },
    target: { ...pullRequestTarget, commit: { hash: commit } },
  });
const replyByUrl = (replies: Record<string, string | number>) => (call: RecordedCall) => {
  const reply = replies[call.url] ?? 404;
  return typeof reply === "number" ? new Response("", { status: reply }) : reply;
};

it.effect("reads the logs of a pipeline's failed steps, and says why a check has none", () => {
  const steps = "/repositories/acme/web/pipelines/%7Bpipe%7D/steps";
  const step = (name: string, result: string) => ({
    uuid: `{${name}}`,
    name,
    started_on: "2026-06-16T05:04:32+00:00",
    state: { result: { name: result } },
  });
  const { layer } = makeHarness(
    replyByUrl({
      "/repositories/acme/web/pipelines/183": pipelineJson(),
      "/repositories/acme/web/pipelines/184": pipelineJson("0d4e5f939f3a"),
      "/repositories/acme/web/pipelines/185": 403,
      "/repositories/acme/web/pipelines/186": 429,
      [`${steps}?pagelen=100`]: valuePage([
        step("Changes", "SKIPPED"),
        step("Build", "SUCCESSFUL"),
        step("Lint", "FAILED"),
        step("Test", "FAILED"),
        step("Types", "FAILED"),
        step("Deploy", "NOT_RUN"),
      ]),
      [`${steps}/%7BLint%7D/log`]: "+ vp lint\n2 problems\n\n",
      [`${steps}/%7BTest%7D/log`]: "+ vp test\n1 failed\n\n",
    }),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;
    const elsewhere = {
      ...pipelineCheck("Elsewhere", 183),
      url: "https://bitbucket.org/acme/other/pipelines/results/183",
    };
    const read = (checks: ReadonlyArray<typeof elsewhere>) =>
      api.readCheckLogs({ repository: "acme/web", checks, tailLines: 2 });

    const logs = yield* read([
      pipelineCheck("Pipeline", 183),
      elsewhere,
      pipelineCheck("Stale", 184),
      pipelineCheck("Denied", 185),
    ]);
    const limited = yield* Effect.flip(read([pipelineCheck("Limited", 186)]));

    expect(logs.map(({ name, log, detail }) => [name, log, detail])).toEqual([
      [
        "Pipeline",
        "Step: Lint\n2 problems\n\nStep: Test\n1 failed",
        "Failed steps not shown: Types.",
      ],
      ["Elsewhere", null, expect.stringContaining("does not link")],
      ["Stale", null, expect.stringContaining("built another commit")],
      ["Denied", null, expect.stringContaining("read:pipeline:bitbucket")],
    ]);
    assert.strictEqual(limited._tag, "BitbucketResponseError");
  }).pipe(Effect.provide(layer));
});

it.effect("re-runs a pull request's pipeline once, however many checks link to it", () => {
  const { layer, calls } = makeHarness(
    replyByUrl({
      "/repositories/acme/web/pipelines/183": pipelineJson(),
      "/repositories/acme/web/pipelines/": "{}",
    }),
  );
  return Effect.gen(function* () {
    const api = yield* BitbucketPullRequestApi.BitbucketPullRequestApi;

    const reruns = yield* api.rerunChecks({
      repository: "acme/web",
      checks: [
        pipelineCheck("Pipeline", 183),
        {
          ...pipelineCheck("Pipeline, by its older link", 183),
          url: "https://bitbucket.org/acme/web/addon/pipelines/home#!/results/183",
        },
        {
          name: "Preview",
          url: "https://ci.example.com/acme/web/pipelines/results/183",
          nativeId: headSha,
        },
      ],
    });

    expect(reruns.map(({ name, rerun }) => [name, rerun])).toEqual([
      ["Pipeline", true],
      ["Pipeline, by its older link", true],
      ["Preview", false],
    ]);
    const posts = calls.filter((call) => call.method === "POST");
    assert.strictEqual(posts.length, 1);
    expect(posts[0]?.url).toBe("/repositories/acme/web/pipelines/");
    expect(JSON.parse(posts[0]?.body ?? "")).toEqual({
      target: { ...pullRequestTarget, pullrequest: { id: "7" } },
    });
  }).pipe(Effect.provide(layer));
});
