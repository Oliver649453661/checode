import {
  AuthSessionId,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  ProjectId,
  PullRequestOperationError,
  SourceControlProviderKind,
  type AuthEnvironmentScope,
  type OrchestrationProjectShell,
  type ServerSettings,
} from "@cheche/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@cheche/contracts/settings";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type PullRequestProviderApi,
} from "@cheche/source-control-core/server/PullRequestProvider";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import {
  fakePullRequestProvider,
  fakeSourceControlDriverInstance,
  fakeSourceControlProvider,
} from "@cheche/source-control-testing/fakeSourceControlDriver";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as PullRequestFilesViewed from "../persistence/PullRequestFilesViewed.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as PullRequestProviderRegistry from "./PullRequestProviderRegistry.ts";
import * as PullRequestReadCache from "./PullRequestReadCache.ts";
import * as PullRequestService from "./PullRequestService.ts";
import * as PullRequestHttp from "./http.ts";
import { resolveTarget } from "./pullRequestTarget.ts";

function project(input: {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
  readonly remoteUrl?: string;
}): OrchestrationProjectShell {
  const host = input.host ?? (input.provider === "gitlab" ? "gitlab.com" : "github.com");
  return {
    id: input.id as ProjectId,
    title: input.title,
    workspaceRoot: input.workspaceRoot,
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: `${host}/${input.repository}`,
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: input.remoteUrl ?? `https://${host}/${input.repository}.git`,
            },
            provider: SourceControlProviderKind.make(input.provider ?? "github"),
            displayName: input.repository,
          },
        }
      : {}),
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-01T00:00:00Z",
  };
}
const webProject = project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" });
const webRef = { projectId: webProject.id, repository: "acme/web", number: 1 };
const changeRequest = (number: number, updatedAt: string): ProviderChangeRequest => ({
  number,
  title: `Change request ${number}`,
  url: `https://host/pull/${number}`,
  author: { login: "octocat", name: null, avatarUrl: null },
  headBranch: `feat/${number}`,
  baseBranch: "main",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt,
  reviewRequestLogins: [],
  labels: [],
});
const batchedCr = (number: number, repository: string, updatedAt: string) => ({
  ...changeRequest(number, updatedAt),
  repository,
});
const hostedCr = (body: string) => ({
  ...changeRequest(1, "2026-07-02T00:00:00Z"),
  body,
  changedFiles: 2,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewerPermissions: {
    actions: ["merge"] as const,
    comment: true,
    resolve: true,
    verdicts: ["comment", "approve", "request-changes"] as const,
    requestReviewers: true,
  },
});
const unusable = (
  provider: SourceControlProviderKind,
  reason: "missing-tool" | "unauthenticated",
) =>
  new PullRequestProviderError({
    provider,
    operation: "getViewer",
    reason,
    detail: `${provider} is not usable.`,
  });
const requestFailed = new PullRequestProviderError({
  provider: SourceControlProviderKind.make("github"),
  operation: "listChangeRequests",
  reason: "failed",
  detail: "HTTP 404",
});
const keyedByCanonicalKey = {
  repositoryKey: ({ canonicalKey }: { readonly canonicalKey: string }) => canonicalKey,
};
const activityListing = (...oids: ReadonlyArray<string>) => ({
  getChangeRequestActivity: () =>
    Effect.succeed({
      comments: [],
      commentCount: 0,
      commentsTruncated: false,
      reviewThreads: [],
      commits: oids.map((oid) => ({
        oid,
        messageHeadline: "Change",
        committedDate: "2026-01-01T00:00:00.000Z",
      })),
    }),
});

function makeService(input: {
  readonly settingsChanges?: Stream.Stream<ServerSettings>;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly providers: ReadonlyArray<PullRequestProviderApi>;
  readonly resolveHandle?: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"]["resolveHandle"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly topologyRevision?: () => number;
  readonly onReadCacheInvalidate?: (scope: string) => Effect.Effect<void>;
}) {
  return Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        NodeCrypto.layer,
        input.settingsChanges
          ? Layer.effect(
              ServerSettingsService.ServerSettingsService,
              Effect.map(ServerSettingsService.ServerSettingsService, (s) => ({
                ...s,
                subscribeChanges: Effect.succeed(input.settingsChanges!),
              })),
            ).pipe(Layer.provide(ServerSettingsService.layerTest()))
          : ServerSettingsService.layerTest(),
        Layer.succeed(
          PullRequestProviderRegistry.PullRequestProviderRegistry,
          PullRequestProviderRegistry.fromProviders(input.providers),
        ),
        Layer.effect(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          Effect.gen(function* () {
            const registry = yield* SourceControlProviderRegistry.makeWithProviders(
              (["github", "gitlab", "azure-devops", "bitbucket", "gitea", "forgejo"] as const).map(
                (name) => {
                  const kind = SourceControlProviderKind.make(name);
                  return {
                    kind,
                    provider: fakeSourceControlProvider(kind),
                    discovery: fakeSourceControlDriverInstance(name).discovery,
                  };
                },
              ),
            );
            return SourceControlProviderRegistry.SourceControlProviderRegistry.of({
              ...registry,
              resolveHandle: input.resolveHandle ?? registry.resolveHandle,
            });
          }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              VcsDriverRegistry.layer.pipe(
                Layer.provide(VcsProcess.layer),
                Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
              ),
              ServerConfig.layerTest(process.cwd(), { prefix: "che-pr-service-sc-" }).pipe(
                Layer.provide(NodeServices.layer),
              ),
              ServerSettingsService.layerTest(),
              TestSourceControlHost.layer(),
            ),
          ),
        ),
        Layer.effect(
          ProjectService.ProjectService,
          Effect.map(ProjectService.ProjectService, (projects) =>
            ProjectService.ProjectService.of({
              ...projects,
              listShells: (opts) =>
                Effect.sync(() =>
                  input.projects.filter((p) => opts?.projectIds?.includes(p.id) ?? true),
                ),
              getShell: (id) =>
                Effect.sync(() => Option.fromNullishOr(input.projects.find((p) => p.id === id))),
              topologyRevision: Effect.sync(() => input.topologyRevision?.() ?? 0),
            }),
          ),
        ).pipe(
          Layer.provide(
            ProjectService.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  RuntimeLayer.layerEventSink,
                  ProjectStore.layer,
                  ProjectionStore.layer,
                  IdAllocator.layer,
                  ThreadCommandExecutor.layer,
                ).pipe(
                  Layer.provideMerge(
                    LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink)),
                  ),
                  Layer.provideMerge(ProjectEnrichmentService.layer),
                  Layer.provideMerge(
                    Layer.succeed(WorkspacePaths.WorkspacePaths, {
                      normalizeWorkspaceRoot: (r) => Effect.succeed(r.replace(/\/$/, "")),
                      resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
                        Effect.succeed({
                          absolutePath: `${workspaceRoot}/${relativePath}`,
                          relativePath,
                        }),
                    }),
                  ),
                  Layer.provideMerge(
                    Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
                      invalidate: () => Effect.void,
                      resolvePath: () => Effect.succeed(null),
                    }),
                  ),
                  Layer.provideMerge(
                    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                      resolve: input.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
                    }),
                  ),
                  Layer.provideMerge(SqlitePersistence.layerMemory),
                  Layer.provideMerge(ServerSettingsService.layerTest()),
                  Layer.provideMerge(
                    ServerConfig.layerTest(process.cwd(), { prefix: "che-pr-service-test-" }),
                  ),
                  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        ),
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: input.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
        }),
        SourceControlRateLimit.layer,
        PullRequestFilesViewed.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        Layer.effect(
          PullRequestReadCache.PullRequestReadCache,
          Effect.map(PullRequestReadCache.make, (cache) =>
            input.onReadCacheInvalidate === undefined
              ? cache
              : {
                  ...cache,
                  invalidate: (scope) =>
                    input.onReadCacheInvalidate!(scope).pipe(
                      Effect.andThen(cache.invalidate(scope)),
                    ),
                },
          ),
        ).pipe(
          Layer.provide(KeyValueStore.layerMemory),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
    (context) => Effect.provideContext(PullRequestService.make, context),
  );
}

const startRefreshCollector = <A>(stream: Stream.Stream<A>, count: number) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      stream.pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.drop(1),
        Stream.take(count),
        Stream.runCollect,
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(ready);
    return fiber;
  });

it.effect(
  "lists and reads PRs across multi-repo projects, Enterprise discovery, unimplemented hosts, and casing dupes",
  () =>
    Effect.gen(function* () {
      const idOf = (repo: string) =>
        project({ id: "x", title: "x", workspaceRoot: "/x", repository: repo }).repositoryIdentity!;
      const identities: Record<string, ReturnType<typeof idOf>> = {
        "/ws/web": idOf("acme/web"),
        "/ws/api": idOf("acme/api"),
      };
      const service = yield* makeService({
        projects: [
          {
            ...project({ id: "p1", title: "ws", workspaceRoot: "/ws" }),
            trackedFolders: [
              { name: "web", path: "/ws/web", discovered: true },
              { name: "api", path: "/ws/api", discovered: true },
              { name: "notes", path: "/ws/notes" },
            ],
          },
          project({ id: "p2", title: "api", workspaceRoot: "/api", repository: "acme/api" }),
          project({ id: "p3", title: "dup", workspaceRoot: "/dup", repository: "ACME/API" }),
          project({
            id: "p4",
            title: "gl",
            workspaceRoot: "/gl",
            repository: "group/repo",
            provider: "gitlab",
          }),
        ],
        providers: [
          fakePullRequestProvider("github", {
            listChangeRequests: ({ repository }) =>
              Effect.succeed({
                items: [changeRequest(repository === "acme/web" ? 1 : 2, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: false,
              }),
            getChangeRequest: ({ cwd }) => Effect.succeed(hostedCr(cwd)),
            listChangeRequestStats: ({ changeRequests }) =>
              Effect.succeed(
                changeRequests.map(({ repository, number }) => ({
                  repository,
                  number,
                  additions: repository === "acme/web" ? 10 : 20,
                  deletions: 0,
                })),
              ),
          }),
        ],
        resolveRepositoryIdentity: (cwd) => Effect.succeed(identities[cwd] ?? null),
      });
      const list = yield* service.list({ state: "open", projectIds: ["p1" as ProjectId] });
      assert.deepStrictEqual(
        list.entries.map((e) => `${e.projectId} ${e.repository}#${e.number}`).toSorted(),
        ["p1 acme/api#2", "p1 acme/web#1"],
      );
      const all = yield* service.list({ state: "open" });
      assert.strictEqual(
        all.entries.filter((e) => e.repository.toLowerCase() === "acme/api").length,
        1,
      );
      assert.deepStrictEqual(
        all.providers.map((s) => [s.kind, s.configured]),
        [
          ["github", true],
          ["gitlab", false],
        ],
      );
      assert.strictEqual(
        (yield* service.detail({ projectId: "p1" as ProjectId, repository: "acme/api", number: 2 }))
          .body,
        "/ws/api",
      );
      assert.notExists((yield* service.addressedProject("p1" as ProjectId))?.repositoryIdentity);

      const ghe = yield* makeService({
        projects: [
          project({
            id: "e1",
            title: "ghe",
            workspaceRoot: "/repo",
            repository: "team/project",
            provider: "unknown",
            host: "code.example.test",
          }),
        ],
        providers: [
          fakePullRequestProvider("github", {
            listChangeRequests: () =>
              Effect.succeed({
                items: [changeRequest(42, "2026-07-05T00:00:00Z")],
                truncated: false,
                continues: false,
              }),
          }),
        ],
        resolveHandle: ({ context }) =>
          Effect.succeed({
            context: {
              ...context!,
              provider: {
                ...context!.provider,
                kind: SourceControlProviderKind.make("github"),
                name: "GHE",
              },
            },
            provider: fakeSourceControlProvider("github"),
          }),
      });
      assert.deepStrictEqual(
        (yield* ghe.list({ state: "open" })).entries.map((e) => [e.host, e.number]),
        [["code.example.test", 42]],
      );
      assert.strictEqual(
        (yield* resolveTarget(
          { repository: "team/project", number: 42 },
          yield* ghe.addressedProject("e1" as ProjectId),
        )).url,
        "https://code.example.test/team/project/pull/42",
      );
    }),
);

it.effect(
  "isolates accounts, scopes, hosts, and invalidates listings when account rules change",
  () =>
    Effect.gen(function* () {
      const changed = yield* Deferred.make<ServerSettings>();
      let account = "personal";
      const ruleSvc = yield* makeService({
        settingsChanges: Stream.fromEffect(Deferred.await(changed)),
        projects: [webProject],
        providers: [
          fakePullRequestProvider("github", {
            credentialScope: () => Effect.sync(() => account),
            getViewer: () => Effect.sync(() => account),
            listChangeRequests: () =>
              Effect.succeed({
                items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: false,
              }),
          }),
        ],
      });
      expect((yield* ruleSvc.list({ state: "open" })).entries[0]?.viewer).toBe("personal");
      account = "work";
      yield* Deferred.succeed(changed, {
        ...DEFAULT_SERVER_SETTINGS,
        sourceControlHosts: { github: { hosts: { "github.com": { owners: { acme: "work" } } } } },
      });
      yield* Stream.runHead(
        ruleSvc.subscribeRefreshEvents.pipe(Stream.filter((e) => e.reason === "invalidate")),
      );
      expect((yield* ruleSvc.list({ state: "open" })).entries[0]?.viewer).toBe("work");

      const searches: Array<{ viewer: string; repos: string }> = [];
      const acctOf = (repo?: string) =>
        repo === "acme/web" || repo === "acme-labs/api" ? "work" : "personal";
      const scoped = yield* makeService({
        projects: [
          project({ id: "p1", title: "web", workspaceRoot: "/a", repository: "acme/web" }),
          project({ id: "p2", title: "api", workspaceRoot: "/b", repository: "acme-labs/api" }),
          project({ id: "p3", title: "docs", workspaceRoot: "/c", repository: "acme/docs" }),
          project({ id: "p4", title: "blog", workspaceRoot: "/d", repository: "me/blog" }),
        ],
        providers: [
          fakePullRequestProvider("github", {
            credentialScope: ({ repository }) =>
              Effect.succeed(
                repository === "acme/docs"
                  ? "docs-token"
                  : acctOf(repository) === "work"
                    ? "work"
                    : "",
              ),
            getViewer: (i) => Effect.succeed(acctOf(i.repository)),
            listChangeRequestsAcross: (i) =>
              Effect.sync(() => {
                searches.push({ viewer: i.viewer, repos: i.repositories.toSorted().join(",") });
                return {
                  items: i.repositories.map((r, idx) => ({
                    ...batchedCr(idx + 1, r, "2026-07-02T00:00:00Z"),
                    author: { login: acctOf(r), name: null, avatarUrl: null },
                  })),
                  truncated: false,
                };
              }),
          }),
        ],
      });
      yield* scoped.list({ state: "open", involvement: "all" });
      assert.deepStrictEqual(
        searches.toSorted((a, b) => a.viewer.localeCompare(b.viewer)),
        [
          { viewer: "personal", repos: "acme/docs" },
          { viewer: "personal", repos: "me/blog" },
          { viewer: "work", repos: "acme-labs/api,acme/web" },
        ],
      );

      const multiHost = yield* makeService({
        projects: [
          webProject,
          project({
            id: "p2",
            title: "ghe",
            workspaceRoot: "/e",
            repository: "acme/web",
            host: "github.acme.dev",
          }),
        ],
        providers: [
          fakePullRequestProvider("github", {
            getViewer: (i) => Effect.succeed(i.cwd === "/a" ? "bilal" : "b.hassan"),
            listChangeRequests: () =>
              Effect.succeed({
                items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                truncated: false,
                continues: true,
              }),
          }),
        ],
      });
      assert.deepStrictEqual((yield* multiHost.list({ state: "open" })).viewers, {
        "github.com": "bilal",
        "github.acme.dev": "b.hassan",
      });
      expect(
        (yield* multiHost.list({ state: "open", host: "github.acme.dev" })).entries.map(
          (e) => e.host,
        ),
      ).toEqual(["github.acme.dev"]);
    }),
);

it.effect(
  "paginates tied timestamps, preserves failed/host cursors, deduplicates boundary rows, and keeps healthy repos",
  () =>
    Effect.gen(function* () {
      const boundary = "2026-10-12T00:00:00.000Z";
      const rows = [1, 2, 3, 4, 5].map((n) =>
        changeRequest(n, n <= 3 ? boundary : "2026-10-11T00:00:00.000Z"),
      );
      const bb = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/w",
            repository: "acme/web",
            provider: "bitbucket",
            host: "bitbucket.org",
          }),
        ],
        providers: [
          fakePullRequestProvider("bitbucket", {
            listChangeRequests: ({ cursor, limit }) =>
              Effect.sync(() => {
                const seen = new Set(cursor?.seenAt ?? []);
                const matching = rows.filter(
                  (r) =>
                    (cursor === undefined || r.updatedAt <= cursor.updatedBefore) &&
                    !seen.has(r.number),
                );
                return {
                  items: matching.slice(0, limit),
                  truncated: matching.length > limit,
                  continues: true,
                };
              }),
          }),
        ],
      });
      let page = yield* bb.list({ state: "open", limit: 2 });
      assert.deepStrictEqual(
        page.entries.map((e) => e.number),
        [1, 2],
      );
      for (const expected of [[3, 4], [5]]) {
        page = yield* bb.list({ state: "open", limit: 2, cursors: page.nextCursors });
        assert.deepStrictEqual(
          page.entries.map((e) => e.number),
          expected,
        );
      }
      assert.isFalse(page.truncated);

      const partial = yield* makeService({
        projects: [
          webProject,
          project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
        ],
        providers: [
          fakePullRequestProvider("github", {
            listChangeRequests: ({ repository }) =>
              repository === "acme/docs"
                ? Effect.fail(requestFailed)
                : Effect.succeed({
                    items: [changeRequest(5, "2026-07-01T00:00:00Z")],
                    truncated: false,
                    continues: false,
                  }),
          }),
        ],
      });
      const retried = yield* partial.list({
        state: "open",
        cursors: {
          "github.com acme/web": "2026-07-02T00:00:00Z|1|6",
          "github.com acme/docs": "2026-07-02T00:00:00Z|1|3",
        },
      });
      assert.deepStrictEqual(
        [retried.truncated, retried.nextCursors, retried.errors.map((e) => e.projectTitle)],
        [true, { "github.com acme/docs": "2026-07-02T00:00:00Z|1|3" }, ["docs"]],
      );

      const resumeCursor = "2026-07-01T00:00:00.000Z~1";
      const gl = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "gl",
            workspaceRoot: "/a",
            repository: "group/project",
            provider: "gitlab",
          }),
        ],
        providers: [
          fakePullRequestProvider("gitlab", {
            listChangeRequests: (i) => {
              const resumed = i.cursor?.resumeAfter === resumeCursor;
              return Effect.succeed({
                items: [changeRequest(resumed ? 2 : 1, "2026-07-02T00:00:00Z")],
                truncated: !resumed,
                continues: !resumed,
                resumeAfter: resumeCursor,
              });
            },
          }),
        ],
      });
      const first = yield* gl.list({ state: "open", limit: 1 });
      expect(
        (yield* gl.list({ state: "open", limit: 1, cursors: first.nextCursors })).entries.map(
          (e) => e.number,
        ),
      ).toEqual([2]);
    }),
);

it.effect(
  "batches searches per host, keeps cursors across batches, falls back for unresolved repos, and filters labels",
  () =>
    Effect.gen(function* () {
      const asked: Array<ReadonlyArray<string>> = [];
      const separate: string[] = [];
      const service = yield* makeService({
        projects: [
          webProject,
          project({ id: "p2", title: "docs", workspaceRoot: "/b", repository: "acme/docs" }),
        ],
        providers: [
          fakePullRequestProvider("github", {
            listChangeRequestsAcross: (i) => {
              asked.push(i.repositories);
              return Effect.succeed({
                items: [batchedCr(1, "acme/web", "2026-07-03T00:00:00Z")],
                truncated: true,
                unresolved: ["acme/docs"],
              });
            },
            listChangeRequests: ({ repository }) => {
              separate.push(repository);
              return Effect.fail(
                new PullRequestProviderError({
                  provider: SourceControlProviderKind.make("github"),
                  operation: "listChangeRequests",
                  reason: "rate-limited",
                  detail: "429",
                }),
              );
            },
          }),
        ],
      });
      const result = yield* service.list({ state: "open" });
      assert.deepStrictEqual(
        [asked, separate, result.entries.map((e) => e.number)],
        [[["acme/web", "acme/docs"]], ["acme/docs"], [1]],
      );
      assert.deepStrictEqual(result.nextCursors, {
        "github.com acme/web": "2026-07-03T00:00:00Z|1|1",
      });

      const sized = (n: number, updatedAt: string, ...names: ReadonlyArray<string>) => ({
        ...changeRequest(n, updatedAt),
        labels: names.map((name) => ({ name, color: null })),
      });
      const rows = [
        sized(1, "2026-07-04T00:00:00Z", "size:S", "bug"),
        sized(2, "2026-07-03T00:00:00Z", "size:XS", "bug"),
        sized(3, "2026-07-02T00:00:00Z", "size:L", "bug"),
        sized(4, "2026-07-01T00:00:00Z", "size:S"),
      ];
      const filtered = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "gl",
            workspaceRoot: "/a",
            repository: "group/project",
            provider: "gitlab",
          }),
        ],
        providers: [
          fakePullRequestProvider("gitlab", {
            listChangeRequests: ({ cursor, limit }) =>
              Effect.succeed({
                items: rows.slice(cursor?.delivered ?? 0, (cursor?.delivered ?? 0) + limit),
                truncated: (cursor?.delivered ?? 0) + limit < rows.length,
                continues: true,
              }),
          }),
        ],
      });
      assert.deepStrictEqual(
        (yield* filtered.list({
          state: "open",
          limit: 2,
          filters: { labels: [["size:S", "size:XS"], ["bug"]] },
        })).entries.map((e) => e.number),
        [1, 2],
      );
    }),
);

it.effect(
  "retains unavailable host summary and respects shared vs credential-scoped rate limits",
  () =>
    Effect.gen(function* () {
      for (const reason of ["missing-tool", "unauthenticated"] as const) {
        const s = yield* makeService({
          projects: [webProject],
          providers: [
            fakePullRequestProvider("github", {
              getViewer: () =>
                Effect.fail(unusable(SourceControlProviderKind.make("github"), reason)),
            }),
          ],
        });
        const err = yield* Effect.flip(s.list({ state: "open" }));
        assert.strictEqual(err._tag, "PullRequestUnavailableError");
        expect(err.listResult?.providers).toMatchObject([
          { host: "github.com", configured: false },
        ]);
      }
      let listCalls = 0;
      let actionCalls = 0;
      const rl = yield* makeService({
        projects: [webProject],
        providers: [
          fakePullRequestProvider("github", {
            listChangeRequests: () =>
              Effect.flatMap(
                Effect.sync(() => ++listCalls),
                (call) =>
                  Effect.fail(
                    new PullRequestProviderError({
                      provider: SourceControlProviderKind.make("github"),
                      operation: "listChangeRequests",
                      reason: "rate-limited",
                      ...(call === 1 ? { rateLimitResource: "graphql" as const } : {}),
                      detail: "limit",
                    }),
                  ),
              ),
            runAction: () =>
              Effect.sync(() => {
                actionCalls++;
              }),
          }),
        ],
      });
      yield* rl.list({ state: "closed", involvement: "all" });
      yield* rl.list({ state: "open", involvement: "all" });
      yield* rl.list({ state: "open", involvement: "authored" });
      yield* rl.runAction({ ...webRef, action: "close" });
      assert.deepStrictEqual([listCalls, actionCalls], [2, 1]);
    }),
);

it.effect(
  "verifies routing credentials, blocks cross-repo spoofing, and routes Azure orgs cleanly",
  () =>
    Effect.gen(function* () {
      let viewer = "first-account";
      let ops = 0;
      const actionErr = new PullRequestOperationError({
        operation: "runAction",
        detail: "ambiguous",
      });
      const service = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/a",
            repository: "acme/web",
            host: "github.example.test",
          }),
        ],
        providers: [
          fakePullRequestProvider("github", {
            getRoutingIdentity: () =>
              Effect.succeed({ viewer, accountId: viewer === "first-account" ? "123" : "456" }),
            withVerifiedCredential: (_, use) =>
              use({ accountId: "123", viewer, credentialFingerprint: "cred-a" }),
          }),
        ],
      });
      assert.strictEqual((yield* service.routing(webRef)).viewer, "first-account");
      viewer = "second-account";
      assert.strictEqual((yield* service.routing(webRef)).viewer, "second-account");
      viewer = " ";
      assert.strictEqual(
        (yield* service.routing(webRef).pipe(Effect.flip))._tag,
        "PullRequestOperationError",
      );
      assert.strictEqual(
        (yield* service
          .diff({ projectId: "p1" as ProjectId, repository: "attacker/repo", number: 1 })
          .pipe(Effect.flip))._tag,
        "PullRequestOperationError",
      );
      const badCred = yield* Effect.flip(
        service.withRoutingCredential(
          { ...webRef, host: "github.example.test", expectedAccountId: "999" },
          Effect.sync(() => {
            ops++;
          }),
        ),
      );
      assert.strictEqual(badCred._tag, "PullRequestOperationError");
      if (badCred._tag === "PullRequestOperationError")
        assert.strictEqual(badCred.operation, "routeIdentity");
      assert.strictEqual(ops, 0);
      assert.strictEqual(
        yield* Effect.flip(
          service.withRoutingCredential(
            { ...webRef, host: "github.example.test", expectedAccountId: "123" },
            Effect.fail(actionErr),
          ),
        ),
        actionErr,
      );

      const seen: string[] = [];
      const azure = yield* makeService({
        projects: ["org-a", "org-b"].map((org) =>
          project({
            id: org,
            title: org,
            workspaceRoot: `/${org}`,
            repository: `${org}/project/_git/web`,
            provider: "azure-devops",
            host: "dev.azure.com",
          }),
        ),
        providers: [
          fakePullRequestProvider("azure-devops", {
            ...keyedByCanonicalKey,
            getChangeRequestSummary: (i) =>
              Effect.sync(() => {
                seen.push(`read ${i.cwd} ${i.repository}`);
                return changeRequest(7, "2026-07-02T00:00:00Z");
              }),
            runAction: (i) =>
              Effect.sync(() => {
                seen.push(`write ${i.cwd} ${i.repository}`);
              }),
          }),
        ],
      });
      const azRef = {
        projectId: "org-a" as ProjectId,
        host: "dev.azure.com",
        repository: "org-b/project/_git/web",
        number: 7,
      };
      yield* azure.summary(azRef, { recoverTransientFailure: false });
      yield* azure.runAction({ ...azRef, action: "merge" });
      assert.deepStrictEqual(seen, ["read /org-b web", "write /org-b web", "read /org-b web"]);
    }),
);

it.effect(
  "guards merge/review expectedHeadSha, publishes confirmed merges, restricts delete-branch, and checks stack permissions",
  () =>
    Effect.gen(function* () {
      const head = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
      const mergedAt = "2026-09-03T02:00:00.000Z";
      const pinned: Array<string | undefined> = [];
      let state: "open" | "merged" = "open";
      let allowDelete = false;
      let allowStackRebase = false;
      let rerun = false;
      const base = fakePullRequestProvider("github");
      const service = yield* makeService({
        projects: [webProject],
        providers: [
          {
            ...base,
            capabilities: {
              ...base.capabilities,
              actions: ["merge", "close", "delete-branch", "update-branch"],
              updateMethods: ["rebase"],
              stackActions: true,
              deleteBranch: true,
            },
            getChangeRequest: () => Effect.succeed({ ...hostedCr("Body"), headSha: head }),
            getChangeRequestSummary: () =>
              Effect.succeed({ ...changeRequest(1, mergedAt), state, mergedAt }),
            getChangeRequestChecks: () =>
              Effect.succeed({
                state: "open" as const,
                checks: [
                  {
                    name: "Test",
                    status: rerun ? ("pending" as const) : ("failure" as const),
                    description: null,
                    url: null,
                  },
                ],
              }),
            rerunChecks: ({ checks }) =>
              Effect.sync(() => {
                rerun = true;
                return checks.map((c) => ({ ...c, rerun: true, detail: null }));
              }),
            getViewerPermissions: () =>
              Effect.succeed({
                actions: allowDelete ? ["merge", "close", "delete-branch"] : ["merge", "close"],
                stackRebase: allowStackRebase,
                comment: true,
                resolve: true,
                verdicts: ["approve"],
                requestReviewers: false,
              }),
            runAction: (i) =>
              Effect.sync(() => {
                pinned.push(i.expectedHeadSha);
              }),
            submitReview: (i) =>
              Effect.sync(() => {
                pinned.push(i.expectedHeadSha);
              }),
          },
        ],
      });
      assert.equal((yield* service.checks(webRef))?.checks[0]?.status, "failure");
      yield* service.rerunChecks(webRef);
      assert.equal((yield* service.checks(webRef))?.checks[0]?.status, "pending");

      assert.include(
        (yield* Effect.flip(
          service.runAction({ ...webRef, action: "merge", expectedHeadSha: "0a1b2c4" }),
        )).message,
        head,
      );
      assert.include(
        (yield* Effect.flip(
          service.runAction({ ...webRef, action: "merge", expectedHeadSha: "0a1b2c" }),
        )).message,
        head,
      );
      assert.strictEqual(
        (yield* Effect.flip(service.runAction({ ...webRef, action: "delete-branch" })))._tag,
        "PullRequestOperationError",
      );
      allowDelete = true;
      assert.strictEqual(
        (yield* Effect.flip(
          service.runAction({
            ...webRef,
            action: "delete-branch",
            stackNumber: 2,
            expectedStackHeads: [{ number: 1, headSha: head }],
          }),
        ))._tag,
        "PullRequestOperationError",
      );
      assert.strictEqual(
        (yield* Effect.flip(
          service.runAction({
            ...webRef,
            action: "update-branch",
            updateMethod: "rebase",
            stackNumber: 2,
            expectedStackHeads: [{ number: 1, headSha: head }],
          }),
        ))._tag,
        "PullRequestOperationError",
      );
      allowStackRebase = true;
      yield* service.runAction({ ...webRef, action: "delete-branch" });
      yield* service.runAction({ ...webRef, action: "merge", expectedHeadSha: "0A1B2C3D4" });
      yield* service.submitReview({
        ...webRef,
        verdict: "approve",
        body: "",
        comments: [],
        expectedHeadSha: "0a1b2c3d4",
      });
      assert.deepStrictEqual(pinned, [undefined, head, head]);

      const merges = yield* service.subscribeMerges;
      const observed = yield* Stream.runHead(merges).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      state = "merged";
      yield* service.runAction({ ...webRef, action: "merge" });
      assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(observed)), {
        ...webRef,
        mergedAt,
      });
    }),
);

it.effect(
  "retries replacement list read joining a canceled lookup and never leaks private cache across credentials",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopping = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let calls = 0;
      const svc = yield* makeService({
        projects: [webProject],
        providers: [
          fakePullRequestProvider("github", {
            listChangeRequests: () =>
              ++calls === 1
                ? Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(
                      Effect.never.pipe(
                        Effect.onInterrupt(() =>
                          Deferred.succeed(stopping, undefined).pipe(
                            Effect.andThen(Deferred.await(release)),
                          ),
                        ),
                      ),
                    ),
                  )
                : Effect.succeed({
                    items: [changeRequest(1, "2026-07-02T00:00:00Z")],
                    truncated: false,
                    continues: false,
                  }),
          }),
        ],
      });
      const read = svc
        .list({ state: "open" })
        .pipe(Effect.map((r) => r.entries.map((e) => e.number)));
      const original = yield* Effect.forkScoped(read);
      yield* Deferred.await(started);
      const cancel = yield* Effect.forkScoped(Fiber.interrupt(original));
      yield* Deferred.await(stopping);
      const replacement = yield* Effect.forkScoped(read, { startImmediately: true });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(cancel);
      const exit = yield* Fiber.await(original);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.deepStrictEqual(yield* Fiber.join(replacement), [1]);

      let cred = "broad";
      const priv = yield* makeService({
        projects: [webProject],
        providers: [
          fakePullRequestProvider("github", {
            withVerifiedCredential: (_, use) =>
              use({ accountId: "101", viewer: "octocat", credentialFingerprint: cred }),
            getChangeRequest: () =>
              cred === "broad" ? Effect.succeed(hostedCr("private")) : Effect.fail(requestFailed),
            getDiff: () =>
              cred === "broad"
                ? Effect.succeed({ patch: "private", truncated: false, nextCursor: null })
                : Effect.fail(requestFailed),
          }),
        ],
      });
      const ref = { ...webRef, host: "github.com", expectedAccountId: "101" };
      yield* priv.withRoutingCredential(ref, priv.detail(ref));
      yield* priv.withRoutingCredential(ref, priv.diff(ref));
      cred = "restricted";
      for (const allowStale of [false, true]) {
        assert.strictEqual(
          (yield* Effect.flip(
            priv.withRoutingCredential({ ...ref, allowStale }, priv.detail({ ...ref, allowStale })),
          ))._tag,
          "PullRequestOperationError",
        );
        assert.strictEqual(
          (yield* Effect.flip(
            priv.withRoutingCredential({ ...ref, allowStale }, priv.diff({ ...ref, allowStale })),
          ))._tag,
          "PullRequestOperationError",
        );
      }
    }),
);

it.effect(
  "revalidates artifact HTML, tracks environment viewed files by revision, and authorizes cold diff reads and commits",
  () =>
    Effect.gen(function* () {
      const revisions = new Map([
        ["alpha.ts", "b485fe5"],
        ["beta.ts", "5851425"],
      ]);
      const gl = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "gl",
            workspaceRoot: "/a",
            repository: "group/project",
            provider: "gitlab",
          }),
        ],
        providers: [
          fakePullRequestProvider("gitlab", {
            capabilities: {
              ...fakePullRequestProvider("gitlab").capabilities,
              viewedFiles: "environment",
            },
            getChangeRequestSummary: () => Effect.succeed(changeRequest(1, "2026-07-02T00:00:00Z")),
            getFileRevisions: (i) =>
              Effect.succeed({
                revisions: new Map(i.paths.map((p) => [p, revisions.get(p) ?? ""] as const)),
                complete: true,
              }),
          }),
        ],
      });
      const glRef = { projectId: "p1" as ProjectId, repository: "group/project", number: 1 };
      yield* gl.setFilesViewed({
        ...glRef,
        files: [
          { path: "alpha.ts", viewed: true },
          { path: "beta.ts", viewed: true },
        ],
      });
      revisions.set("alpha.ts", "aabbccd");
      yield* gl.invalidate({ reference: glRef });
      assert.deepStrictEqual(
        new Map((yield* gl.filesViewed(glRef)).files.map((f) => [f.path, f.state])),
        new Map([
          ["alpha.ts", "dismissed"],
          ["beta.ts", "viewed"],
        ]),
      );
      assert.deepStrictEqual((yield* gl.filesViewed({ ...glRef, number: 2 })).files, []);

      const listed = "a".repeat(40);
      const service = yield* makeService({
        projects: [webProject],
        providers: [
          fakePullRequestProvider("github", {
            ...activityListing(listed),
            getChangeRequestArtifacts: () =>
              Effect.succeed({
                items: [
                  {
                    number: 7,
                    name: "report",
                    author: "ci",
                    type: "report",
                    markdown: null,
                    commitSha: listed,
                    updatedAt: "new",
                    body: "",
                    truncated: false,
                    html: "<p>Untrusted</p>",
                  },
                ],
                hasNextPage: false,
              }),
            getDiffFilePaths: (i) =>
              Effect.succeed(
                i.cursor === undefined
                  ? { files: [{ oldPath: "before.ts", newPath: "after.ts" }], nextCursor: "next" }
                  : { files: [], nextCursor: null },
              ),
            getDiffFileContents: () =>
              Effect.succeed({ oldContents: "before", newContents: "after" }),
            getDiff: () =>
              Effect.succeed({
                patch: "diff --git a/a.ts b/a.ts\n+x\n",
                truncated: false,
                nextCursor: null,
              }),
          }),
        ],
      });
      const page = yield* service.artifacts({ ...webRef, page: 1 });
      expect(PullRequestService.pullRequestArtifactsForClient(page).html).toBeUndefined();
      expect(
        PullRequestService.pullRequestArtifactsForClient(page, { number: 7, updatedAt: "old" })
          .html,
      ).toBeUndefined();
      expect(
        PullRequestService.pullRequestArtifactsForClient(page, { number: 7, updatedAt: "new" })
          .html,
      ).toBe("<p>Untrusted</p>");

      yield* service.diffFileContents({
        ...webRef,
        changeType: "rename-changed",
        oldPath: "before.ts",
        newPath: "after.ts",
      });
      for (const [oldPath, newPath] of [
        [".env", ".env"],
        ["secret.ts", "after.ts"],
      ] as const) {
        assert.strictEqual(
          (yield* service
            .diffFileContents({ ...webRef, changeType: "change", oldPath, newPath })
            .pipe(Effect.flip)).reason,
          "not-found",
        );
      }
      assert.strictEqual(
        (yield* service.diff({ ...webRef, commit: "c".repeat(40) }).pipe(Effect.flip)).reason,
        "not-found",
      );
      yield* service.diff({ ...webRef, commit: "aaaaaaa" });
    }),
);

it.effect(
  "keeps cold diff membership scoped across in-flight commit/credential/refresh boundaries and refreshes epochs monotonically",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let credential = "broad";
      let pathReads = 0;
      const svc = yield* makeService({
        projects: [webProject],
        providers: [
          fakePullRequestProvider("github", {
            withVerifiedCredential: (_, use) =>
              use({ accountId: "101", viewer: "octocat", credentialFingerprint: credential }),
            ...activityListing("a".repeat(40)),
            getDiffFilePaths: () =>
              ++pathReads === 1
                ? Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as({
                      files: [{ oldPath: "private.ts", newPath: "private.ts" }],
                      nextCursor: null,
                    }),
                  )
                : Effect.succeed({ files: [], nextCursor: null }),
            getDiffFileContents: () => Effect.succeed({ oldContents: "old", newContents: "new" }),
          }),
        ],
      });
      const input = {
        ...webRef,
        host: "github.com",
        expectedAccountId: "101",
        changeType: "change" as const,
        oldPath: "private.ts",
        newPath: "private.ts",
      };
      const loading = yield* Effect.forkChild(
        svc.withRoutingCredential(input, svc.diffFileContents(input)),
      );
      yield* Deferred.await(started);
      yield* svc.invalidate({ reference: input });
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(loading);
      credential = "restricted";
      assert.strictEqual(
        (yield* svc.withRoutingCredential(input, svc.diffFileContents(input)).pipe(Effect.flip))
          .reason,
        "not-found",
      );

      let title = "Stale v1";
      const pauseP2 = yield* Deferred.make<void>();
      const releaseP2 = yield* Deferred.make<void>();
      let paused = false;
      const epochSvc = yield* makeService({
        projects: [
          webProject,
          project({ id: "p2", title: "web-b", workspaceRoot: "/b", repository: "acme/web" }),
        ],
        onReadCacheInvalidate: (scope) =>
          scope === "project:p2" && !paused
            ? ((paused = true),
              Deferred.succeed(pauseP2, undefined).pipe(Effect.andThen(Deferred.await(releaseP2))))
            : Effect.void,
        providers: [
          fakePullRequestProvider("github", {
            getChangeRequestSummary: () =>
              Effect.succeed({ ...changeRequest(42, "2026-07-02T00:00:00Z"), title }),
          }),
        ],
      });
      const refP1 = { ...webRef, host: "github.com", number: 42 };
      yield* epochSvc.list({ state: "open" });
      const older = yield* Effect.forkChild(epochSvc.refreshAfterTurn("p1" as ProjectId));
      yield* Deferred.await(pauseP2);
      assert.strictEqual((yield* epochSvc.summary(refP1)).title, "Stale v1");
      yield* TestClock.adjust("61 seconds");
      title = "Fresh v2";
      yield* epochSvc.refreshAfterTurn("p2" as ProjectId);
      assert.strictEqual((yield* epochSvc.summary(refP1)).title, "Fresh v2");
      yield* Deferred.succeed(releaseP2, undefined);
      yield* Fiber.join(older);
      assert.strictEqual((yield* epochSvc.summary(refP1)).title, "Fresh v2");
    }),
);

it.effect(
  "emits CI watch changes, scoped refresh events, sibling invalidations, and Azure org aliases",
  () =>
    Effect.gen(function* () {
      let status: "pending" | "success" = "pending";
      let polls = 0;
      const checks = () => [{ name: "Build", url: null, description: null, status }];
      const bb = yield* makeService({
        projects: [
          project({
            id: "p1",
            title: "web",
            workspaceRoot: "/a",
            repository: "acme/web",
            host: "bitbucket.org",
            provider: "bitbucket",
          }),
        ],
        providers: [
          fakePullRequestProvider("bitbucket", {
            getChangeRequest: () => Effect.sync(() => ({ ...hostedCr("CI"), checks: checks() })),
            getChangeRequestChecks: () =>
              Effect.sync(() => {
                polls++;
                return { state: "open" as const, checks: checks() };
              }),
          }),
        ],
      });
      const bbRef = {
        projectId: "p1" as ProjectId,
        repository: "acme/web",
        number: 1,
        allowStale: false,
      };
      yield* bb.detail(bbRef);
      const feed = yield* bb
        .changes(bbRef)
        .pipe(Stream.runHead, Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("30 seconds");
      status = "success";
      yield* TestClock.adjust("30 seconds");
      expect(Option.isSome(yield* Fiber.join(feed))).toBe(true);
      expect(polls).toBe(2);

      const siblingSvc = yield* makeService({
        projects: [
          webProject,
          project({ id: "p2", title: "sib", workspaceRoot: "/b", repository: "acme/web" }),
        ],
        providers: [
          fakePullRequestProvider("github", {
            getChangeRequest: () => Effect.succeed(hostedCr("Body")),
          }),
        ],
      });
      yield* siblingSvc.invalidate({}, { notifyReaders: true });
      const events = yield* startRefreshCollector(siblingSvc.subscribeRefreshEvents, 2);
      yield* siblingSvc.refreshAfterTurn("p1" as ProjectId);
      yield* siblingSvc.refreshAfterTurn("p1" as ProjectId, { pushed: true });
      const [turn, pushed] = yield* Fiber.join(events);
      expect(turn?.reason).toBe("turn");
      expect(pushed?.reason).toBe("turn-pushed");
      expect(pushed?.scope).toBeUndefined();

      let title = "initial";
      const az = yield* makeService({
        projects: [
          project({
            id: "org-b",
            title: "org-b",
            workspaceRoot: "/org-b",
            repository: "org-b/project/_git/web",
            provider: "azure-devops",
            host: "dev.azure.com",
          }),
          project({
            id: "org-b-legacy",
            title: "org-b-legacy",
            workspaceRoot: "/org-b-legacy",
            repository: "DefaultCollection/project/_git/web",
            remoteUrl: "https://org-b.visualstudio.com/DefaultCollection/project/_git/web",
            provider: "azure-devops",
            host: "org-b.visualstudio.com",
          }),
          project({
            id: "other-org",
            title: "other-org",
            workspaceRoot: "/other-org",
            repository: "DefaultCollection/project/_git/web",
            remoteUrl: "https://otherorg.visualstudio.com/DefaultCollection/project/_git/web",
            provider: "azure-devops",
            host: "otherorg.visualstudio.com",
          }),
        ],
        providers: [
          fakePullRequestProvider("azure-devops", {
            ...keyedByCanonicalKey,
            getChangeRequestSummary: (i) =>
              Effect.succeed({
                ...changeRequest(7, "2026-07-02T00:00:00Z"),
                title: i.cwd === "/other-org" ? "other" : title,
              }),
          }),
        ],
      });
      const selectorRef = {
        projectId: "org-b" as ProjectId,
        host: "dev.azure.com",
        repository: "web",
        number: 7,
      };
      const legacyRef = {
        ...selectorRef,
        projectId: ProjectId.make("org-b-legacy"),
        host: "org-b.visualstudio.com",
      };
      const otherRef = {
        ...selectorRef,
        projectId: ProjectId.make("other-org"),
        host: "otherorg.visualstudio.com",
      };
      expect((yield* az.summary(legacyRef)).title).toBe("initial");
      expect((yield* az.summary(otherRef)).title).toBe("other");
      title = "edited";
      yield* az.update({ ...selectorRef, title });
      expect([(yield* az.summary(legacyRef)).title, (yield* az.summary(otherRef)).title]).toEqual([
        "edited",
        "other",
      ]);
    }),
);

class PullRequestTestApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.pullRequests,
) {}

it.effect("returns 200 JSON without 304 on POST pull request diffs and enforces read scope", () =>
  Effect.gen(function* () {
    let allowed = true;
    const currentDiff = {
      patch: "diff --git a/a.ts b/a.ts\n+export const x = 1;\n",
      truncated: false,
      nextCursor: null,
    };
    const service = yield* makeService({
      projects: [webProject],
      providers: [
        fakePullRequestProvider("github", { getDiff: () => Effect.succeed(currentDiff) }),
      ],
    });
    const routes = HttpApiBuilder.layer(PullRequestTestApi).pipe(
      Layer.provide(PullRequestHttp.layer),
      Layer.provide(Layer.succeed(PullRequestService.PullRequestService, service)),
      Layer.provide(
        Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
          Effect.suspend(() =>
            effect.pipe(
              Effect.provideService(EnvironmentAuthenticatedPrincipal, {
                sessionId: AuthSessionId.make("test-session"),
                subject: "test",
                method: "bearer-access-token",
                scopes: new Set<AuthEnvironmentScope>(allowed ? ["orchestration:read"] : []),
              }),
            ),
          ),
        ),
      ),
      Layer.provide(HttpPlatform.layer),
      Layer.provide(Etag.layerWeak),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const postDiff = (headers?: Record<string, string>) =>
      Effect.promise(() =>
        handler(
          new Request("http://localhost/api/pull-requests/diff", {
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
            body: JSON.stringify(webRef),
          }),
        ),
      );
    const response = yield* postDiff({ "if-none-match": "*" });
    expect(response.status).toBe(200);
    expect(yield* Effect.promise(() => response.json())).toEqual(currentDiff);
    allowed = false;
    expect((yield* postDiff()).status).toBe(403);
  }),
);
