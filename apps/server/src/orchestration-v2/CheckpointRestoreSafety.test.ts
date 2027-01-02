import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isCheckpointRestoreIsolated } from "./CheckpointRestoreSafety.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import { CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { ProjectionStoreV2, type ProjectionCheckpointRollbackContext } from "./ProjectionStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { layerNoTaskFolders } from "./ProviderTurnStartService.testkit.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

it.effect.each(["nested", "provider", "sibling", "conversation"] as const)(
  "preserves overlapping workspace files, owner=%s",
  (owner) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "che-v2-restore-" });
      const cwd = path.join(parent, "worktree");
      const nested = path.join(cwd, "nested");
      const sibling = path.join(parent, "worktree2");
      yield* fs.makeDirectory(nested, { recursive: true });
      yield* fs.makeDirectory(sibling);
      const otherFile = path.join(nested, "other-thread.txt");
      yield* fs.writeFileString(otherFile, "other work");
      const threadId = ThreadId.make("cur");
      const projectId = ProjectId.make("proj");
      const ptId = ProviderThreadId.make("pt");
      const cpId = CheckpointId.make("cp");
      const scopeId = CheckpointScopeId.make("scope");
      const calls: string[] = [];
      const pt = {
        id: ptId,
        providerSessionId: ProviderSessionId.make("s"),
        providerInstanceId: ProviderInstanceId.make("i"),
        nativeThreadRef: { nativeId: "n" },
      };
      const other = {
        id: ThreadId.make("other"),
        projectId,
        deletedAt: null,
        lineage: {
          parentThreadId: null,
          relationshipToParent: null,
          rootThreadId: ThreadId.make("other"),
        },
        worktreePath: owner === "conversation" ? parent : owner === "nested" ? nested : sibling,
      };
      const proj = {
        thread: {
          id: threadId,
          projectId,
          worktreePath: cwd,
          activeProviderThreadId: ptId,
          modelSelection: { instanceId: "i", model: "test" },
          deletedAt: null,
        },
        providerThread: pt,
        providerTurns: [],
        rootNodes: [],
        rolledBackAttemptIds: [],
        staleCheckpoints: [],
        checkpoint: {
          id: cpId,
          scopeId,
          status: "ready",
          runId: null,
          ordinalWithinScope: 0,
          appRunOrdinal: null,
        },
        scope: { id: scopeId, cwd },
        runsToRollback: [{ id: "later", ordinal: 1, status: "completed", rootNodeId: null }],
      } as unknown as ProjectionCheckpointRollbackContext;
      const layer = CheckpointRollbackService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(ServerConfig.ServerConfig)({ worktreesDir: "/synthetic" } as never),
            ServerSettings.layerTest(),
            ThreadCommandExecutor.layer,
            IdAllocator.layer,
            layerNoTaskFolders,
            Layer.mock(GitWorkflowService.GitWorkflowService)({}),
            Layer.mock(ProjectStore.ProjectStoreV2)({
              get: () => Effect.succeedSome({ workspaceRoot: parent } as never),
            }),
            Layer.mock(ProjectionStoreV2)({
              getThread: () => Effect.succeed(proj.thread),
              getCheckpointRollbackContext: () => Effect.succeed(proj),
              getShellSnapshot: () =>
                Effect.succeed({
                  schemaVersion: 1,
                  snapshotSequence: 0,
                  threads: [other] as never,
                  archivedThreads: [],
                }),
              getCheckpointContext: () =>
                Effect.succeed({ runs: [], checkpoints: [], checkpointScopes: [] }),
              getThreadProviderContext: () =>
                Effect.succeed({
                  thread: other as never,
                  providerThreads: [],
                  providerSessions:
                    owner === "provider"
                      ? ([
                          {
                            cwd: nested,
                            status: "running",
                            capabilities: {
                              sessions: { supportsMultipleProviderThreadsPerSession: false },
                            },
                          },
                        ] as never)
                      : [],
                }),
            }),
            Layer.mock(CheckpointServiceV2)({
              discardRepositorySnapshots: () => Effect.void,
              restore: () =>
                Effect.sync(() => calls.push("files")).pipe(
                  Effect.andThen(fs.remove(otherFile).pipe(Effect.orDie)),
                ),
            }),
            Layer.mock(EventSinkV2)({ write: () => Effect.succeed([]) }),
            Layer.mock(ProviderSessionManagerV2)({
              open: () =>
                Effect.succeed({
                  rollbackThread: () =>
                    Effect.sync(() => (calls.push("provider"), { providerThread: pt })),
                } as never),
            }),
            Layer.mock(RuntimePolicyV2)({ resolve: () => Effect.succeed({} as never) }),
          ),
        ),
      );
      const service = yield* CheckpointRollbackService.CheckpointRollbackServiceV2.pipe(
        Effect.provide(layer),
      );
      const restoreFiles = owner !== "conversation";
      if (owner === "nested" || owner === "provider") {
        assert.equal(
          (yield* service
            .execute({
              threadId,
              providerThreadId: ptId,
              checkpointId: cpId,
              scopeId,
              restoreFiles,
            })
            .pipe(Effect.flip)).reason,
          "shared-workspace",
        );
        assert.equal(yield* fs.readFileString(otherFile), "other work");
      } else {
        yield* service.execute({
          threadId,
          providerThreadId: ptId,
          checkpointId: cpId,
          scopeId,
          restoreFiles,
        });
        assert.deepEqual(calls, restoreFiles ? ["provider", "files"] : ["provider"]);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("counts symlinked task-folder repository worktrees as shared", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-v2-restore-tf-" }),
    );
    const real = path.join(parent, "real", "task");
    const named = path.join(parent, "linked", "task");
    yield* fileSystem.makeDirectory(path.join(real, "shop"), { recursive: true });
    yield* fileSystem.makeDirectory(path.join(real, "web"));
    yield* fileSystem.symlink(path.join(parent, "real"), path.join(parent, "linked"));
    const other = {
      id: ThreadId.make("other"),
      projectId: ProjectId.make("p"),
      deletedAt: null,
      worktreePath: path.join(real, "web"),
      activeRunId: null,
      lineage: {},
    };
    const check = (repositories: ReadonlyArray<string>) =>
      isCheckpointRestoreIsolated(
        { id: ThreadId.make("cur"), worktreePath: path.join(named, "shop") },
        { cwd: path.join(real, "shop") },
        {
          repositories: repositories.map((worktreePath) => ({
            repositoryPath: "/tracked/web",
            worktreePath,
            name: "web",
          })),
        },
        {
          fileSystem,
          path,
          projections: {
            getShellSnapshot: () => Effect.succeed({ threads: [other], archivedThreads: [] }),
            getCheckpointContext: () => Effect.succeed({ checkpointScopes: [] }),
            getThreadProviderContext: () => Effect.succeed({ providerSessions: [] }),
          } as never,
          projects: {} as never,
        },
      );
    assert.isTrue(yield* check([]));
    assert.isFalse(yield* check([path.join(named, "web")]));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "completed child", isolated: true },
  { name: "running child", isolated: false },
  { name: "missing task record", isolated: false },
  { name: "grandchild through fork", isolated: false },
  { name: "cyclic ancestry", isolated: false },
] as const)("parent file restore with $name: $isolated", ({ name, isolated }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const worktreePath = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "che-restore-child-",
    });
    const parentId = ThreadId.make("p");
    const childId = ThreadId.make("c");
    const ancId = ThreadId.make("a");
    const child = {
      id: childId,
      projectId: ProjectId.make("p"),
      deletedAt: null,
      worktreePath,
      activeRunId: name === "running child" ? "run" : null,
      activityRunStatus: null,
      latestRunId: "run",
      creationSource: "user",
      forkedFrom: { type: "node", nodeId: "child-task" },
      status: name === "running child" ? "running" : "completed",
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
      lineage: {
        parentThreadId:
          name.includes("grandchild") || name === "cyclic ancestry" ? ancId : parentId,
        relationshipToParent: "subagent",
        rootThreadId: parentId,
      },
    };
    const ancestor = {
      ...child,
      id: ancId,
      forkedFrom: { type: "node", nodeId: "anc-task" },
      lineage: {
        ...child.lineage,
        relationshipToParent: name === "grandchild through fork" ? "fork" : "subagent",
        parentThreadId: name === "cyclic ancestry" ? childId : parentId,
      },
    };
    const threads =
      name.includes("grandchild") || name === "cyclic ancestry" ? [child, ancestor] : [child];
    assert.equal(
      yield* isCheckpointRestoreIsolated(
        { id: parentId, worktreePath },
        { cwd: worktreePath },
        null,
        {
          fileSystem,
          path,
          projects: {} as never,
          projections: {
            getShellSnapshot: () => Effect.succeed({ threads, archivedThreads: [] }),
            getCheckpointContext: () => Effect.succeed({ checkpointScopes: [], runs: [] }),
            getThreadProviderContext: () => Effect.succeed({ providerSessions: [] }),
            getThreadRecords: (
              _id: unknown,
              _f: readonly string[],
              filter: { subagentIds?: string[] } = {},
            ) =>
              Effect.succeed({
                providerThreads: [],
                turnItems: [],
                subagents:
                  name === "missing task record"
                    ? []
                    : [
                        {
                          id: filter.subagentIds?.[0],
                          providerInstanceId: "claude",
                          childThreadId: filter.subagentIds?.[0] === "anc-task" ? ancId : childId,
                          origin: "app_owned",
                          status: "completed",
                        },
                      ],
              }),
          } as never,
        },
      ),
      isolated,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
