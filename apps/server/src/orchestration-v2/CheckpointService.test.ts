import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
  type OrchestrationV2CheckpointScope,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as ProjectStore from "./ProjectStore.ts";

const makeScope = (name: string, cwd: string): OrchestrationV2CheckpointScope => ({
  id: CheckpointScopeId.make(`scope:${name}`),
  threadId: ThreadId.make(`thread:${name}`),
  runId: RunId.make(`run:${name}`),
  nodeId: NodeId.make(`node:${name}`),
  parentScopeId: null,
  providerThreadId: ProviderThreadId.make(`pt:${name}`),
  kind: "root_run",
  ordinalWithinParent: 0,
  advancesAppRunCount: true,
  cwd,
  createdAt: DateTime.makeUnsafe("2026-07-28T00:00:00.000Z"),
});

const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "che-checkpoint-service-",
}).pipe(Layer.provide(layerNode));
const layerBaseCheckpointStore = CheckpointStore.layer.pipe(
  Layer.provide(
    VcsDriverRegistry.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provide(layerConfig),
      Layer.provide(layerNode),
    ),
  ),
);
const layerBaseWorkspaceFolders = WorkspaceFolders.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      TaskFolderStore.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(layerNode),
      ),
      GitVcsDriver.layer.pipe(Layer.provide(layerConfig), Layer.provide(layerNode)),
    ),
  ),
  Layer.provide(layerNode),
  Layer.orDie,
);

const wrapCheckpointStore = (overrides: Partial<CheckpointStore.CheckpointStore["Service"]>) =>
  Layer.effect(
    CheckpointStore.CheckpointStore,
    Effect.map(CheckpointStore.CheckpointStore, (store) =>
      CheckpointStore.CheckpointStore.of({ ...store, ...overrides }),
    ),
  ).pipe(Layer.provide(layerBaseCheckpointStore));

const wrapWorkspaceFolders = (overrides: Partial<WorkspaceFolders.WorkspaceFolders["Service"]>) =>
  Layer.effect(
    WorkspaceFolders.WorkspaceFolders,
    Effect.map(WorkspaceFolders.WorkspaceFolders, (folders) =>
      WorkspaceFolders.WorkspaceFolders.of({ ...folders, ...overrides }),
    ),
  ).pipe(Layer.provide(layerBaseWorkspaceFolders));

const noFolders = Layer.merge(
  NodeServices.layer,
  wrapWorkspaceFolders({
    forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
    submodules: () => Effect.succeed([]),
  }),
);

it.effect("skips unsupported checkpoints without swallowing capture failures", () =>
  Effect.gen(function* () {
    const scope = makeScope("capture-failure", "/repo/ignored");
    for (const captureError of [
      new VcsProcessTimeoutError({
        operation: "capture",
        command: "git",
        cwd: scope.cwd,
        timeoutMs: 30_000,
      }),
      new VcsUnsupportedOperationError({ operation: "capture", kind: "git", detail: "ignored" }),
    ]) {
      const layer = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            noFolders,
            wrapCheckpointStore({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: () => Effect.succeed(false),
              captureCheckpoint: () => Effect.fail(captureError),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const baseline = yield* Effect.result(
          checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 }),
        );
        const checkpoint = yield* checkpoints.capture({
          scope,
          ordinalWithinScope: 1,
          runId: scope.runId!,
          nodeId: scope.nodeId!,
          appRunOrdinal: 1,
          capturedAt: scope.createdAt,
        });
        assert.deepEqual(
          { baseline: baseline._tag, turn: checkpoint.status },
          captureError._tag === "VcsUnsupportedOperationError"
            ? { baseline: "Success", turn: "missing" }
            : { baseline: "Failure", turn: "error" },
        );
      }).pipe(Effect.provide(layer));
    }
  }),
);

it.effect("bounds slow baselines while waiting for an in-flight capture of the same ref", () =>
  Effect.gen(function* () {
    const scope = makeScope("slow-baseline", "/repo/slow");
    const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
    const started = yield* Deferred.make<void>();
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          noFolders,
          wrapCheckpointStore({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ checkpointRef }) =>
              Ref.get(refs).pipe(Effect.map((s) => s.has(checkpointRef))),
            captureCheckpoint: ({ checkpointRef }) =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.sleep("15 seconds")),
                Effect.andThen(Ref.update(refs, (s) => new Set([...s, checkpointRef]))),
                Effect.as(null),
              ),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const postTurn = yield* checkpoints
        .capture({
          scope,
          ordinalWithinScope: 1,
          runId: scope.runId!,
          nodeId: scope.nodeId!,
          appRunOrdinal: 1,
          capturedAt: scope.createdAt,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const waiting = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 1 })
        .pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust("15 seconds");
      assert.equal((yield* Fiber.join(postTurn)).status, "ready");
      assert.equal((yield* Fiber.join(waiting))._tag, "Success");

      for (const ordinal of [2, 3]) {
        const slow = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: ordinal })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const res = yield* Fiber.join(slow);
        assert.isTrue(res._tag === "Failure" && Cause.isTimeoutError(res.failure.cause));
      }
      const backedOff = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 4 })
        .pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* Fiber.join(backedOff))._tag, "Success");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("snapshots changed tracked repositories only and copies untouched baselines", () =>
  Effect.gen(function* () {
    const scope = makeScope("repositories", "/wrapper");
    const thread = { projectId: ProjectId.make("project:repos"), worktreePath: null };
    const repos = ["/wrapper/repo-0", "/wrapper/repo-1", "/wrapper/repo-2"];
    const [changed, unreadable] = [repos[0]!, repos[1]!];
    const startHead = "a".repeat(40);
    const heads = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
    const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (c: string) => Ref.update(calls, (all) => [...all, c]);
    const untouched = yield* Ref.make(true);
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          NodeServices.layer,
          wrapWorkspaceFolders({
            forThread: () =>
              Effect.succeed({
                folders: [
                  ...repos.map((path) => ({ name: path, path, isGitRepository: true })),
                  { name: "notes", path: "/wrapper/notes", isGitRepository: false },
                ],
                extraRoots: [],
              }),
            submodules: () => Effect.succeed([]),
          }),
          wrapCheckpointStore({
            isGitRepository: (cwd) => record(`probe ${cwd}`).pipe(Effect.as(cwd !== "/wrapper")),
            resolveCleanHead: (cwd) =>
              Ref.get(heads).pipe(Effect.map((m) => m.get(cwd) ?? startHead)),
            hasCheckpointRef: ({ checkpointRef }) =>
              Ref.get(refs).pipe(Effect.map((s) => s.has(checkpointRef))),
            captureHeadCheckpoint: ({ cwd, head, checkpointRef }) =>
              record(`snapshot ${cwd} ${head[0]}`).pipe(
                Effect.andThen(Ref.update(refs, (s) => new Set([...s, checkpointRef]))),
              ),
            copyCheckpointRefIfUnchanged: () =>
              record("copy").pipe(Effect.andThen(Ref.get(untouched))),
            captureCheckpoint: () => record("snapshot-dirty").pipe(Effect.as(null)),
            diffCheckpoints: ({ cwd }) =>
              cwd === unreadable
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: "diff",
                      command: "git",
                      cwd,
                      exitCode: 128,
                      detail: "bad tree",
                    }),
                  )
                : Effect.succeed("1\t0\tfile.ts\0"),
            listAuthoredPaths: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scopes = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
      assert.deepEqual(
        scopes.map((r) => r.cwd),
        repos,
      );
      yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0, thread });
      const captureAll = (ordinal: number) =>
        Effect.forEach(scopes, (r) =>
          checkpoints.captureRepository({
            scope: r,
            runId: scope.runId!,
            nodeId: scope.nodeId,
            ordinalWithinScope: ordinal,
            capturedAt: scope.createdAt,
            baselineCapturedAt: scope.createdAt,
            baselineRecorded: false,
          }),
        );
      assert.isTrue((yield* captureAll(1)).every(Option.isNone));
      yield* Ref.set(
        heads,
        new Map([
          [changed, "b".repeat(40)],
          [unreadable, "b".repeat(40)],
        ]),
      );
      yield* Ref.set(calls, []);
      const recorded = (yield* captureAll(2)).flatMap(Option.toArray);
      assert.deepEqual(
        recorded.map((r) => r.checkpoint.files.map((f) => f.path)),
        [["file.ts"], []],
      );
      assert.deepEqual(
        (yield* Ref.get(calls)).filter((call) => call.startsWith("snapshot")),
        [
          `snapshot ${changed} a`,
          `snapshot ${changed} b`,
          `snapshot ${unreadable} a`,
          `snapshot ${unreadable} b`,
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);
