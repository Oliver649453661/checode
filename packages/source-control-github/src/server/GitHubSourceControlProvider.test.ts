import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import { SourceControlProviderKind } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import { userFacingSourceControlDetail } from "@cheche/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import type * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";

import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const out = (
  stdout: string,
  opts?: { readonly stderr?: string; readonly exitCode?: number },
): SourceControlHost.SourceControlProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(opts?.exitCode ?? 0),
  stdout,
  stderr: opts?.stderr ?? "",
  stdoutTruncated: false,
  stderrTruncated: false,
});
const remotesOut = (...entries: ReadonlyArray<readonly [string, string]>) =>
  entries.flatMap(([n, u]) => [`${n}\t${u} (fetch)`, `${n}\t${u} (push)`]).join("\n");
const restRes = (body: unknown, status = 200): GitHubRest.GitHubRestResponse => ({
  status,
  headers: {},
  body: body === undefined ? "" : encodeJson(body),
  truncated: false,
  invalidUtf8: false,
});
const repoJson = (host: string, fullName: string, defaultBranch = "main") => ({
  full_name: fullName,
  html_url: `https://${host}/${fullName}`,
  ssh_url: `git@${host}:${fullName}.git`,
  default_branch: defaultBranch,
});
const prNode = (number: number, headRefName: string, owner = "acme") => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/acme/web/pull/${number}`,
  baseRefName: "main",
  headRefName,
  headRefOid: "f".repeat(40),
  state: "OPEN",
  isDraft: false,
  mergedAt: null,
  closedAt: null,
  isCrossRepository: owner !== "acme",
  updatedAt: "2026-01-02T00:00:00Z",
  headRepository: { name: "web", nameWithOwner: `${owner}/web` },
  headRepositoryOwner: { __typename: "User", login: owner },
});

interface GraphQlCall {
  readonly host: string;
  readonly operationName: string;
  readonly lookups: ReadonlyArray<Readonly<Record<string, unknown>>>;
}
type GraphQlRespond = (
  lookup: Readonly<Record<string, unknown>>,
  call: GraphQlCall,
) => unknown | Response;

function graphQlHttp(respond: GraphQlRespond, calls: GraphQlCall[]) {
  return HttpClient.make((req) =>
    Effect.sync(() => {
      const sent =
        req.body._tag === "Uint8Array"
          ? (JSON.parse(new TextDecoder().decode(req.body.body)) as {
              operationName: string;
              variables: Record<string, unknown>;
            })
          : { operationName: "", variables: {} };
      const prefixes = [
        ...new Set(Object.keys(sent.variables).flatMap((k) => /^_\d+_/.exec(k) ?? [])),
      ];
      const lookups =
        prefixes.length === 0
          ? [sent.variables]
          : prefixes.map((p) =>
              Object.fromEntries(
                Object.entries(sent.variables)
                  .filter(([k]) => k.startsWith(p))
                  .map(([k, v]) => [k.slice(p.length), v]),
              ),
            );
      const call: GraphQlCall = {
        host: new URL(req.url).hostname.replace(/^api\./, ""),
        operationName: sent.operationName,
        lookups,
      };
      calls.push(call);
      const answers = lookups.map((l) => respond(l, call));
      const refusal = answers.find((a) => a instanceof Response);
      return HttpClientResponse.fromWeb(
        req,
        refusal ??
          new Response(
            encodeJson({
              data: Object.fromEntries(
                answers.map((a, i) => [
                  prefixes.length === 0 ? "repository" : `${prefixes[i]}repository`,
                  a,
                ]),
              ),
            }),
            { headers: { "content-type": "application/json" } },
          ),
      );
    }),
  );
}

function harness(input: {
  readonly remotes: string;
  readonly api?: Partial<GitHubRest.GitHubRest["Service"]>;
  readonly graphql?: GraphQlRespond;
  readonly credential?: (
    host: string,
  ) => Effect.Effect<
    GitHubCredentials.GitHubCredential,
    GitHubCredentials.GitHubCredentialUnavailableError
  >;
  readonly localBranches?: ReadonlyArray<string>;
  readonly originUrls?: string;
}) {
  const git: Array<readonly [string, unknown]> = [];
  const graphqlCalls: GraphQlCall[] = [];
  const rec =
    <A>(name: string, value: A) =>
    (args: unknown) =>
      Effect.sync(() => (git.push([name, args]), value));
  const host = TestSourceControlHost.layer({
    git: {
      execute: (args) =>
        Effect.sync(
          () => (
            git.push(["execute", args.args]),
            out(
              args.args[0] === "config"
                ? (input.originUrls ?? "git@github.com:acme/web.git\n")
                : "",
            )
          ),
        ),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      readConfigValue: () => Effect.succeed("git@github.com:acme/web.git"),
      ensureRemote: (args) =>
        Effect.sync(() => (git.push(["ensureRemote", args]), args.preferredName)),
      fetchRemoteTrackingBranch: rec("fetchRemoteTrackingBranch", undefined),
      setBranchUpstream: rec("setBranchUpstream", undefined),
      createBranch: rec("createBranch", undefined),
      writeConfigValue: rec("writeConfigValue", undefined),
      switchRef: (args) => rec("switchRef", { refName: args.refName })(args) as never,
      listLocalBranchNames: () => Effect.succeed([...(input.localBranches ?? [])]),
      resolveCommit: () => Effect.succeed({ commitSha: "abc123" }),
    },
    process: {
      run: (args) =>
        Effect.succeed(
          out(args.args[0] === "remote" ? input.remotes : "", {
            exitCode: args.args[0] === "remote" ? 0 : 1,
          }),
        ),
    },
  });
  const http = Layer.succeed(
    HttpClient.HttpClient,
    graphQlHttp(
      input.graphql ??
        (() => {
          throw new Error("Unexpected GraphQL");
        }),
      graphqlCalls,
    ),
  );
  const appSignedOut = GitHubAppSignIn.layer.pipe(
    Layer.provide(Layer.mergeAll(TestSourceControlHost.layer(), FeatureFlags.layerTest(), http)),
  );
  const creds = Layer.succeed(GitHubCredentials.GitHubCredentials, {
    get:
      input.credential ??
      ((h) =>
        Effect.succeed({
          host: h,
          token: Redacted.make("token"),
          source: "gh" as const,
          fingerprint: `${h}:token`,
        })),
    saved: () => Effect.succeedNone,
    fingerprint: (h, t) => Effect.succeed(`${h}:${t}`),
    invalidate: () => Effect.void,
  });
  const baseRest = GitHubRest.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(creds, http, GitHubQuota.layer, SourceControlRateLimit.layer, appSignedOut),
    ),
  );
  const rest = input.api
    ? Layer.effect(
        GitHubRest.GitHubRest,
        Effect.map(GitHubRest.GitHubRest, (r) => ({ ...r, ...input.api })),
      ).pipe(Layer.provideMerge(baseRest))
    : baseRest;
  return {
    layer: Layer.mergeAll(host, appSignedOut, rest, http, NodeServices.layer),
    git,
    graphqlCalls,
  };
}
const ghContext = (
  host: string,
  remoteName = "origin",
  remoteUrl = `git@${host}:acme/web.git`,
) => ({
  provider: {
    kind: SourceControlProviderKind.make("github"),
    name: "GitHub",
    baseUrl: `https://${host}`,
  },
  remoteName,
  remoteUrl,
});

describe("GitHubSourceControlProvider", () => {
  it.effect(
    "resolves Enterprise/alias repositories, filters owner:branch PRs via REST, and leaves reserve quota to interactive calls",
    () => {
      const paths: string[] = [];
      const reserves: Array<boolean | undefined> = [];
      const restPr = (n: number, mergedAt: string | null) => ({
        number: n,
        title: `PR ${n}`,
        html_url: `https://github.com/acme/web/pull/${n}`,
        state: mergedAt ? "closed" : "open",
        merged_at: mergedAt,
        closed_at: mergedAt,
        updated_at: "2026-01-02T00:00:00Z",
        base: { ref: "main", repo: { full_name: "acme/web" } },
        head: {
          ref: "main",
          sha: "f".repeat(40),
          repo: { name: "web", full_name: "me/web", owner: { login: "me", type: "User" } },
        },
      });
      const h = harness({
        remotes: remotesOut(
          ["origin", "git@github.com:me/web.git"],
          ["upstream", "https://github.com/acme/web.git"],
        ),
        api: {
          rest: (i) =>
            Effect.sync(() => {
              paths.push(`${i.host} ${i.path}`);
              reserves.push(i.allowReserve);
              return i.path.includes("/pulls?")
                ? restRes([restPr(8, null), restPr(7, "2026-01-01T00:00:00Z")])
                : restRes(repoJson("github.com", "acme/web", "trunk\u00a0"));
            }),
        },
      });
      return Effect.gen(function* () {
        const gh = yield* GitHubSourceControlProvider.make;
        const id = {
          canonicalKey: "code.acme.test/acme/web",
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: "https://code.acme.test/acme/web.git",
          },
          rootPath: "/repo",
          provider: SourceControlProviderKind.make("unknown"),
        };
        assert.strictEqual(
          (yield* gh.refineRepositoryIdentity!({
            identity: id,
            resolveContext: ({ context }) =>
              Effect.succeed({
                ...context,
                provider: { ...context.provider, kind: SourceControlProviderKind.make("github") },
              }),
          }))?.provider,
          SourceControlProviderKind.make("github"),
        );
        assert.strictEqual(yield* gh.getDefaultBranch({ cwd: "/repo" }), "trunk\u00a0");
        assert.strictEqual(
          yield* gh.resolveRemoteWebHost!({
            cwd: "/repo",
            context: ghContext("github.com-scale"),
            resolveContext: () => Effect.succeed(null),
          }),
          "github.com",
        );
        assert.deepStrictEqual(
          [
            gh.headBranchProbe?.({ headSelectors: ["me:main", "main"], state: "all" })
              .headSelectors,
            gh.headBranchProbe?.({
              headSelectors: ["me:main", "main"],
              state: "all",
              ownerHeadSelector: "me:main",
            }).headSelectors,
          ],
          [["main"], ["me:main"]],
        );
        const [open] = yield* gh.listChangeRequests({
          cwd: "/repo",
          headSelector: "me:main",
          state: "open",
          limit: 1,
        });
        const [merged] = yield* gh.listChangeRequests({
          cwd: "/repo",
          headSelector: "me:main",
          state: "merged",
          limit: 1,
        });
        yield* gh
          .listChangeRequests({
            cwd: "/repo",
            headSelector: "me:main",
            state: "open",
            repository: "me/web",
          })
          .pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));
        assert.deepStrictEqual(
          [
            [open?.number, open?.state],
            [merged?.number, merged?.state],
          ],
          [
            [8, "open"],
            [7, "merged"],
          ],
        );
        assert.deepStrictEqual(reserves.slice(1), [false, false, true]);
        assert.lengthOf(h.graphqlCalls, 0);
        assert.include(paths[1], "repos/acme/web/pulls?head=me%3Amain");
        assert.include(paths[3], "repos/me/web/pulls?head=me%3Amain");
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.effect("maps credential, rate-limit, HTTP, and GraphQL refusal errors cleanly", () => {
    let signedIn = false;
    const h = harness({
      remotes: remotesOut(["origin", "git@github.com:acme/web.git"]),
      credential: (host) =>
        signedIn
          ? Effect.succeed({
              host,
              token: Redacted.make("token"),
              source: "gh" as const,
              fingerprint: "fp",
            })
          : Effect.fail(new GitHubCredentials.GitHubCliMissingError({ host })),
      graphql: () =>
        new Response(encodeJson({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "123" },
        }),
    });
    return Effect.gen(function* () {
      const gh = yield* GitHubSourceControlProvider.make;
      const f1 = yield* gh
        .listChangeRequests({ cwd: "/repo", headSelector: "m", state: "open", limit: 1 })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("500 millis");
      assert.strictEqual((yield* Fiber.join(f1)).reason, "missing-tool");
      signedIn = true;
      const f2 = yield* gh
        .listChangeRequests({ cwd: "/repo", headSelector: "l", state: "open", limit: 1 })
        .pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("500 millis");
      const limited = yield* Fiber.join(f2);
      assert.strictEqual(limited.reason, "rate-limited");
      assert.propertyVal(limited.cause, "retryAt", 123_000);

      for (const [err, reason] of [
        [
          new GitHubRequestPolicy.GitHubApiResponseError({
            host: "github.com",
            operation: "createPullRequest",
            status: 422,
            githubErrors: ["No commits"],
          }),
          "invalid",
        ],
        [
          new GitHubRequestPolicy.GitHubApiRequestError({
            host: "github.com",
            operation: "createPullRequest",
            cause: new Error("ECONNRESET"),
          }),
          "unreachable",
        ],
        [
          new GitHubRequestPolicy.GitHubApiResponseError({
            host: "github.com",
            operation: "createPullRequest",
            status: 200,
            githubErrorTypes: ["FORBIDDEN"],
          }),
          "forbidden",
        ],
        [
          new GitHubRequestPolicy.GitHubApiResponseError({
            host: "github.com",
            operation: "createPullRequest",
            status: 500,
          }),
          undefined,
        ],
      ] as const) {
        const eh = harness({
          remotes: remotesOut(["origin", "git@github.com:acme/web.git"]),
          api: { rest: () => Effect.fail(err) },
        });
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const bodyFile = yield* fs.makeTempFileScoped({ suffix: ".md" });
          yield* fs.writeFileString(bodyFile, "Body");
          assert.strictEqual(
            (yield* (yield* GitHubSourceControlProvider.make)
              .createChangeRequest({
                cwd: "/repo",
                baseRefName: "main",
                headSelector: "feature",
                title: "T",
                bodyFile,
              })
              .pipe(Effect.flip)).reason,
            reason,
          );
        }).pipe(Effect.provide(eh.layer));
      }
    }).pipe(Effect.provide(h.layer));
  });

  it.effect(
    "reads PRs by number/URL, creates cross-repo PRs and org repos, and rejects invalid/foreign repo names",
    () => {
      const reqs: GitHubRest.GitHubRestInput[] = [];
      const h = harness({
        remotes: remotesOut(
          ["origin", "git@github.com:me/web.git"],
          ["upstream", "git@github.com:acme/web.git"],
        ),
        graphql: () => ({ pullRequest: { ...prNode(42, "feature"), baseRefName: "main\u00a0" } }),
        api: {
          rest: (i) =>
            Effect.sync(() => {
              reqs.push(i);
              if (i.path === "user") return restRes({ login: "me" });
              if (i.method === "POST" && i.path.endsWith("/pulls"))
                return restRes({ number: 1 }, 201);
              return restRes(
                repoJson(i.host, i.path.startsWith("orgs/") ? "acme/new" : "me/notes"),
              );
            }),
        },
      });
      return Effect.gen(function* () {
        const gh = yield* GitHubSourceControlProvider.make;
        const fs = yield* FileSystem.FileSystem;
        const bodyFile = yield* fs.makeTempFileScoped({ suffix: ".md" });
        yield* fs.writeFileString(bodyFile, "Body");
        assert.strictEqual(
          (yield* gh.getChangeRequest({ cwd: "/repo", reference: "#42" })).baseRefName,
          "main\u00a0",
        );
        yield* gh.getChangeRequest({
          cwd: "/repo",
          reference: "https://github.com/other/thing/pull/42",
        });
        assert.deepStrictEqual(
          h.graphqlCalls.flatMap((c) => c.lookups),
          [
            { owner: "acme", name: "web", number: 42 },
            { owner: "other", name: "thing", number: 42 },
          ],
        );

        yield* gh.createChangeRequest({
          cwd: "/repo",
          baseRefName: "main",
          headSelector: "me:feature",
          title: "Title",
          bodyFile,
          draft: true,
        });
        assert.strictEqual(reqs[0]?.path, "repos/acme/web/pulls");
        assert.strictEqual(reqs[0]?.allowReserve, true);
        assert.deepStrictEqual(reqs[0]?.body, {
          base: "main",
          head: "me:feature",
          title: "Title",
          body: "Body",
          maintainer_can_modify: true,
          draft: true,
        });

        assert.deepStrictEqual(
          yield* gh.createRepository({
            cwd: "/repo",
            repository: "acme/new",
            visibility: "private",
          }),
          {
            nameWithOwner: "acme/new",
            url: "https://github.com/acme/new",
            sshUrl: "git@github.com:acme/new.git",
          },
        );
        yield* Effect.flip(
          gh.createRepository({
            cwd: "/repo",
            repository: "git@gitlab.com:acme/new.git",
            visibility: "private",
          }),
        );
        assert.deepStrictEqual(
          yield* gh.getRepositoryCloneUrls({
            cwd: "/repo",
            context: ghContext("code.example.test"),
            repository: " notes.git ",
          }),
          {
            nameWithOwner: "me/notes",
            url: "https://code.example.test/me/notes",
            sshUrl: "git@code.example.test:me/notes.git",
          },
        );
        const beforeBad = reqs.length;
        for (const bad of ["me/", "/notes", "a/b/c/d", "", "two words"]) {
          const err = yield* Effect.flip(
            gh.getRepositoryCloneUrls({ cwd: "/repo", repository: bad }),
          );
          assert.strictEqual(
            userFacingSourceControlDetail(err.cause),
            "Repositories are named owner/name.",
          );
        }
        assert.strictEqual(reqs.length, beforeBad);
      }).pipe(Effect.provide(h.layer));
    },
  );

  it.live(
    "refuses fork checkout without default branch, picks origin fetch protocol, and keeps Enterprise on its remote",
    () => {
      const failH = harness({
        remotes: remotesOut(["origin", "git@github.com:acme/web.git"]),
        localBranches: ["main"],
        graphql: () => ({ pullRequest: prNode(6, "main", "someone") }),
        api: {
          rest: () =>
            Effect.fail(
              new GitHubRequestPolicy.GitHubApiRequestError({
                host: "github.com",
                operation: "x",
                cause: "offline",
              }),
            ),
        },
      });
      const forkH = harness({
        remotes: remotesOut(["origin", "git@github.com:acme/web.git"]),
        originUrls: "https://github.com/acme/web.git\ngit@github.com:acme/web.git\n",
        graphql: () => ({ pullRequest: prNode(7, "feature", "someone") }),
        api: {
          rest: (i) =>
            Effect.succeed(restRes(repoJson("github.com", i.path.slice("repos/".length)))),
        },
      });
      const entUrl = "git@code.example.test:team/project.git";
      const entRest: GitHubRest.GitHubRestInput[] = [];
      const entPr = {
        ...prNode(42, "feature", "team"),
        url: "https://code.example.test/team/project/pull/42",
        isCrossRepository: false,
        headRepository: { name: "project", nameWithOwner: "team/project" },
      };
      const entH = harness({
        remotes: remotesOut(["origin", "git@github.com:team/project.git"], ["enterprise", entUrl]),
        graphql: (_l, c) =>
          c.operationName === "PullRequestByNumber"
            ? { pullRequest: entPr }
            : { pullRequests: { nodes: [entPr] } },
        api: {
          rest: (i) =>
            Effect.sync(() => (entRest.push(i), restRes(repoJson(i.host, "team/project")))),
        },
      });
      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* Effect.flip(
            (yield* GitHubSourceControlProvider.make).checkoutChangeRequest({
              cwd: "/repo",
              reference: "6",
              force: true,
            }),
          );
          assert.deepStrictEqual(failH.git, []);
        }).pipe(Effect.provide(failH.layer));
        yield* Effect.gen(function* () {
          yield* (yield* GitHubSourceControlProvider.make).checkoutChangeRequest({
            cwd: "/repo",
            reference: "7",
          });
          assert.deepStrictEqual(forkH.git.find(([n]) => n === "ensureRemote")?.[1], {
            cwd: "/repo",
            preferredName: "someone",
            url: "https://github.com/someone/web",
          });
        }).pipe(Effect.provide(forkH.layer));
        assert.strictEqual(
          GitHubSourceControlProvider.pullRequestCheckoutBranchName({
            headRefName: "main",
            headOwner: "s",
            isCrossRepository: true,
            defaultBranch: "main",
          }),
          "s/main",
        );
        assert.strictEqual(
          GitHubSourceControlProvider.pullRequestCheckoutBranchName({
            headRefName: "feat",
            headOwner: "s",
            isCrossRepository: true,
            defaultBranch: "main",
          }),
          "feat",
        );
        assert.strictEqual(
          GitHubSourceControlProvider.pullRequestCheckoutBranchName({
            headRefName: "main",
            headOwner: "s",
            isCrossRepository: false,
            defaultBranch: "main",
          }),
          "main",
        );

        yield* Effect.gen(function* () {
          const gh = yield* GitHubSourceControlProvider.make;
          const input = {
            cwd: "/repo",
            context: ghContext("code.example.test", "enterprise", entUrl),
          };
          assert.strictEqual(
            (yield* gh.listChangeRequests({ ...input, state: "open", headSelector: "feature" }))[0]
              ?.url,
            entPr.url,
          );
          yield* gh.getChangeRequest({ ...input, reference: "42" });
          assert.strictEqual(yield* gh.getDefaultBranch(input), "main");
          yield* gh.checkoutChangeRequest({ ...input, reference: "42" });
          yield* gh.getRepositoryCloneUrls({ ...input, repository: "team/other" });
          yield* gh.getRepositoryCloneUrls({ ...input, repository: "github.com/team/explicit" });
          assert.deepStrictEqual(
            entRest.map(({ host, path }) => [host, path]),
            [
              ["code.example.test", "repos/team/project"],
              ["code.example.test", "repos/team/other"],
              ["github.com", "repos/team/explicit"],
            ],
          );
          assert.deepStrictEqual(entH.git.find(([n]) => n === "fetchRemoteTrackingBranch")?.[1], {
            cwd: "/repo",
            remoteName: "enterprise",
            remoteBranch: "feature",
          });
        }).pipe(Effect.provide(entH.layer), Effect.provideService(HostProcess.Environment, {}));
      });
    },
  );

  it.effect.each([
    ["pull", false, "pull-request"],
    ["issues", true, "pull-request"],
    ["issues", false, "issue"],
  ] as const)(
    "resolves %s links with pull_request=%s as %s and rejects foreign hosts",
    ([kind, hasPr, expected]) =>
      Effect.gen(function* () {
        const gh = yield* GitHubSourceControlProvider.make;
        const resolved = yield* gh.resolveLink!({
          cwd: "/x",
          url: new URL(`https://github.com/owner/repo/${kind}/42`),
        })!;
        assert.deepStrictEqual(resolved, {
          title: "T",
          body: "B",
          kind: expected,
          labels: [
            { name: "bug", color: "d73a4a" },
            { name: "help", color: null },
          ],
          ...(expected === "issue" ? { openBlockerCount: 2, blocked: true } : {}),
        });
        assert.isUndefined(
          gh.resolveLink?.({
            cwd: "/x",
            url: new URL("https://github.attacker.test/owner/repo/issues/42"),
          }),
        );
      }).pipe(
        Effect.provide(
          harness({
            remotes: "",
            api: {
              rest: () =>
                Effect.succeed(
                  restRes({
                    title: "T",
                    body: "B",
                    state: "open",
                    labels: [{ name: "bug", color: "d73a4a" }, "help"],
                    issue_dependencies_summary: { blocked_by: 2, total_blocked_by: 4 },
                    ...(hasPr ? { pull_request: { url: "x" } } : {}),
                  }),
                ),
            },
          }).layer,
        ),
      ),
  );

  it("parses multi-account gh auth status, pins configured accounts, and hints on old gh versions", () => {
    const ok = GitHubSourceControlProvider.parseGitHubAuth(
      out(
        JSON.stringify({
          hosts: {
            "github.com": [
              { state: "success", active: true, host: "github.com", login: "personal" },
              { state: "success", active: false, host: "github.com", login: "work" },
            ],
            "ghe.acme.test": [
              {
                state: "error",
                active: true,
                host: "ghe.acme.test",
                login: "jm",
                error: "expired",
              },
            ],
          },
        }),
      ),
      { hosts: { "github.com": { account: "work", enabled: true } }, tokens: {}, signIns: {} },
    );
    assert.deepStrictEqual(
      [ok.status, ok.account, ok.accounts?.length],
      ["authenticated", Option.some("work"), 3],
    );
    const bad = GitHubSourceControlProvider.discovery.parseAuth(
      out(
        JSON.stringify({
          hosts: {
            "github.com": [
              {
                state: "error",
                active: true,
                host: "github.com",
                login: "stale",
                error: "bad token",
              },
            ],
          },
        }),
      ),
    );
    assert.deepStrictEqual([bad.status, bad.detail], ["unauthenticated", Option.some("bad token")]);
    const old = GitHubSourceControlProvider.discovery.parseAuth(
      out("", { stderr: "unknown flag: --json", exitCode: 1 }),
    );
    assert.strictEqual(old.status, "unknown");
    assert.match(
      Option.getOrElse(old.detail, () => ""),
      /2\.81\.0/,
    );
  });
});
