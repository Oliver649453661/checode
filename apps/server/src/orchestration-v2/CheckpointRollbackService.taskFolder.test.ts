import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  layerTaskFoldersWithGit,
  taskFoldersTestProjectId as projectId,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointCaptureService from "./CheckpointCaptureService.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const threadId = ThreadId.make("thread:task-folder-rewind");
const providerThreadId = ProviderThreadId.make("pt:task-folder-rewind");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "test" };
const branch = "feature/rewind";

interface State extends TaskFoldersTestState {
  readonly committed: Array<OrchestrationV2DomainEvent>;
}

const layerFor = (state: State) => {
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const config = yield* ServerConfig.ServerConfig;
      const real = path.join(
        yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "che-rw-" })),
        "real",
      );
      yield* fs.makeDirectory(real);
      return { ...config, worktreesDir: real };
    }),
  ).pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "che-rw-" })),
    Layer.provide(layerNode),
  );
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provideMerge(layerConfig),
    Layer.provideMerge(layerNode),
  );
  const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(Layer.provide(layerGit));
  const layerProjections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  const layerProjects = Layer.mock(ProjectStore.ProjectStoreV2)({ get: () => Effect.succeedNone });
  const layerCheckpointStore = CheckpointStore.layer.pipe(
    Layer.provide(
      VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer.pipe(Layer.provide(layerNode)))),
    ),
    Layer.provide(layerNode),
  );
  const layerCheckpoints = CheckpointService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        layerNode,
        layerCheckpointStore,
        WorkspaceFolders.layer.pipe(
          Layer.provide(Layer.mergeAll(layerProjects, layerTaskFolders, layerGit)),
        ),
      ),
    ),
  );
  const layerEventSink = Layer.effect(
    EventSink.EventSinkV2,
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const record = (events: ReadonlyArray<OrchestrationV2DomainEvent>) =>
        Effect.forEach(events, (e) => store.apply(e), { discard: true }).pipe(
          Effect.andThen(
            Effect.sync(() => state.committed.splice(0, state.committed.length, ...events)),
          ),
          Effect.orDie,
        );
      type Written = { readonly events: ReadonlyArray<OrchestrationV2DomainEvent> };
      return {
        commitCommand: (i: Written) => record(i.events).pipe(Effect.as({ committed: true })),
        write: (i: Written) => record(i.events).pipe(Effect.as([])),
      } as never;
    }),
  ).pipe(Layer.provide(layerProjections));
  const layerWorkflow = Layer.unwrap(
    Effect.gen(function* () {
      const git = yield* GitVcsDriver.GitVcsDriver;
      return Layer.mock(GitWorkflow.GitWorkflowService)({
        createWorktree: git.createWorktree,
        pruneWorktrees: git.pruneWorktrees,
      });
    }),
  ).pipe(Layer.provide(layerGit));
  return Layer.mergeAll(
    layerGit,
    layerTaskFolders,
    layerProjections,
    layerCheckpoints,
    IdAllocator.layer,
    CheckpointCaptureService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerCheckpoints,
          layerEventSink,
          IdAllocator.layer,
          layerProjections,
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
    CheckpointRollbackService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerCheckpoints,
          layerEventSink,
          layerWorkflow,
          IdAllocator.layer,
          layerProjections,
          layerProjects,
          layerTaskFolders,
          layerConfig,
          layerNode,
          ServerSettings.layerTest(),
          ThreadCommandExecutor.layer,
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
            checkCompatible: () => Effect.void,
            open: () =>
              Effect.succeed({
                rollbackThread: (i: { readonly providerThread: unknown }) =>
                  Effect.succeed({ providerThread: i.providerThread }),
              } as never),
          }),
          Layer.mock(RuntimePolicy.RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
        ),
      ),
    ),
  );
};

const withThread = <A, E>(
  projectIsRepository: boolean,
  test: (
    t: Effect.Success<ReturnType<typeof makeThread>>,
  ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof layerFor>>>,
) => {
  const state: State = { workspaceRoot: "/unset", trackedFolders: [], thread: null, committed: [] };
  return makeThread(state, projectIsRepository).pipe(
    Effect.flatMap(test),
    Effect.provide(layerFor(state)),
    Effect.scoped,
  );
};

const makeThread = Effect.fn(function* (state: State, projectIsRepository: boolean) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const checkpoints = yield* CheckpointService.CheckpointServiceV2;
  const capture = yield* CheckpointCaptureService.CheckpointCaptureServiceV2;
  const rollbacks = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const now = yield* DateTime.now;
  const tmp = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-rw-" }),
  );
  const run = (cwd: string, ...args: ReadonlyArray<string>) =>
    git.execute({ operation: "rw-test", cwd, args }).pipe(
      Effect.map((r) => r.stdout.trim()),
      Effect.orDie,
    );
  const write = (file: string, contents: string) =>
    fileSystem
      .makeDirectory(path.dirname(file), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(file, contents)), Effect.orDie);
  const read = (file: string) =>
    fileSystem.readFileString(file).pipe(Effect.orElseSucceed(() => null));
  const initRepo = Effect.fnUntraced(function* (folder: string) {
    yield* write(path.join(folder, "README.md"), "start\n");
    yield* run(folder, "init", "-b", "main");
    yield* run(folder, "config", "user.email", "rw@example.test");
    yield* run(folder, "config", "user.name", "Rewind");
    yield* run(folder, "add", ".");
    yield* run(folder, "commit", "-m", "initial");
  });
  const shop = path.join(tmp, "shop");
  yield* write(path.join(shop, "AGENTS.md"), "rules\n");
  if (projectIsRepository) yield* initRepo(shop);
  yield* initRepo(path.join(shop, "api"));
  yield* initRepo(path.join(tmp, "web"));
  state.workspaceRoot = shop;
  state.trackedFolders = [
    { path: path.join(shop, "api"), name: "api" },
    { path: path.join(tmp, "web"), name: "web" },
  ];
  const plan = yield* taskFolders.plan({ projectId });
  const { taskFolder } = yield* taskFolders
    .create({
      plan: plan!,
      branch,
      projectStart: { refName: "main", baseRefName: "main" },
      startFromOrigin: false,
      projectCommands: "permitted",
    })
    .pipe(Effect.provide(TestClock.layer()));
  const worktreePath = taskFolder.projectPath;
  const folders = {
    shop: worktreePath,
    api: path.join(worktreePath, "api"),
    web: path.join(taskFolder.root, "web"),
  };
  const rootScope = yield* checkpoints.prepareRootRunScope({
    threadId,
    runId: RunId.make("run:1"),
    rootNodeId: NodeId.make("node:1"),
    providerThreadId,
    cwd: worktreePath,
    createdAt: now,
  });
  let seq = 0;
  type EventInput<E = OrchestrationV2DomainEvent> = E extends OrchestrationV2DomainEvent
    ? Omit<E, "id" | "occurredAt" | "threadId">
    : never;
  const apply = (event: EventInput) =>
    store
      .apply({
        ...event,
        id: EventId.make(`ev:${seq++}`),
        threadId,
        occurredAt: now,
      } as OrchestrationV2DomainEvent)
      .pipe(Effect.orDie);
  yield* apply({
    type: "thread.created",
    payload: {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId,
      title: "Rewind",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch,
      worktreePath,
      activeProviderThreadId: providerThreadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  yield* apply({
    type: "provider-thread.updated",
    payload: {
      id: providerThreadId,
      driver,
      providerInstanceId,
      providerSessionId: ProviderSessionId.make("ps"),
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  yield* apply({ type: "checkpoint-scope.created", payload: rootScope });

  const turn = Effect.fnUntraced(function* (ordinal: number, edits: Effect.Effect<void>) {
    const runId = RunId.make(`run:${ordinal}`);
    const nodeId = NodeId.make(`node:${ordinal}`);
    const attemptId = RunAttemptId.make(`att:${ordinal}`);
    const turnId = ProviderTurnId.make(`turn:${ordinal}`);
    yield* apply({
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`m:${ordinal}`),
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "waiting",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    });
    yield* apply({
      type: "node.updated",
      payload: {
        id: nodeId,
        threadId,
        runId,
        parentNodeId: null,
        rootNodeId: nodeId,
        kind: "root_turn",
        status: "waiting",
        countsForRun: true,
        providerThreadId,
        providerTurnId: turnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: rootScope.id,
        startedAt: now,
        completedAt: null,
      },
    });
    yield* apply({
      type: "run-attempt.created",
      runId,
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId: turnId,
        reason: "initial",
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* apply({
      type: "provider-turn.updated",
      payload: {
        id: turnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: `nt:${ordinal}`, strength: "strong" },
        ordinal,
        status: "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    yield* checkpoints
      .captureBaseline({
        scope: rootScope,
        ordinalWithinScope: ordinal - 1,
        thread: { projectId, worktreePath },
      })
      .pipe(Effect.orDie);
    yield* edits;
    yield* capture.execute({ threadId, runId, scopeId: rootScope.id }).pipe(Effect.orDie);
  });
  const rewind = Effect.fnUntraced(function* (ordinal: number, requestId?: CommandId) {
    const checkpointId = yield* ids.allocate
      .checkpoint({ checkpointScopeId: rootScope.id, name: String(ordinal) })
      .pipe(Effect.orDie);
    yield* rollbacks.execute({
      threadId,
      providerThreadId,
      checkpointId,
      scopeId: rootScope.id,
      ...(requestId === undefined ? {} : { requestId }),
    });
  });
  const records = store
    .getThreadRecords(threadId, ["runs", "checkpoints", "checkpointScopes"])
    .pipe(Effect.orDie);
  return { path, fileSystem, run, write, read, folders, taskFolder, turn, rewind, records, apply };
});

it.live("rewinds project and tracked repos, and restores a task folder removed by cleanup", () =>
  withThread(true, (t) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder, fileSystem } = t;
      const f = (k: keyof typeof folders) => path.join(folders[k], "a.txt");
      yield* t.turn(
        1,
        Effect.all([write(f("shop"), "1"), write(f("api"), "1"), write(f("web"), "1")]),
      );
      yield* t.turn(
        2,
        Effect.all([write(f("shop"), "2"), write(f("api"), "2"), write(f("web"), "2")]),
      );
      yield* t.rewind(1);
      assert.deepEqual(yield* Effect.all([read(f("shop")), read(f("api")), read(f("web"))]), [
        "1",
        "1",
        "1",
      ]);
      assert.equal(yield* t.run(folders.api, "rev-parse", "--abbrev-ref", "HEAD"), branch);

      const taskFolders = yield* TaskFolders.TaskFolders;
      yield* taskFolders.remove({
        root: taskFolder.root,
        force: true,
        forget: false,
        projectCommands: "permitted",
      });
      assert.isFalse(yield* fileSystem.exists(taskFolder.root));
      yield* t.rewind(1);
      assert.deepEqual(yield* Effect.all([read(f("api")), read(f("web"))]), ["1", "1"]);
    }),
  ),
);

it.live("names unrestored repositories when a baseline is lost", () =>
  withThread(false, (t) =>
    Effect.gen(function* () {
      const { path, folders, write, read } = t;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      yield* t.turn(1, write(path.join(folders.api, "a.txt"), "1"));
      yield* t.turn(2, write(path.join(folders.api, "a.txt"), "2"));
      yield* t.turn(3, write(path.join(folders.web, "a.txt"), "3"));
      const { checkpoints, checkpointScopes } = yield* t.records;
      const web = checkpointScopes.find((s) => s.label === "web")!;
      const baseline = checkpoints.find((c) => c.scopeId === web.id && c.runId === null)!;
      yield* t.apply({
        type: "checkpoint.captured",
        nodeId: baseline.nodeId,
        payload: { ...baseline, status: "missing" },
      });
      const requestId = CommandId.make("cmd:unrestored");
      yield* t.rewind(1, requestId);
      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["1", "3"],
      );
      assert.deepEqual((yield* store.getThread(threadId)).rollbackUnrestored, {
        requestId,
        repositories: ["web"],
      });
    }),
  ),
);

it.live("rolls back restored folders when a later folder restore fails", () =>
  withThread(true, (t) =>
    Effect.gen(function* () {
      const { path, folders, write, read, taskFolder } = t;
      const edit = (c: string) =>
        Effect.all([
          write(path.join(folders.shop, "a.txt"), c),
          write(path.join(folders.api, "a.txt"), c),
          write(path.join(folders.web, "a.txt"), c),
        ]);
      yield* t.turn(1, edit("1"));
      yield* t.turn(2, edit("2"));
      const last = taskFolder.repositories.at(-1)!.worktreePath;
      yield* write(
        path.resolve(last, yield* t.run(last, "rev-parse", "--git-path", "index.lock")),
        "",
      );
      assert.equal((yield* t.rewind(1).pipe(Effect.flip)).reason, "unexpected-failure");
      assert.deepEqual(
        yield* Effect.all([
          read(path.join(folders.shop, "a.txt")),
          read(path.join(folders.api, "a.txt")),
          read(path.join(folders.web, "a.txt")),
        ]),
        ["2", "2", "2"],
      );
      assert.deepEqual(
        (yield* t.records).runs.toSorted((a, b) => a.ordinal - b.ordinal).map((r) => r.status),
        ["completed", "completed"],
      );
    }),
  ),
);
