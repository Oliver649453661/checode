import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  threadMoveMessageId,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";

import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { reserveWorktree } from "../vcs/worktreeRemoval.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const request = {
  source: {
    environmentId: EnvironmentId.make("env:laptop"),
    threadId: ThreadId.make("thread:laptop"),
    handoffId: "handoff-1",
  },
  projectId: ProjectId.make("project:box"),
  title: "Flaky login",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  linkOrigin: { sessionId: "session-laptop", label: "Laptop" },
  messages: [
    { role: "user" as const, text: "Find the flake.", createdAt: "2026-10-06T10:00:00.000Z" },
    { role: "assistant" as const, text: "Cookie race.", createdAt: "2026-10-06T10:01:00.000Z" },
  ],
  continuationPrompt: "Continue.",
};
const stores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer,
  CommandReceiptStore.layer,
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const layerFor = (dispatched: Ref.Ref<ReadonlyArray<CommandId>>, rejectContinuation = false) => {
  const layerOrchestrator = Layer.fresh(
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-import" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
    ),
  );
  const layerThreads = ThreadManagement.layer.pipe(
    Layer.provide(layerOrchestrator),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(stores),
  );
  return ThreadImportService.layer.pipe(
    Layer.provide(
      Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return ThreadManagement.ThreadManagementService.of({
            ...threads,
            getThreadShell: (id) => projections.getThreadShell(id).pipe(Effect.orDie),
            dispatch: (command) =>
              Ref.update(dispatched, (seen) => [...seen, command.commandId]).pipe(
                Effect.andThen(
                  rejectContinuation
                    ? Effect.fail(
                        new OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: "unavailable",
                        }),
                      )
                    : Effect.succeed({ sequence: 1, storedEvents: [] }),
                ),
              ),
            getThreadRecords: (threadId, fields, filter) =>
              projections.getThreadRecords(threadId, fields, filter).pipe(
                Effect.map((records) => ({
                  ...records,
                  runs: [
                    {
                      id: RunId.make("run:continued"),
                      userMessageId: threadMoveMessageId(threadId),
                    } as never,
                  ],
                })),
                Effect.orDie,
              ),
          });
        }),
      ).pipe(Layer.provide(layerThreads)),
    ),
    Layer.provide(EventSink.layer),
    Layer.provideMerge(stores),
    Layer.provide(NodeCrypto.layer),
  );
};

it.effect(
  "imports idempotently, rejects project/link mismatches, and survives continuation failure",
  () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
      yield* Effect.gen(function* () {
        const imports = yield* ThreadImportService.ThreadImportService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const first = yield* imports.importThread(request);
        assert.isTrue(first.created);
        assert.equal(first.runId, RunId.make("run:continued"));
        assert.deepEqual(yield* imports.importThread(request), { ...first, created: false });
        assert.equal((yield* projections.getThreadProjection(first.threadId)).messages.length, 2);
        assert.equal(
          (yield* imports
            .importThread({ ...request, projectId: ProjectId.make("project:other") })
            .pipe(Effect.flip))._tag,
          "ThreadImportProjectMismatchError",
        );
        assert.equal(
          (yield* imports
            .importThread({ ...request, linkOrigin: { sessionId: "other", label: "Other" } })
            .pipe(Effect.flip))._tag,
          "ThreadImportOtherLinkError",
        );
        const second = yield* imports.importThread({
          ...request,
          source: { ...request.source, handoffId: "h2" },
          continuationPrompt: undefined,
        });
        assert.notEqual(second.threadId, first.threadId);
        assert.isNull(second.runId);
      }).pipe(Effect.provide(layerFor(dispatched)));

      const failedDispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
      yield* Effect.gen(function* () {
        const imports = yield* ThreadImportService.ThreadImportService;
        const first = yield* imports.importThread(request);
        assert.isTrue(first.created);
        assert.isNull(first.runId);
        assert.deepEqual(yield* imports.importThread(request), { ...first, created: false });
      }).pipe(Effect.provide(layerFor(failedDispatched, true)));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reserves imported worktrees by realPath and undoes failed checkout rechecks", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkout = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const alternate = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const folder = path.join(checkout, "nested");
    yield* fs.makeDirectory(folder);
    const alias = checkout + "-alias";
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    const undone = yield* Ref.make(0);
    let first = true;
    const customFs = FileSystem.makeNoop({
      ...fs,
      realPath: (file) =>
        file === alias
          ? fs.realPath(folder)
          : file === checkout
            ? Effect.suspend(() =>
                first ? ((first = false), Effect.succeed(checkout)) : Effect.succeed(alternate),
              )
            : fs.realPath(file),
    });
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      yield* Effect.scoped(
        Effect.gen(function* () {
          assert.isTrue(yield* reserveWorktree("remove", [checkout]));
          assert.equal(
            (yield* Effect.flip(imports.importThread({ ...request, worktreePath: alias })))._tag,
            "ThreadImportWriteError",
          );
        }),
      );
      const err = yield* Effect.flip(
        imports.importThread({
          ...request,
          workspace: () =>
            Effect.succeed({
              branch: null,
              worktreePath: checkout,
              undo: Ref.update(undone, (n) => n + 1),
            }),
        }),
      );
      assert.equal(err._tag, "ThreadImportWriteError");
      assert.equal(yield* Ref.get(undone), 1);
      assert.isTrue(yield* reserveWorktree("remove", [checkout]));
    }).pipe(
      Effect.provide(layerFor(dispatched)),
      Effect.provideService(FileSystem.FileSystem, customFs),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
