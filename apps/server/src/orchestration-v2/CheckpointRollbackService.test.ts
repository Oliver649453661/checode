import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  PlanId,
  ProjectId,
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
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ServerSettings from "../serverSettings.ts";
import { withTurnStartReservation, withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { resolveCodexRollbackTurnCount } from "./Adapters/CodexAdapterV2.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const makeRollbackLayer = (input: {
  readonly worktreesDir?: string;
  readonly projectWorkspaceRoot?: string;
  readonly gitWorkflow?: Partial<GitWorkflow.GitWorkflowService["Service"]>;
  readonly checkpoints: Partial<CheckpointService.CheckpointServiceV2Shape>;
  readonly eventSink?: Partial<EventSink.EventSinkV2Shape>;
  readonly projectionStore: Partial<ProjectionStore.ProjectionStoreV2Shape>;
  readonly sessions: Partial<ProviderSessionManager.ProviderSessionManagerV2["Service"]>;
  readonly runtimePolicy: Partial<RuntimePolicy.RuntimePolicyV2Shape>;
}) =>
  CheckpointRollbackService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        NodeServices.layer,
        layerNoTaskFolders,
        IdAllocator.layer,
        ServerSettings.layerTest(),
        Layer.mock(ServerConfig.ServerConfig)({
          worktreesDir: input.worktreesDir ?? "/synthetic-worktrees",
        } as never),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({
              workspaceRoot: input.projectWorkspaceRoot ?? "/nonexistent/che-rollback-project",
            } as never),
        }),
        Layer.mock(GitWorkflow.GitWorkflowService)(input.gitWorkflow ?? {}),
        Layer.mock(CheckpointService.CheckpointServiceV2)(input.checkpoints),
        Layer.mock(EventSink.EventSinkV2)(input.eventSink ?? {}),
        Layer.mock(ProjectionStore.ProjectionStoreV2)(input.projectionStore),
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)(input.sessions),
        Layer.mock(RuntimePolicy.RuntimePolicyV2)(input.runtimePolicy),
      ),
    ),
  );

it.effect("rejects a non-ready checkpoint before opening a session or restoring files", () => {
  const threadId = ThreadId.make("thread:rollback-non-ready");
  const providerThreadId = ProviderThreadId.make("provider-thread:rollback-non-ready");
  const providerSessionId = ProviderSessionId.make("provider-session:rollback-non-ready");
  const checkpointId = CheckpointId.make("checkpoint:rollback-non-ready");
  const scopeId = CheckpointScopeId.make("checkpoint-scope:rollback-non-ready");
  const providerInstanceId = ProviderInstanceId.make("provider_rollback_non_ready");
  const readEntered = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  let touched = false;
  let projection = {
    thread: {
      worktreePath: process.cwd(),
      activeProviderThreadId: providerThreadId,
      modelSelection: { instanceId: providerInstanceId, model: "test-model" },
      deletedAt: null,
    },
    providerThread: { id: providerThreadId, providerSessionId, providerInstanceId },
    checkpoint: { id: checkpointId, scopeId, status: "ready", appRunOrdinal: 0 },
    scope: { id: scopeId, cwd: process.cwd() },
  } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
  const testLayer = makeRollbackLayer({
    checkpoints: {
      discardRepositorySnapshots: () => Effect.void,
      restore: () =>
        Effect.sync(() => {
          touched = true;
        }),
    },
    projectionStore: {
      getThread: () => Deferred.succeed(readEntered, undefined).pipe(Effect.as(projection.thread)),
      getCheckpointRollbackContext: () => Effect.succeed(projection),
      getShellSnapshot: () =>
        Effect.succeed({
          schemaVersion: 1,
          snapshotSequence: 0,
          threads: [],
          archivedThreads: [],
        }),
    },
    sessions: {
      open: () =>
        Effect.sync(() => {
          touched = true;
          return {} as never;
        }),
    },
    runtimePolicy: {
      resolve: () =>
        Effect.sync(() => {
          touched = true;
          return {} as never;
        }),
    },
  });
  return Effect.gen(function* () {
    const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
    const holder = yield* withWorkspaceLease(process.cwd(), Deferred.await(release)).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    const rollback = yield* service
      .execute({ threadId, providerThreadId, checkpointId, scopeId })
      .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(readEntered);
    projection = {
      ...projection,
      checkpoint: { ...projection.checkpoint!, status: "stale" },
    };
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);
    const error = yield* Fiber.join(rollback);
    assert.equal(error.reason, "rollback-target-invalid");
    assert.isFalse(touched);
  }).pipe(Effect.provide(testLayer));
});

it.effect.each([
  { order: "cleanup-first", restoreFiles: true },
  { order: "rollback-first", restoreFiles: true },
  { order: "cleanup-first", restoreFiles: false, unmanaged: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true },
  { order: "cleanup-first", restoreFiles: false, leavesFolder: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, shared: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, createFails: true },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, provider: "reused" },
  { order: "cleanup-first", restoreFiles: true, leavesFolder: true, provider: "reconciled" },
])("locks rollback with %s", (row) =>
  Effect.gen(function* () {
    const { order, restoreFiles, unmanaged, leavesFolder, shared, createFails, provider } = row;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-rollback-" }),
    );
    const worktreesDir = path.join(workspaceRoot, "worktrees");
    const worktreePath = unmanaged
      ? path.join(workspaceRoot, "elsewhere", "feature")
      : path.join(worktreesDir, "repo", "feature");
    yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
    const threadId = ThreadId.make("rollback-worktree");
    const projectId = ProjectId.make("rollback-worktree-project");
    const providerThreadId = ProviderThreadId.make("rollback-worktree-provider-thread");
    const providerSessionId = ProviderSessionId.make("rollback-worktree-provider-session");
    const providerInstanceId = ProviderInstanceId.make(
      provider === undefined ? "rollback-worktree-provider-instance" : "grok",
    );
    const driver = ProviderDriverKind.make(provider === undefined ? "codex" : "grok");
    const registeredDrivers = new Map<string, string>([
      ["rollback-worktree-provider-instance", "codex"],
      ...(provider === "reused" ? [["grok", "cursor"] as const] : []),
      ...(provider === "reconciled" ? [["grok", "grok"] as const] : []),
    ]);
    const checkpointId = CheckpointId.make("rollback-worktree-checkpoint");
    const scopeId = CheckpointScopeId.make("rollback-worktree-scope");
    const release = Deferred.makeUnsafe<void>();
    const openEntered = Deferred.makeUnsafe<void>();
    const calls: string[] = [];
    let cleanupEntered = false;
    const projection = {
      thread: {
        id: threadId,
        projectId,
        worktreePath,
        branch: "feature/rollback",
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "test-model" },
        deletedAt: null,
      },
      providerThread: { id: providerThreadId, providerSessionId, providerInstanceId, driver },
      providerSession: undefined,
      checkpoint: { id: checkpointId, scopeId, status: "ready", appRunOrdinal: 0 },
      scope: { id: scopeId, cwd: worktreePath },
      runsToRollback: [],
      targetAttempt: undefined,
      rolledBackAttemptIds: [],
      staleCheckpoints: [],
      rootNodes: [],
      providerTurns: [],
    } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
    const testLayer = makeRollbackLayer({
      worktreesDir,
      projectWorkspaceRoot: workspaceRoot,
      gitWorkflow: {
        pruneWorktrees: () => Effect.sync(() => calls.push("prune")),
        createWorktree: () =>
          Effect.gen(function* () {
            calls.push("create");
            if (provider === "reconciled") registeredDrivers.set("grok", "cursor");
            if (createFails) return yield* Effect.die(new Error("the branch is gone"));
            yield* fileSystem
              .makeDirectory(path.join(worktreePath, ".git"), { recursive: true })
              .pipe(Effect.orDie);
            return {} as never;
          }),
      },
      checkpoints: {
        discardRepositorySnapshots: () => Effect.void,
        restore: () =>
          Effect.gen(function* () {
            assert.isTrue(
              yield* fileSystem.exists(path.join(worktreePath, ".git")).pipe(Effect.orDie),
            );
            calls.push("files");
          }),
      },
      eventSink: {
        write: () =>
          Effect.sync(() => {
            calls.push("projection");
            return [];
          }),
      },
      projectionStore: {
        getThread: () => Effect.succeed(projection.thread),
        getCheckpointRollbackContext: () => Effect.succeed(projection),
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: shared
              ? [
                  {
                    id: ThreadId.make("rollback-worktree-sharer"),
                    projectId,
                    worktreePath,
                    deletedAt: null,
                    lineage: {},
                  },
                ]
              : [],
            archivedThreads: [],
          } as never),
        getCheckpointContext: () => Effect.succeed({ checkpointScopes: [] } as never),
        getThreadProviderContext: () => Effect.succeed({ providerSessions: [] } as never),
      },
      sessions: {
        checkCompatible: (input) =>
          registeredDrivers.get(input.instanceId) === input.expectedDriver
            ? Effect.void
            : Effect.fail(
                new ProviderSessionManager.ProviderSessionOpenError({
                  instanceId: input.instanceId,
                  providerSessionId: input.providerSessionId,
                }),
              ),
        open: (input) =>
          Effect.gen(function* () {
            if (!(yield* fileSystem.exists(worktreePath).pipe(Effect.orDie))) {
              return yield* new ProviderWorkspaceMissingError({ threadId, cwd: worktreePath });
            }
            if (registeredDrivers.get(input.modelSelection.instanceId) !== input.expectedDriver) {
              return yield* new ProviderSessionManager.ProviderSessionOpenError({
                instanceId: input.modelSelection.instanceId,
                providerSessionId: input.providerSessionId,
              });
            }
            calls.push("session");
            yield* Deferred.succeed(openEntered, undefined);
            if (order === "rollback-first") yield* Deferred.await(release);
            return {} as never;
          }),
      },
      runtimePolicy: {
        resolve: ({ thread }) => Effect.succeed({ cwd: thread.worktreePath } as never),
      },
    });
    yield* Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const cleanupEffect = withWorkspaceLease(
        worktreePath,
        Effect.gen(function* () {
          cleanupEntered = true;
          if (order === "cleanup-first") yield* Deferred.await(release);
          yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
          if (leavesFolder) {
            yield* fileSystem.makeDirectory(worktreePath);
            yield* fileSystem.writeFileString(path.join(worktreePath, "unsaved.txt"), "keep");
          }
          calls.push("cleanup");
        }),
      );
      const cleanup =
        order === "cleanup-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      const rollback = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles })
        .pipe(Effect.forkChild({ startImmediately: true }));
      if (order === "cleanup-first") assert.deepEqual(calls, []);
      if (order === "rollback-first") yield* Deferred.await(openEntered);
      const laterCleanup =
        order === "rollback-first"
          ? yield* cleanupEffect.pipe(Effect.forkChild({ startImmediately: true }))
          : undefined;
      if (order === "rollback-first") assert.isFalse(cleanupEntered);
      yield* Deferred.succeed(release, undefined);
      if (cleanup !== undefined) yield* Fiber.join(cleanup);
      if (unmanaged || shared) {
        const error = yield* Fiber.join(rollback).pipe(Effect.flip);
        assert.equal(error._tag, "CheckpointRollbackExecutionError");
        assert.deepEqual(calls, ["cleanup"]);
        if (shared) {
          assert.equal(error.reason, "shared-workspace");
          assert.isTrue(yield* fileSystem.exists(path.join(worktreePath, "unsaved.txt")));
        }
        return;
      }
      if (provider !== undefined) {
        const error = yield* Fiber.join(rollback).pipe(Effect.flip);
        assert.equal(error._tag, "CheckpointRollbackExecutionError");
        assert.deepEqual(
          calls,
          provider === "reconciled" ? ["cleanup", "prune", "create"] : ["cleanup"],
        );
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktreePath, "unsaved.txt")),
          "keep",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(path.dirname(worktreePath)), ["feature"]);
        return;
      }
      if (createFails) {
        yield* Fiber.join(rollback).pipe(Effect.exit);
        assert.deepEqual(calls, ["cleanup", "prune", "create"]);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktreePath, "unsaved.txt")),
          "keep",
        );
        assert.deepEqual(yield* fileSystem.readDirectory(path.dirname(worktreePath)), ["feature"]);
        return;
      }
      yield* Fiber.join(rollback);
      if (laterCleanup !== undefined) yield* Fiber.join(laterCleanup);
      const rollbackCalls = restoreFiles
        ? ["session", "files", "projection"]
        : ["session", "projection"];
      const recreates = !leavesFolder || restoreFiles;
      assert.deepEqual(
        calls,
        order === "cleanup-first"
          ? ["cleanup", ...(recreates ? ["prune", "create"] : []), ...rollbackCalls]
          : [...rollbackCalls, "cleanup"],
      );
      if (!recreates) {
        assert.isTrue(yield* fileSystem.exists(path.join(worktreePath, "unsaved.txt")));
      }
      assert.isFalse(
        (yield* fileSystem.readDirectory(path.dirname(worktreePath))).some((entry) =>
          entry.startsWith(".che-replaced-"),
        ),
      );
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("holds turn starts inside the worktree during rollback file restore", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspaceRoot = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-rollback-reservation-" }),
    );
    const worktreesDir = path.join(workspaceRoot, "worktrees");
    const worktreePath = path.join(worktreesDir, "repo", "feature");
    yield* fileSystem.makeDirectory(path.join(worktreePath, ".git"), { recursive: true });
    const threadId = ThreadId.make("rollback-reservation");
    const providerThreadId = ProviderThreadId.make("rollback-reservation-provider-thread");
    const providerInstanceId = ProviderInstanceId.make("rollback-reservation-provider");
    const checkpointId = CheckpointId.make("rollback-reservation-checkpoint");
    const scopeId = CheckpointScopeId.make("rollback-reservation-scope");
    const release = Deferred.makeUnsafe<void>();
    const openEntered = Deferred.makeUnsafe<void>();
    const restoreEntered = Deferred.makeUnsafe<void>();
    const releaseRestore = Deferred.makeUnsafe<void>();
    const calls: string[] = [];
    const projection = {
      thread: {
        id: threadId,
        projectId: ProjectId.make("rollback-reservation-project"),
        worktreePath,
        branch: "feature/rollback-reservation",
        activeProviderThreadId: providerThreadId,
        modelSelection: { instanceId: providerInstanceId, model: "test-model" },
        deletedAt: null,
      },
      providerThread: {
        id: providerThreadId,
        providerSessionId: ProviderSessionId.make("rollback-reservation-session"),
        providerInstanceId,
      },
      providerSession: undefined,
      checkpoint: { id: checkpointId, scopeId, status: "ready", appRunOrdinal: 0 },
      scope: { id: scopeId, cwd: worktreePath },
      runsToRollback: [],
      targetAttempt: undefined,
      rolledBackAttemptIds: [],
      staleCheckpoints: [],
      rootNodes: [],
      providerTurns: [],
    } as unknown as ProjectionStore.ProjectionCheckpointRollbackContext;
    const testLayer = makeRollbackLayer({
      worktreesDir,
      projectWorkspaceRoot: workspaceRoot,
      checkpoints: {
        discardRepositorySnapshots: () => Effect.void,
        restore: () =>
          Deferred.succeed(restoreEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRestore)),
            Effect.andThen(Effect.sync(() => calls.push("files"))),
          ),
      },
      eventSink: { write: () => Effect.succeed([]) },
      projectionStore: {
        getThread: () => Effect.succeed(projection.thread),
        getCheckpointRollbackContext: () => Effect.succeed(projection),
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [],
            archivedThreads: [],
          }),
      },
      sessions: {
        open: () =>
          Deferred.succeed(openEntered, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({} as never),
          ),
      },
      runtimePolicy: { resolve: () => Effect.succeed({ cwd: worktreePath } as never) },
    });
    yield* Effect.gen(function* () {
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2;
      const rollback = yield* service
        .execute({ threadId, providerThreadId, checkpointId, scopeId, restoreFiles: true })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(openEntered);
      const turnStart = yield* withTurnStartReservation(
        FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
        path,
        path.join(worktreePath, "packages", "app"),
        Effect.sync(() => calls.push("turn start")),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      assert.deepEqual(calls, []);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(restoreEntered);
      assert.deepEqual(calls, []);
      yield* Deferred.succeed(releaseRestore, undefined);
      yield* Fiber.join(turnStart);
      yield* Fiber.join(rollback);
      assert.deepEqual(calls, ["files", "turn start"]);
    }).pipe(Effect.provide(testLayer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const seedRollbackHistory = Effect.gen(function* () {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make("rollback-history");
  const providerThreadId = ProviderThreadId.make("rollback-history-provider");
  const providerSessionId = ProviderSessionId.make("rollback-history-session");
  const providerInstanceId = ProviderInstanceId.make("codex");
  const driver = ProviderDriverKind.make("codex");
  const modelSelection = { instanceId: providerInstanceId, model: "test" };
  const scopeId = CheckpointScopeId.make("rollback-history-root");
  const otherScopeId = CheckpointScopeId.make("rollback-history-child");
  const repositoryScopeId = CheckpointScopeId.make("rollback-history-repository");
  const runId = (ordinal: number) => RunId.make(`rollback-history-run-${ordinal}`);
  const nodeId = (ordinal: number) => NodeId.make(`rollback-history-node-${ordinal}`);
  const attemptId = (ordinal: number) => RunAttemptId.make(`rollback-history-attempt-${ordinal}`);
  const turnId = (ordinal: number) => ProviderTurnId.make(`rollback-history-turn-${ordinal}`);
  const checkpointId = (ordinal: number) =>
    CheckpointId.make(`rollback-history-checkpoint-${ordinal}`);
  type EventInput<Event = OrchestrationV2DomainEvent> = Event extends OrchestrationV2DomainEvent
    ? Omit<Event, "id" | "occurredAt" | "threadId">
    : never;
  let sequence = 0;
  const apply = (event: EventInput) =>
    store.apply({
      ...event,
      id: EventId.make(`rollback-history-event-${sequence++}`),
      threadId,
      occurredAt: now,
    } as OrchestrationV2DomainEvent);
  yield* apply({
    type: "thread.created",
    payload: {
      id: threadId,
      createdBy: "user",
      creationSource: "web",
      projectId: ProjectId.make("rollback-history-project"),
      title: "Rollback history",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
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
      providerSessionId,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle" as const,
      firstRunOrdinal: 1,
      lastRunOrdinal: 6,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  });
  for (const id of [scopeId, otherScopeId]) {
    yield* apply({
      type: "checkpoint-scope.created",
      payload: {
        id,
        threadId,
        runId: runId(1),
        nodeId: nodeId(1),
        parentScopeId: id === scopeId ? null : scopeId,
        providerThreadId,
        kind: id === scopeId ? "root_run" : "subagent",
        ordinalWithinParent: 0,
        advancesAppRunCount: id === scopeId,
        cwd: process.cwd(),
        createdAt: now,
      },
    });
  }
  const statuses = [
    "completed",
    "completed",
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
  ] as const;
  for (const [index, status] of statuses.entries()) {
    const ordinal = index + 1;
    yield* apply({
      type: "run.created",
      payload: {
        id: runId(ordinal),
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: MessageId.make(`rollback-history-message-${ordinal}`),
        rootNodeId: nodeId(ordinal),
        activeAttemptId: attemptId(ordinal),
        status,
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        checkpointId: checkpointId(ordinal),
        contextHandoffId: null,
      },
    });
    yield* apply({
      type: "node.updated",
      payload: {
        id: nodeId(ordinal),
        threadId,
        runId: runId(ordinal),
        parentNodeId: null,
        rootNodeId: nodeId(ordinal),
        kind: "root_turn",
        status,
        countsForRun: true,
        providerThreadId,
        providerTurnId: turnId(ordinal),
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: scopeId,
        startedAt: now,
        completedAt: now,
      },
    });
    for (const attemptOrdinal of ordinal === 7 ? [6.5, 7] : [ordinal]) {
      yield* apply({
        type: "run-attempt.created",
        runId: runId(ordinal),
        payload: {
          id: attemptId(attemptOrdinal),
          runId: runId(ordinal),
          attemptOrdinal: attemptOrdinal === ordinal ? 2 : 1,
          rootNodeId: nodeId(ordinal),
          providerInstanceId,
          providerThreadId,
          providerTurnId: turnId(attemptOrdinal),
          reason: "initial",
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      yield* apply({
        type: "provider-turn.updated",
        payload: {
          id: turnId(attemptOrdinal),
          providerThreadId,
          nodeId: nodeId(ordinal),
          runAttemptId: attemptId(attemptOrdinal),
          nativeTurnRef: { driver, nativeId: `native-turn-${attemptOrdinal}`, strength: "strong" },
          ordinal: attemptOrdinal * 2,
          status: status === "rolled_back" ? "completed" : status,
          startedAt: now,
          completedAt: now,
        },
      });
    }
  }
  yield* apply({
    type: "provider-turn.updated",
    payload: {
      id: turnId(2.5),
      providerThreadId,
      nodeId: nodeId(2),
      runAttemptId: attemptId(2),
      nativeTurnRef: { driver, nativeId: "native-turn-2-continuation", strength: "strong" },
      ordinal: 5,
      status: "completed",
      startedAt: now,
      completedAt: now,
    },
  });
  for (let ordinal = 0; ordinal <= 8; ordinal++) {
    yield* apply({
      type: "checkpoint.captured",
      payload: {
        id: checkpointId(ordinal),
        threadId,
        scopeId: ordinal === 8 ? otherScopeId : scopeId,
        runId: ordinal === 0 ? null : runId(Math.min(ordinal, 7)),
        nodeId: nodeId(Math.max(1, Math.min(ordinal, 7))),
        parentCheckpointId: null,
        ordinalWithinScope: ordinal,
        appRunOrdinal: ordinal === 0 ? null : ordinal,
        ref: CheckpointRef.make(`refs/che/rollback-history/${ordinal}`),
        status: ordinal === 7 ? "stale" : "ready",
        files: [],
        capturedAt: now,
      },
    });
  }
  yield* apply({
    type: "checkpoint-scope.created",
    payload: {
      id: repositoryScopeId,
      threadId,
      runId: runId(2),
      nodeId: nodeId(2),
      parentScopeId: scopeId,
      providerThreadId,
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
      cwd: process.cwd(),
      label: "api",
      repositoryPath: process.cwd(),
      createdAt: now,
    },
  });
  for (const ordinal of [2, 4]) {
    yield* apply({
      type: "checkpoint.captured",
      payload: {
        id: CheckpointId.make(`rollback-history-repository-checkpoint-${ordinal}`),
        threadId,
        scopeId: repositoryScopeId,
        runId: runId(ordinal),
        nodeId: nodeId(ordinal),
        parentCheckpointId: null,
        ordinalWithinScope: ordinal,
        appRunOrdinal: null,
        ref: CheckpointRef.make(`refs/che/rollback-history/repository/${ordinal}`),
        status: "ready",
        files: [],
        capturedAt: now,
      },
    });
  }

  const rollbackCounts: number[] = [];
  const restored: CheckpointId[] = [];
  const deletedRefs: CheckpointId[] = [];
  const discardedRepositoryOrdinals: number[] = [];
  const committed: OrchestrationV2DomainEvent[] = [];
  const serviceLayer = makeRollbackLayer({
    checkpoints: {
      restore: ({ targets }) =>
        Effect.sync(() => {
          restored.push(
            ...targets.map((target) => checkpointId(target.checkpoint.ordinalWithinScope)),
          );
        }),
      deleteStaleRefs: ({ checkpoints }) =>
        Effect.sync(() => {
          deletedRefs.push(...checkpoints.map((checkpoint) => checkpoint.id));
        }),
      discardRepositorySnapshots: ({ ordinals }) =>
        Effect.sync(() => {
          discardedRepositoryOrdinals.push(...ordinals);
        }),
    },
    eventSink: {
      write: ({ events }) =>
        Effect.gen(function* () {
          for (const event of events) yield* store.apply(event);
          committed.push(...events);
          return [];
        }).pipe(
          Effect.mapError(
            (cause) => new EventSink.EventSinkWriteError({ eventCount: events.length, cause }),
          ),
        ),
    },
    projectionStore: store,
    sessions: {
      open: () =>
        Effect.succeed({
          rollbackThread: (input: ProviderAdapter.ProviderAdapterV2RollbackThreadInput) =>
            Effect.gen(function* () {
              rollbackCounts.push(yield* resolveCodexRollbackTurnCount(input));
              return { providerThread: input.providerThread };
            }),
        } as never),
    },
    runtimePolicy: { resolve: () => Effect.succeed({} as never) },
  });
  const rollback = (ordinal: number, restoreFiles?: boolean) =>
    CheckpointRollbackService.CheckpointRollbackServiceV2.use((service) =>
      service.execute({
        threadId,
        providerThreadId,
        scopeId,
        checkpointId: checkpointId(ordinal),
        ...(restoreFiles === undefined ? {} : { restoreFiles }),
      }),
    ).pipe(Effect.provide(serviceLayer));

  return {
    store,
    now,
    threadId,
    runId,
    nodeId,
    checkpointId,
    rollback,
    rollbackCounts,
    restored,
    deletedRefs,
    discardedRepositoryOrdinals,
    repositoryScopeId,
    committed,
  };
});

const layerProjections = ProjectionStore.layer.pipe(
  Layer.provide(NodeCrypto.layerDigest),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.layer(layerProjections)("rollback history reads", (it) => {
  it.effect("rolls back later terminal runs despite obsolete unrelated SQLite payloads", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const sql = yield* SqlClient.SqlClient;
      const { threadId, runId, nodeId, checkpointId } = history;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, run_id, node_id, provider_thread_id, provider_turn_id,
        parent_item_id, ordinal, type, status, updated_at, payload_json
      ) VALUES ('rollback-obsolete-transcript', ${threadId}, ${runId(1)}, ${nodeId(1)},
        NULL, NULL, NULL, 1, 'assistant_message', 'completed', ${DateTime.formatIso(history.now)},
        '{"obsolete":"transcript"}')`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{"obsolete":"run"}' WHERE run_id = ${runId(1)}`;
      yield* sql`UPDATE orchestration_v2_projection_nodes SET payload_json = '{"obsolete":"node"}' WHERE node_id = ${nodeId(1)}`;
      yield* sql`UPDATE orchestration_v2_projection_checkpoints
        SET payload_json = json_set(payload_json, '$.files', 'obsolete file summary')
        WHERE checkpoint_id IN (${checkpointId(0)}, ${checkpointId(1)}, ${checkpointId(7)}, ${checkpointId(8)})`;
      assert.equal(
        (yield* Effect.exit(history.store.getThreadProjection(threadId)))._tag,
        "Failure",
      );

      yield* history.rollback(2);

      assert.deepEqual(history.rollbackCounts, [4]);
      assert.deepEqual(history.restored, [checkpointId(2)]);
      assert.sameMembers(history.deletedRefs, [3, 4, 5, 6].map(checkpointId));
      const runs = yield* sql<{ status: string }>`
        SELECT status FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} ORDER BY ordinal`;
      assert.deepEqual(
        runs.map((run) => run.status),
        [
          "completed",
          "completed",
          "rolled_back",
          "rolled_back",
          "rolled_back",
          "rolled_back",
          "rolled_back",
        ],
      );
      assert.deepEqual(history.discardedRepositoryOrdinals, [3, 4, 5, 6]);
    }),
  );

  it.effect("retires the task list and proposed plan of a rolled-back run", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const { threadId, runId, nodeId, store, now } = history;
      const applyPlan = (
        payload: Extract<OrchestrationV2DomainEvent, { type: "plan.updated" }>["payload"],
      ) =>
        store.apply({
          type: "plan.updated",
          id: EventId.make(`rollback-history-plan-event-${payload.id}`),
          threadId,
          ...(payload.runId === null ? {} : { runId: payload.runId }),
          nodeId: payload.nodeId,
          occurredAt: now,
          payload,
        });
      yield* applyPlan({
        id: PlanId.make("kept-tasks"),
        threadId,
        runId: runId(1),
        nodeId: nodeId(1),
        status: "active",
        kind: "todo_list",
        steps: [{ id: "kept", text: "Kept", status: "completed" }],
      });
      yield* applyPlan({
        id: PlanId.make("discarded-tasks"),
        threadId,
        runId: runId(3),
        nodeId: nodeId(3),
        status: "active",
        kind: "todo_list",
        steps: [{ id: "discarded", text: "Discarded", status: "running" }],
      });
      yield* applyPlan({
        id: PlanId.make("discarded-plan"),
        threadId,
        runId: runId(3),
        nodeId: nodeId(3),
        status: "active",
        kind: "proposed_plan",
        markdown: "# Discarded plan",
      });
      assert.isTrue((yield* store.getThreadShell(threadId))?.hasActionableProposedPlan);
      yield* history.rollback(2, false);
      const { plans } = yield* store.getThreadRecords(threadId, ["plans"]);
      assert.deepEqual(
        plans.map((plan) => [plan.id, plan.status]),
        [
          ["discarded-plan", "superseded"],
          ["discarded-tasks", "superseded"],
          ["kept-tasks", "active"],
        ],
      );
      assert.isFalse((yield* store.getThreadShell(threadId))?.hasActionableProposedPlan);
    }),
  );

  it.effect("rewinds to a run whose snapshot capture failed and across repeated rewinds", () =>
    Effect.gen(function* () {
      const history = yield* seedRollbackHistory;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_checkpoints
        SET status = 'error', payload_json = json_set(payload_json, '$.status', 'error')
        WHERE checkpoint_id = ${history.checkpointId(2)}`;
      yield* history.rollback(2, false);
      assert.deepEqual(history.rollbackCounts, [4]);
      assert.deepEqual(history.restored, []);

      yield* history.rollback(0);
      yield* history.rollback(0);
      assert.deepEqual(history.rollbackCounts, [4, 3]);
      assert.sameMembers(history.deletedRefs, [1, 3, 4, 5, 6].map(history.checkpointId));
      const records = yield* history.store.getThreadRecords(history.threadId, [
        "runs",
        "nodes",
        "checkpoints",
      ]);
      assert.isTrue(records.runs.every((run) => run.status === "rolled_back"));
      assert.isTrue(records.nodes.every((node) => node.status === "rolled_back"));
      assert.sameMembers(
        records.checkpoints
          .filter((checkpoint) => checkpoint.status === "ready")
          .map((checkpoint) => checkpoint.id),
        [history.checkpointId(0), history.checkpointId(8)],
      );
    }),
  );
});
