import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die(new Error("unused")),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const makeLayer = (
  name: string,
  managedPolicy?: Parameters<typeof ProviderReplayHarness.layerWithRegistry>[2] extends infer O
    ? O extends { managedPolicy?: infer P }
      ? P
      : never
    : never,
) => {
  const db = SqlitePersistence.layerMemory;
  return Layer.mergeAll(
    db,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(db)),
    ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      {
        databaseLayer: db,
        runEffectWorker: false,
        ...(managedPolicy === undefined ? {} : { managedPolicy }),
      },
    ),
  );
};

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;
const createThread = (
  threadId: ThreadId,
  runtimeMode: "approval-required" | "full-access" = "approval-required",
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:dispatch-mode-limit"),
      title: "Before",
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

it.layer(makeLayer("dispatch-mode-limit"))("DispatchModeLimit", (it) => {
  it.effect("refuses limited mutations and forks on a thread raised above the caller limit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:limit-raised");
      yield* createThread(threadId, "full-access");
      const rename = {
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "After",
      } as const;
      assert.equal(
        (yield* orchestrator
          .dispatch(rename)
          .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip))._tag,
        "OrchestratorThreadAboveModeLimitError",
      );
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "Before");
      const refusedFork = yield* orchestrator
        .dispatch({
          type: "thread.fork",
          commandId: CommandId.make("fork"),
          sourceThreadId: threadId,
          targetThreadId: ThreadId.make("thread:fork-target"),
          sourcePoint: { type: "latest_stable" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(refusedFork._tag, "OrchestratorThreadAboveModeLimitError");

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );
});

it.layer(
  makeLayer("runtime-mode-ceiling", {
    schemaVersion: 1,
    organization: "Example Corp",
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("runtime mode ceiling", (it) => {
  it.effect("enforces ceiling on creates, MCP raises, and pre-policy threads until lowered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("thread:ceiling-user");
      assert.equal(
        (yield* createThread(threadId, "full-access").pipe(Effect.flip))._tag,
        "OrchestratorRuntimeModeAboveCeilingError",
      );
      yield* createThread(threadId);
      assert.equal(
        (yield* orchestrator
          .dispatch({
            type: "thread.runtime-mode.set",
            commandId: CommandId.make("raise-mcp"),
            threadId,
            runtimeMode: "full-access",
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
            Effect.flip,
          ))._tag,
        "OrchestratorRuntimeModeAboveCeilingError",
      );

      // Simulate a thread raised before the managed policy arrived.
      const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
      yield* sink.write({
        events: [
          {
            id: EventId.make("raise-behind"),
            type: "thread.runtime-mode-updated",
            threadId,
            occurredAt: yield* DateTime.now,
            payload: { ...thread, runtimeMode: "full-access" },
          },
        ],
      });
      const send = {
        type: "message.dispatch" as const,
        commandId: CommandId.make("send:first"),
        threadId,
        messageId: MessageId.make("msg:first"),
        text: "first",
        attachments: [],
        dispatchMode: { type: "start_immediately" as const },
        createdBy: "user" as const,
        creationSource: "web" as const,
      };
      assert.equal(
        (yield* orchestrator.dispatch(send).pipe(Effect.flip))._tag,
        "OrchestratorRuntimeModeAboveCeilingError",
      );
      assert.equal(
        (yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("rename:mcp"),
            threadId,
            title: "Blocked",
          })
          .pipe(
            Effect.provideService(DispatchModeLimit, {
              runtimeMode: "full-access",
              interactionMode: "default",
            }),
            Effect.flip,
          ))._tag,
        "OrchestratorThreadAboveModeLimitError",
      );
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "auto-accept-edits",
      });
      yield* orchestrator.dispatch(send);
      assert.equal((yield* projections.getThreadShell(threadId))?.runtimeMode, "auto-accept-edits");
    }),
  );
});
