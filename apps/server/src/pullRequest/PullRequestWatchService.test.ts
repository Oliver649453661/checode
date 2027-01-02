import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
  type OrchestrationProjectShell,
  type ThreadPullRequestLink,
  SourceControlProviderKind,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
} from "@cheche/source-control-core/server/PullRequestProvider";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import {
  fakePullRequestProvider,
  fakeSourceControlDriverInstance,
  fakeSourceControlProvider,
} from "@cheche/source-control-testing/fakeSourceControlDriver";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as KeyValueStore from "effect/persistence/KeyValueStore";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import {
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../orchestration-v2/testkit/pullRequestFixtures.ts";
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
import * as PullRequestWatchService from "./PullRequestWatchService.ts";
import type { PullRequestTarget } from "./pullRequestTarget.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(7));

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.com/Oliver649453661/checode",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:Cheche/CheCode.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "Cheche/CheCode",
    owner: "Cheche",
    name: "CheCode",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

function makeThread(pullRequests: ReadonlyArray<ThreadPullRequestLink>): PullRequestTestThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  };
}

function makeLink(
  number: number,
  state: "open" | "closed" | "merged",
  watch?: ThreadPullRequestLink["watch"],
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "Oliver649453661/checode",
    number,
    url: `https://github.com/Oliver649453661/checode/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot: {
      state,
      title: `PR ${number}`,
      headBranch: "feature",
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-08-27T00:00:00.000Z",
    },
    stack: null,
    ...(watch ? { watch } : {}),
  };
}

const dummyAdapter = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for watch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const GITHUB = SourceControlProviderKind.make("github");

const makeChangeRequest = (
  number: number,
  state: ProviderChangeRequest["state"],
  checksState?: ProviderChangeRequest["checksState"],
): ProviderChangeRequest => ({
  number,
  title: "Pull request",
  url: `https://github.com/Oliver649453661/checode/pull/${number}`,
  author: { login: "octocat", name: null, avatarUrl: null },
  headBranch: "feature",
  baseBranch: "main",
  state,
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  reviewRequestLogins: [],
  labels: [],
  ...(checksState !== undefined ? { checksState } : {}),
});

interface HarnessOptions {
  readonly thread?: PullRequestTestThread;
  readonly readFailure?: PullRequestProviderError;
  readonly readState?: ProviderChangeRequest["state"];
  readonly readChecksState?: ProviderChangeRequest["checksState"];
}

const makeHarness = Effect.fn("makePullRequestWatchHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const thread = options.thread ?? makeThread([]);
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerBase = Layer.mergeAll(
    layerDatabase,
    ServerSettingsService.layerTest(),
    ServerConfig.layerTest(process.cwd(), { prefix: "che-pr-watch-test-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    ),
    TestSourceControlHost.layer(),
    KeyValueStore.layerMemory,
    NodeCrypto.layer,
  );
  const layerOrchestrator = Layer.effect(
    Orchestrator.OrchestratorV2,
    Effect.map(Orchestrator.OrchestratorV2, (engine) =>
      Orchestrator.OrchestratorV2.of({
        ...engine,
        getThreadShell: (id) =>
          Effect.succeed(id === thread.id ? v2PullRequestThread(thread) : null),
        dispatch: (command) =>
          Ref.update(commands, (recorded) => [...recorded, command]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      }),
    ),
  ).pipe(
    Layer.provide(
      ProviderReplayHarness.layerWithRegistry(
        { name: "pr-watch-test" },
        ProviderAdapterRegistry.layerFromAdapters([dummyAdapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  );
  const layerProjects = Layer.effect(
    ProjectService.ProjectService,
    Effect.map(ProjectService.ProjectService, (projects) =>
      ProjectService.ProjectService.of({
        ...projects,
        listShells: (opts) =>
          Effect.succeed(
            opts?.projectIds && !opts.projectIds.includes(project.id) ? [] : [project],
          ),
        getShell: (id) => Effect.succeed(id === project.id ? Option.some(project) : Option.none()),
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
                normalizeWorkspaceRoot: (workspaceRoot) =>
                  Effect.succeed(workspaceRoot.replace(/\/$/, "")),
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
                resolve: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      ),
    ),
  );
  const provider = fakePullRequestProvider("github", {
    getChangeRequest: ({ number }) =>
      options.readFailure !== undefined
        ? Effect.fail(options.readFailure)
        : Effect.succeed({
            ...makeChangeRequest(number, options.readState ?? "open", options.readChecksState),
            body: "",
            changedFiles: 0,
            mergedAt: options.readState === "merged" ? "2026-08-20T00:00:00.000Z" : null,
            closedAt: options.readState === "closed" ? "2026-08-20T00:00:00.000Z" : null,
            reviewers: [],
            checks: [],
            mergeCapabilities: { merge: true, squash: true, rebase: true },
            viewerPermissions: {
              actions: ["merge"],
              comment: true,
              resolve: true,
              verdicts: ["comment", "approve", "request-changes"],
              requestReviewers: true,
            },
          }),
  });
  const layerPullRequests = Layer.effect(
    PullRequestService.PullRequestService,
    PullRequestService.make,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjects,
        Layer.succeed(
          PullRequestProviderRegistry.PullRequestProviderRegistry,
          PullRequestProviderRegistry.fromProviders([provider]),
        ),
        Layer.effect(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          SourceControlProviderRegistry.makeWithProviders([
            {
              kind: GITHUB,
              provider: fakeSourceControlProvider(GITHUB),
              discovery: fakeSourceControlDriverInstance("github").discovery,
            },
          ]),
        ),
        Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
          resolve: () => Effect.succeed(null),
        }),
        SourceControlRateLimit.layer,
        PullRequestFilesViewed.layer,
        PullRequestReadCache.layer,
      ),
    ),
  );
  const dependencies = Layer.merge(layerOrchestrator, layerPullRequests).pipe(
    Layer.provideMerge(Layer.succeed(SecureRandom.SecureRandom, testCrypto)),
    Layer.provide(layerBase),
  );
  const service = yield* PullRequestWatchService.PullRequestWatchService.pipe(
    Effect.provide(PullRequestWatchService.layer.pipe(Layer.provide(dependencies))),
  );
  return {
    commands,
    setWatching: (watching: boolean, target: PullRequestTarget) =>
      service.setWatching({ threadId: THREAD_ID, target, watching }),
  };
});

describe("PullRequestWatchService", () => {
  it.effect("links an unlinked watch even while the host has a transient read failure", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [HarnessOptions, boolean | undefined]> = [
        [{ readChecksState: "pending" }, true],
        [{ readChecksState: "failing" }, false],
        [
          {
            readFailure: new PullRequestProviderError({
              provider: GITHUB,
              operation: "getChangeRequest",
              reason: "failed",
              detail: "The host is temporarily unavailable.",
            }),
          },
          undefined,
        ],
      ];
      for (const [options, checksPending] of cases) {
        const harness = yield* makeHarness(options);
        const result = yield* harness.setWatching(true, {
          url: "https://github.com/Oliver649453661/checode/pull/9",
        });
        expect(result).toMatchObject({ number: 9, wasWatching: false });
        const commands = yield* Ref.get(harness.commands);
        expect(commands).toMatchObject([
          {
            type: "thread.pull-request.watch",
            number: 9,
            watching: true,
            link: { url: "https://github.com/Oliver649453661/checode/pull/9", source: "agent" },
          },
        ]);
        const [command] = commands;
        expect(command?.type === "thread.pull-request.watch" ? command.checksPending : null).toBe(
          checksPending,
        );
      }
    }),
  );

  it.effect("tells the caller when the checks already passed, since no wake will report it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ readChecksState: "passing" });
      const result = yield* harness.setWatching(true, {
        url: "https://github.com/Oliver649453661/checode/pull/9",
      });
      expect(result).toMatchObject({ wasWatching: false, checksState: "passing" });
    }),
  );

  it.effect("reports merged PRs without watching and keeps an active watch usable offline", () =>
    Effect.gen(function* () {
      const freshMerged = yield* makeHarness({ readState: "merged" });
      expect(
        yield* freshMerged.setWatching(true, { repository: "Oliver649453661/checode", number: 1 }),
      ).toMatchObject({ number: 1, watching: false, wasWatching: false, state: "merged" });
      expect(yield* Ref.get(freshMerged.commands)).toEqual([]);

      const watch = {
        startedAt: "2026-08-20T00:00:00.000Z",
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: "2026-08-20T00:00:00.000Z",
        remarkIds: [],
        conflicting: false,
        wakes: 0,
      };
      const harness = yield* makeHarness({
        readFailure: new PullRequestProviderError({
          provider: GITHUB,
          operation: "getChangeRequest",
          reason: "missing-tool",
          detail: "gh is not installed.",
        }),
        thread: makeThread([makeLink(1, "merged"), makeLink(3, "open", watch)]),
      });
      expect(
        yield* harness.setWatching(true, { repository: "Oliver649453661/checode", number: 1 }),
      ).toMatchObject({ number: 1, watching: false, state: "merged" });
      expect(
        yield* harness.setWatching(true, { repository: "Oliver649453661/checode", number: 3 }),
      ).toMatchObject({ watching: true, wasWatching: true });
      expect(
        yield* harness.setWatching(false, { repository: "Oliver649453661/checode", number: 3 }),
      ).toMatchObject({ wasWatching: true });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.watch", number: 3, watching: true },
        { type: "thread.pull-request.watch", number: 3, watching: false },
      ]);
    }),
  );

  it.effect("re-reads a pull request saved as closed, and watches it only if it reopened", () =>
    Effect.gen(function* () {
      const closedThread = makeThread([makeLink(1, "closed")]);
      const stillClosed = yield* makeHarness({ readState: "closed", thread: closedThread });
      expect(
        yield* stillClosed.setWatching(true, { repository: "Oliver649453661/checode", number: 1 }),
      ).toMatchObject({ watching: false, state: "closed" });
      expect(yield* Ref.get(stillClosed.commands)).toEqual([]);

      const harness = yield* makeHarness({ readState: "open", thread: closedThread });
      yield* harness.setWatching(true, { repository: "Oliver649453661/checode", number: 1 });
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.pull-request.watch", number: 1, watching: true },
      ]);
    }),
  );

  it.effect("refuses a watch from a subagent thread, whose parent owns the pull request", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        thread: {
          ...makeThread([makeLink(1, "open")]),
          lineage: {
            rootThreadId: ThreadId.make("parent"),
            parentThreadId: ThreadId.make("parent"),
            relationshipToParent: "subagent",
          },
        },
      });
      const error = yield* harness
        .setWatching(true, { repository: "Oliver649453661/checode", number: 1 })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "PullRequestWatchFromSubagentError" });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );
});
