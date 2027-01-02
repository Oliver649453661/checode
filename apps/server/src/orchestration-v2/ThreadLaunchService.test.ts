import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import {
  ChatAttachmentId,
  ComposerContextId,
  type ChatAttachment,
  CommandId,
  GitCommandError,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ScheduledTaskId,
  type ServerProvider,
  ThreadId,
  VcsProcessExitError,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import { createPendingAttachmentId, resolveAttachmentPath } from "../attachmentStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const projectId = ProjectId.make("project:launch-test");
const otherProjectId = ProjectId.make("project:launch-other");
const dispatchIntakeCommand = (
  command: Parameters<typeof ThreadMessageIntake.dispatchCommand>[0],
) => ThreadMessageIntake.dispatchCommand(command, { managesProviders: true });
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const claudeModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-5-5",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;
const otherProject = {
  ...project,
  id: otherProjectId,
  title: "Other",
  workspaceRoot: "/other-repo",
} as const;
const worktreeStrategy = { type: "worktree", baseRef: "main", startFromOrigin: true } as const;
const plainWt = { type: "worktree", baseRef: "main" } as const;
const stubAdapter = (
  instanceId: ProviderInstanceId,
  driver: string,
  caps: Effect.Success<ReturnType<ProviderAdapter.ProviderAdapterV2["Service"]["getCapabilities"]>>,
): ProviderAdapter.ProviderAdapterV2["Service"] => ({
  instanceId,
  driver: ProviderDriverKind.make(driver),
  getCapabilities: () => Effect.succeed(caps),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die(new Error("provider execution is disabled in launch tests")),
});
const adapter = stubAdapter(modelSelection.instanceId, "codex", CodexProviderCapabilitiesV2);
const claudeAdapter = stubAdapter(
  claudeModelSelection.instanceId,
  "claudeAgent",
  ClaudeProviderCapabilitiesV2,
);
const gitErr = (operation: string, cwd: string, detail = "Git could not reach the remote.") =>
  new GitCommandError({ operation, command: "git", cwd, detail, exitCode: 128 });
const layerGit = (prefix: string) =>
  GitVcsDriver.layer.pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
const initGitRepo = (cwd: string, branch = "main") =>
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    for (const args of [
      ["init", "-b", branch],
      ["config", "user.name", "Test"],
      ["config", "user.email", "test@example.test"],
      ["commit", "--allow-empty", "-m", "initial"],
    ]) {
      yield* git.execute({ operation: "launch-test", cwd, args });
    }
    return git;
  });

interface HarnessOptions {
  readonly databaseLayer?: NonNullable<
    Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2]
  >["databaseLayer"];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapterV2["Service"]>;
  readonly managedFolders?: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>;
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly createWorktree?: GitWorkflow.GitWorkflowService["Service"]["createWorktree"];
  readonly fetchWorktreeBaseCommit?: GitWorkflow.GitWorkflowService["Service"]["fetchWorktreeBaseCommit"];
  readonly remoteExists?: GitWorkflow.GitWorkflowService["Service"]["remoteExists"];
  readonly hasCommit?: GitWorkflow.GitWorkflowService["Service"]["hasCommit"];
  readonly renameBranch?: GitWorkflow.GitWorkflowService["Service"]["renameBranch"];
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly git?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly dispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>[0],
    dispatch: ThreadManagement.ThreadManagementService["Service"]["dispatch"],
  ) => ReturnType<ThreadManagement.ThreadManagementService["Service"]["dispatch"]>;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
}

function makeHarness(options: HarnessOptions = {}) {
  const layerDatabase = options.databaseLayer ?? SqlitePersistence.layerMemory;
  const layerRegistry = ProviderAdapterRegistry.layerFromAdapters(options.adapters ?? [adapter]);
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-launch" },
    layerRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const layerServerSettings = ServerSettings.layerTest(options.serverSettings);
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase));
  const layerThreadManagement = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(layerServerSettings),
    Layer.provide(layerReceipts),
  );
  const layerOutbox = EffectOutbox.layer.pipe(Layer.provide(layerDatabase));
  const createWorktree = vi.fn(
    options.createWorktree ??
      ((input) =>
        Effect.succeed({
          worktree: { path: "/repo-worktrees/feature", refName: input.newRefName, headSha: "abc" },
        } as never)),
  );
  const renameBranch = vi.fn(
    options.renameBranch ?? ((input) => Effect.succeed({ branch: input.newBranch })),
  );
  const removeWorktree = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["removeWorktree"]>[0]) =>
      Effect.void,
  );
  const deleteLocalBranch = vi.fn(
    (_input: Parameters<GitWorkflow.GitWorkflowService["Service"]["deleteLocalBranch"]>[0]) =>
      Effect.void,
  );
  const runSetup = vi.fn(
    options.runSetup ?? (() => Effect.succeed({ status: "no-script" as const })),
  );
  const generateBranchName = vi.fn(
    options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
  );
  const layerExternalServices = Layer.mergeAll(
    WorktreeSetupTracker.layer,
    Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ get: () => Effect.succeed(null) }),
    Layer.mock(TerminalManager.TerminalManager)({ close: () => Effect.void }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
    }),
    Layer.succeed(ProjectService.ProjectService, {
      create: () => Effect.die(new Error("unused")),
      bootstrap: () => Effect.die(new Error("unused")),
      update: () => Effect.die(new Error("unused")),
      delete: () => Effect.die(new Error("unused")),
      listPage: () => Effect.die(new Error("unused")),
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some(project)
            : id === otherProjectId
              ? Option.some(otherProject)
              : Option.none(),
        ),
      getByWorkspaceRoot: () => Effect.succeedSome(project),
      workspaceScanDirectory: () => Effect.die(new Error("unused")),
      snapshot: Effect.die(new Error("unused")),
      getShell: () => Effect.die(new Error("unused")),
      listShells: () => Effect.die(new Error("unused")),
      topologyRevision: Effect.succeed(0),
    }),
    Layer.mock(GitWorkflow.GitWorkflowService)({
      repositoryRoot: () => Effect.succeed(project.workspaceRoot),
      createWorktree,
      renameBranch,
      fetchWorktreeBaseCommit:
        options.fetchWorktreeBaseCommit ??
        (() => Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" })),
      hasCommit: options.hasCommit ?? (() => Effect.succeed(false)),
      currentBranch: () => Effect.succeed(null),
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      resolvePrimaryRemoteName: () => Effect.succeed("origin"),
      resolveDefaultBranchName: () => Effect.succeed("main"),
      remoteExists: options.remoteExists ?? (() => Effect.succeed(true)),
      remoteBranchExists: () => Effect.succeed(true),
      listLocalBranchNames: () => Effect.succeed([]),
      removeWorktree,
      deleteLocalBranch,
      ...options.git,
    }),
    Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, { runForThread: runSetup }),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
      generateBranchName,
    }),
    layerServerSettings,
    ProviderRegistryMock.layer(options.providers),
    options.taskFolders ??
      Layer.mock(TaskFolders.TaskFolders)({ plan: () => Effect.succeed(null) }),
    options.managedFolders ??
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(false),
        folderForThread: () => Effect.succeedNone,
      }),
  );
  const interceptDispatch = options.dispatch;
  const layerLaunchThreads =
    interceptDispatch === undefined
      ? layerThreadManagement
      : Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.gen(function* () {
            const threads = yield* ThreadManagement.ThreadManagementService;
            return ThreadManagement.ThreadManagementService.of({
              ...threads,
              dispatch: (command) => interceptDispatch(command, threads.dispatch),
            });
          }),
        ).pipe(Layer.provide(layerThreadManagement));
  const layerLaunch = ThreadLaunch.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDatabase,
        layerExternalServices,
        layerLaunchThreads,
        layerReceipts,
        layerOrchestrator,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        NodeServices.layer,
        IdAllocator.layer,
      ),
    ),
  );
  return {
    layer: Layer.mergeAll(
      layerLaunch,
      layerRegistry,
      layerThreadManagement,
      layerOutbox,
      layerDatabase,
      layerExternalServices,
    ),
    createWorktree,
    removeWorktree,
    deleteLocalBranch,
    renameBranch,
    generateBranchName,
    runSetup,
  };
}

const launchInput = (
  command: string,
  thread: string,
  message?: string,
  workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy,
) => ({
  commandId: CommandId.make(command),
  threadId: ThreadId.make(thread),
  projectId,
  title: "New thread",
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  workspaceStrategy: workspace ?? ({ type: "root" } as const),
  ...(message === undefined
    ? {}
    : {
        initialMessage: {
          messageId: MessageId.make(`${message}:id`),
          text: message,
          attachments: [],
        },
      }),
  createdBy: "user" as const,
  creationSource: "web" as const,
});
const createThread = (
  threadId: ThreadId,
  commandId: string,
  opts?: {
    readonly runtimeMode?: "full-access" | "auto";
    readonly createdBy?: "user" | "agent";
    readonly linkOrigin?: {
      readonly sessionId: string;
      readonly label: string;
      readonly access: "auto-accept-edits" | "full-access";
    };
  },
) =>
  ThreadManagement.ThreadManagementService.use((t) =>
    t.dispatch({
      type: "thread.create",
      commandId: CommandId.make(commandId),
      threadId,
      projectId,
      title: "Thread",
      modelSelection,
      runtimeMode: opts?.runtimeMode ?? "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: opts?.createdBy ?? "user",
      creationSource: opts?.createdBy === "agent" ? "mcp" : "web",
      ...(opts?.linkOrigin === undefined ? {} : { linkOrigin: opts.linkOrigin }),
    }),
  );
const sendTo = (
  commandId: string,
  threadId: ThreadId,
  text: string,
  opts?: {
    readonly mode?: "queue" | "auto" | "steer";
    readonly freshContext?: boolean;
    readonly outputSchema?: ThreadManagement.ThreadManagementSendInput["outputSchema"];
    readonly scheduledTaskId?: ScheduledTaskId;
    readonly senderThreadId?: ThreadId;
  },
) =>
  ThreadManagement.ThreadManagementService.use((t) =>
    t.sendToThread({
      projectId,
      commandId: CommandId.make(commandId),
      threadId,
      messageId: MessageId.make(commandId),
      text,
      attachments: [],
      mode: opts?.mode ?? "queue",
      createdBy: "agent",
      creationSource: "mcp",
      ...(opts?.freshContext === undefined ? {} : { freshContext: opts.freshContext }),
      ...(opts?.outputSchema === undefined ? {} : { outputSchema: opts.outputSchema }),
      ...(opts?.scheduledTaskId === undefined ? {} : { scheduledTaskId: opts.scheduledTaskId }),
      ...(opts?.senderThreadId === undefined ? {} : { senderThreadId: opts.senderThreadId }),
    }),
  );
const forkSideChat = (
  threads: ThreadManagement.ThreadManagementService["Service"],
  sourceThreadId: ThreadId,
  suffix: string,
) =>
  threads
    .dispatch({
      type: "thread.fork",
      commandId: CommandId.make(`fork:${suffix}`),
      sourceThreadId,
      targetThreadId: ThreadId.make(`thread:sc:${suffix}`),
      sourcePoint: { type: "latest_stable" },
      sideChat: true,
      createdBy: "user",
      creationSource: "web",
    })
    .pipe(Effect.as(ThreadId.make(`thread:sc:${suffix}`)));
const awaitRunStoredEvent = (
  threadId: ThreadId,
  predicate: (s: {
    readonly commandId: string | null;
    readonly event: { readonly type: string; readonly payload: any };
  }) => boolean,
  count = 1,
) =>
  ThreadManagement.ThreadManagementService.use((threads) =>
    threads
      .streamStoredEventsFrom({ threadId })
      .pipe(
        Stream.filter(predicate),
        Stream.take(count),
        Stream.runDrain,
        Effect.andThen(threads.getThreadProjection(threadId)),
      ),
  );
const preparationSettled = (threadId: ThreadId, count = 1) =>
  awaitRunStoredEvent(
    threadId,
    (s) =>
      s.event.type === "run.updated" &&
      (s.commandId?.endsWith(":release") === true || s.event.payload.status === "failed"),
    count,
  );
const disableProvider = () =>
  ServerSettings.ServerSettingsService.use((settings) =>
    settings.updateSettings({
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [modelSelection.instanceId]: { enabled: false } } },
      },
    }),
  );
const sqliteLayerAt = (dir: string, path: Path.Path) =>
  SqlitePersistence.layerFromPath(path.join(dir, "statev2.sqlite")).pipe(
    Layer.provide(NodeServices.layer),
  );

const withLayoutProject = <A, E>(
  test: (ctx: {
    readonly ran: Effect.Effect<string>;
  }) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof makeHarness>["layer"]>>,
) => {
  const state: TaskFoldersTestState = { workspaceRoot: "/unset", trackedFolders: [], thread: null };
  const vcsLayer = layerGit("che-launch-layout-");
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
    Layer.provide(vcsLayer),
    Layer.orDie,
  );
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tmp = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "che-launch-layout-" }),
    );
    const shop = path.join(tmp, "shop");
    yield* fs.makeDirectory(shop);
    yield* initGitRepo(shop);
    yield* fs.writeFileString(
      path.join(shop, "create-layout.cjs"),
      'require("node:fs").appendFileSync(require("node:path").resolve("..", "ran"), "create\\n");\nrequire("node:child_process").execFileSync("git", ["worktree", "add", "-q", "-b", process.env.Che_WORKTREE_BRANCH, process.env.Che_WORKTREE_PROJECT_PATH]);',
    );
    yield* fs.writeFileString(
      path.join(shop, "che.json"),
      JSON.stringify({ worktreeLayout: { create: "node create-layout.cjs" } }),
    );
    state.workspaceRoot = shop;
    yield* Effect.gen(function* () {
      yield* approveLayoutCommands;
      const harness = makeHarness({
        taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
      });
      return yield* test({
        ran: fs.readFileString(path.join(tmp, "ran")).pipe(Effect.orElseSucceed(() => "")),
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(layerTaskFolders));
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, vcsLayer)), Effect.scoped);
};

it.effect("runs a thread-bound automation on the provider the thread uses now", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  const layerScheduled = ScheduledTasks.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        harness.layer,
        NodeCrypto.layer,
        Scheduler.layer,
        Layer.mock(SecretRequests.SecretRequests)({}),
        ManagedPolicy.layerTest(),
      ),
    ),
  );
  return Effect.gen(function* () {
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const launched = yield* (yield* ThreadLaunch.ThreadLaunchService).launch(
      launchInput("switched", "switched"),
    );
    const { task } = yield* tasks.upsert({
      id: ScheduledTaskId.make("st:switched"),
      title: "Check",
      prompt: "Check.",
      enabled: false,
      schedule: { type: "interval", everyMs: 3_600_000 },
      projectId,
      threadId: launched.threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      createdBy: "agent",
      creationSource: "mcp",
    });
    yield* threads.dispatch({
      type: "thread.model-selection.set",
      commandId: CommandId.make("switch"),
      threadId: launched.threadId,
      modelSelection: claudeModelSelection,
    });
    assert.equal((yield* tasks.runNow({ id: task.id })).task.lastRunStatus, "succeeded");
    const projection = yield* threads.getThreadProjection(launched.threadId);
    const message = projection.messages.find((item) => item.scheduledTaskId === task.id);
    assert.deepStrictEqual(
      projection.runs.find((item) => item.id === message?.runId)?.modelSelection,
      claudeModelSelection,
    );
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduled)));
});

it.effect("a run asked for a result stores what its agent submits once it fits the schema", () => {
  const harness = makeHarness({ runSetup: () => Effect.never });
  const outputSchema = {
    type: "object",
    properties: { verdict: { enum: ["merge", "fix-first"] } },
    required: ["verdict"],
  };
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const input = launchInput("output", "output", "Review", plainWt);
    const launched = yield* (yield* ThreadLaunch.ThreadLaunchService).launch({
      ...input,
      reviewPullRequest: {
        host: "github.com",
        repository: "acme/app",
        number: 42,
        url: "https://github.com/acme/app/pull/42",
      },
      initialMessage: { ...input.initialMessage!, outputSchema },
    });
    assert.isTrue(
      (yield* threads.getThreadProjection(launched.threadId)).thread.pullRequests?.[0]
        ?.reviewTarget,
    );
    const submit = (cmd: string, json: string) =>
      threads.submitRunOutput({
        threadId: launched.threadId,
        commandId: CommandId.make(cmd),
        json,
      });
    assert.equal(
      (yield* submit("bad", '{"verdict":"maybe"}').pipe(Effect.flip))._tag,
      "ThreadManagementRunOutputRejectedError",
    );
    assert.include((yield* submit("text", "merge").pipe(Effect.flip)).message, "not valid JSON");
    const accepted = yield* submit("good", '{"verdict":"merge","note":"kept"}');
    assert.deepStrictEqual(
      (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (r) => r.id === accepted.runId,
      )?.output?.value,
      { verdict: "merge", note: "kept" },
    );
    assert.equal(
      (yield* sendTo("next-out", launched.threadId, "Again", { mode: "steer", outputSchema }))
        .delivery,
      "queued",
    );
    assert.isTrue(
      Result.isFailure(
        yield* sendTo("bad-schema", launched.threadId, "Again", {
          outputSchema: { $ref: "#/$defs/Missing" },
        }).pipe(Effect.result),
      ),
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("provisions independent launches concurrently instead of behind a global semaphore", () =>
  Effect.gen(function* () {
    const setupCount = yield* Ref.make(0);
    const bothEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Ref.updateAndGet(setupCount, (n) => n + 1).pipe(
          Effect.tap((n) => (n === 2 ? Deferred.succeed(bothEntered, undefined) : Effect.void)),
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const results = yield* Effect.all(
        [
          launches.launch(launchInput("ca", "ca", "First", plainWt)),
          launches.launch(launchInput("cb", "cb", "Second", plainWt)),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        results.map((r) => r.projection.runs[0]?.status),
        ["preparing", "preparing"],
      );
      yield* Deferred.await(bothEntered);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("a rejected initial message leaves no message and no new thread", () => {
  const harness = makeHarness({ adapters: [adapter, claudeAdapter] });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const tid = ThreadId.make("reused-failure");
    yield* createThread(tid, "reused-failure:c");
    assert.isTrue(
      Exit.isFailure(
        yield* launches
          .launch({
            ...launchInput("rf", tid, "Prov"),
            reuseExistingThread: true,
            modelSelection: { instanceId: ProviderInstanceId.make("missing"), model: "missing" },
          })
          .pipe(Effect.exit),
      ),
    );
    assert.isEmpty((yield* threads.getThreadProjection(tid)).messages);
    const rejected = yield* launches
      .launch({
        ...launchInput("rej-new", "rej-new", "/goal pause"),
        modelSelection: claudeModelSelection,
      })
      .pipe(Effect.flip);
    assert.deepInclude(rejected, { _tag: "ThreadLaunchError", operation: "create-thread" });
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("rej-new")));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("launches a worktree request for Scratch at the root, in its own folder", () => {
  const claimed: Array<ThreadId> = [];
  const notRepo = (op: string, cwd: string) =>
    new GitCommandError({ operation: op, command: "vcs-route", cwd, detail: "not a repo" });
  const harness = makeHarness({
    managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: (id) => Effect.succeed(id === projectId),
      folderForThread: (input) =>
        Effect.sync(() =>
          input.projectId === projectId
            ? (claimed.push(input.threadId), Option.some(`/scratch/folder-${claimed.length}`))
            : Option.none(),
        ),
    }),
    git: { repositoryRoot: (cwd) => Effect.succeed(cwd === project.workspaceRoot ? null : cwd) },
    isGitRepository: (cwd) =>
      cwd === project.workspaceRoot
        ? Effect.succeed(false)
        : Effect.fail(
            new VcsProcessExitError({
              operation: "probe",
              command: "git",
              cwd,
              exitCode: 128,
              detail: "bad config",
            }),
          ),
    remoteExists: (i) =>
      i.cwd === project.workspaceRoot
        ? Effect.fail(notRepo("remoteExists", i.cwd))
        : Effect.succeed(true),
    createWorktree: (i) =>
      i.cwd === project.workspaceRoot
        ? Effect.fail(notRepo("createWorktree", i.cwd))
        : Effect.succeed({
            worktree: {
              path: "/other-repo-worktrees/feature",
              refName: i.newRefName,
              headSha: "abc",
            },
          } as never),
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: worktreeStrategy });
    const scratch = yield* preparationSettled(
      (yield* launches.launch(launchInput("scratch-wt", "scratch-wt", "Tidy", worktreeStrategy)))
        .threadId,
    );
    assert.deepEqual(
      [
        scratch.thread.worktreePath,
        scratch.runs[0]?.status,
        harness.createWorktree.mock.calls.length,
      ],
      ["/scratch/folder-1", "starting", 0],
    );
    const git = yield* preparationSettled(
      (yield* launches.launch({
        ...launchInput("git-wt", "git-wt", "Build", worktreeStrategy),
        projectId: otherProjectId,
      })).threadId,
    );
    assert.deepEqual(
      [git.thread.worktreePath, harness.createWorktree.mock.calls[0]?.[0]?.cwd],
      ["/other-repo-worktrees/feature", "/other-repo"],
    );
    assert.deepEqual(claimed, [scratch.thread.id]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("launches from stable with the fetched commit and remote PR base", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "launch-remote-base-" });
    const [cwd, remote, wt] = [
      paths.join(dir, "repo"),
      paths.join(dir, "remote.git"),
      paths.join(dir, "wt"),
    ];
    yield* fs.makeDirectory(cwd);
    const git = yield* initGitRepo(cwd, "stable");
    const cmd = (at: string, args: string[]) =>
      git.execute({ operation: "launch-test", cwd: at, args });
    const localHead = (yield* cmd(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    for (const args of [
      ["init", "--bare", remote],
      ["remote", "add", "upstream", remote],
      ["push", "-u", "upstream", "stable:release"],
      ["commit", "--allow-empty", "-m", "advance"],
      ["push", "upstream", "stable:release"],
    ])
      yield* cmd(cwd, args);
    const remoteHead = (yield* cmd(cwd, ["rev-parse", "HEAD"])).stdout.trim();
    yield* cmd(cwd, ["reset", "--hard", localHead]);
    yield* cmd(cwd, ["update-ref", "-d", "refs/remotes/upstream/release"]);
    const setupStarted = yield* Deferred.make<void>();
    const harness = makeHarness({
      hasCommit: ({ refName }) =>
        cmd(cwd, ["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      git: {
        resolveWorktreeBaseRemote: (i) => git.resolveWorktreeBaseRemote({ ...i, cwd }),
        hasRefNamed: () => Effect.succeed(false),
        listLocalBranchNames: () => git.listLocalBranchNames(cwd),
      },
      fetchWorktreeBaseCommit: (i) => git.fetchWorktreeBaseCommit({ ...i, cwd }),
      createWorktree: (i, o) => git.createWorktree({ ...i, cwd, path: wt }, o),
      runSetup: () =>
        Deferred.succeed(setupStarted, undefined).pipe(Effect.as({ status: "no-script" as const })),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const workspace = {
        type: "worktree" as const,
        baseRef: "stable",
        branch: "feature",
        startFromOrigin: true,
      };
      yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: workspace });
      const launched = yield* launches.launch(
        launchInput("remote-base", "remote-base", undefined, workspace),
      );
      yield* Deferred.await(setupStarted);
      assert.equal(
        (yield* (yield* ThreadManagement.ThreadManagementService).getThreadProjection(
          launched.threadId,
        )).thread.worktreePath,
        wt,
      );
      assert.equal((yield* cmd(wt, ["rev-parse", "HEAD"])).stdout.trim(), remoteHead);
      const baseRef = (yield* git.getReviewDiffPreview({ cwd: wt })).sources.find(
        (s) => s.kind === "branch-range",
      )!.baseRef;
      assert.equal(
        (yield* cmd(wt, ["rev-parse", `${baseRef}^{commit}`])).stdout.trim(),
        remoteHead,
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerGit("launch-remote-git-"))),
);

it.effect.each(["fails", "is stopped again during retry"] as const)(
  "holds the queue until retry when workspace preparation %s",
  (ending) =>
    Effect.gen(function* () {
      const fetchEntered = yield* Deferred.make<void>();
      const allowFetch = yield* Deferred.make<void>();
      let fetchFailures = 1;
      const harness = makeHarness({
        fetchWorktreeBaseCommit: () =>
          fetchFailures-- <= 0
            ? Effect.succeed({ commitSha: "sha", remoteRefName: "origin/main" })
            : Deferred.succeed(fetchEntered, undefined).pipe(
                Effect.andThen(Deferred.await(allowFetch)),
                Effect.andThen(Effect.fail(gitErr("fetch", project.workspaceRoot))),
              ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const launched = yield* launches.launch(
          launchInput(`qs-${ending}`, `qs-${ending}`, "First", worktreeStrategy),
        );
        yield* Deferred.await(fetchEntered);
        assert.equal(
          (yield* sendTo(`qs-fu-${ending}`, launched.threadId, "Queued")).delivery,
          "queued",
        );
        if (ending === "fails") yield* Deferred.succeed(allowFetch, undefined);
        else
          yield* threads.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("qs-int"),
            threadId: launched.threadId,
            runId: launched.projection.runs[0]!.id,
          });
        const held = yield* awaitRunStoredEvent(
          launched.threadId,
          (s) => s.event.type === "run.updated" && s.event.payload.queueHeld === true,
        );
        assert.deepEqual([held.runs.at(-1)?.status, held.thread.worktreePath], ["queued", null]);
        if (ending === "fails")
          assert.deepEqual(
            [harness.createWorktree.mock.calls.length, harness.runSetup.mock.calls.length],
            [0, 0],
          );
        const firstRunId = launched.projection.runs[0]!.id;
        if (ending === "is stopped again during retry") {
          const release = yield* (yield* WorktreeSetupTracker.WorktreeSetupTracker).holdWorkspace(
            launched.threadId,
          );
          const retry = yield* launches
            .retryPreparation({
              commandId: CommandId.make("qs-r2"),
              threadId: launched.threadId,
              runId: firstRunId,
            })
            .pipe(Effect.flip, Effect.forkScoped({ startImmediately: true }));
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("qs-s2"),
            threadId: launched.threadId,
          });
          assert.include(
            String((yield* Fiber.join(retry)).cause),
            "Workspace preparation retry was stopped",
          );
          yield* release;
        }
        yield* launches.retryPreparation({
          commandId: CommandId.make("retry"),
          threadId: launched.threadId,
          runId: firstRunId,
        });
        const retried = yield* awaitRunStoredEvent(
          launched.threadId,
          (s) =>
            s.commandId === "retry:release" &&
            s.event.type === "run.updated" &&
            s.event.payload.id === firstRunId &&
            s.event.payload.status === "starting",
        );
        assert.isTrue(
          retried.thread.worktreePath !== null && retried.runs.at(-1)?.queueHeld === false,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("keeps the first message from starting during blocking worktree setup", () =>
  Effect.gen(function* () {
    const setupStarted = yield* Deferred.make<void>();
    const finishSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: ({ worktreePath }) =>
        Effect.succeed({
          status: "started",
          scriptId: "p",
          scriptName: "P",
          scriptCommand: "node",
          terminalId: "t",
          cwd: worktreePath,
          async: false,
          completion: Deferred.succeed(setupStarted, undefined).pipe(
            Effect.andThen(Deferred.await(finishSetup)),
            Effect.as({ exitCode: 0, durationMs: 0 }),
          ),
        }),
    });
    yield* Effect.gen(function* () {
      const { threadId } = yield* (yield* ThreadLaunch.ThreadLaunchService).launch({
        ...launchInput("empty-wt", "empty-wt", undefined, plainWt),
        createdBy: "agent",
        creationSource: "mcp",
      });
      yield* Deferred.await(setupStarted);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sendTo("during", threadId, "Use"))));
      yield* Deferred.succeed(finishSetup, undefined);
      yield* (yield* WorktreeSetupTracker.WorktreeSetupTracker).awaitWorkspaceRelease(threadId);
      yield* sendTo("after", threadId, "Use");
      assert.equal(
        (yield* (yield* ThreadManagement.ThreadManagementService).getThreadProjection(threadId))
          .runs[0]?.status,
        "starting",
      );
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("blocks the project checkout after an empty worktree fails, including a restart", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "wt-intent-" });
    const databaseLayer = sqliteLayerAt(dir, path);
    const input = {
      ...launchInput("ef", "ef", undefined, {
        type: "worktree" as const,
        baseRef: "main",
        branch: "feature/retry",
      }),
      reuseExistingThread: true,
    };
    const before = makeHarness({
      databaseLayer,
      createWorktree: ({ cwd }) => Effect.fail(gitErr("createWorktree", cwd, "fatal")),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      yield* launches.launch(launchInput("ef-root", input.threadId));
      yield* launches.launch(input);
      yield* (yield* WorktreeSetupTracker.WorktreeSetupTracker).awaitWorkspaceRelease(
        input.threadId,
      );
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sendTo("ef-b", input.threadId, "Start"))));
    }).pipe(Effect.provide(before.layer));
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(sendTo("ef-a", input.threadId, "Start"))));
      yield* launches.launch(input);
      yield* (yield* WorktreeSetupTracker.WorktreeSetupTracker).awaitWorkspaceRelease(
        input.threadId,
      );
      yield* sendTo("ef-ok", input.threadId, "Start");
      yield* sendTo("ef-ok", input.threadId, "Start");
      const ready = yield* (yield* ThreadManagement.ThreadManagementService).getThreadProjection(
        input.threadId,
      );
      assert.deepEqual(
        [ready.thread.worktreePath, ready.runs.length],
        ["/repo-worktrees/feature", 1],
      );
    }).pipe(Effect.provide(makeHarness({ databaseLayer }).layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("replays an accepted launch after the project disables the instance", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const input = launchInput("retry-dis", "retry-dis", "Hello");
    const first = yield* launches.launch(input);
    yield* disableProvider();
    assert.deepEqual(
      [(yield* launches.launch(input)).threadId, (yield* launches.launch(input)).resumed],
      [first.threadId, true],
    );
    assert.equal(
      (yield* launches.launch(launchInput("fresh-dis", "fresh-dis", "Hello")).pipe(Effect.flip))
        ._tag,
      "ThreadManagementProviderInstanceDisabledError",
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("an agent's launch never starts work above the modes it asks for", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const created = yield* launches.launch(launchInput("narrowed", "narrowed"));
    const failed = yield* launches
      .launch({
        ...launchInput("narrowed", "narrowed", "Run"),
        runtimeMode: "approval-required",
        interactionMode: "plan",
        createdBy: "agent",
        creationSource: "mcp",
      })
      .pipe(Effect.flip);
    assert.deepInclude(failed, { _tag: "ThreadLaunchError", operation: "dispatch-message" });
    assert.lengthOf(
      (yield* (yield* ThreadManagement.ThreadManagementService).getThreadProjection(
        created.threadId,
      )).runs,
      0,
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("bounds concurrent first launches to one thread per command", () =>
  Effect.gen(function* () {
    const setupEntered = yield* Deferred.make<void>();
    const allowSetup = yield* Deferred.make<void>();
    const harness = makeHarness({
      runSetup: () =>
        Deferred.succeed(setupEntered, undefined).pipe(
          Effect.andThen(Deferred.await(allowSetup)),
          Effect.as({ status: "no-script" as const }),
        ),
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId: _unused, ...rest } = launchInput(
        "concurrent-alloc",
        "unused",
        "Race",
        plainWt,
      );
      const results = yield* Effect.all(
        [launches.launch(rest).pipe(Effect.exit), launches.launch(rest).pipe(Effect.exit)],
        { concurrency: "unbounded" },
      );
      const threadId = results.find(Exit.isSuccess)!.value.threadId;
      for (const r of results) {
        if (Exit.isFailure(r))
          assert.equal(
            Cause.findErrorOption(r.cause).pipe(Option.getOrThrow)._tag,
            "ThreadLaunchError",
          );
        assert.equal((yield* launches.launch(rest)).threadId, threadId);
      }
      assert.lengthOf(
        yield* (yield* ThreadManagement.ThreadManagementService).listProjectThreads({
          projectId,
          includeSubagents: false,
        }),
        1,
      );
      yield* Deferred.await(setupEntered);
      assert.equal(harness.runSetup.mock.calls.length, 1);
      yield* Deferred.succeed(allowSetup, undefined);
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("shared intake preserves durable attachment bytes after a lost launch result", () => {
  const harness = makeHarness();
  const layerFiles = ServerConfig.layerTest(process.cwd(), { prefix: "che-message-intake-" }).pipe(
    Layer.provideMerge(DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer))),
  );
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const attachment: ChatAttachment = {
      type: "image",
      id: ChatAttachmentId.make(createPendingAttachmentId()!),
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 4,
    };
    const pendingPath = resolveAttachmentPath({
      attachmentsDir: config.attachmentsDir,
      attachment,
    })!;
    yield* fs.makeDirectory(config.attachmentsDir, { recursive: true });
    yield* fs.writeFile(pendingPath, new Uint8Array([1, 2, 3, 4]));
    const input = {
      ...launchInput("intake-launch", "intake-thread"),
      initialMessage: {
        messageId: MessageId.make("intake-first"),
        text: "First [file](che-context://v1/file/intake-file)",
        context: {
          version: 1 as const,
          records: [
            {
              version: 1 as const,
              contextId: ComposerContextId.make("intake-file"),
              kind: "file" as const,
              label: attachment.name,
              attachmentId: attachment.id,
              name: attachment.name,
              mimeType: attachment.mimeType,
              sizeBytes: attachment.sizeBytes,
            },
          ],
        },
        attachments: [attachment],
      },
    };
    const failed = yield* ThreadMessageIntake.launchThread(input).pipe(
      Effect.provideService(ThreadLaunch.ThreadLaunchService, {
        ...launches,
        launch: (req) =>
          launches.launch(req).pipe(
            Effect.andThen(
              new ThreadLaunch.ThreadLaunchError({
                operation: "create-thread",
                commandId: req.commandId,
                projectId,
                cause: "lost result",
              }),
            ),
          ),
      }),
      Effect.flip,
    );
    assert.equal(failed._tag, "ThreadLaunchError");
    const stored = (yield* threads.getThreadProjection(input.threadId)).messages[0]!;
    assert.isDefined(stored.context);
    assert.equal(
      (stored.context.records[0] as { attachmentId: string }).attachmentId,
      stored.attachments[0]?.id,
    );
    assert.deepEqual(
      yield* fs.readFile(
        resolveAttachmentPath({
          attachmentsDir: config.attachmentsDir,
          attachment: stored.attachments[0]!,
        })!,
      ),
      new Uint8Array([1, 2, 3, 4]),
    );
    const claimedFiles = Effect.map(fs.readDirectory(config.attachmentsDir), (files) =>
      files.filter((n) => !n.startsWith("pending-")),
    );
    assert.deepEqual(
      [
        (yield* ThreadMessageIntake.launchThread(input)).projection.messages[0]?.id,
        (yield* claimedFiles).length,
      ],
      [stored.id, 1],
    );
    yield* dispatchIntakeCommand({
      type: "message.dispatch",
      commandId: CommandId.make("intake-2"),
      threadId: input.threadId,
      messageId: MessageId.make("intake-2"),
      text: "Second",
      attachments: [attachment],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
    });
    const queuedRun = (yield* threads.getThreadProjection(input.threadId)).runs.find(
      (r) => r.userMessageId === "intake-2",
    )!;
    const beforeReject = (yield* claimedFiles).length;
    assert.equal(
      (yield* dispatchIntakeCommand({
        type: "queued-run.edit",
        commandId: CommandId.make("intake-rej"),
        threadId: input.threadId,
        runId: queuedRun.id,
        text: "",
        attachments: [attachment],
      }).pipe(Effect.flip))._tag,
      "OrchestratorCommandRejectedError",
    );
    assert.lengthOf(yield* claimedFiles, beforeReject);
    assert.deepEqual(yield* fs.readFile(pendingPath), new Uint8Array([1, 2, 3, 4]));
  }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerFiles)));
});

it.live(
  "a thread started through a link below full access gets no worktree from a project's layout command",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launch = (name: string, access: "full-access" | "auto-accept-edits") =>
          launches
            .launch({
              ...launchInput(`l:${name}`, `t:${name}`, "Start", {
                type: "worktree",
                baseRef: "main",
                branch: `feature/${name}`,
              }),
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: { sessionId: "mcp:linked", label: "Laptop", access },
            })
            .pipe(Effect.flatMap((l) => preparationSettled(l.threadId)));
        const limited = yield* launch("limited", "auto-accept-edits");
        assert.deepEqual(
          [limited.runs[0]?.status, limited.thread.worktreePath, yield* ran],
          ["failed", null, ""],
        );
        yield* launches.retryPreparation({
          commandId: CommandId.make("l:limited:r"),
          threadId: limited.thread.id,
          runId: limited.runs[0]!.id,
        });
        yield* preparationSettled(limited.thread.id, 2);
        const emptyId = ThreadId.make("t:limited-empty");
        yield* createThread(emptyId, "le:c", {
          createdBy: "agent",
          linkOrigin: { sessionId: "mcp:linked", label: "Laptop", access: "auto-accept-edits" },
        });
        yield* launches.launch({
          ...launchInput("le", emptyId, "Start", {
            type: "worktree",
            baseRef: "main",
            branch: "feature/le",
          }),
          reuseExistingThread: true,
        });
        assert.deepEqual(
          [(yield* preparationSettled(emptyId)).runs[0]?.status, yield* ran],
          ["failed", ""],
        );
        assert.deepEqual(
          [(yield* launch("full", "full-access")).runs[0]?.status, yield* ran],
          ["starting", "create\n"],
        );
      }),
    ),
);

it.live(
  "an agent's launch runs a project's approved layout command only when the thread that asked is in Full access",
  () =>
    withLayoutProject(({ ran }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const asker = (name: string, runtimeMode: "full-access" | "auto") =>
          createThread(ThreadId.make(`asker:${name}`), `asker:${name}`, { runtimeMode }).pipe(
            Effect.as(ThreadId.make(`asker:${name}`)),
          );
        const launch = (
          name: string,
          runtimeMode: "full-access" | "auto",
          senderThreadId?: ThreadId,
        ) => {
          const input = launchInput(`l:${name}`, `t:${name}`, "Start", {
            type: "worktree",
            baseRef: "main",
            branch: `feature/${name}`,
          });
          return launches
            .launch({
              ...input,
              runtimeMode,
              initialMessage: {
                ...input.initialMessage!,
                ...(senderThreadId === undefined ? {} : { senderThreadId }),
              },
              createdBy: "agent",
              creationSource: "mcp",
            })
            .pipe(Effect.flatMap((l) => preparationSettled(l.threadId)));
        };
        assert.equal((yield* launch("unnamed", "auto")).runs[0]?.status, "failed");
        const below = yield* launch("below", "full-access", yield* asker("below", "auto"));
        assert.equal(below.runs[0]?.status, "failed");
        yield* launches.retryPreparation({
          commandId: CommandId.make("below:r"),
          threadId: below.thread.id,
          runId: below.runs[0]!.id,
        });
        yield* preparationSettled(below.thread.id, 2);
        assert.equal(
          (yield* launch("gone", "full-access", ThreadId.make("asker:gone"))).runs[0]?.status,
          "failed",
        );
        assert.equal(yield* ran, "");
        assert.deepEqual(
          [
            (yield* launch("above", "auto", yield* asker("above", "full-access"))).runs[0]?.status,
            yield* ran,
          ],
          ["starting", "create\n"],
        );
      }),
    ),
);

it.effect(
  "a worktree launch runs the project's setup script only with project command permission",
  () => {
    const harness = makeHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launch = (
        name: string,
        runtimeMode: "full-access" | "approval-required",
        access?: "auto-accept-edits" | "full-access",
      ) =>
        launches
          .launch({
            ...launchInput(`l:${name}`, `t:${name}`, "Start", {
              type: "worktree",
              baseRef: "main",
              branch: `feature/${name}`,
            }),
            runtimeMode,
            createdBy: "agent",
            creationSource: "mcp",
            ...(access === undefined
              ? {}
              : { linkOrigin: { sessionId: "mcp:linked", label: "Laptop", access } }),
          })
          .pipe(
            Effect.tap((l) => preparationSettled(l.threadId)),
            Effect.flatMap((l) => tracker.get(l.threadId)),
            Effect.map((s) => s?.stages.find((st) => st.id === "setup-script")?.status),
          );
      assert.deepEqual(
        [
          yield* launch("sup", "approval-required"),
          yield* launch("lim", "full-access", "auto-accept-edits"),
          harness.runSetup.mock.calls.length,
        ],
        ["skipped", "skipped", 0],
      );
      yield* launch("full", "full-access", "full-access");
      assert.equal(harness.runSetup.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.live.each(["side chat", "independent launch"] as const)(
  "cancels task folder setup with %s",
  (concurrent) => {
    const state: TaskFoldersTestState = {
      workspaceRoot: "/unset",
      trackedFolders: [],
      thread: null,
    };
    const vcsLayer = layerGit("che-launch-folders-");
    const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
      Layer.provide(vcsLayer),
      Layer.orDie,
    );
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = yield* GitVcsDriver.GitVcsDriver;
      const shop = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "che-launch-folders-" }),
      );
      const repos = [path.join(shop, "api"), path.join(shop, "web")];
      for (const folder of repos) {
        yield* fs.makeDirectory(folder);
        yield* initGitRepo(folder);
      }
      state.workspaceRoot = shop;
      state.trackedFolders = repos.map((folder) => ({ path: folder, name: path.basename(folder) }));
      const entered = yield* Deferred.make<void>();
      const parentId = ThreadId.make("thread:task-folder");
      const harness = makeHarness({
        taskFolders: layerTaskFolders,
        runSetup: ({ threadId }) =>
          threadId === parentId
            ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed({ status: "no-script" }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const taskFolders = yield* TaskFolders.TaskFolders;
        const launched = yield* launches.launch(
          launchInput("l:tf", parentId, "Start", {
            type: "worktree",
            baseRef: "main",
            branch: "feature/launch",
          }),
        );
        yield* Deferred.await(entered);
        const taskFolder = (yield* taskFolders.find(
          (yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath!,
        ))!;
        assert.sameMembers(
          taskFolder.repositories.map((r) => r.repositoryPath),
          repos,
        );
        if (concurrent === "independent launch") {
          const checkoutPath = taskFolder.repositories[0]!.worktreePath;
          const sentinel = path.join(checkoutPath, "sentinel.txt");
          yield* launches.launch(
            launchInput("existing-checkout", "existing-checkout", undefined, {
              type: "existing_worktree",
              worktreePath: checkoutPath,
            }),
          );
          yield* fs.writeFileString(sentinel, "edit");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal(yield* fs.readFileString(sentinel), "edit");
          return;
        }
        assert.equal(
          (yield* forkSideChat(threads, launched.threadId, "during").pipe(Effect.flip))._tag,
          "OrchestratorDispatchError",
        );
        assert.isTrue(yield* tracker.cancel(launched.threadId));
        assert.isNull((yield* threads.getThreadProjection(launched.threadId)).thread.worktreePath);
        assert.isFalse(yield* fs.exists(taskFolder.root));
        for (const folder of repos)
          assert.equal(
            (yield* git.execute({
              operation: "launch-test",
              cwd: folder,
              args: ["branch", "--list", "feature/launch"],
            })).stdout.trim(),
            "",
          );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(vcsLayer), Effect.scoped);
  },
);

it.effect(
  "deletes a claimed worktree's branch when setup is cancelled before checkout returns",
  () =>
    Effect.gen(function* () {
      const claimed = yield* Deferred.make<void>();
      const harness = makeHarness({
        createWorktree: (_i, opts) =>
          (opts?.progress?.onWorktreeClaimed?.("/repo-worktrees/feature") ?? Effect.void).pipe(
            Effect.andThen(Deferred.succeed(claimed, undefined)),
            Effect.andThen(Effect.never),
          ),
      });
      yield* Effect.gen(function* () {
        const launched = yield* (yield* ThreadLaunch.ThreadLaunchService).launch(
          launchInput("cancel-claimed", "cancel-claimed", "Start", plainWt),
        );
        yield* Deferred.await(claimed);
        assert.isTrue(
          yield* (yield* WorktreeSetupTracker.WorktreeSetupTracker).cancel(launched.threadId),
        );
        assert.equal(harness.removeWorktree.mock.calls[0]?.[0].path, "/repo-worktrees/feature");
        assert.equal(
          harness.deleteLocalBranch.mock.calls[0]?.[0].refName,
          harness.createWorktree.mock.calls[0]?.[0].newRefName,
        );
      }).pipe(Effect.provide(harness.layer));
    }),
);

it.effect("starts the agent of a new worktree thread only after its branch is renamed", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const allow = yield* Deferred.make<void>();
    const releasedAtRename = yield* Deferred.make<boolean>();
    let releaseEffects: Effect.Effect<ReadonlyArray<unknown>> = Effect.succeed([]);
    const harness = makeHarness({
      generateBranchName: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(allow)),
          Effect.as({ branch: "generated-branch" }),
        ),
      renameBranch: (i) =>
        Effect.suspend(() => releaseEffects).pipe(
          Effect.flatMap((e) => Deferred.succeed(releasedAtRename, e.length > 0)),
          Effect.as({ branch: i.newBranch }),
        ),
    });
    yield* Effect.gen(function* () {
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const input = launchInput("release-after-rename", "release-after-rename", "Start", plainWt);
      releaseEffects = outbox
        .listByCommandId(CommandId.make(`${input.commandId}:release`))
        .pipe(Effect.orDie);
      const launched = yield* (yield* ThreadLaunch.ThreadLaunchService).launch(input);
      yield* Deferred.await(started);
      yield* tracker.stream(launched.threadId).pipe(
        Stream.filter(
          (s) =>
            s?.stages.some((st) => st.id === "setup-script" && st.status === "skipped") === true,
        ),
        Stream.runHead,
      );
      yield* Deferred.succeed(allow, undefined);
      assert.isFalse(yield* Deferred.await(releasedAtRename));
    }).pipe(Effect.provide(harness.layer));
  }),
);

it.effect("refuses a worktree in a non-Git project before checking base", () => {
  const harness = makeHarness({ git: { repositoryRoot: () => Effect.succeed(null) } });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    assert.instanceOf(
      yield* launches
        .checkWorktreeBase({
          projectId,
          workspaceStrategy: { type: "worktree", baseRef: "origin/master", startFromOrigin: true },
        })
        .pipe(Effect.flip),
      ThreadLaunch.ThreadLaunchNotRepositoryError,
    );
    yield* launches.checkWorktreeBase({ projectId, workspaceStrategy: { type: "root" } });
    yield* launches.checkWorktreeBase({
      projectId,
      workspaceStrategy: { type: "existing_worktree", worktreePath: "/existing-worktree" },
    });
  }).pipe(Effect.provide(harness.layer));
});

it.effect("refuses a new worktree whose base ref is missing", () => {
  const harness = makeHarness({
    hasCommit: ({ refName }) => Effect.succeed(refName === "HEAD"),
    fetchWorktreeBaseCommit: () => Effect.succeed(null),
    git: {
      resolveWorktreeBaseRemote: () => Effect.succeed({ remoteName: "origin", branchName: "main" }),
      hasRefNamed: () => Effect.succeed(false),
    },
  });
  return Effect.gen(function* () {
    assert.deepInclude(
      yield* (yield* ThreadLaunch.ThreadLaunchService)
        .checkWorktreeBase({
          projectId,
          workspaceStrategy: { type: "worktree", baseRef: "che/renamed", startFromOrigin: false },
        })
        .pipe(Effect.flip),
      { _tag: "ThreadLaunchBaseRefError", projectId, baseRef: "che/renamed" },
    );
  }).pipe(Effect.provide(harness.layer));
});

it.effect("refuses a new worktree whose explicit branch already exists", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "launch-branch-exists-" });
    const cwd = `${dir}/repo`;
    const temp = "checode/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
    yield* fs.makeDirectory(cwd);
    const git = yield* initGitRepo(cwd);
    const cmd = (args: string[]) => git.execute({ operation: "launch-test", cwd, args });
    for (const args of [
      ["branch", "feature/idle"],
      ["branch", temp],
      ["tag", "refs/heads/feature/tagged"],
      ["worktree", "add", "-b", "feature/taken", `${dir}/taken`],
    ])
      yield* cmd(args);
    const harness = makeHarness({
      hasCommit: ({ refName }) =>
        cmd(["rev-parse", "--verify", `${refName}^{commit}`]).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ),
      git: { listLocalBranchNames: () => git.listLocalBranchNames(cwd) },
    });
    yield* Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const check = (branch: string, baseRef = "main") =>
        launches
          .checkWorktreeBase({
            projectId,
            workspaceStrategy: { type: "worktree", baseRef, branch },
          })
          .pipe(
            Effect.match({
              onSuccess: () => [branch, "accepted"],
              onFailure: (e) => [branch, e._tag],
            }),
          );
      assert.deepEqual(
        yield* Effect.forEach(
          ["feature/idle", "feature/taken", temp, "feature/fresh", "feature/tagged"],
          (b) => check(b),
        ),
        [
          ["feature/idle", "ThreadLaunchBranchExistsError"],
          ["feature/taken", "ThreadLaunchBranchExistsError"],
          [temp, "ThreadLaunchBranchExistsError"],
          ["feature/fresh", "accepted"],
          ["feature/tagged", "accepted"],
        ],
      );
      assert.deepEqual(yield* check("feature/taken", ":/initial"), [
        "feature/taken",
        "ThreadLaunchBranchExistsError",
      ]);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.provide(layerGit("launch-branch-exists-"))),
);
