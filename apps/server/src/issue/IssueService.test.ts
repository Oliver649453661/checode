import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import type { ServerSettings } from "@cheche/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@cheche/contracts/settings";
import * as ServerSettingsService from "../serverSettings.ts";
import * as Layer from "effect/Layer";
import {
  IssueTrackerAccountId,
  IssueTrackerKind,
  type IssueTrackerProjectBinding,
  SourceControlProviderKind,
  type OrchestrationProjectShell,
  type ProjectId,
} from "@cheche/contracts";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
  type TrackerIssueDetail,
} from "@cheche/source-control-core/server/IssueTracker";
import { IssueTrackerAccount } from "@cheche/source-control-core/server/IssueTrackerHost";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import { normalizeGitRemoteUrl } from "@cheche/shared/git";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as IssueService from "./IssueService.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const GITHUB = IssueTrackerKind.make("github");
const LINEAR = IssueTrackerKind.make("linear");

/** A standalone tracker shaped like Linear: its own host, team keys for scopes, `ENG-1` keys. */
function fakeStandaloneTracker(
  overrides: Partial<IssueTrackerApi> = {},
): StandaloneIssueTrackerApi {
  return {
    ...fakeTracker({
      getViewer: () => Effect.succeed("usr_julius"),
      getIssue: (input) =>
        Effect.succeed({
          ...issue(input.key),
          url: `https://linear.app/acme/issue/${input.key}/canonical-title`,
          displayKey: input.key,
          viewer: "usr_julius",
        }),
      ...overrides,
    }),
    kind: LINEAR,
    standalone: {
      tracker: LINEAR,
      displayName: "Linear",
      host: "linear.app",
      scopeNoun: "team",
      credential: { label: "Personal API key", helpUrl: null },
    },
    parseIssueUrl: (url) => {
      const links = new Map([
        ["https://linear.app/acme/issue/ENG-1/old-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/issue-title", "acme"],
        ["https://linear.app/acme/issue/ENG-1/canonical-title", "acme"],
        ["https://linear.app/other-workspace/issue/ENG-1/old-title", "other-workspace"],
        ["https://linear.app/other-workspace/issue/ENG-1/canonical-title", "other-workspace"],
      ]);
      const workspace = links.get(url.href);
      return workspace === undefined
        ? null
        : { host: "linear.app", workspace, scope: "ENG", key: "ENG-1" };
    },
    probeCredential: () => Effect.succeed({ account: "julius", scopes: [] }),
  };
}

function project(input: {
  readonly id: string;
  readonly repository?: string;
  readonly provider?: string;
  readonly host?: string;
}): OrchestrationProjectShell {
  const host = input.host ?? "github.com";
  return {
    id: input.id as ProjectId,
    title: input.id,
    workspaceRoot: `/w/${input.id}`,
    ...(input.repository
      ? {
          repositoryIdentity: {
            canonicalKey: normalizeGitRemoteUrl(`https://${host}/${input.repository}.git`),
            locator: {
              source: "git-remote" as const,
              remoteName: "origin",
              remoteUrl: `https://${host}/${input.repository}.git`,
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

function issue(key: string, updatedAt = "2026-07-02T00:00:00Z"): TrackerIssueDetail {
  return {
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/acme/web/issues/${key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    body: "",
    viewer: "julius",
    viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
    states: [],
    comments: [],
    commentsCursor: null,
    events: [],
    linkedPullRequests: [],
  };
}

function fakeTracker(overrides: Partial<IssueTrackerApi> = {}): IssueTrackerApi {
  return {
    kind: GITHUB,
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      reactions: false,
      templates: false,
      linkedPullRequests: true,
      events: true,
      search: true,
    },
    getViewer: () => Effect.succeed("julius"),
    listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
    getIssue: (input) => Effect.succeed(issue(input.key)),
    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
    comment: () => Effect.void,
    update: () => Effect.void,
    setState: () => Effect.void,
    ...overrides,
  };
}

function makeService(input: {
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly trackers: ReadonlyArray<IssueTrackerApi>;
  readonly settingsChanges?: Stream.Stream<ServerSettings>;
  readonly bindings?: Record<string, IssueTrackerProjectBinding>;
  readonly unreadableBindings?: boolean;
}) {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "issue-service-test-" }).pipe(
    Layer.provideMerge(layerPlatform),
  );
  const layerSettings = Layer.effect(
    ServerSettingsService.ServerSettingsService,
    Effect.gen(function* () {
      const settings = yield* ServerSettingsService.ServerSettingsService;
      return {
        ...settings,
        subscribeChanges: Effect.succeed(input.settingsChanges ?? Stream.empty),
      };
    }),
  ).pipe(Layer.provide(ServerSettingsService.layerTest()));
  const layerDb = Sqlite.layerMemory;
  const layerEventSink = EventSink.layer.pipe(
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(EventStore.layer),
    Layer.provideMerge(IdAllocator.layer),
  );
  const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
    normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
    resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
      Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
  });
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerEventSink,
        ProjectStore.layer,
        ProjectionStore.layer,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
      ).pipe(
        Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(layerEventSink))),
        Layer.provideMerge(ProjectEnrichmentService.layer),
        Layer.provideMerge(layerWorkspacePaths),
        Layer.provideMerge(
          Layer.merge(
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
              resolve: () => Effect.succeed(null),
            }),
            Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
              invalidate: () => Effect.void,
              resolvePath: () => Effect.succeed(null),
            }),
          ),
        ),
        Layer.provideMerge(layerDb),
        Layer.provideMerge(layerSettings),
        Layer.provideMerge(layerConfig),
        Layer.provideMerge(layerPlatform),
      ),
    ),
  );
  const layerSeededProjects = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (input.projects.length === 0) return;
      for (const p of input.projects) {
        yield* sql`INSERT INTO projection_projects ${sql.insert({
          project_id: p.id,
          title: p.title,
          workspace_root: p.workspaceRoot,
          scripts_json: JSON.stringify(p.scripts),
          created_at: p.createdAt,
          updated_at: p.updatedAt,
          deleted_at: null,
          auto_pull: 0,
        })}`;
      }
    }),
  ).pipe(Layer.provide(layerDb));
  const identitiesByRoot = new Map(
    input.projects.flatMap((p) =>
      p.repositoryIdentity != null ? [[p.workspaceRoot, p.repositoryIdentity] as const] : [],
    ),
  );
  return Effect.flatMap(
    Layer.build(
      IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerSettings,
            Layer.effect(
              IssueTrackerBindings.IssueTrackerBindingsRepository,
              Effect.gen(function* () {
                const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
                for (const [id, binding] of Object.entries(input.bindings ?? {})) {
                  yield* bindings.set({
                    projectId: id as ProjectId,
                    binding,
                    updatedAt: "2026-07-02T00:00:00Z",
                  });
                }
                if (input.unreadableBindings)
                  yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_bindings`;
                return bindings;
              }),
            ).pipe(Layer.provide(IssueTrackerBindings.layer), Layer.provide(layerDb)),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers(input.trackers),
            ),
            layerProjectService,
            layerSeededProjects,
            Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
              resolve: (workspaceRoot) =>
                Effect.succeed(identitiesByRoot.get(workspaceRoot) ?? null),
            }),
          ),
        ),
      ),
    ),
    (context) => Effect.provide(IssueService.IssueService, context),
  );
}

describe("IssueService", () => {
  it.effect(
    "scopes viewers and cached details to repository credentials and drops them on rerouting",
    () =>
      Effect.gen(function* () {
        const saved = yield* Deferred.make<ServerSettings>();
        const applied = yield* Deferred.make<void>();
        let webAccount = "work";
        let viewer: string | undefined;
        const account = (scope: string) => (scope === "acme/web" ? webAccount : "personal");
        const tracker = {
          ...fakeTracker({
            getViewer: ({ scope }) => Effect.succeed(account(scope ?? "")),
            listIssues: (input) =>
              Effect.sync(() => {
                if (input.involvement !== "all") expect(input.viewer).toBe(account(input.scope));
                return { items: [], nextCursor: null };
              }),
            getIssue: (input) =>
              Effect.succeed({ ...issue(input.key), viewer: viewer ?? account(input.scope) }),
          }),
          credentialScope: ({ repository }: { repository: string }) =>
            Effect.sync(() => "private-" + account(repository)),
        };
        const service = yield* makeService({
          projects: [
            project({ id: "web", repository: "acme/web" }),
            project({ id: "docs", repository: "acme/docs" }),
          ],
          trackers: [tracker],
          settingsChanges: Stream.fromEffect(Deferred.await(saved)).pipe(
            Stream.onEnd(Deferred.succeed(applied, undefined)),
          ),
        });
        const listed = yield* service.list({ state: "open", involvement: "assigned" });
        expect(listed.viewers).toEqual({
          "github.com acme/web": "work",
          "github.com acme/docs": "personal",
        });
        const ref = {
          projectId: "web" as ProjectId,
          tracker: GITHUB,
          scope: "acme/web",
          key: "42",
        };
        expect((yield* service.detail(ref)).viewer).toBe("work");
        webAccount = "personal";
        expect((yield* service.detail(ref)).viewer).toBe("personal");
        viewer = "updated";
        yield* Deferred.succeed(saved, {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: {
            github: { hosts: { "github.com": { owners: { acme: "personal" } } } },
          },
        });
        yield* Deferred.await(applied);
        expect((yield* service.detail(ref)).viewer).toBe("updated");
      }),
  );
  it.effect("reads another repository on the same host but refuses to write to it", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" })],
        trackers: [
          fakeTracker({
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const own = { projectId: "web" as ProjectId, tracker: GITHUB, scope: "acme/web", key: "1" };
      const external = { ...own, scope: "other/backend", key: "7" };

      expect((yield* service.detail(own)).writable).toBe(true);
      // The external issue is served by the project's checkout and credentials, read-only.
      const detail = yield* service.detail(external);
      expect(detail).toMatchObject({ writable: false, scope: "other/backend", key: "7" });

      yield* service.comment({ ...own, body: "ok" });
      const refused = yield* service.comment({ ...external, body: "no" }).pipe(Effect.result);
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "IssueOperationError", reason: "read-only" },
      });
      expect(writes).toEqual(["acme/web#1"]);

      // A link's port picks the server: the project bound with it, not a default-port namesake.
      const ported = yield* makeService({
        projects: [
          project({ id: "plain", repository: "acme/web", provider: "forgejo", host: "gitea.test" }),
          project({
            id: "ported",
            repository: "acme/web",
            provider: "forgejo",
            host: "gitea.test:8443",
          }),
        ],
        trackers: [fakeTracker({ kind: IssueTrackerKind.make("forgejo") })],
      });
      expect(yield* ported.resolveUrl("https://gitea.test:8443/acme/web/issues/3")).toMatchObject({
        projectId: "ported",
        host: "gitea.test:8443",
        key: "3",
        writable: true,
      });
      expect(yield* ported.resolveUrl("https://gitea.test/acme/web/issues/3")).toMatchObject({
        projectId: "plain",
        host: "gitea.test",
      });

      // A GitHub Enterprise Server's hostname need not say "github"; its project vouches for it.
      const enterprise = yield* makeService({
        projects: [project({ id: "ghes", repository: "acme/web", host: "code.acme.test" })],
        trackers: [fakeTracker()],
      });
      expect(
        yield* enterprise.resolveUrl("https://code.acme.test/acme/web/issues/7"),
      ).toMatchObject({ projectId: "ghes", host: "code.acme.test", key: "7", writable: true });

      // A fork lists its upstream's issues and its own, counted once, and may write to both.
      const fork = project({ id: "fork", repository: "acme/web" });
      const forked = yield* makeService({
        projects: [
          {
            ...fork,
            repositoryIdentity: {
              ...fork.repositoryIdentity!,
              origin: { canonicalKey: "github.com/me/web" },
            },
          },
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.succeed({ items: [issue(input.scope)], nextCursor: null }),
            comment: (input) =>
              Effect.sync(() => {
                writes.push(`${input.scope}#${input.key}`);
              }),
          }),
        ],
      });
      const listed = yield* forked.list({ state: "open" });
      expect(listed.entries.map((entry) => entry.scope).sort()).toEqual(["acme/web", "me/web"]);
      yield* forked.comment({
        ...own,
        projectId: "fork" as ProjectId,
        scope: "me/web",
        body: "ok",
      });
      expect(writes).toEqual(["acme/web#1", "me/web#1"]);

      // Another host is not reachable through this project's credentials at all.
      const elsewhere = yield* Effect.flip(service.detail({ ...own, host: "ghe.example.test" }));
      expect(elsewhere).toMatchObject({
        _tag: "IssueUnavailableError",
        reason: "tracker-unsupported",
      });
    }),
  );

  it.effect("reads an unowned repository's issue URL through a same-host project, read-only", () =>
    Effect.gen(function* () {
      // `web` tracks acme/web; `group` is a plain folder with no repository identity of its own.
      const service = yield* makeService({
        projects: [project({ id: "web", repository: "acme/web" }), project({ id: "group" })],
        trackers: [fakeTracker()],
      });
      const resolved = yield* service.resolveUrl(
        "https://github.com/acme/api/issues/5",
        "group" as ProjectId,
      );
      // `web` only lends its tracker; the MCP link tool refuses to store the link under it.
      expect(resolved).toMatchObject({ projectId: "web", scope: "acme/api", writable: false });
      expect(yield* service.detail(resolved)).toMatchObject({ key: "5", writable: false });
    }),
  );

  it.effect("deduplicates and pages repositories despite partial failures", () =>
    Effect.gen(function* () {
      let failContinuation = true;
      const service = yield* makeService({
        projects: [
          project({ id: "web", repository: "Acme/Web" }),
          project({ id: "web-worktree", repository: "acme/web" }),
          project({ id: "api", repository: "acme/api" }),
          project({ id: "docs", repository: "acme/docs" }),
        ],
        trackers: [
          fakeTracker({
            listIssues: (input) =>
              Effect.gen(function* () {
                if (input.scope === "acme/api")
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    // A tracker may fail without a detail; the wire error still needs one.
                    detail: " ",
                  });
                if (input.scope === "acme/docs")
                  return { items: [issue("3", "2026-07-04T00:00:00Z")], nextCursor: null };
                if (input.cursor === "next" && failContinuation) {
                  failContinuation = false;
                  return yield* new IssueTrackerError({
                    tracker: GITHUB,
                    operation: "listIssues",
                    reason: "failed",
                    detail: "try again",
                  });
                }
                if (input.cursor === "next")
                  return { items: [issue("4", "2026-07-01T00:00:00Z")], nextCursor: null };
                return {
                  items: [issue("1"), issue("2", "2026-07-05T00:00:00Z")],
                  nextCursor: "next",
                };
              }),
          }),
        ],
      });
      const result = yield* service.list({ state: "open" });
      expect(result.entries.map((entry) => [entry.projectId, entry.key])).toEqual([
        ["web", "2"],
        ["docs", "3"],
        ["web", "1"],
      ]);
      expect(result.nextCursors).toEqual({ "github.com acme/web": "next" });
      expect(result.errors).toMatchObject([
        { projectId: "api", message: expect.stringMatching(/\S/) },
      ]);
      const failed = yield* service.list({
        state: "open",
        cursors: result.nextCursors,
      });
      expect(failed.entries).toEqual([]);
      expect(failed.nextCursors).toEqual(result.nextCursors);
      expect(failed.errors).toMatchObject([{ projectId: "web" }]);
      const next = yield* service.list({ state: "open", cursors: failed.nextCursors });
      expect(next.entries.map((entry) => [entry.projectId, entry.key])).toEqual([["web", "4"]]);
      expect(next.nextCursors).toEqual({});
      expect(next.errors).toEqual([]);

      // The cursor belongs to the scope, not to the project whose spelling first read it.
      const through = yield* service.list({
        state: "open",
        projectId: "web-worktree" as ProjectId,
        cursors: result.nextCursors,
      });
      expect(through.entries.map((entry) => entry.key)).toEqual(["4"]);
    }),
  );
});

describe("IssueService with a standalone tracker", () => {
  it.effect("reads each project's team as the account it is bound with", () =>
    Effect.gen(function* () {
      const asWhom = Effect.map(IssueTrackerAccount, (account) => account ?? "first");
      const fail = (reason: IssueTrackerError["reason"], retryAt?: number) =>
        new IssueTrackerError({
          tracker: LINEAR,
          operation: "read",
          reason,
          detail: reason,
          ...(retryAt === undefined ? {} : { retryAt }),
        });
      const twoAccounts = (overrides: Partial<IssueTrackerApi>) =>
        makeService({
          projects: [project({ id: "work" }), project({ id: "home" })],
          trackers: [fakeStandaloneTracker(overrides)],
          bindings: {
            work: { tracker: LINEAR, scope: "ENG" },
            home: {
              tracker: LINEAR,
              accountId: IssueTrackerAccountId.make("second"),
              scope: "ENG",
            },
          },
        });
      const calls: string[] = [];
      const service = yield* twoAccounts({
        getViewer: () => Effect.map(asWhom, (account) => `viewer-${account}`),
        listIssues: (input) =>
          Effect.map(asWhom, (account) => {
            calls.push(`${account} ${input.cursor ?? ""}`);
            return { items: [issue("ENG-1")], nextCursor: `${account}-next` };
          }),
        getIssue: (input) =>
          Effect.map(asWhom, (account) => ({
            ...issue(input.key),
            title: account,
            url: `https://linear.app/${account === "first" ? "acme" : "other-workspace"}/issue/${input.key}/canonical-title`,
          })),
      });

      // The same team key on two accounts is two scopes, each with its own cursor and viewer.
      const listed = yield* service.list({ state: "open", involvement: "assigned" });
      expect(listed).toMatchObject({
        viewers: { "linear.app": "viewer-first", "linear.app second": "viewer-second" },
        nextCursors: { "linear.app eng": "first-next", "linear.app second/eng": "second-next" },
      });
      calls.length = 0;
      yield* service.list({ state: "open", cursors: { "linear.app second/eng": "second-next" } });
      expect(calls).toEqual(["second second-next"]);
      const ref = { tracker: LINEAR, scope: "ENG", key: "ENG-1", projectId: "home" as ProjectId };
      expect(yield* service.detail(ref)).toMatchObject({ title: "second" });

      // A link resolves through the account whose workspace it names, whichever is preferred.
      expect(
        yield* service.resolveUrl(
          "https://linear.app/other-workspace/issue/ENG-1/old-title",
          "work" as ProjectId,
        ),
      ).toMatchObject({ projectId: "home", issue: { title: "second" } });

      // One refused key leaves the group usable, even on a continuation that skips the other.
      const refusing = (refused: ReadonlyArray<string>) =>
        twoAccounts({
          listIssues: () =>
            Effect.flatMap(asWhom, (account) =>
              refused.includes(account)
                ? Effect.fail(fail("unauthenticated"))
                : Effect.succeed({ items: [], nextCursor: null }),
            ),
        });
      const partly = yield* (yield* refusing(["second"])).list({ state: "open" });
      expect(partly).toMatchObject({
        trackers: [{ configured: true }],
        errors: [{ projectId: "home" }],
      });
      const none = yield* (yield* refusing(["first", "second"])).list({ state: "open" });
      expect(none.trackers).toMatchObject([{ configured: false }]);

      // The preferred account missing the key does not hide why the link's own account failed.
      const limited = yield* twoAccounts({
        getIssue: () =>
          Effect.flatMap(asWhom, (account) =>
            Effect.fail(account === "first" ? fail("not-found") : fail("rate-limited", 60)),
          ),
      });
      expect(
        yield* Effect.flip(
          limited.resolveUrl(
            "https://linear.app/other-workspace/issue/ENG-1/old-title",
            "work" as ProjectId,
          ),
        ),
      ).toMatchObject({ reason: "rate-limited", retryAt: 60 });

      // Two users of one workspace: the account bound to the link's exact team serves it.
      const sameWorkspace = yield* makeService({
        projects: [project({ id: "ops" }), project({ id: "eng" })],
        trackers: [fakeStandaloneTracker()],
        bindings: {
          ops: { tracker: LINEAR, scope: "OPS" },
          eng: { tracker: LINEAR, accountId: IssueTrackerAccountId.make("second"), scope: "ENG" },
        },
      });
      expect(
        yield* sameWorkspace.resolveUrl(
          "https://linear.app/acme/issue/ENG-1/old-title",
          "ops" as ProjectId,
        ),
      ).toMatchObject({ projectId: "eng", writable: true });
    }),
  );

  it.effect("lists a bound project's standalone scopes beside its git host and serves them", () =>
    Effect.gen(function* () {
      const record = (tracker: IssueTrackerKind): Partial<IssueTrackerApi> => ({
        listIssues: (input) =>
          Effect.sync(() => {
            return {
              items: [issue(tracker === LINEAR ? `${input.scope}-1` : "1")],
              nextCursor: null,
            };
          }),
      });
      const projects = [project({ id: "web", repository: "acme/web" }), project({ id: "notes" })];
      const trackers = [fakeTracker(record(GITHUB)), fakeStandaloneTracker(record(LINEAR))];
      const bound = yield* makeService({
        projects,
        trackers,
        bindings: {
          ["web" as ProjectId]: { tracker: LINEAR, scope: "ENG", additionalScopes: ["OPS"] },
        },
      });

      const selected = yield* bound.list({ state: "open", projectId: "web" as ProjectId });
      expect(selected.entries.map((entry) => [entry.projectId, entry.scope]).sort()).toEqual([
        ["web", "ENG"],
        ["web", "OPS"],
        ["web", "acme/web"],
      ]);
      // A reference picks the project's tracker by kind; both are the project's own, so writable.
      const linearRef = {
        projectId: "web" as ProjectId,
        tracker: LINEAR,
        scope: "ENG",
        key: "ENG-1",
      };
      expect(yield* bound.detail(linearRef)).toMatchObject({ host: "linear.app", writable: true });
      expect(yield* bound.detail({ ...linearRef, scope: "OPS", key: "OPS-1" })).toMatchObject({
        writable: true,
      });
      expect(yield* bound.detail({ ...linearRef, scope: "QA", key: "QA-1" })).toMatchObject({
        writable: false,
      });
      expect((yield* bound.projectScope("web" as ProjectId)).scope).toBe("ENG");
      expect((yield* bound.projectScope("web" as ProjectId, { key: "ops-12" })).scope).toBe("OPS");
      expect(yield* bound.projectScope("web" as ProjectId, { scope: "ACME/Web" })).toMatchObject({
        tracker: GITHUB,
        host: "github.com",
        scope: "acme/web",
      });
      // Unbound, the standalone scope leaves the listing, but the environment's credential still
      // serves references, from a project with no repository (No project) too.
      const unbound = yield* makeService({ projects, trackers });
      const after = yield* unbound.list({ state: "open" });
      expect(after.trackers.map((tracker) => tracker.tracker)).toEqual(["github"]);
      const noProjectRef = { ...linearRef, projectId: "notes" as ProjectId };
      expect(yield* unbound.detail(noProjectRef)).toMatchObject({
        projectId: "notes",
        host: "linear.app",
        writable: true,
      });
      expect(
        yield* Effect.flip(unbound.detail({ ...noProjectRef, host: "linear.example" })),
      ).toMatchObject({ _tag: "IssueUnavailableError", reason: "tracker-unsupported" });

      // Bindings that cannot be read fail the listing; they are not taken for "none bound".
      const unreadable = yield* makeService({
        projects,
        trackers,
        unreadableBindings: true,
      });
      expect(yield* Effect.flip(unreadable.list({ state: "open" }))).toMatchObject({
        _tag: "IssueOperationError",
        operation: "listProjects",
      });
    }),
  );
});
