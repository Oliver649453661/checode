import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { withMessageReferences } from "./NotificationMailbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");

const makeControlDeps = (overrides: {
  readonly projectionStore: Partial<ProjectionStore.ProjectionStoreV2Shape>;
  readonly sessionManager: Partial<ProviderSessionManager.ProviderSessionManagerV2["Service"]>;
  readonly eventSink?: Partial<EventSink.EventSinkV2["Service"]>;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
    Layer.provide(layerDb),
  );
  const layerEventSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(layerStores, layerDb)));
  const layerInstances = ProviderInstanceRegistry.layer<never>({
    drivers: [],
    configMap: {},
  }).pipe(
    Layer.provide(
      Layer.merge(
        ModelManifest.layerTest,
        SecretResolver.layer.pipe(Layer.provide(ServerSettings.layerTest())),
      ),
    ),
  );
  const layerGit = GitVcsDriver.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ptc-git-" })),
  );
  const layerAdapterRegistry = ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
    Layer.provide(Layer.merge(layerInstances, ModelManifest.layerTest)),
  );
  const layerIngestor = ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerInstances,
        layerEventSink,
        IdAllocator.layer,
        layerStores,
        ThreadCommandExecutor.layer,
        layerGit,
      ),
    ),
  );
  const layerSessions = ProviderSessionManager.layerWithOptions({ configureMcp: false }).pipe(
    Layer.provide(
      Layer.mergeAll(
        CommandOutputHub.layer.pipe(Layer.provide(Layer.merge(layerEventSink, layerStores))),
        layerAdapterRegistry,
        layerEventSink,
        IdAllocator.layer,
        McpProviderSessions.layer,
        McpSessionRegistryTestkit.layer,
        layerIngestor,
        layerStores,
        ProviderInstallationGate.layer,
        ThreadCommandExecutor.layer,
      ),
    ),
  );
  return Layer.mergeAll(
    Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
        ...real,
        ...overrides.projectionStore,
      })),
    ).pipe(Layer.provide(layerStores)),
    Layer.effect(
      ProviderSessionManager.ProviderSessionManagerV2,
      Effect.map(ProviderSessionManager.ProviderSessionManagerV2, (real) => ({
        ...real,
        ...overrides.sessionManager,
      })),
    ).pipe(Layer.provide(layerSessions)),
    overrides.eventSink === undefined
      ? layerEventSink
      : Layer.effect(
          EventSink.EventSinkV2,
          Effect.map(EventSink.EventSinkV2, (real) => ({
            ...real,
            ...overrides.eventSink,
          })),
        ).pipe(Layer.provide(layerEventSink)),
    McpAppModelContext.layerEmpty,
  ).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, ModelManifest.layerTest)),
  );
};

const baseTurn = (
  threadId: ThreadId,
  providerThread: OrchestrationV2ProviderThread,
  providerTurnId: ProviderTurnId,
  attemptId: RunAttemptId,
) => {
  const base = ProjectionStore.emptyProjection({
    id: EventId.make("ev:t"),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:ctrl"),
      title: "Ctrl",
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: "/workspace",
      activeProviderThreadId: providerThread.id,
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
  const nodeId = NodeId.make("node:ctrl");
  return {
    ...base,
    attempts: [
      {
        id: attemptId,
        runId: RunId.make("run:ctrl"),
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId: instanceId,
        providerThreadId: providerThread.id,
        providerTurnId,
        reason: "initial" as const,
        status: "superseded" as const,
        startedAt: now,
        completedAt: now,
      },
    ],
    providerThreads: [providerThread],
    providerTurns: [
      {
        id: providerTurnId,
        providerThreadId: providerThread.id,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: "nt:ctrl", strength: "strong" as const },
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      },
    ],
  } satisfies OrchestrationV2ThreadProjection;
};

it.effect(
  "interrupts the historical session only for the exact committed restart replacement",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:restart-session");
      const oldSessionId = ProviderSessionId.make("session:old");
      const replacementSessionId = ProviderSessionId.make("session:replacement");
      const providerThreadId = ProviderThreadId.make("pt:restart");
      const providerTurnId = ProviderTurnId.make("turn:restart");
      const attemptId = RunAttemptId.make("attempt:restart");
      const providerThread: OrchestrationV2ProviderThread = {
        id: providerThreadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: replacementSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native:restart", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const projection = yield* Ref.make<OrchestrationV2ThreadProjection>(
        baseTurn(threadId, providerThread, providerTurnId, attemptId),
      );
      const interrupted = yield* Ref.make<OrchestrationV2ProviderThread | null>(null);
      const runtime = {
        instanceId,
        driver,
        providerSessionId: oldSessionId,
        events: Stream.empty,
        providerSession: {
          id: oldSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "running" as const,
          cwd: "/workspace",
          model: "gpt-5.4",
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        interruptTurn: ({
          providerThread: target,
        }: {
          providerThread: OrchestrationV2ProviderThread;
        }) =>
          Effect.all(
            [
              Ref.set(interrupted, target),
              Ref.update(projection, (c) => ({
                ...c,
                providerTurns: c.providerTurns.map((t) =>
                  t.id === providerTurnId
                    ? { ...t, status: "interrupted" as const, completedAt: now }
                    : t,
                ),
              })),
            ],
            { discard: true },
          ),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      const layer = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          makeControlDeps({
            projectionStore: {
              getProviderControlContext: (_t, target) =>
                Ref.get(projection).pipe(
                  Effect.map((c) => ({
                    providerThread: c.providerThreads.find((t) => t.id === target.providerThreadId),
                    providerTurn: c.providerTurns.find((t) => t.id === target.providerTurnId),
                    attempt: c.attempts.find((a) => a.id === target.attemptId),
                    message: undefined,
                    run: undefined,
                  })),
                ),
            },
            sessionManager: {
              get: (id) =>
                Effect.succeed(id === oldSessionId ? Option.some(runtime) : Option.none()),
            },
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              control.interrupt({
                threadId,
                providerSessionId: oldSessionId,
                providerThreadId,
                providerTurnId,
              }),
            ),
          ),
        );
        assert.isTrue(
          Exit.isFailure(
            yield* Effect.exit(
              control.interruptAndAwaitTerminal({
                threadId,
                providerSessionId: oldSessionId,
                replacementProviderSessionId: ProviderSessionId.make("session:other"),
                providerThreadId,
                providerTurnId,
                interruptedAttemptId: attemptId,
              }),
            ),
          ),
        );
        assert.isNull(yield* Ref.get(interrupted));
        yield* control.interruptAndAwaitTerminal({
          threadId,
          providerSessionId: oldSessionId,
          replacementProviderSessionId: replacementSessionId,
          providerThreadId,
          providerTurnId,
          interruptedAttemptId: attemptId,
        });
        assert.equal((yield* Ref.get(interrupted))?.providerSessionId, oldSessionId);
      }).pipe(Effect.provide(layer));
    }),
);

it("keeps first task and command prefixes verbatim and references later long reports", () => {
  const message = {
    id: MessageId.make("m:r"),
    threadId: ThreadId.make("receiver"),
    runId: RunId.make("run:now"),
    nodeId: null,
    text: "long report ".repeat(80),
    createdBy: "agent" as const,
    creationSource: "mcp" as const,
    role: "user" as const,
    senderThreadId: ThreadId.make("sender"),
    attachments: [],
    streaming: false,
    createdAt: now,
    updatedAt: now,
  };
  const runtime = {
    prefersMessageReferences: true,
  } as ProviderAdapter.ProviderAdapterV2SessionRuntime;
  assert.strictEqual(withMessageReferences(message, runtime, true), message);
  assert.strictEqual(
    withMessageReferences({ ...message, text: "/review " + message.text }, runtime, false).text,
    "/review " + message.text,
  );
  assert.include(withMessageReferences(message, runtime, false).text, "che_thread_read");
  assert.notInclude(withMessageReferences(message, runtime, false).text, "long report");
  assert.include(
    withMessageReferences(
      {
        ...message,
        delegatedCompletion: {
          parentRunId: message.runId,
          generation: 1,
          taskIds: [NodeId.make("task:1")],
        },
      },
      runtime,
      false,
    ).text,
    "task_status",
  );
});

it.effect.each([
  { status: "interrupted", provider: "codex", delivery: undefined, expected: "declined" },
  { status: "running", provider: "pi", delivery: "held", expected: "pending" },
  { status: "running", provider: "pi", delivery: "delivered", expected: "completed" },
  { status: "running", provider: "opencode", delivery: undefined, expected: "completed" },
] as const)(
  "maps batch steer outcome for $provider ($status, $delivery) to $expected",
  ({ status, provider, delivery, expected }) =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:batch");
      const sessionId = ProviderSessionId.make("session:batch");
      const turnId = ProviderTurnId.make("turn:batch");
      const attemptId = RunAttemptId.make("attempt:batch");
      const messageId = MessageId.make("m:batch");
      const runId = RunId.make("run:batch");
      const pt = {
        id: ProviderThreadId.make("pt:batch"),
        driver: ProviderDriverKind.make(provider),
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
      } as OrchestrationV2ProviderThread;
      const turn = baseTurn(threadId, pt, turnId, attemptId).providerTurns[0]!;
      const writes: string[] = [];
      const offers: MessageId[] = [];
      const runtime = {
        driver: pt.driver,
        subscribeEvents: Effect.die(new Error("unused")),
        steerTurn: (input: ProviderAdapter.ProviderAdapterV2SteerInput) =>
          Effect.sync(
            () => (
              offers.push(input.message.messageId),
              delivery === undefined ? undefined : { delivery }
            ),
          ),
      } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime;
      const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2.pipe(
        Effect.provide(
          ProviderTurnControlService.layer.pipe(
            Layer.provide(
              makeControlDeps({
                projectionStore: {
                  getProviderControlContext: () =>
                    Effect.succeed({
                      providerThread: pt,
                      providerTurn: {
                        ...turn,
                        status,
                        completedAt: status === "running" ? null : now,
                      },
                      attempt: undefined,
                      message: {
                        id: messageId,
                        threadId,
                        runId,
                        nodeId: turn.nodeId,
                        createdBy: "user",
                        creationSource: "web",
                        role: "user",
                        text: "batch",
                        attachments: [],
                        streaming: false,
                        createdAt: now,
                        updatedAt: now,
                      },
                      run: {
                        id: runId,
                        status: "running",
                        activeAttemptId: attemptId,
                      } as OrchestrationV2Run,
                    }),
                  getTurnItem: () =>
                    Effect.succeed({
                      type: "user_message",
                      inputIntent: "promoted_queued_to_steer",
                      runId,
                      messageId,
                      providerTurnId: turnId,
                      status: "pending",
                    } as OrchestrationV2ThreadProjection["turnItems"][number]),
                  hasRunInterruptRequest: () => Effect.succeed(false),
                },
                sessionManager: {
                  get: () => Effect.succeedSome(runtime),
                },
                eventSink: {
                  writeIfTurnItemUnchanged: ({ events }) =>
                    Effect.sync(() => {
                      for (const e of events)
                        if (e.type === "turn-item.updated") writes.push(e.payload.status);
                      return { committed: true, storedEvents: [] };
                    }),
                },
              }),
            ),
          ),
        ),
      );
      const steer = control.steer({
        threadId,
        providerSessionId: sessionId,
        providerThreadId: pt.id,
        providerTurnId: turnId,
        messageId,
      });
      if (expected === "declined") assert.isTrue((yield* Effect.flip(steer)).steerDeclined);
      else yield* steer;
      assert.deepEqual(offers, expected === "declined" ? [] : [messageId]);
      assert.deepEqual(writes, expected === "completed" ? ["completed"] : []);
    }),
);
