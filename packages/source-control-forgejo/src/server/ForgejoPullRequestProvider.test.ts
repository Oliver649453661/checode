import * as HostProcess from "@cheche/shared/HostProcess";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoPullRequestProvider from "./ForgejoPullRequestProvider.ts";

interface ApiRequest {
  readonly path: string;
  readonly method: string;
  readonly body: unknown;
}

interface ApiReply {
  readonly stdout: string;
  readonly stderr?: string;
  readonly httpStatus?: number;
}

const GT_LOGINS = JSON.stringify([
  { host: "https://forge.example:3000/forgejo", user: "maria", active: true },
]);

function forgejoProvider(onApi: (input: ApiRequest) => ApiReply) {
  const cliLayer = ForgejoCli.layer.pipe(
    Layer.provide(
      TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "git") {
              return Effect.succeed(
                TestSourceControlHost.processOutput("", {
                  exitCode: ChildProcessSpawner.ExitCode(2),
                }),
              );
            }
            if (input.args[0] === "auth") {
              return Effect.succeed(TestSourceControlHost.processOutput(GT_LOGINS));
            }
            const url = new URL(input.args.at(-1)!);
            const methodIndex = input.args.indexOf("--method");
            const method = methodIndex === -1 ? "GET" : (input.args[methodIndex + 1] ?? "GET");
            const apiPath = `${url.pathname.replace(/^\/forgejo\/api\/v1\//u, "")}${url.search}`;
            const body =
              input.stdin === undefined ? undefined : (JSON.parse(input.stdin) as unknown);
            const result = onApi({ path: apiPath, method, body });
            const status = result.httpStatus ?? 200;
            const ok = status >= 200 && status < 300;
            return Effect.succeed(
              TestSourceControlHost.processOutput(result.stdout, {
                stderr: `HTTP/1.1 ${status}\n${result.stderr ?? ""}`,
                exitCode: ChildProcessSpawner.ExitCode(ok ? 0 : 1),
              }),
            );
          },
        },
      }),
    ),
    Layer.provide(FileSystem.layerNoop({ exists: () => Effect.succeed(false) })),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("unexpected http request")),
      ),
    ),
    Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
    Layer.provide(Layer.succeed(HostProcess.HomeDirectory, "/home/maria")),
  );
  return ForgejoPullRequestProvider.make.pipe(Effect.provide(cliLayer));
}

it.effect("filters listed pull requests by the requested state", () =>
  Effect.gen(function* () {
    // Forgejo answers a `state=closed` query with merged and closed-unmerged rows alike.
    const rows = [true, false].map((merged) => ({
      number: merged ? 1 : 2,
      title: `Pull request ${merged ? 1 : 2}`,
      body: "",
      html_url: `https://forge.example:3000/maria/project/pulls/${merged ? 1 : 2}`,
      user: { login: "maria" },
      state: "closed",
      merged,
      head: { ref: "feature", sha: "head-sha", repo: null },
      base: { ref: "main", sha: "base-sha", repo: null },
      created_at: "2026-10-12T00:00:00Z",
      updated_at: "2026-10-12T00:00:00Z",
      closed_at: "2026-10-13T00:00:00Z",
      merged_at: merged ? "2026-10-13T00:00:00Z" : null,
      labels: [],
    }));
    const provider = yield* forgejoProvider((input) => {
      const [path, query] = input.path.split("?");
      assert.strictEqual(path, "repos/maria/project/pulls");
      const params = new URLSearchParams(query);
      // A merged list asks Forgejo for closed rows and separates them itself.
      const state = params.get("state");
      assert.ok(state === "closed" || state === "open" || state === "all");
      const page = params.get("page") === "1" && state !== "open" ? rows : [];
      return { stdout: JSON.stringify(page) };
    });
    const input = {
      cwd: "/forgejo",
      repository: "maria/project",
      host: "forge.example:3000",
      involvement: "all" as const,
      viewer: "maria",
      limit: 10,
    };
    const numbers = (state: "open" | "closed" | "merged" | "all") =>
      provider
        .listChangeRequests({ ...input, state })
        .pipe(Effect.map((page) => page.items.map((item) => item.number)));

    assert.deepStrictEqual(yield* numbers("merged"), [1]);
    assert.deepStrictEqual(yield* numbers("closed"), [2]);
    assert.deepStrictEqual(yield* numbers("all"), [1, 2]);
    assert.deepStrictEqual(yield* numbers("open"), []);
  }),
);

const fastForwardOnly = {
  cwd: "/forgejo",
  repository: "maria/project",
  host: "forge.example:3000",
  number: 3,
};
const fastForwardOnlySettings = {
  allow_merge_commits: false,
  allow_squash_merge: false,
  allow_rebase: false,
  allow_rebase_explicit: false,
  allow_fast_forward_only_merge: true,
  default_merge_style: "fast-forward-only",
};
const fastForwardOnlyProvider = (
  writes: Array<{ path: string; body: unknown; method?: string }>,
  mergeSettings: object = fastForwardOnlySettings,
  timeline: ReadonlyArray<{ type: string }> = [],
) =>
  forgejoProvider((input) => {
    const [path, query] = input.path.split("?");
    const reply = (value: unknown): ApiReply => ({ stdout: JSON.stringify(value) });
    if (input.method === "POST") {
      writes.push({ path: input.path, body: input.body });
      return reply("");
    }
    if (input.method === "DELETE") {
      writes.push({ path: input.path, body: input.body, method: "DELETE" });
      return reply("");
    }
    switch (path) {
      case "user":
        return reply({ login: "maria" });
      case "repos/maria/project":
        return reply({
          full_name: "maria/project",
          permissions: { push: true, admin: true },
          ...mergeSettings,
        });
      case "repos/maria/project/pulls/3":
        return reply({
          number: 3,
          title: "Fast-forward me",
          body: "",
          html_url: "https://forge.example:3000/maria/project/pulls/3",
          user: { login: "maria" },
          state: "open",
          merged: false,
          mergeable: true,
          head: { ref: "feature", sha: "head-sha", repo: null },
          base: { ref: "main", sha: "base-sha", repo: null },
          merge_base: "base-sha",
          created_at: "2026-10-12T00:00:00Z",
          updated_at: "2026-10-12T00:00:00Z",
          closed_at: null,
          merged_at: null,
          labels: [],
        });
      case "repos/maria/project/branches/main":
        return reply({});
      case "repos/maria/project/issues/3/timeline":
        // Without a `link` header the provider pages until one comes back empty.
        return reply(new URLSearchParams(query).get("page") === "1" ? timeline : []);
      default:
        return reply([]);
    }
  });

it.effect("offers a fast-forward merge on a repository that only allows fast-forward", () =>
  Effect.gen(function* () {
    const provider = yield* fastForwardOnlyProvider([]);
    const detail = yield* provider.getChangeRequest(fastForwardOnly);
    const allowed = provider.capabilities.mergeMethods.filter(
      (method) => detail.mergeCapabilities[method],
    );
    assert.deepStrictEqual(allowed, ["fast-forward"]);
  }),
);

it.effect("schedules a squash merge for when checks succeed", () =>
  Effect.gen(function* () {
    const writes: Array<{ path: string; body: unknown }> = [];
    const provider = yield* fastForwardOnlyProvider(writes, {});
    yield* provider.runAction({
      ...fastForwardOnly,
      action: "enable-auto-merge",
      mergeMethod: "squash",
    });
    assert.deepStrictEqual(writes, [
      {
        path: "repos/maria/project/pulls/3/merge",
        body: { Do: "squash", delete_branch_after_merge: false, merge_when_checks_succeed: true },
      },
    ]);
  }),
);

it.effect("reads auto-merge state from the latest timeline schedule event", () =>
  Effect.gen(function* () {
    const autoMerge = (timeline: ReadonlyArray<{ type: string }>) =>
      fastForwardOnlyProvider([], {}, timeline).pipe(
        Effect.flatMap((provider) => provider.getChangeRequest(fastForwardOnly)),
        Effect.map((detail) => detail.autoMergeEnabled),
      );
    assert.strictEqual(yield* autoMerge([]), false);
    assert.strictEqual(
      yield* autoMerge([{ type: "comment" }, { type: "pull_scheduled_merge" }, { type: "label" }]),
      true,
    );
    assert.strictEqual(
      yield* autoMerge([{ type: "pull_scheduled_merge" }, { type: "pull_cancel_scheduled_merge" }]),
      false,
    );
  }),
);

// An empty `link` header marks the last page.
const labelPage = (value: unknown): ApiReply => ({
  stdout: JSON.stringify(value),
  stderr: "link: \n",
});

it.effect("lists organization labels after repository labels, tolerating a personal owner", () =>
  Effect.gen(function* () {
    // A stateful pull request: org labels refuse a DELETE by id as Forgejo 17 does, and
    // `afterRead` lands another user's edit right after the next read is answered.
    const catalog = [
      { id: 3, name: "bug", color: "d73a4a" },
      { id: 4, name: "wip", color: "cccccc" },
      { id: 101, name: "security", color: "ff0000" },
    ];
    let applied: Array<number> = [];
    let afterRead: (() => void) | undefined;
    const respond = (input: ApiRequest, orgLabels: ApiReply): ApiReply => {
      const [route] = input.path.split("?");
      const body = input.body as { labels: Array<number> } | undefined;
      if (route === "repos/acme/web/issues/3/labels") {
        if (input.method === "POST")
          applied = [...applied, ...body!.labels.filter((id) => !applied.includes(id))];
        if (input.method === "PUT") applied = [...body!.labels];
        return labelPage("");
      }
      const deleted = /^repos\/acme\/web\/issues\/3\/labels\/(\d+)$/.exec(route ?? "");
      if (deleted && input.method === "DELETE") {
        const id = Number(deleted[1]);
        if (id === 101) return { stdout: "label does not exist", httpStatus: 422 };
        applied = applied.filter((other) => other !== id);
        return labelPage("");
      }
      if (route === "repos/acme/web/labels") {
        return labelPage(catalog.filter((label) => label.id < 100));
      }
      if (route === "orgs/acme/labels") return orgLabels;
      if (route === "repos/acme/web/pulls/3") {
        return labelPage({
          number: 3,
          title: "Tighten auth",
          body: "",
          html_url: "https://forge.example:3000/forgejo/acme/web/pulls/3",
          user: { login: "maria" },
          state: "open",
          merged: false,
          head: { ref: "feature", sha: "head-sha", repo: null },
          base: { ref: "main", sha: "base-sha", repo: null },
          created_at: "2026-10-12T00:00:00Z",
          updated_at: "2026-10-12T00:00:00Z",
          closed_at: null,
          merged_at: null,
          labels: catalog.filter((label) => applied.includes(label.id)),
        });
      }
      throw new Error(`unexpected route ${route}`);
    };
    const make = (orgLabels: ApiReply) =>
      forgejoProvider((input) => {
        const response = respond(input, orgLabels);
        const edit = input.method === "GET" ? afterRead : undefined;
        if (edit) {
          afterRead = undefined;
          edit();
        }
        return response;
      });
    const input = { cwd: "/forgejo", repository: "forgejo/acme/web", host: "forge.example:3000" };

    const org = yield* make(
      labelPage([
        { id: 99, name: "bug", color: "000000" },
        { id: 101, name: "security", color: "ff0000" },
      ]),
    );
    assert.deepStrictEqual(yield* org.listRepositoryLabels!(input), {
      items: [
        { name: "bug", color: "d73a4a" },
        { name: "wip", color: "cccccc" },
        { name: "security", color: "ff0000" },
      ],
      truncated: false,
    });
    const pull = { ...input, number: 3 };
    yield* org.setLabels!({ ...pull, labels: ["bug", "security"], applied: true });
    assert.deepStrictEqual(applied, [3, 101]);
    assert.deepStrictEqual(yield* org.listLabelCandidates!(pull), {
      candidates: [
        { name: "bug", color: "d73a4a", description: null, isApplied: true },
        { name: "wip", color: "cccccc", description: null, isApplied: false },
        { name: "security", color: "ff0000", description: null, isApplied: true },
      ],
      truncated: false,
    });

    afterRead = () => {
      applied = [...applied, 4];
    };
    yield* org.setLabels!({ ...pull, labels: ["bug"], applied: false });
    assert.deepStrictEqual(applied, [101, 4]);
    yield* org.setLabels!({ ...pull, labels: ["security"], applied: false });
    assert.deepStrictEqual(applied, [4]);

    const personal = yield* make({ stdout: "404", httpStatus: 404 });
    assert.deepStrictEqual(yield* personal.listRepositoryLabels!(input), {
      items: [
        { name: "bug", color: "d73a4a" },
        { name: "wip", color: "cccccc" },
      ],
      truncated: false,
    });
  }),
);
