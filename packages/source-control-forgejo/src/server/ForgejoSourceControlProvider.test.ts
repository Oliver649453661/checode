import {
  SourceControlProviderKind,
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import { firstNonEmptyLine } from "@cheche/source-control-core/server/discovery";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";
import * as ForgejoSourceControlProvider from "./ForgejoSourceControlProvider.ts";

const onPath = (cmd: string) => `/usr/bin/${cmd}`;
const processOutput = TestSourceControlHost.processOutput;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const jsonReply = (value: unknown) => ({ stdout: encodeJson(value) });
const requestJson = (req: HttpClientRequest.HttpClientRequest): unknown =>
  req.body._tag === "Uint8Array" ? decodeJson(new TextDecoder().decode(req.body.body)) : undefined;

interface GtReq {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}
interface GtReply {
  readonly stdout: string;
  readonly stderr?: string;
  readonly httpStatus?: number;
}

const requiredPr = {
  number: 7,
  title: "Required checks",
  body: "",
  html_url: "https://forgejo.test/acme/web/pulls/7",
  user: { login: "maria" },
  state: "open",
  merged: false,
  head: { ref: "feature", sha: "head", repo: null },
  base: { ref: "release/1.x", sha: "base", repo: null },
  created_at: "2026-10-12T00:00:00Z",
  updated_at: "2026-10-12T00:00:00Z",
  closed_at: null,
  merged_at: null,
  labels: [],
};
const requiredInput = { cwd: "/repo", repository: "acme/web", host: "forgejo.test", number: 7 };

const forgejoGtLayer = (
  onApi: (input: GtReq) => GtReply,
  opts: {
    readonly baseUrl?: string;
    readonly extraBaseUrls?: ReadonlyArray<string>;
    readonly remoteUrl?: string;
    readonly login?: string;
    readonly onCommand?: (args: ReadonlyArray<string>) => void;
  } = {},
) => {
  const baseUrl = opts.baseUrl ?? "https://forgejo.test";
  const basePath = new URL(baseUrl).pathname.replace(/\/+$/u, "");
  const logins = encodeJson(
    [baseUrl, ...(opts.extraBaseUrls ?? [])].map((host) => ({
      host,
      user: opts.login ?? "maria",
      active: true,
    })),
  );
  const support = Layer.mergeAll(
    TestSourceControlHost.layer({
      process: {
        run: (input) => {
          if (input.command === "git") {
            return Effect.succeed(
              opts.remoteUrl === undefined
                ? processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) })
                : processOutput(
                    input.args[0] === "remote" && input.args[1] === "-v"
                      ? `origin\t${opts.remoteUrl} (fetch)\n`
                      : `${opts.remoteUrl}\n`,
                  ),
            );
          }
          if (input.args[0] === "auth") return Effect.succeed(processOutput(logins));
          if (input.args[0] !== "api") {
            opts.onCommand?.(input.args);
            return Effect.succeed(processOutput(""));
          }
          const url = new URL(input.args.at(-1)!);
          const mi = input.args.indexOf("--method");
          const method = mi === -1 ? "GET" : (input.args[mi + 1] ?? "GET");
          const idx = url.pathname.indexOf("/api/v1/");
          const path = `${url.pathname.slice(idx === -1 ? `${basePath}/api/v1/`.length : idx + 8)}${url.search}`;
          const res = onApi({
            path,
            method,
            body: input.stdin === undefined ? undefined : decodeJson(input.stdin),
          });
          const status = res.httpStatus ?? 200;
          return Effect.succeed(
            processOutput(res.stdout, {
              stderr: `HTTP/1.1 ${status}\n${res.stderr ?? ""}`,
              exitCode: ChildProcessSpawner.ExitCode(status >= 200 && status < 300 ? 0 : 1),
            }),
          );
        },
      },
    }),
    Layer.succeed(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
    ),
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unexpected http request")),
    ),
    Layer.succeed(HostProcess.Platform, "linux"),
    Layer.succeed(HostProcess.HomeDirectory, "/home/maria"),
  );
  return Layer.mergeAll(ForgejoCli.layer.pipe(Layer.provide(support)), support);
};

const provideFj = <A, E, R>(
  eff: Effect.Effect<A, E, R>,
  config: string,
  onHttp: (
    req: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
  onProc: (input: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly cwd: string;
    readonly operation: string;
  }) => Effect.Effect<ReturnType<typeof processOutput>, VcsProcessSpawnError>,
) =>
  eff.pipe(
    Effect.provideService(HttpClient.HttpClient, HttpClient.make(onHttp)),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        exists: () => Effect.succeed(true),
        readFileString: () => Effect.succeed(config),
      }),
    ),
    Effect.provide(TestSourceControlHost.layer({ process: { run: onProc } })),
  );

it.effect("publishes to signed-in user regardless of owner case", () => {
  const requests: string[] = [];
  return provideFj(
    Effect.gen(function* () {
      const cli = yield* ForgejoCli.make;
      const provider = yield* ForgejoSourceControlProvider.make.pipe(
        Effect.provideService(ForgejoCli.ForgejoCli, cli),
      );
      yield* provider.createRepository({
        cwd: "/repo",
        repository: "alice/project",
        visibility: "private",
      });
      assert.deepStrictEqual(requests, [
        "GET https://forgejo.test/api/v1/user",
        "POST https://forgejo.test/api/v1/user/repos",
      ]);
    }),
    encodeJson({ hosts: { "forgejo.test": { type: "Application", token: "test-token" } } }),
    (req) => {
      requests.push(`${req.method} ${req.url}`);
      const body = req.url.endsWith("/api/v1/user")
        ? { login: "Alice" }
        : {
            full_name: "Alice/project",
            clone_url: "https://forgejo.test/Alice/project.git",
            ssh_url: "git@forgejo.test:Alice/project.git",
          };
      return Effect.succeed(HttpClientResponse.fromWeb(req, new Response(encodeJson(body))));
    },
    (input) => {
      assert.strictEqual(input.command, "fj");
      assert.deepStrictEqual(input.args, ["--host", "https://forgejo.test", "whoami"]);
      return Effect.succeed(processOutput(""));
    },
  );
});

it.effect("keeps missing required pattern ci/required-deploy pending", () =>
  Effect.gen(function* () {
    const provider = yield* ForgejoPullRequestProvider.make;
    const summary = yield* provider.getChangeRequestChecks!(requiredInput);
    const detail = yield* provider.getChangeRequest(requiredInput);
    for (const checks of [summary.checks, detail.checks]) {
      assert.deepStrictEqual(
        checks.map((c) => [c.name, c.status, c.required]),
        [
          ["ci/optional-lint", "failure", undefined],
          ["ci/required-build", "success", true],
          ["ci/required-deploy", "pending", true],
        ],
      );
    }
  }).pipe(
    Effect.provide(
      forgejoGtLayer((input) => {
        const [path, query] = input.path.split("?");
        if (path === "repos/acme/web/pulls/7") return jsonReply(requiredPr);
        if (path === "repos/acme/web/statuses/head")
          return jsonReply(
            new URLSearchParams(query).get("page") === "1"
              ? [
                  ["ci/required-build", "success"],
                  ["ci/optional-lint", "failure"],
                ].map(([context, status]) => ({
                  context,
                  status,
                  description: null,
                  target_url: null,
                  updated_at: "2026-10-12T00:00:00Z",
                }))
              : [],
          );
        if (path === "repos/acme/web/branches/release/1.x")
          return jsonReply({
            name: "release/1.x",
            protected: true,
            enable_status_check: true,
            status_check_contexts: ["ci/required-*", "ci/required-deploy", "ci/required-deploy"],
          });
        if (path === "repos/acme/web")
          return jsonReply({ full_name: "acme/web", permissions: { push: true, admin: false } });
        if (path === "user") return jsonReply({ login: "maria" });
        return jsonReply([]);
      }),
    ),
  ),
);

it.effect("follows delete-branch-after-merge setting and sends expectedHeadSha on merge", () =>
  Effect.gen(function* () {
    const base = {
      cwd: "/forgejo",
      repository: "reviewer/project",
      host: "forge.example:3000",
      number: 1,
      action: "merge",
      mergeMethod: "squash",
    } as const;
    for (const [setting, deleteBranch, sha] of [
      [{ default_delete_branch_after_merge: true }, true, undefined],
      [{ default_delete_branch_after_merge: false }, false, undefined],
      [{}, false, "0a1b2c3d4"],
    ] as const) {
      const writes: GtReq[] = [];
      const provider = yield* ForgejoPullRequestProvider.make.pipe(
        Effect.provide(
          forgejoGtLayer(
            (input) => {
              if (input.method !== "GET") writes.push(input);
              return {
                stdout:
                  input.path === "repos/reviewer/project"
                    ? JSON.stringify({ full_name: "reviewer/project", ...setting })
                    : "",
              };
            },
            { baseUrl: "https://forge.example:3000" },
          ),
        ),
      );
      yield* provider.runAction(sha ? { ...base, expectedHeadSha: sha } : base);
      assert.deepStrictEqual(
        writes.map((w) => [w.path, w.body]),
        [
          [
            "repos/reviewer/project/pulls/1/merge",
            {
              Do: "squash",
              delete_branch_after_merge: deleteBranch,
              ...(sha ? { head_commit_id: sha } : {}),
            },
          ],
        ],
      );
    }
  }),
);

it.effect.each([
  ["Ready", false, true, false, "mergeable"],
  ["Draft", true, false, true, "unknown"],
] as const)(
  "reads mergeability for %s across preview, list, summary, and detail",
  ([title, draft, mergeable, isDraft, expected]) => {
    const pr = {
      number: 42,
      title,
      body: "",
      html_url: "https://forgejo.test/maria/project/pulls/42",
      user: { login: "maria" },
      state: "open",
      merged: false,
      draft,
      mergeable,
      head: { ref: "feature", sha: "head", repo: null },
      base: { ref: "main", sha: "base", repo: null },
      created_at: "2026-09-16T00:00:00Z",
      updated_at: "2026-09-16T00:00:00Z",
      closed_at: null,
      merged_at: null,
      labels: [
        { id: 1, name: "bug", color: "ee0701", description: "Something is broken" },
        { id: 2, name: "triage", color: "c5def5", description: "" },
      ],
    };
    const requests: string[] = [];
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const input = { cwd: "/repo", repository: "maria/project", host: "forgejo.test", number: 42 };
      const preview = yield* provider.getChangeRequestPreview!(input);
      assert.deepStrictEqual(requests, ["repos/maria/project/pulls/42"]);
      assert.strictEqual(preview.isDraft, isDraft);
      const list = yield* provider.listChangeRequests({
        ...input,
        state: "open",
        involvement: "all",
        viewer: "maria",
        limit: 10,
      });
      const summary = yield* provider.getChangeRequestSummary!(input);
      const detail = yield* provider.getChangeRequest(input);
      assert.deepStrictEqual(detail.labels, [
        { name: "bug", color: "ee0701", description: "Something is broken" },
        { name: "triage", color: "c5def5", description: null },
      ]);
      for (const r of [list.items[0]!, summary, detail]) {
        assert.strictEqual(r.mergeability, expected);
        assert.strictEqual(r.isDraft, isDraft);
      }
    }).pipe(
      Effect.provide(
        forgejoGtLayer((input) => {
          requests.push(input.path);
          const [path, query] = input.path.split("?");
          if (path === "repos/maria/project/pulls")
            return jsonReply(new URLSearchParams(query).get("page") === "1" ? [pr] : []);
          if (path === "repos/maria/project/pulls/42") return jsonReply(pr);
          if (path === "repos/maria/project")
            return jsonReply({
              full_name: "maria/project",
              permissions: { push: true, admin: true },
            });
          if (path === "user") return jsonReply(pr.user);
          if (path === "repos/maria/project/branches/main")
            return jsonReply({ name: "main", protected: false });
          return jsonReply([]);
        }),
      ),
    );
  },
);

it.effect(
  "filters by label id and @me, reads assignees once, and resolves PR view URLs and refs",
  () => {
    const paths: string[] = [];
    return Effect.gen(function* () {
      const prProvider = yield* ForgejoPullRequestProvider.make;
      yield* prProvider.listChangeRequests({
        cwd: "/repo",
        repository: "maria/project",
        host: "forgejo.test",
        state: "open",
        involvement: "all",
        viewer: "maria",
        limit: 10,
        filters: { labels: [["size:S", "size:M"], ["Bug"]], author: "@me" },
      });
      const params = new URLSearchParams(
        paths.find((p) => p.startsWith("repos/maria/project/pulls?"))?.split("?")[1],
      );
      assert.deepStrictEqual(params.getAll("labels"), ["7"]);
      assert.strictEqual(params.get("poster"), "maria");

      paths.length = 0;
      const authors = yield* prProvider.searchRepositoryAuthors!({
        cwd: "/repo",
        repository: "maria/project",
        host: "forgejo.test",
      });
      assert.strictEqual(paths.length, 1);
      assert.strictEqual(authors.items.length, 3);

      paths.length = 0;
      const reviewers = yield* prProvider.listReviewerCandidates(requiredInput);
      assert.deepStrictEqual(
        reviewers.candidates.map((c) => [c.id, c.isRequested]),
        [
          ["ana", true],
          ["noor", false],
        ],
      );
      assert.strictEqual(paths.filter((p) => p.includes("/assignees")).length, 1);

      const src = yield* ForgejoSourceControlProvider.make;
      for (const ref of [
        "42",
        "#42",
        "https://forgejo.test/maria/project/pulls/42/files?w=1#diff-1",
        "http://forgejo.test:3000/git/maria/project/pulls/42/commits",
      ]) {
        assert.strictEqual(
          (yield* src.getChangeRequest({ cwd: "/repo", reference: ref })).number,
          42,
        );
      }
      assert.strictEqual(
        (yield* src
          .getChangeRequest({
            cwd: "/repo",
            reference: "https://forgejo.test/maria/project/pulls/42invalid/files",
          })
          .pipe(Effect.result))._tag,
        "Failure",
      );
    }).pipe(
      Effect.provide(
        forgejoGtLayer(
          (input) => {
            paths.push(input.path);
            const p = input.path.split("?")[0];
            if (p === "repos/maria/project/labels") return jsonReply([{ id: 7, name: "bug" }]);
            if (p === "repos/maria/project/assignees")
              return jsonReply([{ login: "dev-0" }, { login: "dev-1" }, { login: "dev-2" }]);
            if (p === "repos/acme/web/pulls/7")
              return jsonReply({ ...requiredPr, requested_reviewers: [{ login: "ana" }] });
            if (p === "repos/acme/web/assignees")
              return jsonReply([{ login: "maria" }, { login: "ana" }, { login: "noor" }]);
            if (p === "repos/maria/project/pulls/42")
              return jsonReply({
                number: 42,
                title: "Ref",
                html_url: "https://forgejo.test/maria/project/pulls/42",
                state: "open",
                merged: false,
                base: { ref: "main", sha: "b", repo: null },
                head: { ref: "feature", sha: "h", repo: null },
              });
            return jsonReply([]);
          },
          {
            extraBaseUrls: ["http://forgejo.test:3000/git"],
            remoteUrl: "https://forgejo.test/maria/project.git",
            login: "work",
          },
        ),
      ),
    );
  },
);

it.effect(
  "reads only the changed front of PR list and finds merged PRs with deleted head branches",
  () => {
    const repo = { full_name: "maria/project", owner: { login: "maria" } };
    const fork = { full_name: "Alice/renamed", owner: { login: "Alice" } };
    const pull = (n: number, sec: number, head: string, state = "open") => ({
      number: n,
      title: `PR ${n}`,
      html_url: `https://forgejo.test/maria/project/pulls/${n}`,
      state,
      merged: false,
      updated_at: `2026-10-12T00:0${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}Z`,
      base: { ref: n === 5 ? "release" : "main", label: "main", sha: "base", repo },
      head: { ref: head, label: head, sha: "h", repo: n === 5 ? fork : repo },
    });
    let pulls = Array.from({ length: 120 }, (_, i) =>
      pull(120 - i, 120 - i, 120 - i === 5 ? "feature" : `other-${120 - i}`),
    );
    let requests = 0;
    return Effect.gen(function* () {
      const provider = yield* ForgejoSourceControlProvider.make;
      const find = (headSelector: string) =>
        provider
          .listChangeRequests({ cwd: "/repo", headSelector, state: "all" })
          .pipe(Effect.map((r) => r.map((pr) => [pr.number, pr.state])));
      assert.deepStrictEqual(yield* find("alice:feature"), [[5, "open"]]);
      assert.strictEqual(requests, 4);
      pulls = [pull(121, 202, "later"), pull(5, 201, "feature", "closed"), ...pulls].filter(
        (e, i, a) => a.findIndex((o) => o.number === e.number) === i,
      );
      assert.deepStrictEqual(yield* find("later"), [[121, "open"]]);
      assert.deepStrictEqual(yield* find("alice:feature"), [[5, "closed"]]);
      assert.strictEqual(requests, 6);
      pulls = pulls.filter((e) => e.number !== 121);
      assert.deepStrictEqual(yield* find("later"), []);
      assert.strictEqual(requests, 7);
      pulls = pulls.filter((e) => e.number !== 120);
      yield* TestClock.adjust("1 hour");
      assert.deepStrictEqual(yield* find("other-120"), []);
      assert.strictEqual(requests, 11);
    }).pipe(
      Effect.provide(
        forgejoGtLayer(
          (input) => {
            const single = /\/pulls\/(\d+)$/.exec(input.path)?.[1];
            if (single !== undefined) {
              const found = pulls.find((e) => e.number === Number(single));
              return found ? jsonReply(found) : { stdout: "Not Found", httpStatus: 404 };
            }
            const params = new URLSearchParams(input.path.split("?")[1]);
            requests++;
            const page = Number(params.get("page"));
            return jsonReply(pulls.slice((page - 1) * 50, page * 50));
          },
          { remoteUrl: "https://forgejo.test/maria/project.git", login: "work" },
        ),
      ),
    );
  },
);

it.effect("finds merged PR whose head branch was deleted", () => {
  const repo = { full_name: "maria/project", owner: { login: "maria" } };
  return Effect.gen(function* () {
    const provider = yield* ForgejoSourceControlProvider.make;
    const merged = yield* provider.listChangeRequests({
      cwd: "/repo",
      headSelector: "feature",
      state: "merged",
    });
    assert.deepStrictEqual(
      merged.map((pr) => [pr.number, pr.headRefName]),
      [[7, "feature"]],
    );
  }).pipe(
    Effect.provide(
      forgejoGtLayer(
        (input) => {
          const page = new URLSearchParams(input.path.split("?")[1]).get("page");
          return jsonReply(
            page === "1"
              ? [
                  {
                    number: 7,
                    title: "Merged",
                    html_url: "https://forgejo.test/maria/project/pulls/7",
                    state: "closed",
                    merged: true,
                    merged_at: "2026-10-12T00:00:00Z",
                    base: { ref: "main", label: "main", sha: "b", repo },
                    head: { ref: "refs/pull/7/head", label: "feature", sha: "h", repo },
                  },
                  {
                    number: 8,
                    title: "Deleted fork",
                    html_url: "https://forgejo.test/maria/project/pulls/8",
                    state: "closed",
                    merged: true,
                    merged_at: "2026-10-11T00:00:00Z",
                    base: { ref: "main", label: "main", sha: "b", repo },
                    head: { ref: "refs/pull/8/head", label: "feature", sha: "f", repo: null },
                  },
                  {
                    number: 9,
                    title: "AGit",
                    html_url: "https://forgejo.test/maria/project/pulls/9",
                    state: "closed",
                    merged: true,
                    merged_at: "2026-10-10T00:00:00Z",
                    flow: 1,
                    base: { ref: "main", label: "main", sha: "b", repo },
                    head: { ref: "refs/pull/9/head", label: "feature", sha: "t", repo },
                  },
                ]
              : [],
          );
        },
        { remoteUrl: "https://forgejo.test/maria/project.git", login: "work" },
      ),
    ),
  );
});

it.effect(
  "loads and mutates reactions across comments/reviews/inline threads and enforces 500-comment cap",
  () => {
    const user = { login: "maria" };
    const review = {
      id: 8,
      body: "review",
      user,
      state: "COMMENT",
      submitted_at: "2026-09-12T00:00:00Z",
      html_url: "https://forgejo.test/maria/project/pulls/2#issuecomment-37",
      comments_count: 1,
    };
    const comment = { id: 12, body: "ordinary", user, created_at: review.submitted_at };
    const responses: Record<string, unknown> = {
      user,
      "repos/maria/project/issues/2/comments": [comment],
      "repos/maria/project/pulls/2/reviews": [review],
      "repos/maria/project/pulls/2/reviews/8": review,
      "repos/maria/project/pulls/2/reviews/9": { ...review, id: 9, html_url: "" },
      "repos/maria/project/pulls/2/commits": [],
      "repos/maria/project/issues/2/reactions": [],
      "repos/maria/project/pulls/2/reviews/8/comments": [
        {
          ...comment,
          id: 38,
          body: "inline",
          path: "file.ts",
          position: 1,
          original_position: 1,
          commit_id: "head",
          original_commit_id: "head",
          resolver: null,
        },
      ],
      "repos/maria/project/issues/comments/12/reactions": [{ content: "+1", user }],
      "repos/maria/project/issues/comments/37/reactions": [{ content: "heart", user }],
      "repos/maria/project/issues/comments/38/reactions": [
        { content: "rocket", user: { login: "reviewer" } },
      ],
    };
    const writes: GtReq[] = [];
    let reactionReads = 0;
    return Effect.gen(function* () {
      const provider = yield* ForgejoPullRequestProvider.make;
      const input = { cwd: "/repo", repository: "maria/project", host: "forgejo.test", number: 2 };
      const activity = yield* provider.getChangeRequestActivity(input);
      assert.deepStrictEqual(
        activity.comments.map((e) => [e.id, e.kind, e.reactions?.[0]?.content]),
        [
          ["12", "issue-comment", "thumbs-up"],
          ["review:8", "review", "heart"],
          ["38", "review-comment", "rocket"],
        ],
      );
      for (const reacted of [true, false]) {
        yield* provider.setReaction({ ...input, subjectId: "review:8", content: "heart", reacted });
        yield* provider.setReaction({ ...input, subjectId: "38", content: "rocket", reacted });
      }
      assert.deepStrictEqual(
        writes.map((w) => [w.method, w.path, w.body]),
        [
          ["POST", "repos/maria/project/issues/comments/37/reactions", { content: "heart" }],
          ["POST", "repos/maria/project/issues/comments/38/reactions", { content: "rocket" }],
          ["DELETE", "repos/maria/project/issues/comments/37/reactions", { content: "heart" }],
          ["DELETE", "repos/maria/project/issues/comments/38/reactions", { content: "rocket" }],
        ],
      );
      const missing = yield* provider
        .setReaction({ ...input, subjectId: "review:9", content: "heart", reacted: true })
        .pipe(Effect.result);
      assert.strictEqual(
        missing._tag === "Failure" && missing.failure.detail.includes("comment ID"),
        true,
      );

      responses["repos/maria/project/pulls/2/reviews/8/comments"] = Array.from(
        { length: 501 },
        (_, i) => ({
          ...comment,
          id: 1000 + i,
          path: "file.ts",
          position: 1,
          original_position: 1,
          commit_id: "head",
          original_commit_id: "head",
          resolver: null,
        }),
      );
      for (let i = 0; i < 500; i++)
        responses[`repos/maria/project/issues/comments/${1000 + i}/reactions`] = [];
      reactionReads = 0;
      const bounded = yield* provider.getChangeRequestActivity(input);
      assert.strictEqual(bounded.reviewThreads.length, 500);
      assert.strictEqual(bounded.commentsTruncated, true);
      assert.strictEqual(reactionReads, 502);
    }).pipe(
      Effect.provide(
        forgejoGtLayer((input) => {
          if (input.method !== "GET") {
            writes.push(input);
            return { stdout: "{}" };
          }
          const p = input.path.split("?")[0]!;
          if (/\/issues\/comments\/\d+\/reactions$/.test(p)) reactionReads++;
          return jsonReply(
            Number(new URLSearchParams(input.path.split("?")[1]).get("page")) > 1
              ? []
              : responses[p],
          );
        }),
      ),
    );
  },
);

it.effect(
  "discovers accounts, keeps server port, handles auth/gt-default/wrong-cli states, and checks out PRs",
  () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        firstNonEmptyLine("\u001b[1mgt version 2.0.0\u001b[0m\n"),
        Option.some("gt version 2.0.0"),
      );
      const auth = (payload: string, stderr = "") =>
        ForgejoSourceControlProvider.discovery.parseAuth(processOutput(payload, { stderr }));
      assert.strictEqual(
        auth(
          encodeJson([
            {
              host: "http://forgejo.local:3000",
              user: "maria",
              active: true,
              verified: true,
              error: null,
            },
          ]),
        ).status,
        "authenticated",
      );
      assert.deepStrictEqual(
        auth(
          encodeJson([
            {
              host: "http://forgejo.local:3000",
              user: "maria",
              active: true,
              verified: true,
              error: null,
            },
          ]),
        ).host,
        Option.some("forgejo.local:3000"),
      );
      assert.strictEqual(
        auth(
          encodeJson([
            {
              host: "http://forgejo.local:3000",
              user: "maria",
              active: true,
              verified: false,
              error: "authentication rejected",
            },
          ]),
        ).status,
        "unauthenticated",
      );
      assert.strictEqual(
        auth(
          encodeJson([
            {
              host: "http://forgejo.local:3000",
              user: "maria",
              active: true,
              verified: false,
              error: "cannot reach http://forgejo.local:3000 (connection refused)",
            },
          ]),
        ).status,
        "unknown",
      );
      assert.strictEqual(auth("", "Error: hosts.yml: yaml: line 3").status, "unknown");
      assert.strictEqual(auth("[]").status, "unauthenticated");
      assert.deepStrictEqual(
        ForgejoSourceControlProvider.discovery.refineUnknownRemote({
          cwd: "/repo",
          context: {
            provider: {
              kind: SourceControlProviderKind.make("unknown"),
              name: "forgejo.local",
              baseUrl: "https://forgejo.local",
            },
            remoteName: "origin",
            remoteUrl: "git@forgejo.local:maria/project.git",
          },
          auth: processOutput(
            encodeJson([{ host: "http://forgejo.local:3000", user: "maria", active: true }]),
          ),
        }),
        {
          kind: SourceControlProviderKind.make("forgejo"),
          name: "Forgejo / Gitea",
          baseUrl: "http://forgejo.local:3000",
        },
      );

      const commands: Array<ReadonlyArray<string>> = [];
      const provider = yield* ForgejoSourceControlProvider.make.pipe(
        Effect.provide(
          forgejoGtLayer(
            () =>
              jsonReply({
                number: 42,
                title: "Checkout",
                html_url: "https://forgejo.test/mount/maria/project/pulls/42",
                state: "open",
                merged: false,
                base: { ref: "main", sha: "0a1b2c3", repo: null },
                head: { ref: "feature", sha: "4d5e6f7", repo: null },
              }),
            {
              baseUrl: "https://forgejo.test/mount",
              remoteUrl: "https://forgejo.test/mount/maria/project.git",
              onCommand: (a) => commands.push(a),
            },
          ),
        ),
      );
      yield* provider.checkoutChangeRequest({ cwd: "/repo", reference: "42" });
      assert.deepStrictEqual(commands, [
        [
          "pr",
          "checkout",
          "42",
          "--host",
          "https://forgejo.test/mount",
          "--user",
          "maria",
          "--repo",
          "maria/project",
        ],
      ]);
    }),
);

it.effect(
  "reads HTTP status on failed gt API, honors gt default server, and distinguishes wrong vs broken gt",
  () =>
    Effect.gen(function* () {
      const failedCli = yield* ForgejoCli.make.pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => {
            throw new Error("unexpected");
          }),
        ),
        Effect.provide(
          TestSourceControlHost.layer({
            process: {
              run: (i) =>
                Effect.succeed(
                  i.args[0] === "auth"
                    ? processOutput(
                        encodeJson([
                          { host: "http://forgejo.local:3000", user: "maria", active: true },
                        ]),
                      )
                    : processOutput('{"message":"not found"}', {
                        stderr: "HTTP/1.1 404 Not Found\n",
                        exitCode: ChildProcessSpawner.ExitCode(1),
                      }),
                ),
            },
          }),
        ),
      );
      const failed = yield* failedCli
        .api({
          cwd: "/repo",
          repository: "http://forgejo.local:3000/maria/project",
          path: "repos/maria/project/pulls/42",
          method: "PATCH",
          body: { state: "closed" },
        })
        .pipe(Effect.result);
      assert.strictEqual(
        failed._tag === "Failure" &&
          failed.failure.detail === "Forgejo repository or pull request was not found.",
        true,
      );

      let servers = ["http://forgejo.local:3000", "http://forgejo.local:4000"];
      let defaultHost = "http://forgejo.local:4000";
      let version: "rejected" | "answered" | "timed out" | "ok" = "ok";
      const runWith = Effect.gen(function* () {
        const cli = yield* ForgejoCli.make;
        const spec = yield* ForgejoSourceControlProvider.makeDiscovery.pipe(
          Effect.provideService(ForgejoCli.ForgejoCli, cli),
        );
        assert.strictEqual(spec.type, "managed-cli");
        if (spec.type !== "managed-cli") return;
        assert.strictEqual(
          (yield* cli.resolveRepository({ cwd: "/new", repository: "maria/new" })).baseUrl,
          "http://forgejo.local:4000",
        );
        defaultHost = "http://gone.local";
        const undecided = yield* cli
          .resolveRepository({ cwd: "/new", repository: "maria/new" })
          .pipe(Effect.result);
        assert.strictEqual(
          undecided._tag === "Failure" &&
            undecided.failure.detail === ForgejoCli.NO_DEFAULT_GT_SERVER,
          true,
        );
        servers = ["http://forgejo.local:3000"];
        assert.strictEqual(
          (yield* cli.resolveRepository({ cwd: "/new", repository: "maria/new" })).baseUrl,
          "http://forgejo.local:3000",
        );

        version = "rejected";
        const wrong = yield* cli
          .resolveRepository({
            cwd: "/repo",
            repository: "http://forgejo.local:3000/maria/project",
          })
          .pipe(Effect.result);
        assert.strictEqual(wrong._tag === "Failure" && wrong.failure.reason === "wrong-cli", true);
        assert.strictEqual((yield* spec.probe("/repo")).status, "missing");
        version = "answered";
        const broken = yield* cli
          .resolveRepository({
            cwd: "/repo",
            repository: "http://forgejo.local:3000/maria/project",
          })
          .pipe(Effect.result);
        assert.strictEqual(broken._tag === "Failure" && broken.failure.reason === undefined, true);
        version = "timed out";
        const timedOut = yield* cli
          .resolveRepository({
            cwd: "/repo",
            repository: "http://forgejo.local:3000/maria/project",
          })
          .pipe(Effect.result);
        assert.strictEqual(
          timedOut._tag === "Failure" && timedOut.failure.reason === undefined,
          true,
        );
      }).pipe(
        Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
        Effect.provideService(SpawnExecutableResolution, (c) =>
          c === "gt" ? onPath(c) : undefined,
        ),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({ exists: () => Effect.succeed(false) }),
        ),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => {
            throw new Error("unexpected");
          }),
        ),
        Effect.provide(
          TestSourceControlHost.layer({
            process: {
              run: (input) => {
                if (input.command === "git")
                  return Effect.succeed(
                    processOutput("", { exitCode: ChildProcessSpawner.ExitCode(2) }),
                  );
                if (version === "timed out" && input.args[0] === "version")
                  return Effect.fail(
                    new VcsProcessTimeoutError({
                      operation: input.operation,
                      command: input.command,
                      cwd: input.cwd,
                      timeoutMs: 30_000,
                    }),
                  );
                if (
                  version === "rejected" ||
                  (version === "answered" && input.args[0] !== "version") ||
                  (version === "timed out" && input.args[0] !== "version")
                ) {
                  return input.allowNonZeroExit
                    ? Effect.succeed(
                        processOutput("help", { exitCode: ChildProcessSpawner.ExitCode(1) }),
                      )
                    : Effect.fail(
                        new VcsProcessExitError({
                          operation: input.operation,
                          command: input.command,
                          cwd: input.cwd,
                          exitCode: 1,
                          detail: "failed",
                        }),
                      );
                }
                return Effect.succeed(
                  processOutput(
                    input.args[0] === "version"
                      ? "gt version 2.0.0"
                      : input.args[0] === "config"
                        ? `${defaultHost}\n`
                        : encodeJson(
                            servers.map((host) => ({
                              host,
                              user: "maria",
                              active: true,
                              verified: true,
                              error: null,
                            })),
                          ),
                  ),
                );
              },
            },
          }),
        ),
      );
      yield* runWith;
    }),
);

it.effect(
  "prefers fj, never retries failed mutations, preserves auth failures, and sanitizes TLS/transport/timeout errors",
  () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const cfg = encodeJson({
        hosts: { "forgejo.local:3000": { type: "Application", token: "t1" } },
        aliases: { "ssh.forgejo.local:2222": "forgejo.local:3000" },
      });
      yield* provideFj(
        Effect.gen(function* () {
          const cli = yield* ForgejoCli.make;
          for (const remoteUrl of [
            "http://forgejo.local:3000/maria/project.git",
            "ssh://git@ssh.forgejo.local:2222/maria/project.git",
          ]) {
            const r = yield* cli.api({
              cwd: "/repo",
              repository: "maria/project",
              context: {
                provider: {
                  kind: SourceControlProviderKind.make("forgejo"),
                  name: "Forgejo",
                  baseUrl: "http://forgejo.local:3000",
                },
                remoteName: "origin",
                remoteUrl,
                requestedHost: "forgejo.local:3000",
              },
              path: "repos/maria/project/issues/42/comments",
              method: "POST",
              body: { body: "ok" },
            });
            assert.strictEqual(r.stdout, '{"id":99}');
          }
          assert.deepStrictEqual(requests, [
            "http://forgejo.local:3000/api/v1/repos/maria/project/issues/42/comments",
            "http://forgejo.local:3000/api/v1/repos/maria/project/issues/42/comments",
          ]);
        }),
        cfg,
        (req) => {
          requests.push(req.url);
          assert.strictEqual(req.headers.authorization, "token t1");
          assert.deepStrictEqual(requestJson(req), { body: "ok" });
          return Effect.succeed(
            HttpClientResponse.fromWeb(req, new Response('{"id":99}', { status: 201 })),
          );
        },
        (i) =>
          Effect.succeed(
            i.command === "git"
              ? processOutput("origin\thttp://forgejo.local:3000/maria/project.git (fetch)")
              : processOutput(""),
          ),
      );

      for (const status of [204, 205, 302, 401, 403, 404, 429, 500]) {
        let writes = 0;
        yield* provideFj(
          Effect.gen(function* () {
            const cli = yield* ForgejoCli.make;
            const r = yield* cli
              .api({
                cwd: "/repo",
                repository: "https://forgejo.local/maria/project",
                path: "repos/maria/project/issues/42/comments",
                method: "POST",
                body: { body: "once" },
              })
              .pipe(Effect.result);
            assert.strictEqual(r._tag, status < 300 ? "Success" : "Failure");
            if (r._tag === "Failure") assert.strictEqual(r.failure.httpStatus, status);
            assert.strictEqual(writes, 1);
          }),
          encodeJson({ hosts: { "forgejo.local": { type: "Application", token: "t1" } } }),
          (req) => {
            writes++;
            return Effect.succeed(
              HttpClientResponse.fromWeb(req, new Response(status < 300 ? null : "", { status })),
            );
          },
          (i) => {
            assert.strictEqual(i.command, "fj");
            return Effect.succeed(processOutput(""));
          },
        );
      }

      const token = "fj-secret-token";
      const runErr = (
        handler: (
          req: HttpClientRequest.HttpClientRequest,
        ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
      ) =>
        provideFj(
          Effect.gen(function* () {
            return yield* Effect.flip(
              (yield* ForgejoCli.make).api({
                cwd: "/repo",
                repository: "https://forgejo.test/maria/project",
                path: "repos/maria/project/pulls/1",
              }),
            );
          }),
          encodeJson({ hosts: { "forgejo.test": { type: "Application", token } } }),
          handler,
          () => Effect.succeed(processOutput("")),
        );
      const tls = yield* runErr((req) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request: req,
              cause: new TypeError("fetch failed", {
                cause: Object.assign(new Error("cert"), {
                  code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
                }),
              }),
            }),
          }),
        ),
      );
      assert.include(tls.detail, "NODE_EXTRA_CA_CERTS");
      assert.isUndefined(tls.cause);
      const leaked = yield* runErr((req) =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request: req,
              cause: Object.assign(new Error(`bad ${token}`), { code: `leaked ${token}` }),
            }),
          }),
        ),
      );
      assert.notInclude(leaked.detail, token);
      const hanging = yield* Effect.forkChild(
        runErr(() => Effect.never),
        { startImmediately: true },
      );
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(hanging)).detail, "Forgejo API request timed out.");

      for (const scenario of ["authenticated", "revoked", "missing", "invalid-storage"] as const) {
        const cmds: string[] = [];
        yield* Effect.gen(function* () {
          const spec = yield* ForgejoSourceControlProvider.makeDiscovery;
          assert.strictEqual(spec.type, "managed-cli");
          if (spec.type !== "managed-cli") return;
          const res = yield* spec.probe("/repo");
          assert.strictEqual(res.executable, scenario === "missing" ? "gt" : "fj");
          assert.strictEqual(
            res.auth.status,
            scenario === "revoked"
              ? "unauthenticated"
              : scenario === "invalid-storage"
                ? "unknown"
                : "authenticated",
          );
          assert.strictEqual(
            cmds.some((c) => c.startsWith("gt ")),
            scenario === "missing",
          );
        }).pipe(
          Effect.provide(
            ForgejoCli.layer.pipe(
              Layer.provideMerge(
                TestSourceControlHost.layer({
                  process: {
                    run: (input) => {
                      cmds.push(`${input.command} ${input.args.join(" ")}`);
                      if (input.command === "git")
                        return Effect.succeed(
                          processOutput("http://forgejo.local:3000/maria/project.git\n"),
                        );
                      if (input.command === "fj") {
                        if (scenario === "missing")
                          return Effect.fail(
                            new VcsProcessSpawnError({
                              operation: input.operation,
                              command: input.command,
                              cwd: input.cwd,
                              cause: new Error("missing"),
                            }),
                          );
                        if (input.args[0] === "version")
                          return Effect.succeed(processOutput("fj 0.10.0"));
                        if (scenario === "invalid-storage")
                          return Effect.succeed(processOutput(""));
                        return Effect.succeed(
                          processOutput("", {
                            exitCode: ChildProcessSpawner.ExitCode(scenario === "revoked" ? 1 : 0),
                          }),
                        );
                      }
                      return Effect.succeed(
                        processOutput(
                          input.args[0] === "version"
                            ? "gt version 2.0.0"
                            : encodeJson([
                                {
                                  host: "http://forgejo.local:3000",
                                  user: "maria",
                                  active: true,
                                  verified: true,
                                  error: null,
                                },
                              ]),
                        ),
                      );
                    },
                  },
                }),
              ),
              Layer.provide(
                Layer.succeed(
                  FileSystem.FileSystem,
                  FileSystem.makeNoop({
                    exists: () => Effect.succeed(true),
                    readFileString: () =>
                      Effect.succeed(scenario === "invalid-storage" ? "{invalid" : cfg),
                  }),
                ),
              ),
              Layer.provide(
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make((req) =>
                    Effect.succeed(
                      HttpClientResponse.fromWeb(req, Response.json({ login: "maria" })),
                    ),
                  ),
                ),
              ),
            ),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.HomeDirectory, "/home/maria"),
          Effect.provideService(SpawnExecutableResolution, onPath),
        );
      }
    }),
);
