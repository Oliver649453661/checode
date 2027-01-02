import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type RuntimeMode,
  type ServerProvider,
} from "@cheche/contracts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@cheche/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";

const projectId = ProjectId.make("project:runtime-policy");
const codexId = ProviderInstanceId.make("codex");
const grokId = ProviderInstanceId.make("grok");
const modelSelection = { instanceId: codexId, model: "gpt-5.5" } satisfies ModelSelection;

const makeThread = (
  now: DateTime.Utc,
  worktreePath: string | null,
  runtimeMode: RuntimeMode = "full-access",
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: ThreadId.make("thread:runtime-policy"),
  projectId,
  title: "Runtime policy",
  providerInstanceId: codexId,
  modelSelection,
  runtimeMode,
  interactionMode: "default",
  branch: null,
  worktreePath,
  activeProviderThreadId: null,
  lineage: {
    parentThreadId: null,
    relationshipToParent: null,
    rootThreadId: ThreadId.make("thread:runtime-policy"),
  },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});

const seedProject = Layer.effectDiscard(
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-06-21T00:00:00.000Z";
    yield* projects.apply({
      sequence: 1,
      eventId: EventId.make("ev:project"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: "Project",
        workspaceRoot: "/project-root",
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
    yield* projects.apply({
      sequence: 2,
      eventId: EventId.make("ev:tracked"),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: at,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: {
        projectId,
        trackedFolders: [{ name: "api", path: "/tracked/api" }],
        updatedAt: at,
      },
    });
  }),
).pipe(Layer.provideMerge(ProjectStore.layer), Layer.provideMerge(SqlitePersistence.layerMemory));

const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);

const layerRuntimePolicyGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "che-runtime-policy-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  options?: {
    readonly agentEnvironment?: Layer.Layer<AgentSourceControlEnvironment.AgentSourceControlEnvironment>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  },
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest(options?.settings ?? {}, policy)),
    Layer.provide(options?.agentEnvironment ?? AgentSourceControlEnvironment.layerNone),
    Layer.provide(
      WorkspaceFolders.layer.pipe(
        Layer.provide(Layer.mergeAll(layerTaskFolderStore, seedProject, layerRuntimePolicyGit)),
        Layer.provide(NodeServices.layer),
        Layer.orDie,
      ),
    ),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (id) =>
          Effect.succeed({
            snapshot: {
              getSnapshot: Effect.succeed({
                supportedRuntimeModes:
                  id === grokId ? ["approval-required", "auto", "full-access"] : undefined,
              } as ServerProvider),
            },
          } as ProviderInstance),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provideMerge(seedProject),
    Layer.provideMerge(layerTaskFolderStore),
  );

it.effect(
  "keeps forge tokens redacted, respects instance token precedence, and isolates task folder roots",
  () =>
    Effect.gen(function* () {
      const checkouts: Array<string> = [];
      const envLayer = Layer.succeed(
        AgentSourceControlEnvironment.AgentSourceControlEnvironment,
        AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
          forCheckout: (cwd) =>
            Effect.sync(() => {
              checkouts.push(cwd);
              return { GH_TOKEN: Redacted.make("work-token") };
            }),
        }),
      );
      yield* Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = yield* DateTime.now;
        const thread = makeThread(now, null);
        assert.isUndefined(
          (yield* policy.resolve({ thread, modelSelection, includeWorkspace: false })).environment,
        );
        const turn = yield* policy.resolve({ thread, modelSelection });
        assert.deepEqual(checkouts, ["/project-root"]);
        assert.notInclude(JSON.stringify(turn), "work-token");
        assert.deepEqual(ProviderAdapter.runtimePolicyEnvironment(turn), {
          GH_TOKEN: "work-token",
        });
        assert.equal(
          (yield* policy.resolve({
            thread: makeThread(now, null, "auto-accept-edits"),
            modelSelection: { instanceId: grokId, model: "m" },
          })).runtimeMode,
          "approval-required",
        );

        const taskFolders = yield* TaskFolderStore.TaskFolderStore;
        const worktreePath = "/worktrees/task/project-root";
        yield* taskFolders.put({
          root: "/worktrees/task",
          projectId,
          projectRoot: "/project-root",
          anchor: "/",
          projectPath: worktreePath,
          projectIsWorktree: true,
          repositories: [
            {
              repositoryPath: "/tracked/api",
              worktreePath: "/worktrees/task/tracked/api",
              name: "api",
            },
          ],
        });
        const { workspace } = yield* policy.resolve({
          thread: makeThread(now, worktreePath),
          modelSelection,
        });
        assert.deepEqual(
          workspace?.folders.map((f) => f.path),
          ["/worktrees/task/tracked/api"],
        );
        assert.deepEqual(workspace?.extraRoots, ["/worktrees/task/tracked/api"]);
      }).pipe(Effect.provide(layerWithPolicy(undefined, { agentEnvironment: envLayer })));

      yield* Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        assert.isUndefined(
          (yield* policy.resolve({ thread: makeThread(yield* DateTime.now, null), modelSelection }))
            .environment,
        );
      }).pipe(
        Effect.provide(
          layerWithPolicy(undefined, {
            agentEnvironment: Layer.succeed(
              AgentSourceControlEnvironment.AgentSourceControlEnvironment,
              AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
                forCheckout: (_, variables) =>
                  Effect.sync(() => {
                    assert.equal(variables?.[0]?.name, "GH_TOKEN");
                    return {};
                  }),
              }),
            ),
            settings: {
              providerInstances: {
                [codexId]: {
                  driver: "codex",
                  environment: [{ name: "GH_TOKEN", value: "instance-token", sensitive: true }],
                },
              },
            },
          }),
        ),
      );
    }),
);

it.effect("refuses turns above the managed runtime mode ceiling", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const now = yield* DateTime.now;
    assert.equal(
      (yield* policy
        .resolve({ thread: makeThread(now, "/work", "full-access"), modelSelection })
        .pipe(Effect.flip))._tag,
      "RuntimePolicyAboveCeilingError",
    );
    const allowed = yield* policy.resolve({
      thread: makeThread(now, "/work", "auto-accept-edits"),
      modelSelection,
    });
    assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
  }).pipe(
    Effect.provide(
      layerWithPolicy({
        organization: "Example Corp",
        lockedSettings: [],
        limits: { maxRuntimeMode: "auto-accept-edits" },
      }),
    ),
  ),
);
