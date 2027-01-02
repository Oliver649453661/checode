import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  GitManagerError,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2AppThread,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
  type PullRequestSummary,
  type ServerSettings as ContractServerSettings,
  type ServerSettingsPatch,
} from "@cheche/contracts";
import { applyServerSettingsPatch } from "@cheche/shared/serverSettings";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as GitManager from "../git/GitManager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingSettleScripts from "./PendingSettleScripts.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ThreadSettlementService from "./ThreadSettlementService.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const at = (offsetMs: number): DateTime.Utc => DateTime.makeUnsafe(NOW_MS + offsetMs);

type SettlementShell = OrchestrationV2ThreadShell &
  Pick<ProjectionStore.ProjectionSettlementCandidate, "latestResumingMessageAt"> & {
    readonly lastSnoozeWakeAt?: DateTime.Utc | null;
  };

const shell = (overrides: Partial<SettlementShell> = {}): SettlementShell => ({
  id: ThreadId.make("thread-1"),
  projectId: ProjectId.make("project-1"),
  title: "Thread",
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: {
    rootThreadId: ThreadId.make("thread-1"),
    parentThreadId: null,
    relationshipToParent: null,
  },
  forkedFrom: null,
  createdBy: "user",
  creationSource: "web",
  activeRunId: null,
  latestVisibleMessage: null,
  hasActionableProposedPlan: false,
  itemCount: 0,
  visibleItemCount: 0,
  lastVisitedAt: null,
  deletedAt: null,
  branch: null,
  linkedPullRequest: null,
  status: "idle",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  latestRunId: null,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  latestUserMessageAt: null,
  latestResumingMessageAt: overrides.latestUserMessageAt ?? null,
  createdAt: at(-30 * DAY_MS),
  updatedAt: at(-10 * DAY_MS),
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  pinnedAt: null,
  ...overrides,
});

const persistedLink = (
  state: "open" | "merged",
  linkedAt: DateTime.Utc,
): NonNullable<SettlementShell["pullRequests"]>[number] => ({
  host: "example.test",
  repository: "owner/repository",
  number: 42,
  url: "https://example.test/owner/repository/pull/42",
  source: "manual",
  linkedAt: DateTime.formatIso(linkedAt),
  snapshot: {
    state,
    title: "Pull request",
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: DateTime.formatIso(linkedAt),
    syncedAt: DateTime.formatIso(linkedAt),
    ...(state === "merged" ? { mergedAt: DateTime.formatIso(at(-1_000)) } : {}),
  },
  stack: null,
});

describe("isAutoSettlementCandidate and isSnoozed", () => {
  it("keeps pull-request monitors active while allowing background commands to settle", () => {
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "dev", kind: "command", description: "vp run dev --share" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isAutoSettlementCandidate(
        shell({
          pendingBackgroundTasks: [
            { taskId: "pull-request-watch:github.com/acme/app#1", kind: "monitor" },
          ],
        }),
        NOW_MS,
      ),
    ).toBe(false);
  });

  it("wakes snoozed threads only on fresh failure, new input, approval, or expiry", () => {
    const snoozedAt = at(-60 * 60 * 1_000);
    const snoozed = { snoozedUntil: at(60 * 60 * 1_000), snoozedAt };
    const question = {
      id: RuntimeRequestId.make("question"),
      kind: "user_input" as const,
      createdAt: snoozedAt,
    };
    expect(ThreadSettlementService.isSnoozed(shell(snoozed), NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-30 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, status: "failed", latestRunCompletedAt: at(-2 * 60 * 60 * 1_000) }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(shell({ ...snoozed, snoozedUntil: at(-1) }), NOW_MS),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: question }),
        NOW_MS,
      ),
    ).toBe(true);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...question, createdAt: at(-1_000) } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, pendingRuntimeRequest: { ...question, kind: "command" } }),
        NOW_MS,
      ),
    ).toBe(false);
    expect(
      ThreadSettlementService.isSnoozed(
        shell({ ...snoozed, snoozedAt: null, pendingRuntimeRequest: question }),
        NOW_MS,
      ),
    ).toBe(false);
    const completed = shell({
      ...snoozed,
      status: "completed",
      latestRunCompletedAt: at(-30 * 60 * 1_000),
    });
    expect(ThreadSettlementService.isSnoozed(completed, NOW_MS)).toBe(true);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: completed,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        nowMs: NOW_MS,
        autoSettleAfterDays: 0,
        autoSettleOnMerge: true,
      }),
    ).toEqual(completed.latestRunCompletedAt);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: completed,
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: 0,
        autoSettleOnMerge: true,
      }),
    ).toBeNull();
  });
});

describe("resolveAutoSettlementAt", () => {
  it("keeps a planning thread active when the agent merges a PR from another checkout", () => {
    const link = { ...persistedLink("merged", at(-5 * 60_000)), source: "agent" as const };
    const thread = shell({
      branch: "planning",
      latestUserMessageAt: at(-6 * 60_000),
      latestRunCompletedAt: at(-100),
      pullRequests: [link],
    });
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 7,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();

    const review = { ...link, reviewTarget: true };
    const worktree = { ...thread, branch: "review/pr-42", worktreePath: "/reviews/pr-42" };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...worktree, pullRequests: [review] },
      }),
    ).toEqual(thread.latestRunCompletedAt);
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: {
          ...worktree,
          pullRequests: [review, { ...persistedLink("open", at(-60_000)), number: 43 }],
        },
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        thread: { ...thread, branchPullRequest: { ...link, projectId: thread.projectId } },
      }),
    ).toEqual(thread.latestRunCompletedAt);
  });

  it("retains open PR threads from inactivity settlement only when asked", () => {
    const base = {
      thread: shell({
        latestUserMessageAt: at(-4 * DAY_MS),
        pullRequests: [{ ...persistedLink("open", at(-5 * DAY_MS)), source: "agent" }],
      }),
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 3,
      autoSettleOnMerge: true,
    };
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...base,
        autoSettleKeepPullRequests: true,
      }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...base,
        autoSettleKeepPullRequests: false,
      }),
    ).toEqual(at(-4 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...base,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-1)) },
        autoSettleAfterDays: null,
      }),
    ).toBeNull();
  });

  it("anchors inactivity at latest activity or creation time", () => {
    const idle = shell({
      latestUserMessageAt: at(-4 * DAY_MS),
      latestRunCompletedAt: at(-3 * DAY_MS),
    });
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: idle,
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: 2,
        autoSettleOnMerge: true,
      }),
    ).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: shell({ createdAt: at(-3 * DAY_MS) }),
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: 2,
        autoSettleOnMerge: false,
      }),
    ).toEqual(at(-3 * DAY_MS));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        thread: shell({ createdAt: at(-3 * DAY_MS), lastSnoozeWakeAt: at(-DAY_MS) }),
        pullRequest: null,
        nowMs: NOW_MS,
        autoSettleAfterDays: 2,
        autoSettleOnMerge: false,
      }),
    ).toBeNull();
  });

  it.each(["manual", "timer"])("restarts inactivity on a %s snooze wake", (wake) => {
    const thread = {
      ...shell({ latestRunCompletedAt: at(-4 * DAY_MS) }),
      ...(wake === "manual"
        ? { lastSnoozeWakeAt: at(-1_000) }
        : { snoozedAt: at(-3 * DAY_MS), snoozedUntil: at(-1_000) }),
    };
    const input = {
      thread,
      pullRequest: null,
      nowMs: NOW_MS,
      autoSettleAfterDays: 1,
      autoSettleOnMerge: false,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, nowMs: NOW_MS + DAY_MS }),
    ).toEqual(at(-1_000));
  });

  it("settles on merge only after the user's last action and preserves activity time", () => {
    const thread = shell({
      latestUserMessageAt: at(-2 * 60 * 60 * 1_000),
      latestRunCompletedAt: at(-90 * 60 * 1_000),
    });
    const input = {
      thread,
      pullRequest: { state: "merged" as const, mergedAt: DateTime.formatIso(at(-60 * 60 * 1_000)) },
      nowMs: NOW_MS,
      autoSettleAfterDays: null,
      autoSettleOnMerge: true,
    };
    expect(ThreadSettlementService.resolveAutoSettlementAt(input)).toEqual(at(-90 * 60 * 1_000));
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({ ...input, autoSettleOnMerge: false }),
    ).toBeNull();
    expect(
      ThreadSettlementService.resolveAutoSettlementAt({
        ...input,
        pullRequest: { state: "merged", mergedAt: DateTime.formatIso(at(-3 * 60 * 60 * 1_000)) },
      }),
    ).toBeNull();
  });
});

const NOW = "2026-08-28T12:00:00.000Z";
const PROJECT_ID = ProjectId.make("settlement-project");
type AutoSettleCommand = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;
const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

const makeProject = (
  id: ProjectId = PROJECT_ID,
  workspaceRoot = "/workspace/project",
): OrchestrationProjectShell => ({
  id,
  title: `Project ${id}`,
  workspaceRoot,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: NOW,
});

const makeThread = (id: string, overrides: Partial<SettlementShell> = {}): SettlementShell =>
  shell({
    id: ThreadId.make(id),
    projectId: PROJECT_ID,
    title: id,
    createdAt: DateTime.makeUnsafe("2026-08-01T00:00:00.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    latestUserMessageAt: DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"),
    ...overrides,
  });

type SettlementSnapshot = Omit<OrchestrationV2ShellSnapshot, "threads"> & {
  readonly threads: ReadonlyArray<SettlementShell>;
};

const makeSnapshot = (
  threads: ReadonlyArray<SettlementShell>,
  projects: ReadonlyArray<OrchestrationProjectShell> = [makeProject()],
): SettlementSnapshot => ({
  schemaVersion: 1,
  snapshotSequence: 1,
  projects,
  threads,
  archivedThreads: [],
});

const makePullRequestSummary = (input: {
  readonly projectId: ProjectId;
  readonly repository: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly updatedAt?: string;
}): PullRequestSummary => ({
  provider: SourceControlProviderKind.make("github"),
  projectId: input.projectId,
  repository: input.repository,
  number: input.number,
  title: "Pull request",
  url: `https://example.test/${input.repository}/pull/${input.number}`,
  state: input.state,
  headBranch: "feature",
  baseBranch: "main",
  updatedAt: input.updatedAt ?? NOW,
});

const makeBranchPullRequest = (
  state: "open" | "closed" | "merged",
): GitManager.GitBranchPullRequest => ({
  number: 42,
  title: "Pull request",
  url: "https://example.test/owner/repository/pull/42",
  baseRef: "main",
  headRef: "feature",
  state,
  repositoryKey: "example.test/owner/repository",
  updatedAt: NOW,
  closedAt: state === "closed" ? NOW : null,
  mergedAt: state === "merged" ? NOW : null,
});

const readsFreshGitState = (
  options: Parameters<GitManager.GitManager["Service"]["branchPullRequest"]>[1],
): boolean =>
  options?.refresh === true ||
  options?.freshGitState === true ||
  options?.confirmTerminal !== false;

interface HarnessOptions {
  readonly snapshot: SettlementSnapshot;
  readonly settings?: ContractServerSettings;
  readonly branchPullRequest?: GitManager.GitManager["Service"]["branchPullRequest"];
  readonly pullRequestSummary?: PullRequestService.PullRequestService["Service"]["summary"];
  readonly resolveRepositoryIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly existingWorktreePaths?: ReadonlyArray<string>;
  readonly onDispatch?: (command: AutoSettleCommand) => Effect.Effect<void>;
  readonly onScriptRun?: (
    input: ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput,
  ) => Effect.Effect<ProjectSetupScriptRunner.ProjectSetupScriptRunnerResult | void>;
  readonly hasActiveSubprocess?: (input: { readonly threadId: string }) => Effect.Effect<boolean>;
  readonly currentThreads?: ReadonlyArray<OrchestrationV2AppThread>;
  readonly projections?: ProjectionStore.ProjectionStoreV2Shape;
}

const makeHarness = Effect.fn("makeThreadSettlementHarness")(function* (options: HarnessOptions) {
  const activation = yield* Deferred.make<void>();
  const snapshots = yield* Ref.make(options.snapshot);
  const snapshotReads = yield* Queue.unbounded<number>();
  const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
  const settingsChanges = yield* PubSub.unbounded<ContractServerSettings>();
  const mergedPullRequests = yield* PubSub.unbounded<PullRequestService.PullRequestMergeEvent>();
  const pullRequestRefreshes = yield* PubSub.unbounded<number>();
  const commands = yield* Ref.make<ReadonlyArray<AutoSettleCommand>>([]);
  const branchCalls = yield* Ref.make<
    ReadonlyArray<{ readonly cwd: string; readonly branch: string }>
  >([]);
  const summaryCalls = yield* Ref.make<
    ReadonlyArray<{
      readonly projectId: ProjectId;
      readonly repository: string;
      readonly number: number;
    }>
  >([]);
  const invalidatedCwds = yield* Ref.make<ReadonlyArray<string>>([]);
  const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const closedIdle = yield* Queue.unbounded<{ readonly threadId: string }>();
  const scriptRuns =
    yield* Queue.unbounded<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput>();

  const updateSettings = (patch: ServerSettingsPatch) =>
    Effect.gen(function* () {
      const next = applyServerSettingsPatch(yield* Ref.get(settings), patch);
      yield* Ref.set(settings, next);
      yield* PubSub.publish(settingsChanges, next);
      return next;
    });

  const serverSettings = ServerSettings.ServerSettingsService.of({
    start: Effect.void,
    ready: Effect.void,
    getSettings: Ref.get(settings),
    updateSettings,
    updateProviderInstance: () => Effect.die(new Error("Unexpected provider mutation")),
    updateProjectMcpServer: () => Effect.die(new Error("Unexpected MCP server update")),
    withSettingsSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
    streamChanges: Stream.fromPubSub(settingsChanges),
    subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });

  const layerDependencies = Layer.mergeAll(
    PendingSettleScripts.layer,
    Layer.mock(ProjectStore.ProjectStoreV2)({
      listShells: () => Ref.get(snapshots).pipe(Effect.map((snapshot) => snapshot.projects)),
      getShell: (projectId) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            Option.fromNullishOr(snapshot.projects.find((project) => project.id === projectId)),
          ),
        ),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadsWithPullRequests: (_threadId, readOptions) =>
        Ref.get(snapshots).pipe(
          Effect.map((snapshot) =>
            snapshot.threads
              .filter(
                (thread) => readOptions?.includeArchived === true || thread.archivedAt === null,
              )
              .map((thread) => ({ ...thread, pullRequests: thread.pullRequests ?? [] })),
          ),
        ),
      ...options.projections,
      getSettlementCandidates: (threadId) =>
        Queue.offer(snapshotReads, 1).pipe(
          Effect.andThen(
            options.projections?.getSettlementCandidates(threadId) ??
              Ref.get(snapshots).pipe(
                Effect.map((snapshot) =>
                  threadId === undefined
                    ? snapshot.threads
                    : snapshot.threads.filter((thread) => thread.id === threadId),
                ),
              ),
          ),
        ),
      getThread: (threadId) => {
        if (options.projections) return options.projections.getThread(threadId);
        const thread = options.currentThreads?.find((candidate) => candidate.id === threadId);
        return thread
          ? Effect.succeed(thread)
          : Effect.die(new Error(`Unexpected thread read: ${threadId}`));
      },
    }),
    Layer.mock(Orchestrator.OrchestratorV2)({
      streamDomainEvents: Stream.fromPubSub(domainEvents),
      dispatch: (command) => {
        if (command.type !== "thread.auto-settle") {
          return Effect.die(new Error(`Unexpected command: ${command.type}`));
        }
        return Ref.update(commands, (recorded) => [...recorded, command]).pipe(
          Effect.andThen(options.onDispatch?.(command) ?? Effect.void),
          Effect.as({ sequence: 1, storedEvents: [] }),
        );
      },
    }),
    Layer.mock(TerminalManager.TerminalManager)({
      closeOnSettle: (input) => Queue.offer(closedIdle, input),
      hasActiveSubprocess: (input) => options.hasActiveSubprocess?.(input) ?? Effect.succeed(false),
    }),
    Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
      runForThread: (input) =>
        Queue.offer(scriptRuns, input).pipe(
          Effect.andThen(options.onScriptRun?.(input) ?? Effect.void),
          Effect.map((result) => result ?? ({ status: "no-script" } as const)),
        ),
    }),
    Layer.mock(GitManager.GitManager)({
      branchPullRequest: (input, lookupOptions) =>
        Ref.update(branchCalls, (calls) => [...calls, input]).pipe(
          Effect.andThen(options.branchPullRequest?.(input, lookupOptions) ?? Effect.succeed(null)),
        ),
      invalidateStatus: (cwd) => Ref.update(invalidatedCwds, (cwds) => [...cwds, cwd]),
    }),
    Layer.mock(PullRequestService.PullRequestService)({
      summary: (input, readOptions) =>
        Ref.update(summaryCalls, (calls) => [...calls, input]).pipe(
          Effect.andThen(
            options.pullRequestSummary?.(input, readOptions) ??
              Effect.succeed(makePullRequestSummary({ ...input, state: "open" })),
          ),
        ),
      subscribeMerges: PubSub.subscribe(mergedPullRequests).pipe(
        Effect.map((subscription) => Stream.fromSubscription(subscription)),
      ),
      subscribeRefreshes: Stream.fromPubSub(pullRequestRefreshes),
    }),
    Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
      resolve: options.resolveRepositoryIdentity ?? (() => Effect.succeed(null)),
    }),
    Layer.succeed(ServerSettings.ServerSettingsService, serverSettings),
    Layer.succeed(ServerActivation.ServerActivation, Deferred.await(activation)),
    Layer.succeed(SecureRandom.SecureRandom, testCrypto),
    FileSystem.layerNoop({
      exists: (path) => Effect.succeed(options.existingWorktreePaths?.includes(path) ?? false),
    }),
    Path.layer,
  ).pipe(
    Layer.provideMerge(
      Layer.unwrap(
        Effect.serviceOption(SqlClient.SqlClient).pipe(
          Effect.map(
            Option.match({
              onNone: () => SqlitePersistence.layerMemory,
              onSome: (sql) => Layer.succeed(SqlClient.SqlClient, sql),
            }),
          ),
        ),
      ),
    ),
  );

  return {
    activation,
    settings,
    snapshotReads,
    commands,
    branchCalls,
    summaryCalls,
    invalidatedCwds,
    closedIdle,
    scriptRuns,
    publishEvent: (event: OrchestrationV2DomainEvent) => PubSub.publish(domainEvents, event),
    updateSettings,
    publishMerge: PubSub.publish(mergedPullRequests, {
      projectId: PROJECT_ID,
      repository: "owner/repository",
      number: 42,
      mergedAt: NOW,
    }),
    layer: Layer.effect(
      ThreadSettlementService.ThreadSettlementServiceV2,
      ThreadSettlementService.make,
    ).pipe(Layer.provideMerge(layerDependencies)),
  };
});

const startHarness = Effect.fn("startThreadSettlementHarness")(function* (
  reactor: ThreadSettlementService.ThreadSettlementServiceV2["Service"],
  activation: Deferred.Deferred<void>,
  snapshotReads: Queue.Queue<number>,
) {
  yield* reactor.start();
  yield* Deferred.succeed(activation, undefined);
  yield* Queue.take(snapshotReads);
  yield* reactor.drain;
});

const projectionStoreSql = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const appThread = (
  id: string,
  settledOverride: OrchestrationV2AppThread["settledOverride"],
  worktreePath: string | null = null,
): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: PROJECT_ID,
    title: id,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride,
    settledAt: settledOverride === "settled" ? DateTime.makeUnsafe(NOW) : null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

const settledEvent = (thread: OrchestrationV2AppThread): OrchestrationV2DomainEvent => ({
  type: "thread.settled",
  id: EventId.make(`event:settled:${thread.id}`),
  threadId: thread.id,
  occurredAt: DateTime.makeUnsafe(NOW),
  payload: thread,
});

const makeRun = (
  parent: OrchestrationV2AppThread,
  threadId: ThreadId,
  status: "running" | "completed",
): OrchestrationV2Run => ({
  id: RunId.make(`run:${threadId}`),
  threadId,
  ordinal: 1,
  providerInstanceId: parent.providerInstanceId,
  modelSelection: parent.modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${threadId}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(NOW),
  startedAt: DateTime.makeUnsafe(NOW),
  completedAt: status === "completed" ? DateTime.makeUnsafe(NOW) : null,
  checkpointId: null,
  contextHandoffId: null,
});

describe("ThreadSettlementServiceV2 worker", () => {
  it.effect("keeps open PR branches and active terminals while settling eligible threads", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const earlier = "2026-08-19T00:00:00.000Z";
      const openPr = makeThread("idle-open", {
        branch: "open",
        latestUserMessageAt: DateTime.makeUnsafe(earlier),
      });
      const reused = makeThread("idle-reused", { branch: "reused" });
      const mergedLink = makeThread("merged-link", {
        pullRequests: [persistedLink("merged", DateTime.makeUnsafe(NOW))],
      });
      const reusedOwner = makeThread("archived-reused-owner", {
        branch: "reused",
        archivedAt: DateTime.makeUnsafe("2026-07-02T00:00:00.000Z"),
        pullRequests: [persistedLink("merged", DateTime.makeUnsafe("2026-06-20T00:00:00.000Z"))],
      });
      const activeTerminal = makeThread("active-terminal");
      const noPr = makeThread("idle-none", { branch: "none" });
      const merged = makeThread("idle-merged", { branch: "merged" });
      const failed = makeThread("idle-failed", { branch: "failed" });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([
          openPr,
          reused,
          mergedLink,
          reusedOwner,
          activeTerminal,
          noPr,
          merged,
          failed,
        ]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: 3,
          sidebarAutoSettleKeepPullRequests: true,
        },
        hasActiveSubprocess: ({ threadId }) => Effect.succeed(threadId === activeTerminal.id),
        branchPullRequest: ({ branch, cwd }, options) =>
          branch === "open"
            ? Effect.succeed(makeBranchPullRequest("open"))
            : branch === "reused"
              ? Effect.succeed(
                  options?.freshGitState === true
                    ? { ...makeBranchPullRequest("open"), number: 43 }
                    : { ...makeBranchPullRequest("merged"), mergedAt: "2026-07-01T00:00:00.000Z" },
                )
              : branch === "merged"
                ? Effect.succeed({ ...makeBranchPullRequest("merged"), mergedAt: earlier })
                : branch === "failed"
                  ? Effect.fail(
                      new GitManagerError({
                        operation: "branchPullRequest",
                        cwd,
                        detail: "failed",
                      }),
                    )
                  : Effect.succeed(null),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
        ).toEqual([failed.id, merged.id, mergedLink.id, noPr.id].toSorted());
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("settles only the project opted in while environment settlement is disabled", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const thread = makeThread("project-opt-in", {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-08-25T00:00:00.000Z"),
      });
      const other = makeThread("environment-off", { projectId: ProjectId.make("other-project") });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([thread, other]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
          projectSettingsOverrides: { [PROJECT_ID]: { sidebarAutoSettleAfterDays: 2 } },
        },
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        expect((yield* Ref.get(fixture.commands)).map((command) => command.threadId)).toEqual([
          thread.id,
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "drains idle subagents of settled or pinned parents and retries busy children without PR lookups",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const parent = appThread("subagent-parent", "settled");
        const pinnedParent = {
          ...appThread("pinned-parent", null),
          pinnedAt: DateTime.makeUnsafe(NOW),
        };
        const child = (
          id: string,
          owner = parent,
          overrides: Partial<OrchestrationV2AppThread> = {},
        ) => ({
          ...appThread(id, null),
          branch: "feature",
          lineage: {
            rootThreadId: owner.id,
            parentThreadId: owner.id,
            relationshipToParent: "subagent" as const,
          },
          ...overrides,
        });
        const empty = child("empty");
        const recent = child("recent");
        const busy = child("busy");
        const finishedUnderPinned = child("finished-under-pinned", pinnedParent);
        const marker = appThread("marker", "settled");
        for (const thread of [
          parent,
          pinnedParent,
          empty,
          recent,
          busy,
          finishedUnderPinned,
          marker,
          child("pinned", parent, { pinnedAt: DateTime.makeUnsafe(NOW) }),
          child("opted-out", parent, { autoSettleDisabledAt: DateTime.makeUnsafe(NOW) }),
        ]) {
          yield* store.apply({
            type: "thread.created",
            id: EventId.make(`created:${thread.id}`),
            threadId: thread.id,
            occurredAt: thread.createdAt,
            payload: thread,
          });
        }
        for (const payload of [
          makeRun(parent, recent.id, "completed"),
          makeRun(parent, busy.id, "running"),
          makeRun(pinnedParent, finishedUnderPinned.id, "completed"),
        ]) {
          yield* store.apply({
            type: "run.created",
            id: EventId.make(`created:${payload.id}`),
            threadId: payload.threadId,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload,
          });
        }
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([]),
          projections: store,
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
          onDispatch: (command) =>
            store.getThread(command.threadId).pipe(
              Effect.flatMap((thread) =>
                store.apply(
                  settledEvent({
                    ...thread,
                    settledOverride: "settled",
                    settledAt: DateTime.makeUnsafe(NOW),
                  }),
                ),
              ),
              Effect.orDie,
            ),
        });
        yield* Effect.gen(function* () {
          const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(service, fixture.activation, fixture.snapshotReads);
          expect(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
          ).toEqual([empty.id, finishedUnderPinned.id, recent.id].toSorted());

          const finished: OrchestrationV2DomainEvent = {
            type: "run.updated",
            id: EventId.make("busy:completed"),
            threadId: busy.id,
            occurredAt: DateTime.makeUnsafe(NOW),
            payload: makeRun(parent, busy.id, "completed"),
          };
          yield* store.apply(finished);
          yield* fixture.publishEvent(finished);
          yield* fixture.publishEvent(settledEvent(marker));
          expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
          yield* service.drain;
          expect(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
          ).toEqual([busy.id, empty.id, finishedUnderPinned.id, recent.id].toSorted());
          expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
          expect(yield* Ref.get(fixture.summaryCalls)).toEqual([]);
        }).pipe(Effect.provide(fixture.layer));
      }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect("manual parent settlement drains hidden children with automatic settlement off", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const parent = appThread("manual-parent", null);
      const child = {
        ...appThread("manual-child", null),
        branch: "feature",
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
        },
      };
      const marker = appThread("marker", "settled");
      for (const thread of [parent, child, marker]) {
        yield* store.apply({
          type: "thread.created",
          id: EventId.make(`created:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload: thread,
        });
      }
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        projections: store,
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: 2 },
        onDispatch: (command) =>
          store.getThread(command.threadId).pipe(
            Effect.flatMap((thread) =>
              store.apply(
                settledEvent({
                  ...thread,
                  settledOverride: "settled",
                  settledAt: DateTime.makeUnsafe(NOW),
                }),
              ),
            ),
            Effect.orDie,
          ),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* Ref.set(fixture.settings, {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleAfterDays: null,
          sidebarAutoSettleOnMerge: false,
        });
        const event = settledEvent({
          ...parent,
          settledOverride: "settled",
          settledAt: DateTime.makeUnsafe(NOW),
        });
        yield* store.apply(event);
        yield* fixture.publishEvent(event);
        yield* fixture.publishEvent(settledEvent(marker));
        expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: parent.id });
        expect(yield* Queue.take(fixture.closedIdle)).toEqual({ threadId: marker.id });
        yield* service.drain;
        expect(yield* Ref.get(fixture.commands)).toEqual([
          expect.objectContaining({ type: "thread.auto-settle", threadId: child.id }),
        ]);
        expect(yield* Ref.get(fixture.branchCalls)).toEqual([]);
      }).pipe(Effect.provide(fixture.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );

  it.effect(
    "settles linked and branch threads immediately on merge without waiting for sweeps",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const state = yield* Ref.make<"open" | "merged">("open");
        const periodicLookupStarted = yield* Deferred.make<void>();
        const releasePeriodicLookup = yield* Deferred.make<void>();
        const mergedSettled = yield* Deferred.make<void>();
        let periodicLookups = 0;
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot([
            makeThread("merged-in-app", {
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
              linkedPullRequest: {
                projectId: PROJECT_ID,
                repository: "Owner/Repository",
                number: 42,
                url: "https://example.test/owner/repository/pull/42",
              },
            }),
            makeThread("branch-thread", {
              branch: "saved-feature",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
            makeThread("slow-periodic-lookup", {
              branch: "another-feature",
              latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
            }),
          ]),
          branchPullRequest: ({ branch }) =>
            branch === "another-feature"
              ? ++periodicLookups === 1
                ? Effect.succeed(makeBranchPullRequest("open"))
                : Deferred.succeed(periodicLookupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releasePeriodicLookup)),
                    Effect.as(makeBranchPullRequest("open")),
                  )
              : Ref.get(state).pipe(Effect.map(makeBranchPullRequest)),
          onDispatch: () => Deferred.succeed(mergedSettled, undefined).pipe(Effect.asVoid),
        });

        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          yield* fixture.updateSettings({ sidebarAutoSettleAfterDays: 4 });
          yield* Deferred.await(periodicLookupStarted);

          yield* Ref.set(state, "merged");
          yield* fixture.publishMerge;
          yield* Deferred.await(mergedSettled);
          yield* Deferred.succeed(releasePeriodicLookup, undefined);
          yield* reactor.drain;

          assert.sameMembers(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
            [ThreadId.make("merged-in-app"), ThreadId.make("branch-thread")],
          );
          assert.include(yield* Ref.get(fixture.invalidatedCwds), "/workspace/project");
        }).pipe(Effect.provide(fixture.layer));
      }),
  );

  it.effect("polls quiet open branch PRs every 5 minutes and wakes idle branches on work end", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const old = makeThread("old-branch", {
        branch: "old-feature",
        latestUserMessageAt: DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS),
      });
      const openPr = makeThread("active-branch", {
        branch: "feature",
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        branchPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 42,
          url: "https://example.test/owner/repository/pull/42",
        },
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([openPr, old]),
        pullRequestSummary: (input) =>
          Effect.succeed(
            makePullRequestSummary({
              ...input,
              state: "open",
              updatedAt: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(NOW) - 2 * DAY_MS)),
            }),
          ),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);

        for (let minute = 0; minute < 4; minute++) {
          yield* TestClock.adjust("1 minute");
          yield* Queue.take(fixture.snapshotReads);
          yield* reactor.drain;
        }
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 1);
        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 1);

        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.summaryCalls)).length, 2);

        yield* fixture.publishEvent({
          type: "run.background-work-cancelled",
          id: EventId.make("event:old-branch:run-ended"),
          threadId: old.id,
          occurredAt: DateTime.makeUnsafe(NOW),
          payload: { runId: RunId.make("run:old-branch"), restartCancelledBackgroundWork: [] },
        });
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;
        assert.strictEqual((yield* Ref.get(fixture.branchCalls)).length, 2);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a remembered merged branch PR settles only after fresh git state agrees", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const freshState = yield* Ref.make<"open" | "merged">("open");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([makeThread("merged-branch", { branch: "merged-feature" })]),
        settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
        branchPullRequest: (_input, lookupOptions) =>
          readsFreshGitState(lookupOptions)
            ? Ref.get(freshState).pipe(Effect.map(makeBranchPullRequest))
            : Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        assert.deepStrictEqual(yield* Ref.get(fixture.commands), []);

        yield* Ref.set(freshState, "merged");
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        assert.deepStrictEqual(
          (yield* Ref.get(fixture.commands)).map((command) => command.threadId),
          [ThreadId.make("merged-branch")],
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("a merge does not settle unrelated links or local siblings on the same branch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const baseLink = persistedLink("merged", DateTime.makeUnsafe("2026-08-20T00:00:00.000Z"));
      const mergedLink = { ...baseLink, snapshot: { ...baseLink.snapshot!, mergedAt: NOW } };
      const prRef = {
        projectId: PROJECT_ID,
        repository: "owner/repository",
        number: 42,
        url: "https://example.test/owner/repository/pull/42",
      };
      const owner = makeThread("pr-owner", { branch: "feature", pullRequests: [mergedLink] });
      const legacyOwner = makeThread("legacy-owner", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        linkedPullRequest: prRef,
      });
      const sibling = makeThread("local-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
      });
      const cachedSibling = makeThread("cached-sibling", {
        branch: "feature",
        createdAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        branchPullRequest: prRef,
      });
      const unrelated = makeThread("unrelated-linked", {
        latestUserMessageAt: DateTime.makeUnsafe("2026-08-27T00:00:00.000Z"),
        linkedPullRequest: {
          projectId: PROJECT_ID,
          repository: "owner/repository",
          number: 99,
          url: "https://example.test/owner/repository/pull/99",
        },
      });
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([owner, legacyOwner, sibling, cachedSibling, unrelated]),
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sidebarAutoSettleOnMerge: true,
          sidebarAutoSettleAfterDays: null,
        },
        branchPullRequest: () => Effect.succeed(makeBranchPullRequest("merged")),
      });

      yield* Effect.gen(function* () {
        const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishMerge;
        yield* Queue.take(fixture.snapshotReads);
        yield* reactor.drain;

        expect(
          [
            ...new Set((yield* Ref.get(fixture.commands)).map((command) => command.threadId)),
          ].toSorted(),
        ).toEqual([legacyOwner.id, owner.id].toSorted());
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect(
    "keeps a thread whose reused branch has a new open PR in its project's repository",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const identity = (owner: string) => ({
          canonicalKey: `example.test/${owner}/repository`,
          locator: {
            source: "git-remote" as const,
            remoteName: "origin",
            remoteUrl: `https://example.test/${owner}/repository.git`,
          },
          provider: SourceControlProviderKind.make("github"),
          owner,
          name: "repository",
        });
        const project = (id: ProjectId, workspaceRoot: string): OrchestrationProjectShell => ({
          ...makeProject(id, workspaceRoot),
          repositoryIdentity: null,
        });
        const sameProject = project(PROJECT_ID, "/workspace/same");
        const otherProject = project(ProjectId.make("other-project"), "/workspace/other");
        const unknownProject = project(ProjectId.make("unknown-project"), "/workspace/unknown");
        const reused = (id: string, projectId: ProjectId, repository: string) =>
          makeThread(id, {
            projectId,
            branch: "feature",
            branchPullRequest: {
              projectId,
              repository,
              number: 41,
              url: `https://example.test/${repository}/pull/41`,
            },
          });
        const sameThread = reused("reused-same-repo", sameProject.id, "owner/repository");
        const otherThread = reused("reused-other-repo", otherProject.id, "other/repository");
        const unknownThread = reused(
          "reused-unknown-repo",
          unknownProject.id,
          "unknown/repository",
        );
        const fixture = yield* makeHarness({
          snapshot: makeSnapshot(
            [sameThread, otherThread, unknownThread],
            [sameProject, otherProject, unknownProject],
          ),
          settings: { ...DEFAULT_SERVER_SETTINGS, sidebarAutoSettleAfterDays: null },
          pullRequestSummary: (input) =>
            Effect.succeed({
              ...makePullRequestSummary({ ...input, state: "merged" }),
              mergedAt: NOW,
            }),
          branchPullRequest: () => Effect.succeed(makeBranchPullRequest("open")),
          resolveRepositoryIdentity: (cwd, options) => {
            if (options?.refresh !== true) {
              return Effect.succeed(cwd === sameProject.workspaceRoot ? identity("other") : null);
            }
            if (cwd === sameProject.workspaceRoot) return Effect.succeed(identity("owner"));
            if (cwd === otherProject.workspaceRoot) return Effect.succeed(identity("other"));
            return Effect.succeed(null);
          },
        });
        yield* Effect.gen(function* () {
          const reactor = yield* ThreadSettlementService.ThreadSettlementServiceV2;
          yield* startHarness(reactor, fixture.activation, fixture.snapshotReads);
          expect(
            (yield* Ref.get(fixture.commands)).map((command) => command.threadId).toSorted(),
          ).toEqual([otherThread.id]);
        }).pipe(Effect.provide(fixture.layer));
      }),
  );
});

describe("ThreadSettlementServiceV2 terminals", () => {
  it.effect("skips settlement actions for a thread re-engaged before the event ran", () =>
    Effect.gen(function* () {
      const settled = appThread("stale-thread", "settled", "/worktrees/stale");
      const marker = appThread("marker-thread", "settled", "/worktrees/marker");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [{ ...settled, settledOverride: "active" }, marker],
        existingWorktreePaths: ["/worktrees/stale", "/worktrees/marker"],
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        yield* fixture.publishEvent(settledEvent(settled));
        yield* fixture.publishEvent(settledEvent(marker));
        assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: marker.id });
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, marker.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs settle scripts only in a thread's own existing worktree", () =>
    Effect.gen(function* () {
      const parent = appThread("subagent-parent", "settled", "/worktrees/parent");
      const subagent = (id: string, worktreePath: string) => ({
        ...appThread(id, "settled", worktreePath),
        lineage: {
          parentThreadId: parent.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: parent.id,
        },
      });
      const shared = appThread("shared-checkout", "settled");
      const missing = appThread("removed-worktree", "settled", "/worktrees/removed");
      const childInParent = subagent("subagent-shared", "/worktrees/parent");
      const childOwn = subagent("subagent-own", "/worktrees/own");
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [parent, shared, missing, childInParent, childOwn],
        existingWorktreePaths: ["/worktrees/parent", "/worktrees/own"],
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        for (const thread of [shared, missing, childInParent, childOwn]) {
          yield* fixture.publishEvent(settledEvent(thread));
        }
        for (const thread of [shared, missing, childInParent, childOwn]) {
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: thread.id });
        }
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, childOwn.id);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("serializes settle scripts and releases timed-out or failed-to-start slots", () =>
    Effect.gen(function* () {
      const first = appThread("first-thread", "settled", "/worktrees/first");
      const failing = appThread("failing-start-thread", "settled", "/worktrees/failing");
      const second = appThread("second-thread", "settled", "/worktrees/second");
      const marker = appThread("marker-thread", "settled");
      const firstFinished = yield* Deferred.make<void>();
      const fixture = yield* makeHarness({
        snapshot: makeSnapshot([]),
        currentThreads: [first, failing, second, marker],
        existingWorktreePaths: ["/worktrees/first", "/worktrees/failing", "/worktrees/second"],
        onScriptRun: (input) =>
          input.threadId === failing.id
            ? Effect.die(new Error("unsupported shell"))
            : Effect.succeed({
                status: "started",
                scriptId: "clean",
                scriptName: "Clean",
                scriptCommand: "clean",
                terminalId: `settle-${input.threadId}`,
                cwd: input.worktreePath,
                async: true,
                completion: (input.threadId === first.id
                  ? Deferred.await(firstFinished)
                  : Effect.void
                ).pipe(Effect.as({ exitCode: 0, durationMs: 0 })),
              } as const),
      });
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        const pending = yield* PendingSettleScripts.PendingSettleScripts;
        yield* startHarness(service, fixture.activation, fixture.snapshotReads);
        for (const thread of [first, failing, second, marker]) {
          yield* fixture.publishEvent(settledEvent(thread));
        }
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, first.id);
        for (const thread of [first, failing, second, marker]) {
          assert.deepStrictEqual(yield* Queue.take(fixture.closedIdle), { threadId: thread.id });
        }
        yield* TestClock.adjust("4 minutes");
        assert.strictEqual(yield* Queue.size(fixture.scriptRuns), 0);
        assert.isTrue(pending.has(failing.id));

        yield* TestClock.adjust("2 minutes");
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, failing.id);
        assert.strictEqual((yield* Queue.take(fixture.scriptRuns)).threadId, second.id);
        assert.isFalse(pending.has(failing.id));
        yield* Deferred.succeed(firstFinished, undefined);
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

  it.effect("runs a queued teardown after the server restarts", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const first = appThread("first-teardown", "settled", "/worktrees/first");
      const second = appThread("second-teardown", "settled", "/worktrees/second");
      const marker = appThread("settlement-marker", "settled");
      const imported = appThread("imported-session", "settled", "/worktrees/imported");
      for (const thread of [first, second, marker, imported]) {
        yield* projections.apply({
          type: "thread.created",
          id: EventId.make(`create:${thread.id}`),
          threadId: thread.id,
          occurredAt: thread.createdAt,
          payload:
            thread === imported ? thread : { ...thread, settledOverride: null, settledAt: null },
        });
      }
      const finishFirst = yield* Deferred.make<void>();
      const resourceRunning = yield* Ref.make(true);
      const options = {
        snapshot: makeSnapshot(
          [],
          [
            {
              ...makeProject(),
              scripts: [
                {
                  id: "teardown",
                  name: "Teardown",
                  command: "node teardown.cjs",
                  icon: "configure",
                  runOnWorktreeCreate: false,
                  runOnSettle: true,
                },
              ],
            },
          ],
        ),
        existingWorktreePaths: ["/worktrees/first", "/worktrees/second", "/worktrees/imported"],
        projections,
        onScriptRun: (input) =>
          Effect.succeed({
            status: "started",
            scriptId: "teardown",
            scriptName: "Teardown",
            scriptCommand: "node teardown.cjs",
            terminalId: `teardown:${input.threadId}`,
            cwd: input.worktreePath,
            async: true,
            completion: (input.threadId === first.id
              ? Deferred.await(finishFirst)
              : Ref.set(resourceRunning, false)
            ).pipe(Effect.as({ exitCode: 0, durationMs: 0 })),
          }),
      } satisfies HarnessOptions;

      const beforeRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, beforeRestart.activation, beforeRestart.snapshotReads);
        for (const thread of [first, second, marker]) {
          const event = settledEvent(thread);
          yield* projections.apply(event);
          yield* beforeRestart.publishEvent(event);
        }
        for (const thread of [first, second, marker]) {
          assert.equal((yield* Queue.take(beforeRestart.closedIdle)).threadId, thread.id);
        }
        assert.equal((yield* Queue.take(beforeRestart.scriptRuns)).threadId, first.id);
        assert.isTrue((yield* PendingSettleScripts.PendingSettleScripts).has(second.id));
      }).pipe(Effect.provide(beforeRestart.layer), Effect.scoped);
      yield* Deferred.succeed(finishFirst, undefined);

      const afterRestart = yield* makeHarness(options);
      yield* Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* startHarness(service, afterRestart.activation, afterRestart.snapshotReads);
        yield* TestClock.adjust("0 seconds");
        assert.equal((yield* projections.getThread(second.id)).settledOverride, "settled");
        assert.isFalse(yield* Ref.get(resourceRunning));
        assert.deepEqual(
          (yield* Queue.takeAll(afterRestart.scriptRuns)).map((run) => run.threadId),
          [second.id],
        );
      }).pipe(Effect.provide(afterRestart.layer));
    }).pipe(Effect.provide(projectionStoreSql)),
  );
});
