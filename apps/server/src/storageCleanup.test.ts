import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointScopeId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type StorageCleanupSettings,
  type TerminalSummary,
  type WorktreeKeepWhen,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import type * as Digest from "effect/crypto/Digest";
import * as Base64Url from "effect/encoding/Base64Url";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as ServerConfig from "./config.ts";
import * as GitManager from "./git/GitManager.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { CodexProviderCapabilitiesV2 } from "./orchestration-v2/Adapters/CodexAdapterV2.ts";
import { checkpointRefForScopeOrdinal } from "./orchestration-v2/CheckpointService.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PendingSettleScripts from "./orchestration-v2/PendingSettleScripts.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "./orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as Sqlite from "./persistence/Sqlite.ts";
import { ServerActivation } from "./serverActivation.ts";
import * as Settings from "./serverSettings.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import { storageCleanupPullRequestMerged, storageCleanupThreadIdle } from "./storageCleanup.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as CheckpointCaptureIndex from "./vcs/checkpointCaptureIndex.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import { approveLayoutCommands, layerTaskFoldersWithGit } from "./workspace/TaskFolders.testkit.ts";
import { withWorkspaceLease } from "./workspace/workspaceLease.ts";

const NOW_MS = Date.parse("2026-06-10T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1_000;
const at = (offsetMs: number): DateTime.Utc => DateTime.makeUnsafe(NOW_MS + offsetMs);
let nextFixtureId = 0;

const shell = (
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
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

const cleanupTestLayer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "storage-cleanup-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const runCleanupTest = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | FileSystem.FileSystem
    | Digest.Digest
    | ServerConfig.ServerConfig
    | GitVcsDriver.GitVcsDriver
    | Path.Path
    | Scope.Scope
  >,
) => effect.pipe(Effect.provide(cleanupTestLayer));
const allocatedBytes = (fs: FileSystem.FileSystem, file: string) =>
  fs.stat(file).pipe(
    Effect.map((s) =>
      Option.getOrElse(
        Option.map(s.blocks, (b) => Number(b) * 512),
        () => Number(s.size),
      ),
    ),
  );
const legacyCheckpointRef = (threadId: string, turn: number) =>
  `refs/che/checkpoints/${Base64Url.encode(threadId)}/turn/${turn}`;

type CleanupGitCommand = (
  cwd: string,
  args: string[],
) => ReturnType<GitVcsDriver.GitVcsDriver["Service"]["execute"]>;

const initTrackedRepo = (
  fs: FileSystem.FileSystem,
  command: CleanupGitCommand,
  dir: string,
  contents = "original\n",
) =>
  Effect.gen(function* () {
    yield* fs.makeDirectory(dir, { recursive: true });
    yield* command(dir, ["init", "-b", "main"]);
    yield* command(dir, ["config", "user.email", "cleanup@example.test"]);
    yield* command(dir, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(`${dir}/tracked.txt`, contents);
    yield* command(dir, ["add", "."]);
    yield* command(dir, ["commit", "-m", "initial"]);
  });

const mergeTaskBranch = (
  fs: FileSystem.FileSystem,
  command: CleanupGitCommand,
  repo: string,
  checkout: string,
  setBranchPullRequests: (prs: Record<string, GitManager.GitBranchPullRequest>) => void,
  commitArgs: ReadonlyArray<string> = ["-am", "ship"],
) =>
  Effect.gen(function* () {
    yield* fs.writeFileString(`${checkout}/tracked.txt`, "shipped\n");
    yield* command(checkout, ["commit", ...commitArgs]);
    yield* command(checkout, ["push", "origin", "task"]);
    yield* command(repo, ["merge", "--no-ff", "-m", "merge PR", "task"]);
    yield* command(repo, ["push", "origin", "main"]);
    setBranchPullRequests({
      task: {
        number: 7,
        title: "Task",
        url: "https://github.com/example/repo/pull/7",
        baseRef: "main",
        headRef: "task",
        headSha: (yield* command(repo, ["rev-parse", "task"])).stdout.trim(),
        state: "merged",
        repositoryKey: null,
        updatedAt: "2026-06-08T12:00:00.000Z",
      } as GitManager.GitBranchPullRequest,
    });
  });

const cleanupFixture = (
  storageCleanup: StorageCleanupSettings = {
    ...DEFAULT_SERVER_SETTINGS.storageCleanup,
    worktreeAfterDays: 8,
    worktreeOnDelete: true,
  },
  sqlOverride?: SqlClient.SqlClient,
  startupSweepDelay: Duration.Duration = Duration.zero,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const repo = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-repo-" }));
    const command = (cwd: string, args: string[]) =>
      git.execute({ operation: "cleanup-test", cwd, args });
    yield* command(repo, ["init", "-b", "main"]);
    yield* command(repo, ["config", "user.email", "cleanup@example.test"]);
    yield* command(repo, ["config", "user.name", "Cleanup test"]);
    yield* fs.writeFileString(`${repo}/tracked.txt`, "original\n");
    yield* fs.writeFileString(`${repo}/.gitignore`, ".env\ndist/\nnode_modules/\n");
    yield* command(repo, ["add", "."]);
    yield* command(repo, ["commit", "-m", "initial"]);
    yield* fs.makeDirectory(config.worktreesDir, { recursive: true });
    const worktree = (yield* Path.Path).join(config.worktreesDir, `feature-${++nextFixtureId}`);
    yield* command(repo, ["worktree", "add", "-b", "feature", worktree]);

    let settings: import("@cheche/contracts").ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      storageCleanup,
    };
    let threads = [shell({ branch: "feature", worktreePath: worktree })];
    let deletedThreads: OrchestrationV2ThreadShell[] = [];
    let storedWorktreePaths: string[] = [worktree];
    let projectRoots = [repo];
    let editBeforeRemoval: "before" | "after" | null = null;
    let pendingSettleThreadIds: ReadonlyArray<string> = [];
    let openSessionCwd: string | null = null;
    let sessionLive = true;
    let scheduledThreadIds: string[] = [];
    let branchPullRequests: Record<string, GitManager.GitBranchPullRequest> = {};
    let statusCommands = 0;
    let gitInspections = 0;
    let snapshotReads = 0;
    const gitExecutions: Array<{ readonly operation: string; readonly background: boolean }> = [];
    let terminals: TerminalSummary[] = [];
    let taskFolders: Pick<TaskFolders.TaskFolders["Service"], "find" | "remove"> = {
      find: () => Effect.succeed(null),
      remove: () => Effect.succeed({ removed: [], kept: [] }),
    };
    let events: Stream.Stream<OrchestrationV2DomainEvent> = Stream.empty;
    const activated = yield* Deferred.make<void>();
    const context = yield* Layer.build(StorageCleanup.layer).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(GitVcsDriver.GitVcsDriver, {
            ...git,
            execute: (input) =>
              Effect.gen(function* () {
                gitInspections++;
                gitExecutions.push({
                  operation: input.operation,
                  background: yield* GitVcsDriver.BackgroundGitWork,
                });
                if (input.args[0] === "status") statusCommands++;
                if (editBeforeRemoval && input.args.includes("--porcelain")) {
                  const timing = editBeforeRemoval;
                  editBeforeRemoval = null;
                  const edit = fs
                    .writeFileString(`${worktree}/tracked.txt`, "late edit\n")
                    .pipe(Effect.orDie);
                  if (timing === "before") yield* edit;
                  const result = yield* git.execute(input);
                  if (timing === "after") yield* edit;
                  return result;
                }
                return yield* git.execute(input);
              }),
          }),
          Layer.succeed(Settings.ServerSettingsService, {
            getSettings: Effect.sync(() => settings),
            subscribeChanges: Effect.succeed(Stream.empty),
          } as unknown as Settings.ServerSettingsService["Service"]),
          Layer.succeed(ProjectStore.ProjectStoreV2, {
            list: () => Effect.sync(() => projectRoots.map((workspaceRoot) => ({ workspaceRoot }))),
            listShells: () =>
              Effect.sync(() =>
                projectRoots.map((workspaceRoot, i) => ({
                  id: ProjectId.make(`project-${i + 1}`),
                  workspaceRoot,
                })),
              ),
          } as unknown as ProjectStore.ProjectStoreV2["Service"]),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getShellSnapshot: (input?: { location?: string }) =>
              Effect.sync(() => {
                snapshotReads++;
                const visible = threads.filter((t) => t.deletedAt === null);
                return {
                  threads:
                    input?.location === "archive"
                      ? []
                      : visible.filter((t) => t.archivedAt === null),
                  archivedThreads:
                    input?.location === "active"
                      ? []
                      : visible.filter((t) => t.archivedAt !== null),
                };
              }),
            getThreadWorktreePaths: (input?: { includeArchived?: boolean }) =>
              Effect.sync(() =>
                threads.flatMap((t) =>
                  t.deletedAt === null &&
                  (input?.includeArchived === true || t.archivedAt === null) &&
                  t.worktreePath !== null
                    ? [{ threadId: t.id, worktreePath: t.worktreePath }]
                    : [],
                ),
              ),
            getThreadShell: (threadId: ThreadId) =>
              Effect.sync(() => threads.find((t) => t.id === threadId) ?? null),
          } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
          Layer.succeed(ThreadManagement.ThreadManagementService, {
            getShellSnapshot: (input?: { threadIds?: ReadonlyArray<ThreadId> }) =>
              Effect.sync(() => ({
                threads: threads.filter((t) => input?.threadIds?.includes(t.id) ?? true),
                archivedThreads: [],
              })),
            dispatch: (cmd: OrchestrationV2ServerCommand) =>
              Effect.sync(() => {
                if (cmd.type === "thread.metadata.update" && cmd.branch != null) {
                  threads = threads.map((t) =>
                    t.id === cmd.threadId && t.branch === cmd.expectedBranch
                      ? { ...t, branch: cmd.branch! }
                      : t,
                  );
                }
                return { sequence: 0, storedEvents: [] };
              }),
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          Layer.succeed(GitWorkflowService.GitWorkflowService, {
            currentBranch: (cwd: string) =>
              command(cwd, ["branch", "--show-current"]).pipe(
                Effect.map((r) => r.stdout.trim() || null),
              ),
          } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
          Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, {
            isLive: () => Effect.sync(() => sessionLive),
          } as unknown as ProviderSessionManager.ProviderSessionManagerV2["Service"]),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamDomainEvents: Stream.suspend(() => events),
          } as unknown as Orchestrator.OrchestratorV2["Service"]),
          Layer.succeed(
            SqlClient.SqlClient,
            sqlOverride ??
              (((strings: TemplateStringsArray) =>
                Effect.sync(() => {
                  const q = strings.join("");
                  return q.includes("retained_checkpoint_threads")
                    ? []
                    : openSessionCwd !== null && q.includes("projection_provider_sessions")
                      ? [
                          {
                            payload_json: JSON.stringify({
                              id: "session-1",
                              driver: "codex",
                              providerInstanceId: "codex",
                              status: "ready",
                              cwd: openSessionCwd,
                              model: null,
                              capabilities: CodexProviderCapabilitiesV2,
                              createdAt: "2026-06-01T12:00:00.000Z",
                              updatedAt: "2026-06-01T12:00:00.000Z",
                              lastError: null,
                            }),
                          },
                        ]
                      : q.includes("deleted_at IS NOT NULL")
                        ? deletedThreads.map((t) => ({
                            payload_json: JSON.stringify(t),
                            workspaceRoot: repo,
                          }))
                        : q.includes('AS "worktreePath"')
                          ? [
                              ...threads.flatMap((t) => t.worktreePath ?? []),
                              ...storedWorktreePaths,
                            ].map((worktreePath) => ({ worktreePath }))
                          : q.includes("scheduled_tasks")
                            ? scheduledThreadIds.map((threadId) => ({ threadId }))
                            : [];
                })) as unknown as SqlClient.SqlClient),
          ),
          Layer.succeed(GitManager.GitManager, {
            invalidateStatus: () => Effect.void,
            branchPullRequest: (i: { branch: string }) =>
              Effect.sync(() => branchPullRequests[i.branch] ?? null),
          } as unknown as GitManager.GitManager["Service"]),
          Layer.succeed(TerminalManager.TerminalManager, {
            listMetadata: Effect.sync(() => terminals),
          } as unknown as TerminalManager.TerminalManager["Service"]),
          Layer.succeed(PendingSettleScripts.PendingSettleScripts, {
            has: (id) => pendingSettleThreadIds.includes(id),
            track: () => (e) => e,
            unstarted: [],
            enqueue: () => Effect.void,
            settle: () => Effect.void,
          }),
          Layer.succeed(ServerActivation, Deferred.await(activated)),
          Layer.succeed(StorageCleanup.StartupSweepDelay, startupSweepDelay),
          Layer.succeed(TaskFolders.TaskFolders, {
            find: (t: string) => taskFolders.find(t),
            remove: (i: Parameters<TaskFolders.TaskFolders["Service"]["remove"]>[0]) =>
              taskFolders.remove(i),
          } as unknown as TaskFolders.TaskFolders["Service"]),
        ),
      ),
    );
    return {
      service: Context.get(context, StorageCleanup.StorageCleanup),
      repo,
      fs,
      worktree,
      config,
      command,
      setTaskFolders: (s: typeof taskFolders) => void (taskFolders = s),
      editBeforeRemoval: (t: "before" | "after") => void (editBeforeRemoval = t),
      setPendingSettleScripts: (ids: ReadonlyArray<string>) => void (pendingSettleThreadIds = ids),
      enableFiles: () =>
        void (settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            browserArtifactsAfterDays: 8,
            logsAfterDays: 8,
          },
        }),
      setSettings: (next: Partial<typeof settings>) => void (settings = { ...settings, ...next }),
      setPolicy: (worktreeKeepWhen: WorktreeKeepWhen) =>
        void (settings = {
          ...settings,
          storageCleanup: { ...settings.storageCleanup, worktreeKeepWhen },
        }),
      disable: () =>
        void (settings = {
          ...settings,
          storageCleanup: {
            ...settings.storageCleanup,
            worktreeAfterDays: null,
            worktreeOnDelete: false,
          },
        }),
      setThreads: (next: typeof threads) => void (threads = next),
      setBranchPullRequests: (next: typeof branchPullRequests) => void (branchPullRequests = next),
      threadBranches: () => threads.map((t) => t.branch),
      setScheduledThreadIds: (next: string[]) => void (scheduledThreadIds = next),
      setDeletedThreads: (next: OrchestrationV2ThreadShell[]) => void (deletedThreads = next),
      setStoredWorktreePaths: (paths: string[]) => void (storedWorktreePaths = paths),
      setProjectRoots: (roots: string[]) => void (projectRoots = roots),
      setSessionLive: (live: boolean) => void (sessionLive = live),
      setOpenSessionCwd: (cwd: string | null) => void (openSessionCwd = cwd),
      openTerminal: (paths: { cwd: string; worktreePath: string | null }) =>
        Effect.sync(() => {
          terminals = [
            {
              threadId: "thread-1",
              terminalId: "terminal-1",
              status: "running",
              pid: 1,
              exitCode: null,
              exitSignal: null,
              hasRunningSubprocess: false,
              label: "Terminal",
              updatedAt: "2026-06-10T12:00:00.000Z",
              ...paths,
            },
          ];
        }),
      gitInspections: () => gitInspections,
      gitExecutions: () => gitExecutions,
      statusCommands: () => statusCommands,
      snapshotReads: () => snapshotReads,
      activate: (domainEvents: Stream.Stream<OrchestrationV2DomainEvent>) => {
        events = domainEvents;
        return Deferred.succeed(activated, undefined);
      },
    };
  });

const pausedMeasurementFixture = (storageCleanup?: StorageCleanupSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const [measuring, resume] = yield* Effect.all([Deferred.make<void>(), Deferred.make<void>()]);
    let measuredPath: string | undefined;
    const fixture = yield* cleanupFixture(storageCleanup).pipe(
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (d, o) =>
          Effect.gen(function* () {
            if (d === measuredPath) {
              yield* Deferred.succeed(measuring, undefined);
              yield* Deferred.await(resume);
            }
            return yield* fs.readDirectory(d, o);
          }),
      }),
    );
    measuredPath = yield* fs.realPath(fixture.worktree);
    return { ...fixture, measuring, resume };
  });

const checkpointCleanupFixture = Effect.fn("test.checkpointCleanupFixture")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fixture = yield* cleanupFixture(DEFAULT_SERVER_SETTINGS.storageCleanup, sql);
  const { repo, worktree, command } = fixture;
  const timestamp = DateTime.formatIso(at(0));
  yield* sql`INSERT INTO projection_projects ${sql.insert({ project_id: "project-1", title: "Checkpoint cleanup", workspace_root: repo, scripts_json: "[]", created_at: timestamp, updated_at: timestamp, deleted_at: timestamp })}`;
  const addThread = Effect.fn("test.addCheckpointThread")(function* (
    id: string,
    opts: { deleted?: boolean; archived?: boolean; source?: string; legacyOnly?: boolean } = {},
  ) {
    const scopeId = CheckpointScopeId.make(`scope:${id}`);
    yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({
      thread_id: id,
      project_id: "project-1",
      title: id,
      default_provider: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: timestamp,
      updated_at: timestamp,
      archived_at: opts.archived ? timestamp : null,
      deleted_at: opts.deleted ? timestamp : null,
      payload_json: JSON.stringify({
        worktreePath: worktree,
        forkedFrom: opts.source ? { type: "run", threadId: opts.source } : null,
      }),
    })}`;
    if (!opts.legacyOnly) {
      yield* sql`INSERT INTO orchestration_v2_projection_checkpoint_scopes ${sql.insert({
        scope_id: scopeId,
        thread_id: id,
        node_id: `node:${id}`,
        kind: "root_run",
        ordinal_within_parent: 0,
        advances_app_run_count: 1,
        created_at: timestamp,
        payload_json: JSON.stringify({ cwd: worktree }),
      })}`;
    }
    const refs = opts.legacyOnly
      ? [legacyCheckpointRef(id, 0)]
      : [
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 0 }),
          yield* checkpointRefForScopeOrdinal({ scopeId, ordinalWithinScope: 1 }),
          legacyCheckpointRef(id, 0),
        ];
    for (const ref of refs) yield* command(repo, ["update-ref", ref, "HEAD"]);
    return refs;
  });
  const listRefs = () =>
    git
      .execute({
        operation: "cleanup-test.list-checkpoints",
        cwd: repo,
        args: ["for-each-ref", "--format=%(refname)", "refs/che/"],
        maxOutputBytes: 16 * 1024 * 1024,
      })
      .pipe(Effect.map(({ stdout }) => stdout.trim().split("\n").filter(Boolean).sort()));
  return { ...fixture, sql, addThread, listRefs };
});

const submoduleCleanupFixture = () =>
  Effect.gen(function* () {
    const fixture = yield* cleanupFixture();
    const { command, repo, worktree } = fixture;
    const submodule = `${worktree}/module`;
    const child = `${submodule}/child`;
    for (const [cwd, name] of [
      [worktree, "module"],
      [submodule, "child"],
    ] as const) {
      yield* command(cwd, ["-c", "protocol.file.allow=always", "submodule", "add", repo, name]);
      yield* command(`${cwd}/${name}`, ["config", "user.name", "Cleanup test"]);
      yield* command(`${cwd}/${name}`, ["config", "user.email", "cleanup@example.test"]);
    }
    const recordSubmodules = () =>
      Effect.gen(function* () {
        yield* command(submodule, ["commit", "-am", "record child"]);
        yield* command(submodule, ["push", "origin", "HEAD:submodule"]);
        yield* command(worktree, ["commit", "-am", "record module"]);
      });
    yield* recordSubmodules();
    return { ...fixture, submodule, child, recordSubmodules };
  });

const withTaskFolderRepo = (
  repo: string,
  fs: FileSystem.FileSystem,
  command: CleanupGitCommand,
  name: string,
  contents = "original\n",
) =>
  Effect.gen(function* () {
    const folder = `${repo}/dist/${name}`;
    yield* initTrackedRepo(fs, command, folder, contents);
    return { name, path: folder };
  });

const buildTaskFolders = (
  repo: string,
  trackedFolders: ReadonlyArray<{ name: string; path: string }>,
  approve = false,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      layerTaskFoldersWithGit({
        workspaceRoot: repo,
        trackedFolders: [...trackedFolders],
        thread: null,
      }).pipe(Layer.provide(NodeCrypto.layer)),
    );
    if (approve) yield* Effect.provideContext(approveLayoutCommands, context);
    const taskFolders = Context.get(context, TaskFolders.TaskFolders);
    const { taskFolder } = yield* taskFolders.create({
      plan: (yield* taskFolders.plan({ projectId: ProjectId.make("project-1") }))!,
      branch: "task",
      projectStart: { refName: "main", baseRefName: "main" },
      startFromOrigin: false,
      projectCommands: "permitted",
    });
    return { taskFolders, taskFolder };
  });

describe("V2 storage cleanup eligibility and PR matching", () => {
  const candidate = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
    shell({ branch: "feature", worktreePath: "/worktrees/feature", ...overrides });
  const HEAD_SHA = "a".repeat(40);
  const integrated = {
    branch: "feature",
    defaultBranch: "main",
    headSha: HEAD_SHA,
    integrated: true,
  };
  const squashed = { ...integrated, integrated: false };
  const pr = (
    overrides: Partial<NonNullable<Parameters<typeof storageCleanupPullRequestMerged>[0]>> = {},
  ) => ({
    state: "merged" as const,
    headRef: "feature",
    baseRef: "main",
    headSha: HEAD_SHA,
    ...overrides,
  });

  it("allows only idle worktrees and matches integrated or exact squash-merged PRs", () => {
    expect(storageCleanupThreadIdle(candidate(), NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(true);
    for (const blocked of [
      shell(),
      candidate({ status: "running" }),
      candidate({
        status: "completed",
        pendingBackgroundTasks: [{ taskId: "task-1", kind: "command" }],
      }),
      candidate({
        status: "completed",
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("req-1"),
          kind: "command",
          createdAt: at(0),
        },
      }),
      candidate({ activeRunId: RunId.make("run") }),
      candidate({ latestUserMessageAt: at(-1_000) }),
    ])
      expect(storageCleanupThreadIdle(blocked, NOW_MS, DEFAULT_SERVER_SETTINGS)).toBe(false);

    expect(storageCleanupPullRequestMerged(pr({ headSha: null }), integrated)).toBe(true);
    expect(storageCleanupPullRequestMerged(pr(), squashed)).toBe(true);
    for (const rejected of [
      null,
      pr({ state: "open" }),
      pr({ headSha: "c".repeat(40) }),
      pr({ baseRef: "release" }),
      pr({ headRef: "other" }),
    ]) {
      expect(
        storageCleanupPullRequestMerged(
          rejected,
          rejected?.state === "open" || !rejected ? integrated : squashed,
        ),
      ).toBe(false);
    }
  });

  it.each([
    { name: "snoozed until future reset", snooze: true, resetIn: DAY_MS, idle: false },
    { name: "auto-resuming past reset", autoResume: true, resetIn: -1_000, idle: false },
    { name: "recovery disabled", resetIn: DAY_MS, idle: true },
    {
      name: "settled with auto-resume",
      autoResume: true,
      settled: true,
      resetIn: -1_000,
      idle: true,
    },
    {
      name: "unarmed overdue reset",
      armed: false,
      autoResumeSetting: true,
      resetIn: -5 * DAY_MS,
      idle: true,
    },
  ])(
    "treats a usage-limited thread $name as idle: $idle",
    ({
      autoResume = false,
      snooze = false,
      armed = true,
      autoResumeSetting = false,
      settled,
      resetIn,
      idle,
    }) => {
      const runId = RunId.make("run-1");
      const resetAt = DateTime.formatIso(at(resetIn));
      expect(
        storageCleanupThreadIdle(
          candidate({
            status: "failed",
            latestRunId: runId,
            lastErrorClass: "usage_limit",
            usageLimitResetAt: resetAt,
            settledOverride: settled ? "settled" : null,
            limitRecovery: armed ? { runId, resetAt, autoResume, snooze } : null,
          }),
          NOW_MS,
          { autoResumeLimitedThreads: autoResumeSetting, snoozeLimitedThreads: true },
        ),
      ).toBe(idle);
    },
  );
});

describe("checkpoint ref cleanup", () => {
  it.live(
    "prunes deleted thread refs and capture indexes, keeps ancestry while descendant lives, and handles 33 scopes",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const { service, sql, repo, worktree, command, addThread, listRefs, gitExecutions } =
            yield* checkpointCleanupFixture();
          const deleted = yield* addThread("deleted", { deleted: true });
          yield* addThread("imported-deleted", { deleted: true, legacyOnly: true });
          const active = yield* addThread("active");
          const archived = yield* addThread("archived", { archived: true });
          const root = yield* addThread("root", { deleted: true });
          const mid = yield* addThread("intermediate", { deleted: true, source: "root" });
          const child = yield* addThread("child", { archived: true, source: "intermediate" });
          for (let i = 0; i < 33; i++) yield* addThread(`bulk-${i}`, { deleted: true });
          const unknown = legacyCheckpointRef("unknown-owner", 0);
          const fs = yield* FileSystem.FileSystem;
          const indexRoot = CheckpointCaptureIndex.storeRoot(yield* Path.Path, `${repo}/.git`);
          const indexOf = (ref: string) =>
            `${indexRoot}/${CheckpointCaptureIndex.scopeDirectoryPrefix(ref.slice(0, ref.lastIndexOf("/") + 1))}cwd`;
          for (const ref of [deleted.at(-1)!, active.at(-1)!])
            yield* fs.makeDirectory(indexOf(ref), { recursive: true });
          yield* command(repo, ["update-ref", unknown, "HEAD"]);
          yield* command(repo, ["pack-refs", "--all"]);
          yield* command(repo, ["worktree", "remove", worktree]);
          const checkpointOps = () =>
            gitExecutions().filter((e) => e.operation.toLowerCase().includes("checkpoint"));
          gitExecutions().length = 0;
          yield* service.runNow;
          // In-process `.git` resolution avoids rev-parse; checkpoint git work stays in the background lane.
          expect(checkpointOps().length).toBeGreaterThan(0);
          expect(checkpointOps().every((e) => e.background)).toBe(true);
          expect(
            checkpointOps().some((e) => e.operation === "StorageCleanup.checkpointRepository"),
          ).toBe(false);
          expect(yield* listRefs()).toEqual(
            [...active, ...archived, ...root, ...mid, ...child, unknown].toSorted(),
          );
          expect([
            yield* fs.exists(indexOf(deleted.at(-1)!)),
            yield* fs.exists(indexOf(active.at(-1)!)),
          ]).toEqual([false, true]);
          gitExecutions().length = 0;
          yield* service.runNow;
          expect(checkpointOps()).toEqual([]);
          yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = 'deleted' WHERE thread_id = 'child'`;
          yield* service.runNow;
          expect(yield* listRefs()).toEqual([...active, ...archived, unknown].toSorted());
        }).pipe(Effect.provide(Sqlite.layerMemory)),
      ),
  );
});

it.live.each(["repository", "bare"] as const)(
  "keeps a worktree holding an ignored nested %s",
  (kind) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, worktree, command, setPolicy } = yield* cleanupFixture();
        setPolicy("tracked-changes");
        const nested = `${worktree}/dist/nested`;
        yield* command(repo, [
          "clone",
          "--no-hardlinks",
          ...(kind === "bare" ? ["--bare"] : []),
          repo,
          nested,
        ]);
        yield* fs.writeFileString(`${nested}/uncommitted.txt`, "irreplaceable work\n");
        expect((yield* service.runNow).entries.find((e) => e.path === worktree)).toMatchObject({
          outcome: "kept",
          reason: "Contains a nested Git repository",
        });
        expect(yield* fs.readFileString(`${nested}/uncommitted.txt`)).toBe("irreplaceable work\n");
      }),
    ),
);

it.live(
  "removes clean task folders, protects uncommitted/locked/unpushed/gitlink ones, and runs teardown",
  () =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, repo, command, setTaskFolders, setThreads, setPolicy } =
          yield* cleanupFixture();
        const api = yield* withTaskFolderRepo(repo, fs, command, "api");
        const web = yield* withTaskFolderRepo(repo, fs, command, "web", "data\n".repeat(512));
        const { taskFolders, taskFolder } = yield* buildTaskFolders(repo, [api, web]);
        const root = taskFolder.root;
        const apiCheckout = (yield* Path.Path).join(root, "dist", "api");
        setTaskFolders(taskFolders);
        setThreads([
          shell({ branch: "task", worktreePath: root }),
          shell({
            id: ThreadId.make("recent"),
            branch: "task",
            worktreePath: apiCheckout,
            lineage: {
              rootThreadId: ThreadId.make("recent"),
              parentThreadId: null,
              relationshipToParent: null,
            },
            updatedAt: at(-DAY_MS),
          }),
        ]);
        expect((yield* service.runNow).entries.find((e) => e.path === root)).toMatchObject({
          outcome: "kept",
          reason: "Shared by 2 threads",
        });

        yield* fs.writeFileString(`${apiCheckout}/tracked.txt`, "uncommitted\n");
        setThreads([shell({ branch: "task", worktreePath: root })]);
        expect((yield* service.runNow).entries.find((e) => e.path === root)?.outcome).toBe("kept");
        expect(yield* fs.exists(`${root}/dist/web`)).toBe(false);
        yield* command(apiCheckout, ["checkout", "--", "tracked.txt"]);
        setPolicy("tracked-changes");
        yield* fs.writeFileString(`${apiCheckout}/notes.txt`, "untracked\n");
        yield* command(api.path, ["worktree", "lock", apiCheckout]);
        expect((yield* service.runNow).entries.find((e) => e.path === apiCheckout)?.outcome).toBe(
          "kept",
        );
        yield* command(api.path, ["worktree", "unlock", apiCheckout]);
        const adminDir = (yield* command(apiCheckout, [
          "rev-parse",
          "--absolute-git-dir",
        ])).stdout.trim();
        const stuck = `${adminDir}/scratch`;
        yield* fs.makeDirectory(stuck);
        yield* fs.writeFileString(`${stuck}/f`, "x\n");
        yield* fs.chmod(stuck, 0o555);
        yield* Effect.addFinalizer(() => fs.chmod(stuck, 0o755).pipe(Effect.ignore));
        expect((yield* service.runNow).entries.find((e) => e.path === apiCheckout)?.outcome).toBe(
          "kept",
        );
        yield* fs.chmod(stuck, 0o755);
        yield* service.runNow;
        expect([yield* fs.exists(root), yield* fs.exists(adminDir)]).toEqual([false, false]);
      }),
    ),
);

it.live.each([
  {
    name: "merged clean",
    trackedCommit: false,
    gitlink: false,
    teardown: false,
    deleteEdited: false,
    outcome: "removed",
  },
  {
    name: "merged with unpushed commit",
    trackedCommit: true,
    gitlink: false,
    teardown: false,
    deleteEdited: false,
    outcome: "kept",
  },
  {
    name: "merged with unregistered gitlink files",
    trackedCommit: false,
    gitlink: true,
    teardown: false,
    deleteEdited: false,
    outcome: "kept",
  },
  {
    name: "merged with approved layout teardown",
    trackedCommit: false,
    gitlink: false,
    teardown: true,
    deleteEdited: false,
    outcome: "removed",
  },
  {
    name: "deleted after outer edit reverted",
    trackedCommit: false,
    gitlink: false,
    teardown: false,
    deleteEdited: true,
    outcome: "removed",
  },
] as const)(
  "task folder lifecycle: $name",
  ({ trackedCommit, gitlink, teardown, deleteEdited, outcome }) =>
    runCleanupTest(
      Effect.gen(function* () {
        const {
          service,
          fs,
          repo,
          command,
          setTaskFolders,
          setThreads,
          setDeletedThreads,
          setBranchPullRequests,
        } = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: null,
          worktreeSettledAfterDays: null,
        });
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        const folder = `${repo}/nested`;
        yield* initTrackedRepo(fs, command, folder);
        yield* command(repo, ["add", "nested"]);
        if (gitlink)
          yield* command(repo, [
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${(yield* command(folder, ["rev-parse", "HEAD"])).stdout.trim()},other`,
          ]);
        if (teardown) {
          yield* fs.writeFileString(
            `${repo}/layout.cjs`,
            `const { execFileSync } = require("node:child_process"); const { statSync, unlinkSync, writeFileSync } = require("node:fs"); const { join } = require("node:path"); const { Che_WORKTREE_PROJECT_PATH: p, Che_WORKTREE_BRANCH: b } = process.env; const n = join(p, "nested"); if (process.argv[2] === "create") { execFileSync("git", ["worktree", "add", "-b", b, p, "main"]); execFileSync("git", ["-C", "nested", "worktree", "add", "-b", b, n, "main"]); writeFileSync("task-cache", ""); } else { statSync(join(n, "tracked.txt")); unlinkSync("task-cache"); }`,
          );
          yield* fs.writeFileString(
            `${repo}/che.json`,
            JSON.stringify({
              worktreeLayout: {
                create: "node layout.cjs create",
                remove: "node layout.cjs remove",
              },
            }),
          );
          yield* command(repo, ["add", "che.json", "layout.cjs"]);
        }
        yield* command(repo, ["commit", "-m", "configure"]);
        yield* command(repo, ["push", "origin", "main"]);
        const { taskFolders, taskFolder } = yield* buildTaskFolders(
          repo,
          [{ name: "nested", path: folder }],
          teardown,
        );
        if (trackedCommit) {
          const wt = taskFolder.repositories[0]!.worktreePath;
          yield* fs.writeFileString(`${wt}/tracked.txt`, "unpushed\n");
          yield* command(wt, ["commit", "-am", "unpushed"]);
        }
        if (gitlink)
          yield* fs.writeFileString(`${taskFolder.projectPath}/other/precious.txt`, "local\n");
        if (deleteEdited) {
          setTaskFolders(taskFolders);
          setThreads([]);
          setDeletedThreads([
            shell({ branch: "task", worktreePath: taskFolder.projectPath, deletedAt: at(-DAY_MS) }),
          ]);
          yield* fs.writeFileString(`${taskFolder.projectPath}/tracked.txt`, "uncommitted\n");
          yield* service.runNow;
          expect(yield* fs.readFileString(`${taskFolder.projectPath}/tracked.txt`)).toBe(
            "uncommitted\n",
          );
          yield* command(taskFolder.projectPath, ["restore", "tracked.txt"]);
          yield* service.runNow;
          expect(yield* fs.exists(taskFolder.root)).toBe(false);
          return;
        }
        yield* mergeTaskBranch(fs, command, repo, taskFolder.projectPath, setBranchPullRequests, [
          "-m",
          "ship",
          "--",
          "tracked.txt",
        ]);
        setTaskFolders(taskFolders);
        setThreads([
          shell({
            branch: "task",
            worktreePath: taskFolder.projectPath,
            status: "completed",
            createdAt: at(-3 * DAY_MS),
            latestRunCompletedAt: at(-2 * DAY_MS),
            updatedAt: at(-2 * DAY_MS),
          }),
        ]);
        expect(
          (yield* service.runNow).entries.find((e) => e.path === taskFolder.root),
        ).toMatchObject({ outcome });
        if (teardown) expect(yield* fs.exists(`${repo}/task-cache`)).toBe(false);
        expect(yield* fs.exists(taskFolder.root)).toBe(outcome === "kept");
      }),
    ),
);

it.live("protects uninitialized gitlinks, nested submodules, and unpushed submodule history", () =>
  runCleanupTest(
    Effect.gen(function* () {
      const gitlink = yield* cleanupFixture();
      yield* gitlink.command(gitlink.worktree, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${(yield* gitlink.command(gitlink.worktree, ["rev-parse", "HEAD"])).stdout.trim()},lib`,
      ]);
      yield* gitlink.command(gitlink.worktree, ["commit", "-m", "record gitlink"]);
      yield* gitlink.fs.makeDirectory(`${gitlink.worktree}/lib`);
      yield* gitlink.fs.writeFileString(`${gitlink.worktree}/lib/notes.txt`, "local\n");
      expect((yield* gitlink.service.runNow).entries[0]).toMatchObject({ outcome: "kept" });
      yield* gitlink.fs.remove(`${gitlink.worktree}/lib/notes.txt`);
      expect((yield* gitlink.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });

      const { service, fs, worktree, submodule, child, command, recordSubmodules, setPolicy } =
        yield* submoduleCleanupFixture();
      setPolicy("tracked-changes");
      yield* fs.writeFileString(`${child}/tracked.txt`, "local edit\n");
      expect((yield* service.runNow).entries.find((e) => e.path === worktree)).toMatchObject({
        outcome: "kept",
      });
      yield* fs.writeFileString(`${child}/tracked.txt`, "original\n");
      setPolicy("any-local-files");
      yield* command(submodule, ["submodule", "deinit", "child"]);
      yield* fs.writeFileString(`${child}/.env`, "secret\n");
      expect((yield* service.runNow).entries.find((e) => e.path === worktree)).toMatchObject({
        outcome: "kept",
      });
      yield* fs.remove(`${child}/.env`);
      yield* command(submodule, ["submodule", "update", "--init", "child"]);
      setPolicy("tracked-changes");
      yield* command(child, ["checkout", "-b", "local-only"]);
      yield* fs.writeFileString(`${child}/tracked.txt`, "unpublished\n");
      yield* command(child, ["commit", "-am", "local work"]);
      const local = (yield* command(child, ["rev-parse", "HEAD"])).stdout.trim();
      yield* recordSubmodules();
      yield* command(child, ["checkout", "main"]);
      yield* recordSubmodules();
      const childGit = (yield* command(child, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
      yield* command(submodule, ["submodule", "deinit", "child"]);
      expect((yield* service.runNow).entries.find((e) => e.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("remote-tracking"),
      });
      yield* command(worktree, ["--git-dir", childGit, "branch", "-D", "local-only"]);
      expect((yield* service.runNow).entries.find((e) => e.path === worktree)).toMatchObject({
        outcome: "kept",
        reason: expect.stringContaining("remote-tracking"),
      });
      expect(
        (yield* command(worktree, ["--git-dir", childGit, "show", `${local}:tracked.txt`])).stdout,
      ).toBe("unpublished\n");

      const git = yield* GitVcsDriver.GitVcsDriver;
      let editedDuringClean = false;
      const clean = yield* submoduleCleanupFixture().pipe(
        Effect.provideService(GitVcsDriver.GitVcsDriver, {
          ...git,
          execute: (i) =>
            git
              .execute(i)
              .pipe(
                Effect.tap(() =>
                  i.args[0] === "clean"
                    ? ((editedDuringClean = true),
                      fs.writeFileString(`${i.cwd}/tracked.txt`, "late\n"))
                    : Effect.void,
                ),
              ),
        }),
      );
      clean.setPolicy("tracked-changes");
      yield* fs.writeFileString(`${clean.worktree}/notes.txt`, "untracked\n");
      yield* clean.command(clean.submodule, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        clean.repo,
        "stored",
      ]);
      yield* clean.recordSubmodules();
      yield* clean.command(clean.submodule, ["submodule", "deinit", "stored"]);
      expect(
        (yield* clean.service.runNow).entries.find((e) => e.path === clean.worktree),
      ).toMatchObject({ outcome: "removed" });
      expect([editedDuringClean, yield* fs.exists(clean.worktree)]).toEqual([false, false]);
    }),
  ),
);

describe("subagent worktree ownership", () => {
  it.effect.each(["child", "active-parent", "settle-grace", "running-parent", "fork"] as const)(
    "checks isolated subagent settlement (%s)",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeSettledAfterDays: 8,
        });
        const root = shell({
          settledAt:
            scenario === "active-parent"
              ? null
              : scenario === "settle-grace"
                ? at(-30_000)
                : at(-20 * DAY_MS),
          settledOverride: scenario === "active-parent" ? null : "settled",
          updatedAt: scenario === "settle-grace" ? at(-30_000) : at(-10 * DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: fixture.worktree,
          lineage: {
            parentThreadId: scenario === "running-parent" ? ThreadId.make("middle") : root.id,
            rootThreadId: root.id,
            relationshipToParent: scenario === "fork" ? "fork" : "subagent",
          },
          status: "completed",
        });
        const middle = shell({
          id: ThreadId.make("middle"),
          status: scenario === "running-parent" ? "running" : "idle",
          lineage: {
            parentThreadId: root.id,
            rootThreadId: root.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, middle, root]);
        expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe(
          scenario === "child" ? "removed" : "kept",
        );
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each(["merge", "squash"] as const)(
    "removes isolated subagent worktree merged via parent PR (%s)",
    (strategy) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeAfterDays: 30,
        });
        const { repo, worktree, command, fs } = fixture;
        const remote = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-remote-" });
        yield* command(remote, ["init", "--bare", "-b", "main"]);
        yield* command(repo, ["remote", "add", "origin", remote]);
        yield* command(repo, ["push", "origin", "main"]);
        yield* fs.writeFileString(`${worktree}/tracked.txt`, "subagent\n");
        yield* command(worktree, ["commit", "-am", "subagent"]);
        yield* command(repo, ["branch", "parent-branch", "main"]);
        yield* command(repo, ["checkout", "parent-branch"]);
        yield* command(repo, ["merge", "--no-ff", "-m", "merge subagent", "feature"]);
        yield* command(repo, ["checkout", "main"]);
        yield* command(
          repo,
          strategy === "merge"
            ? ["merge", "--no-ff", "-m", "merge", "parent-branch"]
            : ["merge", "--squash", "parent-branch"],
        );
        if (strategy === "squash") yield* command(repo, ["commit", "-m", "squash"]);
        yield* command(repo, ["push", "origin", "main"]);
        fixture.setBranchPullRequests({
          "parent-branch": {
            number: 7,
            title: "Parent",
            url: "https://github.com/example/repo/pull/7",
            baseRef: "main",
            headRef: "parent-branch",
            headSha: (yield* command(repo, ["rev-parse", "parent-branch"])).stdout.trim(),
            state: "merged",
            repositoryKey: null,
            updatedAt: "2026-06-08T12:00:00.000Z",
          } as GitManager.GitBranchPullRequest,
        });
        const parent = shell({
          branch: "parent-branch",
          status: "completed",
          settledAt: at(-DAY_MS),
          updatedAt: at(-DAY_MS),
        });
        const child = shell({
          id: ThreadId.make("child"),
          branch: "feature",
          worktreePath: worktree,
          status: "completed",
          latestRunCompletedAt: at(-2 * DAY_MS),
          updatedAt: at(-2 * DAY_MS),
          lineage: {
            parentThreadId: parent.id,
            rootThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        fixture.setThreads([child, parent]);
        expect(
          (yield* fixture.service.runNow).entries.find((e) => e.threadId === child.id),
        ).toMatchObject({ outcome: "removed" });
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each([
    "idle",
    "isolated-owner",
    "side-chat",
    "branchless",
    "stale-branch",
    "running",
    "unrelated",
    "cycle",
  ] as const)("checks whole owner group (%s)", (scenario) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const fixture = yield* cleanupFixture({
        ...DEFAULT_SERVER_SETTINGS.storageCleanup,
        worktreeSettledAfterDays: 8,
        worktreeAfterDays: null,
      });
      const root = shell({
        branch: scenario === "branchless" ? null : "feature",
        worktreePath: fixture.worktree,
        settledAt: at(-20 * DAY_MS),
        ...(scenario === "isolated-owner"
          ? {
              lineage: {
                parentThreadId: ThreadId.make("ancestor"),
                rootThreadId: ThreadId.make("ancestor"),
                relationshipToParent: "subagent" as const,
              },
            }
          : {}),
      });
      const child = shell({
        id: ThreadId.make("child"),
        branch: scenario === "stale-branch" ? "che/15a6e5ae" : "feature",
        worktreePath: fixture.worktree,
        lineage: {
          parentThreadId: scenario === "cycle" ? ThreadId.make("child") : root.id,
          rootThreadId: root.lineage.rootThreadId,
          relationshipToParent:
            scenario === "side-chat" ? "fork" : scenario === "unrelated" ? null : "subagent",
          ...(scenario === "side-chat" ? { sideChat: true } : {}),
        },
        status: scenario === "running" ? "running" : "completed",
      });
      fixture.setThreads(
        scenario === "isolated-owner"
          ? [child, root, shell({ id: ThreadId.make("ancestor") })]
          : [child, root],
      );
      expect((yield* fixture.service.runNow).entries[0]?.outcome).toBe(
        ["idle", "isolated-owner", "side-chat"].includes(scenario) ? "removed" : "kept",
      );
    }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect.each(["parent-unsettled", "child-running", "child-unrelated"] as const)(
    "cancels removal when state changes during measurement (%s)",
    (change) =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const fixture = yield* pausedMeasurementFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeSettledAfterDays: change === "parent-unsettled" ? 0 : null,
            worktreeAfterDays: change === "parent-unsettled" ? null : 8,
          });
          const root = shell(
            change === "parent-unsettled"
              ? { settledAt: at(-20 * DAY_MS), settledOverride: "settled" as const }
              : { branch: "feature", worktreePath: fixture.worktree },
          );
          const mid = shell({
            id: ThreadId.make("middle"),
            lineage: {
              parentThreadId: root.id,
              rootThreadId: root.id,
              relationshipToParent: "subagent",
            },
          });
          const child = shell({
            id: ThreadId.make("child"),
            branch: "feature",
            worktreePath: fixture.worktree,
            lineage: {
              parentThreadId: change === "parent-unsettled" ? mid.id : root.id,
              rootThreadId: root.id,
              relationshipToParent: "subagent",
            },
          });
          fixture.setThreads(change === "parent-unsettled" ? [child, mid, root] : [child, root]);
          const run = yield* fixture.service.runNow.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.measuring);
          fixture.setThreads(
            change === "parent-unsettled"
              ? [
                  child,
                  mid,
                  { ...root, settledAt: null, settledOverride: "active", updatedAt: at(0) },
                ]
              : [
                  root,
                  { ...child, status: change === "child-running" ? "running" : "idle" },
                  ...(change === "child-unrelated"
                    ? [shell({ ...root, id: ThreadId.make("other") })]
                    : []),
                ],
          );
          yield* Deferred.succeed(fixture.resume, undefined);
          expect((yield* Fiber.join(run)).entries[0]).toMatchObject({ outcome: "kept" });
          expect(yield* fixture.fs.exists(fixture.worktree)).toBe(true);
        }),
      ),
  );
});

describe("deleted, orphan, and policy safety", () => {
  it.effect.each(["native subagent", "live thread in subdirectory"] as const)(
    "cleans up deleted thread worktree with %s",
    (scenario) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const fixture = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = shell({
          branch: "feature",
          worktreePath: fixture.worktree,
          deletedAt: at(-DAY_MS),
        });
        fixture.setDeletedThreads([owner]);
        const shared = scenario === "live thread in subdirectory";
        if (shared) {
          const sub = `${fixture.worktree}/packages/app`;
          yield* fixture.fs.makeDirectory(sub, { recursive: true });
          yield* fixture.fs.writeFileString(`${sub}/app.txt`, "app\n");
          yield* fixture.command(fixture.worktree, ["add", "packages/app"]);
          yield* fixture.command(fixture.worktree, ["commit", "-m", "add app"]);
          fixture.setThreads([
            shell({
              id: ThreadId.make("sub"),
              worktreePath: sub,
              lineage: {
                rootThreadId: ThreadId.make("sub"),
                parentThreadId: null,
                relationshipToParent: null,
              },
            }),
          ]);
        } else
          fixture.setThreads([
            shell({
              id: ThreadId.make("child"),
              branch: "feature",
              worktreePath: owner.worktreePath,
              status: "completed",
              createdBy: "agent",
              creationSource: "provider",
              lineage: {
                rootThreadId: owner.id,
                parentThreadId: owner.id,
                relationshipToParent: "subagent",
              },
            }),
          ]);
        expect(
          (yield* fixture.service.runNow).entries.find((e) => e.threadId === owner.id),
        ).toMatchObject({ outcome: shared ? "kept" : "removed" });
        expect(yield* fixture.fs.exists(fixture.worktree)).toBe(shared);
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.effect(
    "removes deleted worktree when session stops, skips live stops, and respects settle grace",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const stopSession = (
          fixture: Effect.Success<ReturnType<typeof cleanupFixture>>,
          threadId: ThreadId,
          beforeStop: Effect.Effect<void> = Effect.void,
        ) =>
          Effect.gen(function* () {
            const [swept, delivered] = yield* Effect.all([
              Deferred.make<void>(),
              Deferred.make<void>(),
            ]);
            const stopped: OrchestrationV2DomainEvent = {
              id: EventId.make("event:session-stopped"),
              type: "provider-session.updated",
              threadId,
              occurredAt: at(0),
              payload: {
                id: ProviderSessionId.make("session-1"),
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                status: "stopped",
                cwd: fixture.worktree,
                model: null,
                capabilities: CodexProviderCapabilitiesV2,
                createdAt: at(-DAY_MS),
                updatedAt: at(0),
                lastError: null,
              },
            };
            yield* fixture.activate(
              Stream.fromEffect(Deferred.await(swept)).pipe(
                Stream.flatMap(() => Stream.make(stopped)),
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(delivered, undefined)).pipe(Stream.drain),
                ),
              ),
            );
            yield* fixture.service.reports.pipe(
              Stream.filter((r) => r !== null),
              Stream.take(1),
              Stream.runDrain,
            );
            yield* fixture.service.drain;
            yield* beforeStop;
            const reads = fixture.snapshotReads();
            yield* Deferred.succeed(swept, undefined);
            yield* Deferred.await(delivered);
            yield* fixture.service.drain;
            return fixture.snapshotReads() - reads;
          });
        const live = yield* cleanupFixture();
        expect(yield* stopSession(live, ThreadId.make("thread-1"))).toBe(0);
        const deleted = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const owner = shell({
          branch: "feature",
          worktreePath: deleted.worktree,
          deletedAt: at(-DAY_MS),
        });
        deleted.setDeletedThreads([owner]);
        deleted.setThreads([]);
        deleted.setOpenSessionCwd(deleted.worktree);
        expect(
          yield* stopSession(
            deleted,
            owner.id,
            Effect.sync(() => deleted.setSessionLive(false)),
          ),
        ).toBeGreaterThan(0);
        expect(yield* deleted.fs.exists(deleted.worktree)).toBe(false);

        const grace = yield* cleanupFixture({
          ...DEFAULT_SERVER_SETTINGS.storageCleanup,
          worktreeAfterDays: null,
          worktreeOnDelete: true,
        });
        const gOwner = shell({
          branch: "feature",
          worktreePath: grace.worktree,
          deletedAt: at(-DAY_MS),
        });
        grace.setDeletedThreads([gOwner]);
        grace.setThreads([
          shell({
            id: ThreadId.make("child"),
            branch: "feature",
            worktreePath: grace.worktree,
            status: "completed",
            settledAt: at(0),
            updatedAt: at(0),
            lineage: {
              rootThreadId: gOwner.id,
              parentThreadId: gOwner.id,
              relationshipToParent: "subagent",
            },
          }),
        ]);
        expect((yield* grace.service.runNow).entries[0]).toMatchObject({
          outcome: "kept",
          reason: "Settled moments ago",
        });
      }).pipe(Effect.provide(cleanupTestLayer)),
  );

  it.live.each(["direct", "annexed"] as const)(
    "reports linked orphan size without deleting or following links (%s)",
    (location) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fixture = yield* cleanupFixture();
          fixture.setThreads([]);
          const path = yield* Path.Path;
          const orphan = path.join(fixture.config.worktreesDir, "orphan");
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "orphan", orphan]);
          if (location === "annexed") {
            const adminDir = (yield* fixture.command(orphan, [
              "rev-parse",
              "--absolute-git-dir",
            ])).stdout.trim();
            const commonDir = (yield* fixture.command(orphan, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ])).stdout.trim();
            yield* fixture.fs.writeFileString(path.join(adminDir, "commondir"), `${commonDir}\n`);
            yield* fixture.fs.remove(`${orphan}/.git`);
            yield* fixture.fs.symlink(adminDir, `${orphan}/.git`);
          }
          const sizes = yield* Effect.forEach(
            (yield* fixture.fs.readDirectory(orphan)).filter(
              (n) => location !== "annexed" || n !== ".git",
            ),
            (n) => allocatedBytes(fixture.fs, `${orphan}/${n}`),
          );
          const outside = yield* fixture.fs.makeTempDirectoryScoped();
          yield* fixture.fs.writeFileString(`${outside}/external`, "outside data");
          yield* fixture.fs.symlink(outside, `${orphan}/linked-directory`);
          yield* fixture.fs.symlink(`${outside}/missing`, `${orphan}/dangling-link`);
          yield* fixture.fs.utimes(orphan, 1, 1);
          const report = yield* fixture.service.runNow;
          expect(report.entries).toMatchObject([
            {
              kind: "worktree",
              outcome: "kept",
              path: orphan,
              bytes: sizes.reduce((a, b) => a + b, 0),
            },
          ]);
          expect(yield* fixture.fs.readFileString(`${outside}/external`)).toBe("outside data");
        }),
      ),
  );

  it.live.each([
    { worktreeHome: false, expected: "removed" },
    { worktreeHome: true, expected: "kept" },
  ] as const)(
    "custom worktrees folder on worktreeHome=$worktreeHome ends $expected",
    ({ worktreeHome, expected }) =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const config = yield* ServerConfig.ServerConfig;
          const path = yield* Path.Path;
          const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "cleanup-dev-checkout-" });
          yield* fs.writeFileString(`${checkout}/.git`, "gitdir: /repo/.git/worktrees/dev\n");
          const baseDir = worktreeHome ? path.join(checkout, ".che") : config.baseDir;
          const fixture = yield* cleanupFixture().pipe(
            Effect.provideService(ServerConfig.ServerConfig, {
              ...config,
              baseDir,
              worktreesDir: path.join(baseDir, "worktrees"),
            }),
          );
          const customFolder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
          const wt = path.join(customFolder, "seeded");
          yield* fixture.command(fixture.repo, ["worktree", "add", "-b", "seeded", wt]);
          fixture.setSettings({ worktreesDirectory: customFolder });
          fixture.setThreads([
            shell({ branch: "feature", worktreePath: fixture.worktree }),
            shell({
              id: ThreadId.make("seeded"),
              lineage: {
                rootThreadId: ThreadId.make("seeded"),
                parentThreadId: null,
                relationshipToParent: null,
              },
              branch: "seeded",
              worktreePath: wt,
            }),
          ]);
          expect((yield* fixture.service.runNow).entries.find((e) => e.path === wt)?.outcome).toBe(
            expected,
          );
        }),
      ),
  );

  it.live(
    "protects open terminal, settle scripts, lost .git, WSL shares, and network pnpm stores",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const term = yield* cleanupFixture().pipe(
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          yield* term.openTerminal({ cwd: term.worktree.toUpperCase(), worktreePath: null });
          expect((yield* term.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Open terminal",
          });

          const settle = yield* cleanupFixture();
          settle.setPendingSettleScripts([shell().id]);
          expect((yield* settle.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Settle script is queued",
          });
          settle.setPendingSettleScripts([]);
          expect((yield* settle.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });

          const lost = yield* cleanupFixture();
          lost.setThreads([
            shell({ branch: "feature", worktreePath: lost.worktree, archivedAt: at(-DAY_MS) }),
          ]);
          yield* fs.remove(`${lost.worktree}/.git`);
          yield* fs.makeDirectory(`${lost.worktree}/node_modules`);
          expect((yield* lost.service.runNow).entries[0]?.outcome).toBe("kept");

          const statted: Array<string> = [];
          const pnpm = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              stat: (t) => (statted.push(t), fs.stat(t)),
            }),
          );
          pnpm.setPolicy("tracked-changes");
          yield* fs.makeDirectory(`${pnpm.worktree}/node_modules`);
          yield* fs.writeFileString(
            `${pnpm.worktree}/node_modules/.modules.yaml`,
            JSON.stringify({
              storeDir: "\\\\attacker.test\\s",
              virtualStoreDir: "//attacker.test/s",
            }),
          );
          expect((yield* pnpm.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
          expect(statted.filter((t) => t.includes("attacker.test"))).toEqual([]);

          const wslRoot = "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app";
          const probed: Array<string> = [];
          const probe = <A>(t: string, r: A) => Effect.sync(() => (probed.push(t), r));
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const wsl = yield* cleanupFixture(undefined, sql).pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fs,
                exists: (t) => (t.includes("wsl.localhost") ? probe(t, false) : fs.exists(t)),
                realPath: (t) => (t.includes("wsl.localhost") ? probe(t, t) : fs.realPath(t)),
              }),
            );
            wsl.setProjectRoots([wsl.repo, wslRoot]);
            const ts = DateTime.formatIso(at(0));
            yield* sql`INSERT INTO projection_projects ${sql.insert({ project_id: "project-wsl", title: "app", workspace_root: wslRoot, scripts_json: "[]", created_at: ts, updated_at: ts, deleted_at: ts })}`;
            yield* sql`INSERT INTO orchestration_v2_projection_threads ${sql.insert({ thread_id: "thread-wsl", project_id: "project-wsl", title: "app", default_provider: "codex", runtime_mode: "full-access", interaction_mode: "default", created_at: ts, updated_at: ts, deleted_at: ts, payload_json: JSON.stringify(shell({ id: ThreadId.make("thread-wsl"), branch: "wsl-feature", worktreePath: `${wslRoot}-worktree` })) })}`;
            expect((yield* wsl.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });
            expect(probed).toEqual([]);
          }).pipe(Effect.provide(Sqlite.layerMemory));
        }),
      ),
  );

  it.effect(
    "protects active/scratch folders, symlinked project roots, lease races, and auto-resume changes",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          yield* TestClock.setTime(NOW_MS);
          const auto = yield* cleanupFixture(
            undefined,
            undefined,
            StorageCleanup.StartupSweepDelay.defaultValue(),
          );
          auto.setThreads([
            shell({ branch: "feature", worktreePath: auto.worktree, archivedAt: at(-DAY_MS) }),
          ]);
          yield* auto.activate(Stream.empty);
          yield* TestClock.adjust("19 seconds");
          yield* auto.service.drain;
          expect(yield* auto.service.latestReport).toBeNull();
          yield* TestClock.adjust("1 second");
          const [autoReport] = yield* auto.service.reports.pipe(
            Stream.filter((r) => r !== null),
            Stream.take(1),
            Stream.runCollect,
          );
          yield* auto.service.drain;
          expect(autoReport).toMatchObject({
            trigger: "automatic",
            counts: { removed: 1, kept: 0, failed: 0 },
          });

          const scratch = yield* cleanupFixture();
          const scratchRoot = (yield* Path.Path).join(scratch.config.baseDir, "scratch");
          const folder = (yield* Path.Path).join(scratchRoot, "quiet-otter");
          yield* scratch.fs.makeDirectory(folder, { recursive: true });
          yield* scratch.fs.writeFileString(`${folder}/notes.md`, "scratch\n");
          scratch.setProjectRoots([scratchRoot]);
          scratch.setStoredWorktreePaths([]);
          scratch.setThreads([
            shell({ worktreePath: folder, settledAt: at(-20 * DAY_MS), status: "completed" }),
          ]);
          expect((yield* scratch.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Has local files (notes.md)",
          });
          scratch.setPolicy("tracked-changes");
          scratch.setScheduledThreadIds(["thread-1"]);
          expect((yield* scratch.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Thread has a scheduled task",
          });
          scratch.setScheduledThreadIds([]);
          yield* scratch.fs.makeDirectory(`${folder}/clone/.git`, { recursive: true });
          expect((yield* scratch.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Contains a nested Git repository",
          });
          yield* scratch.fs.remove(`${folder}/clone`, { recursive: true });
          expect((yield* scratch.service.runNow).entries[0]).toMatchObject({ outcome: "removed" });

          const young = yield* cleanupFixture();
          young.setThreads([
            shell({
              branch: "feature",
              worktreePath: young.worktree,
              latestUserMessageAt: at(-DAY_MS),
            }),
          ]);
          expect((yield* young.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            bytes: null,
          });
          expect(young.gitInspections()).toBe(0);

          for (const race of ["project-root", "lease", "auto-resume"] as const) {
            const paused = yield* pausedMeasurementFixture();
            if (race === "auto-resume") {
              paused.setSettings({ autoResumeLimitedThreads: false, snoozeLimitedThreads: false });
              paused.setThreads([
                shell({
                  branch: "feature",
                  worktreePath: paused.worktree,
                  status: "failed",
                  latestRunId: RunId.make("lim"),
                  lastErrorClass: "usage_limit",
                  usageLimitResetAt: DateTime.formatIso(at(DAY_MS)),
                }),
              ]);
            }
            const run = yield* paused.service.runNow.pipe(Effect.forkChild);
            yield* Deferred.await(paused.measuring);
            if (race === "project-root")
              paused.setProjectRoots([paused.repo, `${paused.worktree}/removed-checkout`]);
            else if (race === "lease")
              yield* withWorkspaceLease(
                paused.worktree,
                Effect.sync(() =>
                  paused.setThreads([
                    shell({ branch: "feature", worktreePath: paused.worktree, status: "running" }),
                  ]),
                ),
              );
            else paused.setSettings({ autoResumeLimitedThreads: true });
            yield* Deferred.succeed(paused.resume, undefined);
            expect((yield* Fiber.join(run)).entries[0]?.outcome).toBe("kept");
          }
        }),
      ),
  );

  it.live(
    "guards unreadable dirs, slow walks, open sessions, autostash, detached/rebase/bisect, late edits, and hidden flags",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const unreadable = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (d) => fs.readDirectory(`${d}/missing`),
            }),
          );
          expect((yield* unreadable.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Worktree could not be fully inspected",
            bytes: null,
          });

          const walked: Array<string> = [];
          const session = yield* cleanupFixture().pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fs,
              readDirectory: (d, o) => (walked.push(d), fs.readDirectory(d, o)),
            }),
          );
          session.setOpenSessionCwd(session.worktree);
          expect((yield* session.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Provider session is still open",
          });
          expect(walked.filter((d) => d.startsWith(session.worktree))).toEqual([]);
          session.setSessionLive(false);
          yield* session.command(session.worktree, ["switch", "-c", "renamed"]);
          expect((yield* session.service.runNow).entries[0]).toMatchObject({
            outcome: "kept",
            reason: "Repository or branch changed",
          });
          expect(session.threadBranches()).toEqual(["renamed"]);

          const states = yield* cleanupFixture();
          yield* states.command(states.repo, ["commit", "--allow-empty", "-m", "topic"]);
          yield* fs.writeFileString(`${states.worktree}/tracked.txt`, "local edit\n");
          yield* states.command(states.worktree, [
            "merge",
            "--autostash",
            "--no-ff",
            "--no-commit",
            "main",
          ]);
          expect((yield* states.service.runNow).entries[0]?.outcome).toBe("kept");
          yield* states.command(states.worktree, ["merge", "--abort"]);
          yield* states.command(states.worktree, ["checkout", "--", "tracked.txt"]);
          yield* states.command(states.worktree, ["checkout", "--detach"]);
          yield* fs.writeFileString(`${states.worktree}/tracked.txt`, "unpushed\n");
          yield* states.command(states.worktree, ["commit", "-am", "unpushed"]);
          expect((yield* states.service.runNow).entries[0]?.outcome).toBe("kept");
          yield* states.command(states.worktree, ["checkout", "--detach", "main"]);
          yield* states.command(states.worktree, [
            "-c",
            "sequence.editor=echo break >>",
            "rebase",
            "-i",
            "--root",
          ]);
          expect((yield* states.service.runNow).entries[0]?.outcome).toBe("kept");
          yield* states.command(states.worktree, ["rebase", "--abort"]);
          yield* states.command(states.worktree, ["bisect", "start"]);
          expect((yield* states.service.runNow).entries[0]?.outcome).toBe("kept");
          yield* states.command(states.worktree, ["bisect", "reset"]);
          expect((yield* states.service.runNow).entries[0]?.outcome).toBe("removed");

          const late = yield* cleanupFixture();
          late.setPolicy("tracked-changes");
          late.editBeforeRemoval("after");
          yield* fs.writeFileString(`${late.worktree}/notes.txt`, "untracked\n");
          expect((yield* late.service.runNow).entries[0]).toMatchObject({
            outcome: "failed",
            bytes: null,
          });
          expect([
            yield* fs.readFileString(`${late.worktree}/tracked.txt`),
            yield* fs.readFileString(`${late.worktree}/notes.txt`),
          ]).toEqual(["late edit\n", "untracked\n"]);

          const flags = yield* cleanupFixture();
          flags.setPolicy("tracked-changes");
          yield* fs.writeFileString(`${flags.worktree}/tracked.txt`, "staged\n");
          yield* flags.command(flags.worktree, ["add", "tracked.txt"]);
          expect((yield* flags.service.runNow).entries[0]?.outcome).toBe("kept");
          yield* flags.command(flags.worktree, ["reset", "--hard"]);
          for (const flag of ["--assume-unchanged", "--skip-worktree"] as const) {
            yield* flags.command(flags.worktree, ["update-index", flag, "tracked.txt"]);
            yield* fs.writeFileString(`${flags.worktree}/tracked.txt`, "hidden\n");
            expect((yield* flags.service.runNow).entries[0]?.outcome).toBe("kept");
            yield* flags.command(flags.worktree, [
              "update-index",
              flag.replace("--", "--no-"),
              "tracked.txt",
            ]);
            yield* flags.command(flags.worktree, ["checkout", "--", "tracked.txt"]);
          }
        }),
      ),
  );

  it.live.each([
    ["any-local-files", ".env", "kept"],
    ["uncommitted-changes", "notes.txt", "kept"],
    ["tracked-changes", "notes.txt", "removed"],
  ] as const)("applies %s to %s -> %s", ([policy, file, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        const { service, fs, worktree, setPolicy } = yield* cleanupFixture();
        setPolicy(policy);
        yield* fs.writeFileString(`${worktree}/${file}`, "local data\n");
        expect((yield* service.runNow).entries[0]?.outcome).toBe(outcome);
      }),
    ),
  );

  it.effect.each([
    ["unchanged", "removed"],
    ["unmerged", "kept"],
    ["detached", "kept"],
  ] as const)("cleans archived local-only worktrees (%s -> %s)", ([state, outcome]) =>
    runCleanupTest(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const { service, fs, repo, worktree, command, setThreads, statusCommands } =
          yield* cleanupFixture({
            ...DEFAULT_SERVER_SETTINGS.storageCleanup,
            worktreeUnchanged: true,
            worktreeOnMerge: true,
          });
        yield* command(repo, ["branch", "-m", "main", "trunk"]);
        setThreads([shell({ branch: "feature", worktreePath: worktree, archivedAt: at(-DAY_MS) })]);
        if (state === "unmerged") {
          yield* fs.writeFileString(`${worktree}/tracked.txt`, "unmerged\n");
          yield* command(worktree, ["commit", "-am", "unmerged"]);
        }
        if (state === "detached") yield* command(repo, ["checkout", "--detach"]);
        expect((yield* service.runNow).entries[0]?.outcome).toBe(outcome);
        if (outcome === "kept") expect(statusCommands()).toBe(0);
      }),
    ),
  );

  it.live(
    "aggregates expired artifacts/logs, respects symlinked logs, and isolates git failure",
    () =>
      runCleanupTest(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const { service, config, worktree, command, enableFiles, disable } =
            yield* cleanupFixture();
          disable();
          enableFiles();
          yield* fs.makeDirectory(config.browserArtifactsDir, { recursive: true });
          yield* fs.makeDirectory(config.logsDir, { recursive: true });
          for (const n of ["one.png", "two.webm"]) {
            yield* fs.writeFileString(`${config.browserArtifactsDir}/${n}`, "capture");
            yield* fs.utimes(`${config.browserArtifactsDir}/${n}`, 1, 1);
          }
          for (const n of ["server.log.1", "server.log.2", "server.log"]) {
            yield* fs.writeFileString(`${config.logsDir}/${n}`, "log");
            yield* fs.utimes(`${config.logsDir}/${n}`, 1, 1);
          }
          expect(
            (yield* service.runNow).entries.filter((e) => e.kind !== "worktree"),
          ).toMatchObject([
            { kind: "browser-artifacts", outcome: "removed", bytes: 14, files: 2 },
            { kind: "logs", outcome: "removed", bytes: 6, files: 2 },
          ]);
          expect([
            yield* fs.exists(`${config.logsDir}/server.log`),
            yield* fs.exists(`${config.logsDir}/server.log.1`),
          ]).toEqual([true, false]);

          const cfg = yield* ServerConfig.ServerConfig;
          for (const linked of ["home", "logs"] as const) {
            const disk = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
            yield* fs.makeDirectory(`${disk}/real/logs`, { recursive: true });
            if (linked === "home") yield* fs.symlink(`${disk}/real`, `${disk}/home`);
            else {
              yield* fs.makeDirectory(`${disk}/home`);
              yield* fs.symlink(`${disk}/real/logs`, `${disk}/home/logs`);
            }
            yield* fs.writeFileString(`${disk}/real/logs/server.log.1`, "log");
            yield* fs.utimes(`${disk}/real/logs/server.log.1`, 1, 1);
            const f = yield* cleanupFixture().pipe(
              Effect.provideService(ServerConfig.ServerConfig, {
                ...cfg,
                logsDir: `${disk}/home/logs`,
              }),
            );
            f.disable();
            f.enableFiles();
            expect((yield* f.service.runNow).entries.find((e) => e.kind === "logs")?.outcome).toBe(
              linked === "home" ? "removed" : "kept",
            );
          }

          const fail = yield* cleanupFixture();
          fail.enableFiles();
          yield* fail.command(fail.worktree, ["worktree", "lock", fail.worktree]);
          expect((yield* fail.service.runNow).entries.map((e) => [e.kind, e.outcome])).toEqual([
            ["worktree", "failed"],
            ["browser-artifacts", "kept"],
            ["logs", "kept"],
          ]);
          yield* command(worktree, ["worktree", "list"]);
        }),
      ),
  );
});
