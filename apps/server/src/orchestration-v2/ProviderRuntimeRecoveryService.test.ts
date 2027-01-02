import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

type CommitInput = Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0];

const makeEmptyProjection = (
  threadId: ThreadId,
  overrides: Record<string, unknown> & {
    thread?: Partial<OrchestrationV2ThreadProjection["thread"]>;
  } = {},
): OrchestrationV2ThreadProjection =>
  ({
    runtimeRequests: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: [],
    ...overrides,
    thread: {
      id: threadId,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      ...overrides.thread,
    },
  }) as unknown as OrchestrationV2ThreadProjection;

const makeRealRecoveryDeps = () => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "precov-" });
  const layerSettings = ServerSettings.layerTest();
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(layerPlatform));
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerSourceControl = SourceControlProviderRegistry.layer.pipe(
    Layer.provide(
      Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
    ),
    Layer.provide(layerVcs),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(
      TestSourceControlHost.layer({
        process: { run: () => Effect.succeed(TestSourceControlHost.processOutput("")) },
      }),
    ),
  );
  const layerInstances = ProviderInstanceRegistry.layer<never>({
    drivers: [],
    configMap: {},
  }).pipe(
    Layer.provide(
      Layer.merge(ModelManifest.layerTest, SecretResolver.layer.pipe(Layer.provide(layerSettings))),
    ),
  );
  return Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ProjectionStore.layer,
    EffectOutbox.layer,
  ).pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(layerDb),
    Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcs))),
    Layer.provide(layerSourceControl),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerInstances),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(FeatureFlags.layerTest()),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(layerPlatform),
    Layer.orDie,
  );
};

const runReconcile = (
  projections: ReadonlyArray<OrchestrationV2ThreadProjection>,
  options: {
    readonly trigger?: "startup" | "shutdown";
    readonly cancelledEffectCount?: number;
    readonly requeued?: number;
    readonly outboxEffects?: ReadonlyArray<unknown>;
    readonly rejectCommit?: boolean;
  } = {},
) => {
  const byThreadId = new Map(projections.map((p) => [p.thread.id, p]));
  const committed: Array<CommitInput> = [];
  const written: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
  const layerDeps = makeRealRecoveryDeps();
  return ProviderRuntimeRecovery.make.pipe(
    Effect.flatMap((service) => service.reconcile(options.trigger ?? "startup")),
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
            ...real,
            getRecoveryThreadIds: () => Effect.succeed([...byThreadId.keys()]),
            getRuntimeRecoveryProjection: (threadId) => {
              const projection = byThreadId.get(threadId)!;
              return Effect.succeed({
                ...projection,
                providerTurns: projection.providerTurns.filter((turn) => turn.status === "running"),
              });
            },
            getMessagesById: (requestedThreadId, messageIds) => {
              const messages = byThreadId.get(requestedThreadId)?.messages ?? [];
              return Effect.succeed(
                new Map(
                  messages
                    .filter((message) => messageIds.includes(message.id))
                    .map((message) => [message.id, message]),
                ),
              );
            },
            getThreadRecords: (threadId) => Effect.succeed(byThreadId.get(threadId)!),
          })),
        ).pipe(Layer.provide(layerDeps)),
        Layer.effect(
          EventSink.EventSinkV2,
          Effect.map(EventSink.EventSinkV2, (real) => ({
            ...real,
            commitCommand: (input) => {
              if (options.rejectCommit) {
                return Effect.die(new Error("unexpected process-loss write"));
              }
              committed.push(input);
              return Effect.succeed({
                committed: true,
                cancelledEffectCount: options.cancelledEffectCount ?? 0,
              } as never);
            },
            writeWithEffects: (input) => {
              written.push(...input.effects);
              return Effect.succeed([]);
            },
          })),
        ).pipe(Layer.provide(layerDeps)),
        Layer.effect(
          EffectWorker.OrchestrationEffectWorkerV2,
          Effect.map(EffectWorker.OrchestrationEffectWorkerV2, (real) => ({
            ...real,
            runRecoveryOnce: Effect.succeed(false),
          })),
        ).pipe(Layer.provide(layerDeps)),
        Layer.effect(
          EffectOutbox.EffectOutboxV2,
          Effect.map(EffectOutbox.EffectOutboxV2, (real) => ({
            ...real,
            listByCommandId: () => Effect.succeed((options.outboxEffects ?? []) as never),
            reconcileAfterProcessLoss: Effect.succeed({
              requeued: options.requeued ?? 0,
              cancelled: 0,
            }),
            cancelUnsettled: () => Effect.succeed([]),
            signalCancellations: () => Effect.void,
          })),
        ).pipe(Layer.provide(layerDeps)),
      ).pipe(Layer.provideMerge(ServerSettings.layerTest())),
    ),
    Effect.map((summary) => ({ summary, committed, written })),
  );
};

it.effect("expires orphaned runtime requests but preserves async questions across restart", () =>
  Effect.gen(function* () {
    const orphanedThreadId = ThreadId.make("thread_recovery_requests");
    const asyncThreadId = ThreadId.make("async-recovery-thread");
    const asyncNodeId = NodeId.make("async-recovery-node");
    const asyncRequestId = RuntimeRequestId.make("async-recovery-request");

    const { committed } = yield* runReconcile([
      makeEmptyProjection(orphanedThreadId, {
        runtimeRequests: [
          {
            id: RuntimeRequestId.make("request_orphaned"),
            nodeId: NodeId.make("node_orphaned"),
            status: "pending",
            responseCapability: { type: "not_resumable", reason: "old process" },
          },
          {
            id: RuntimeRequestId.make("request_orphaned_question"),
            nodeId: NodeId.make("node_old_question"),
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
          },
        ],
      }),
    ]);
    assert.deepEqual(
      committed[0]?.events.flatMap((event) =>
        event.type === "runtime-request.updated"
          ? [[event.payload.id, event.payload.status, event.payload.responseCapability.type]]
          : [],
      ),
      [
        ["request_orphaned", "expired", "not_resumable"],
        ["request_orphaned_question", "expired", "not_resumable"],
      ],
    );

    const asyncResult = yield* runReconcile(
      [
        makeEmptyProjection(asyncThreadId, {
          runtimeRequests: [
            {
              id: asyncRequestId,
              nodeId: asyncNodeId,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
            },
          ],
          turnItems: [
            {
              type: "user_input_request",
              requestId: asyncRequestId,
              nodeId: asyncNodeId,
              status: "waiting",
            },
          ],
        }),
      ],
      { rejectCommit: true },
    );
    assert.equal(asyncResult.summary.closedRequests, 0);
    assert.lengthOf(asyncResult.committed, 0);
  }),
);

it.effect(
  "preserves a replayable waiting run and cancels a stale waiting run with no capture",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread_waiting_checkpoint");
      const runId = RunId.make("run_waiting_checkpoint");
      const providerThreadId = ProviderThreadId.make("provider_thread_waiting_checkpoint");
      const providerInstanceId = ProviderInstanceId.make("claude");
      const backgroundItemId = TurnItemId.make("turn_item_waiting_checkpoint");

      const replayable = yield* runReconcile(
        [
          makeEmptyProjection(threadId, {
            providerThreads: [
              {
                id: providerThreadId,
                driver: ProviderDriverKind.make("claude"),
                providerInstanceId,
                status: "idle",
                pendingBackgroundTasks: [
                  { taskId: String(backgroundItemId), description: "Finish background task" },
                ],
              },
            ],
            runs: [{ id: runId, status: "waiting", providerInstanceId, providerThreadId }],
            turnItems: [
              {
                id: backgroundItemId,
                runId,
                nodeId: null,
                providerThreadId,
                type: "command_execution",
                status: "running",
              },
            ],
          }),
        ],
        {
          requeued: 1,
          outboxEffects: [{ request: { type: "checkpoint.capture", runId }, status: "running" }],
        },
      );
      assert.equal(replayable.summary.terminalizedRuns, 0);
      assert.equal(replayable.summary.requeuedEffects, 1);
      const events = replayable.committed[0]?.events ?? [];
      assert.isFalse(events.some((event) => event.type === "run.updated"));
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "run.background-work-cancelled"
            ? [event.payload.restartCancelledBackgroundWork.map((work) => work.kind)]
            : [],
        ),
        [["shell"]],
      );
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "provider-thread.updated" &&
            event.payload.id === providerThreadId &&
            event.payload.pendingBackgroundTasks?.length === 0,
        ),
      );

      const stale = yield* runReconcile([
        makeEmptyProjection(ThreadId.make("thread_stale_waiting"), {
          runs: [
            {
              id: RunId.make("run_stale_waiting"),
              status: "waiting",
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          ],
        }),
      ]);
      assert.equal(stale.summary.terminalizedRuns, 1);
      const runEvent = stale.committed[0]?.events.find((event) => event.type === "run.updated");
      assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.status : null, "cancelled");
    }),
);

it.effect("closes a secret card but leaves link, feedback, and unread steer items open", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread_secret_recovery");
    const runId = RunId.make("run_secret_recovery");
    const attemptId = RunAttemptId.make("attempt_secret_recovery");
    const { committed } = yield* runReconcile([
      makeEmptyProjection(threadId, {
        providerTurns: [{ runAttemptId: attemptId, status: "running" }],
        runs: [
          {
            id: runId,
            status: "running",
            activeAttemptId: attemptId,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
        ],
        turnItems: [
          {
            id: "turn-item:secret-request:recovery",
            threadId,
            runId,
            nodeId: null,
            type: "secret_request",
            status: "waiting",
            secretStatus: "pending",
            label: "GitHub token",
            reason: "Used as GH_TOKEN.",
          },
          {
            id: "turn-item:link-request:recovery",
            threadId,
            runId,
            nodeId: null,
            type: "link_request",
            status: "waiting",
            linkStatus: "pending",
            url: "https://box.example.ts.net",
            reason: "Run the suite there.",
          },
          {
            id: "turn-item:feedback-request:recovery",
            threadId,
            runId,
            nodeId: null,
            type: "feedback_request",
            status: "waiting",
            feedbackStatus: "pending",
          },
          {
            id: "turn-item:steer:recovery",
            threadId,
            runId,
            nodeId: null,
            type: "user_message",
            status: "pending",
            inputIntent: "steer",
            messageId: "message:steer:recovery",
          },
        ],
      }),
    ]);
    const cards = (committed[0]?.events ?? []).flatMap((event) =>
      event.type === "turn-item.updated" ? [event.payload] : [],
    );
    const secret = cards.find((card) => card.type === "secret_request");
    assert.equal(secret?.status, "cancelled");
    assert.equal(secret?.type === "secret_request" ? secret.secretStatus : null, "cancelled");
    assert.deepEqual(
      cards.filter(
        (card) =>
          card.type === "link_request" ||
          card.type === "feedback_request" ||
          card.type === "user_message",
      ),
      [],
    );
  }),
);

it.effect.each([
  "queued",
  "preparing",
  "starting-other-request",
  "starting-own-request",
  "starting-scheduled",
  "starting-steered",
  "running",
  "running-delegated",
  "running-delegated-capped",
  "running-delegated-stopped",
  "running-resume",
] as const)("recovers $0 work after restart", (scenario) =>
  Effect.gen(function* () {
    const status = scenario.startsWith("starting")
      ? "starting"
      : scenario.startsWith("running")
        ? "running"
        : scenario;
    const resent = scenario === "starting-scheduled" || scenario === "running-delegated";
    const terminalized =
      status === "preparing" ||
      scenario === "starting-own-request" ||
      scenario === "starting-steered" ||
      scenario === "running-delegated-capped" ||
      scenario === "running-delegated-stopped" ||
      scenario === "running-resume";
    const startedAt =
      status === "running" || scenario === "starting-steered"
        ? DateTime.makeUnsafe("2026-11-01T19:34:40.403Z")
        : null;
    const threadId = ThreadId.make("thread_queued_restart");
    const runId = RunId.make("run_queued_restart");
    const attemptId = RunAttemptId.make("attempt_queued_restart");
    const steeredAttemptId = RunAttemptId.make("attempt_queued_restart_steered");
    const rootNodeId = NodeId.make("node_queued_restart");
    const pendingRequestId = RuntimeRequestId.make("pending-recovery-request");
    const pendingRequestNodeId =
      scenario === "starting-own-request" ? rootNodeId : NodeId.make("other-run-request");
    const projection = makeEmptyProjection(threadId, {
      thread: {
        archivedAt: null,
        deletedAt: null,
        settledOverride: null,
        snoozedUntil: null,
        forkedFrom: null,
        ...(scenario === "running-resume"
          ? {
              limitRecovery: {
                runId: RunId.make("run_queued_restart_limited"),
                resetAt: "2026-11-01T19:34:00.000Z",
                autoResume: true,
              },
            }
          : {}),
      },
      runtimeRequests: scenario.endsWith("request")
        ? [
            {
              id: pendingRequestId,
              nodeId: pendingRequestNodeId,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
            },
          ]
        : [],
      providerTurns:
        scenario === "starting-steered"
          ? [
              {
                id: ProviderTurnId.make("provider_turn_queued_restart_steered"),
                runAttemptId: steeredAttemptId,
                status: "interrupted",
              },
            ]
          : [],
      runs: [
        {
          id: runId,
          status,
          startedAt,
          rootNodeId,
          activeAttemptId: attemptId,
          userMessageId: MessageId.make("message_queued_restart"),
          queuePosition: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          ...(scenario === "running-resume"
            ? { usageLimitContinuationOfRunId: RunId.make("run_queued_restart_limited") }
            : {}),
          ...(status === "preparing"
            ? {
                workspacePreparation: {
                  type: "worktree",
                  baseRef: "parent-local-commit",
                  startFromOrigin: false,
                },
              }
            : {}),
        },
      ],
      attempts: [
        ...(scenario === "starting-steered"
          ? [{ id: steeredAttemptId, runId, rootNodeId, status: "interrupted" }]
          : []),
        {
          id: attemptId,
          runId,
          rootNodeId,
          status: status === "running" ? "running" : "pending",
          startedAt: status === "running" ? startedAt : null,
        },
      ],
      nodes: [
        ...(scenario === "starting-other-request"
          ? [
              {
                id: NodeId.make("other-run-request"),
                runId: RunId.make("earlier-run"),
                status: "waiting",
              },
            ]
          : []),
        {
          id: rootNodeId,
          runId,
          status: status === "running" ? "running" : "pending",
          startedAt: status === "running" ? startedAt : null,
        },
      ],
      messages:
        status === "starting" || status === "running"
          ? [
              {
                id: MessageId.make("message_queued_restart"),
                ...(scenario.startsWith("running-delegated")
                  ? { createdBy: "agent", creationSource: "mcp" }
                  : scenario === "running-resume"
                    ? { createdBy: "agent", creationSource: "server" }
                    : { createdBy: "user" }),
                ...(scenario === "starting-scheduled" ? { scheduledTaskId: "scheduled-task" } : {}),
              },
            ]
          : [],
      turnItems:
        scenario === "running-delegated-stopped"
          ? [
              {
                id: TurnItemId.make("turn_item_queued_restart_stop"),
                type: "run_interrupt_request",
                runId,
                nodeId: rootNodeId,
                status: "completed",
              },
            ]
          : scenario.endsWith("-request")
            ? [
                {
                  id: TurnItemId.make("pending-recovery-question"),
                  type: "user_input_request",
                  requestId: pendingRequestId,
                  runId: scenario === "starting-own-request" ? runId : RunId.make("earlier-run"),
                  nodeId: pendingRequestNodeId,
                  status: "waiting",
                },
              ]
            : [],
    });

    const { summary, committed, written } = yield* runReconcile([projection], {
      outboxEffects:
        scenario === "running-delegated-capped"
          ? [1, 1, 1].map((attemptCount) => ({ attemptCount }))
          : [],
    });
    assert.equal(summary.terminalizedRuns, terminalized ? 1 : 0);
    const command = committed[0]!;
    const runEvent = command.events.find((event) => event.type === "run.updated");
    const attemptEvent = command.events.find((event) => event.type === "run-attempt.updated");
    const nodeEvent = command.events.find((event) => event.type === "node.updated");
    assert.deepInclude(runEvent?.type === "run.updated" ? runEvent.payload : null, {
      status: terminalized ? "cancelled" : resent ? "starting" : "queued",
      startedAt: scenario === "starting-steered" ? startedAt : null,
    });
    assert.isEmpty(command.effects);
    assert.deepEqual(
      written.map((effect) => effect.request),
      resent ? [{ type: "provider-turn.start", runId }] : [],
    );
    if (terminalized) {
      assert.equal(
        attemptEvent?.type === "run-attempt.updated" ? attemptEvent.payload.status : null,
        "cancelled",
      );
      assert.equal(
        nodeEvent?.type === "node.updated" ? nodeEvent.payload.status : null,
        scenario === "starting-own-request" ? null : "cancelled",
      );
    } else if (!resent) {
      assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queuePosition : null, 1);
      assert.equal(runEvent?.type === "run.updated" ? runEvent.payload.queueHeld : false, true);
    }
    if (scenario === "running-resume") {
      const rearmed = command.events.find((event) => event.type === "thread.metadata-updated");
      assert.equal(
        rearmed?.type === "thread.metadata-updated"
          ? rearmed.payload.limitRecovery?.requestId
          : null,
        command.commandId,
      );
    }
  }),
);

it.effect("cancels the complete in-flight subtree and stops its persisted session", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread_recovery_cancel");
    const runId = RunId.make("run_recovery_cancel");
    const attemptId = RunAttemptId.make("attempt_recovery_cancel");
    const rootNodeId = NodeId.make("node_recovery_cancel");
    const providerThreadId = ProviderThreadId.make("provider_thread_recovery_cancel");
    const providerTurnId = ProviderTurnId.make("provider_turn_recovery_cancel");
    const providerSessionId = ProviderSessionId.make("provider_session_recovery_cancel");
    const { summary, committed } = yield* runReconcile(
      [
        makeEmptyProjection(threadId, {
          providerSessions: [
            {
              id: providerSessionId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              status: "ready",
              extensionStatuses: [{ key: "watch", text: "Watching" }],
            },
          ],
          providerThreads: [
            {
              id: providerThreadId,
              driver: ProviderDriverKind.make("codex"),
              providerInstanceId: ProviderInstanceId.make("codex"),
              status: "active",
            },
          ],
          providerTurns: [
            { id: providerTurnId, runAttemptId: attemptId, nodeId: rootNodeId, status: "running" },
          ],
          runs: [
            {
              id: runId,
              status: "starting",
              activeAttemptId: attemptId,
              providerThreadId,
              providerInstanceId: ProviderInstanceId.make("codex"),
            },
          ],
          attempts: [{ id: attemptId, runId, rootNodeId, status: "running" }],
          nodes: [{ id: rootNodeId, runId, status: "running" }],
          messages: [{ id: MessageId.make("message_recovery_cancel"), runId, streaming: true }],
          turnItems: [
            {
              id: TurnItemId.make("turn_item_recovery_cancel"),
              runId,
              nodeId: rootNodeId,
              status: "running",
            },
            ...(["assistant_message", "reasoning", "proposed_plan"] as const).map((type) => ({
              id: TurnItemId.make(`turn_item_recovery_cancel_${type}`),
              runId,
              nodeId: rootNodeId,
              type,
              status: "running",
              streaming: true,
            })),
          ],
        }),
      ],
      { cancelledEffectCount: 2 },
    );
    assert.equal(summary.terminalizedRuns, 1);
    assert.equal(summary.stoppedSessions, 1);
    assert.equal(summary.retiredEffects, 2);
    const command = committed[0]!;
    assert.deepEqual(command.cancelUnsettledEffects?.effectTypes, [
      "provider-session.apply-model-selection",
      "provider-session.apply-thread-title",
      "provider-turn.start",
      "provider-turn.interrupt",
      "provider-turn.steer",
      "provider-turn.restart",
      "runtime-request.respond",
    ]);
    const events = command.events;
    const messageEvent = events.find((event) => event.type === "message.updated");
    assert.isFalse(messageEvent?.type === "message.updated" && messageEvent.payload.streaming);
    const stoppedSession = events.find((event) => event.type === "provider-session.updated");
    assert.equal(
      stoppedSession?.type === "provider-session.updated" ? stoppedSession.payload.status : null,
      "stopped",
    );
    assert.deepEqual(
      stoppedSession?.type === "provider-session.updated"
        ? stoppedSession.payload.extensionStatuses
        : undefined,
      [],
    );
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === "turn-item.updated" && "streaming" in event.payload
          ? [[event.payload.type, event.payload.streaming]]
          : [],
      ),
      [
        ["assistant_message", false],
        ["reasoning", false],
        ["proposed_plan", false],
      ],
    );
  }),
);

it.effect("cancels workflow members and child roots without run ids after restart", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread_recovery_workflow_members");
    const childThreadId = ThreadId.make("thread_recovery_workflow_member_child");
    const memberId = NodeId.make("node_recovery_workflow_member");
    const providerInstanceId = ProviderInstanceId.make("claudeAgent");
    const driver = ProviderDriverKind.make("claudeAgent");
    const { committed } = yield* runReconcile([
      makeEmptyProjection(parentThreadId, {
        thread: { providerInstanceId },
        nodes: [
          {
            id: memberId,
            threadId: parentThreadId,
            runId: null,
            kind: "subagent",
            status: "running",
          },
        ],
        subagents: [
          {
            id: memberId,
            threadId: parentThreadId,
            runId: null,
            origin: "provider_native",
            status: "running",
            driver,
            providerInstanceId,
          },
        ],
      }),
      makeEmptyProjection(childThreadId, {
        thread: {
          providerInstanceId,
          creationSource: "provider",
          lineage: {
            parentThreadId,
            relationshipToParent: "subagent",
            rootThreadId: parentThreadId,
          },
        },
        nodes: [
          {
            id: NodeId.make("node_recovery_workflow_member_root"),
            threadId: childThreadId,
            runId: null,
            kind: "root_turn",
            status: "running",
          },
        ],
      }),
    ]);
    assert.deepEqual(
      committed.flatMap((command) =>
        command.events.map((event) => [
          command.threadId,
          event.type,
          "status" in event.payload ? event.payload.status : null,
        ]),
      ),
      [
        [parentThreadId, "subagent.updated", "cancelled"],
        [parentThreadId, "node.updated", "cancelled"],
        [childThreadId, "node.updated", "cancelled"],
      ],
    );
  }),
);

it.effect(
  "clears pendingBackgroundTasks and cancels stale items while leaving delegated tasks alone",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread_recovery_background");
      const settledRunId = RunId.make("run_recovery_background_settled");
      const activeRunId = RunId.make("run_recovery_background_active");
      const activeAttemptId = RunAttemptId.make("attempt_recovery_background_active");
      const activeRootNodeId = NodeId.make("node_recovery_background_active");
      const idleProviderThreadId = ProviderThreadId.make("provider_thread_idle");
      const secondaryProviderThreadId = ProviderThreadId.make("provider_thread_secondary");
      const staleItemId = TurnItemId.make("turn_item_stale");
      const nullRunCommandId = TurnItemId.make("turn_item_null_run");
      const nullRunSubagentId = TurnItemId.make("turn_item_null_subagent");
      const nativeSubagentId = NodeId.make("node_native_subagent");
      const doneSubagentId = NodeId.make("node_done_subagent");
      const delegatedTaskId = NodeId.make("node_delegated_task");
      const claudeInstanceId = ProviderInstanceId.make("claude");
      const secondaryInstanceId = ProviderInstanceId.make("claude-secondary");
      const subagentInstanceId = ProviderInstanceId.make("claude-subagent");
      const driver = ProviderDriverKind.make("claude");

      const { summary, committed } = yield* runReconcile([
        makeEmptyProjection(threadId, {
          providerThreads: [
            {
              id: idleProviderThreadId,
              driver,
              providerInstanceId: claudeInstanceId,
              status: "idle",
              pendingBackgroundTasks: [{ taskId: "bg-settled", description: "sleep 30" }],
            },
            {
              id: secondaryProviderThreadId,
              driver,
              providerInstanceId: secondaryInstanceId,
              status: "idle",
              pendingBackgroundTasks: [],
            },
          ],
          providerTurns: [{ runAttemptId: activeAttemptId, status: "running" }],
          runs: [
            { id: settledRunId, status: "completed", providerInstanceId: claudeInstanceId },
            {
              id: activeRunId,
              status: "running",
              activeAttemptId,
              providerInstanceId: claudeInstanceId,
            },
          ],
          attempts: [
            {
              id: activeAttemptId,
              runId: activeRunId,
              rootNodeId: activeRootNodeId,
              status: "running",
            },
          ],
          nodes: [
            { id: activeRootNodeId, runId: activeRunId, status: "running" },
            { id: nativeSubagentId, runId: settledRunId, status: "running", kind: "subagent" },
            { id: doneSubagentId, runId: settledRunId, status: "completed", kind: "subagent" },
            { id: delegatedTaskId, runId: activeRunId, status: "running", kind: "subagent" },
          ],
          subagents: [
            {
              id: nativeSubagentId,
              runId: settledRunId,
              origin: "provider_native",
              driver,
              providerInstanceId: claudeInstanceId,
              status: "running",
            },
            {
              id: doneSubagentId,
              runId: settledRunId,
              origin: "provider_native",
              driver,
              providerInstanceId: claudeInstanceId,
              status: "completed",
              result: "done",
            },
            {
              id: delegatedTaskId,
              runId: activeRunId,
              origin: "app_owned",
              childThreadId: ThreadId.make("thread:delegated-task"),
              driver,
              providerInstanceId: claudeInstanceId,
              status: "running",
            },
          ],
          turnItems: [
            {
              id: staleItemId,
              runId: settledRunId,
              nodeId: null,
              providerThreadId: idleProviderThreadId,
              type: "command_execution",
              status: "running",
            },
            {
              id: nullRunCommandId,
              runId: null,
              nodeId: null,
              providerThreadId: secondaryProviderThreadId,
              type: "command_execution",
              status: "running",
            },
            {
              id: nullRunSubagentId,
              runId: null,
              nodeId: null,
              providerThreadId: secondaryProviderThreadId,
              type: "subagent",
              status: "running",
              providerInstanceId: subagentInstanceId,
            },
            {
              id: TurnItemId.make(`turn_item:${nativeSubagentId}`),
              runId: settledRunId,
              nodeId: nativeSubagentId,
              providerThreadId: idleProviderThreadId,
              type: "subagent",
              status: "running",
              subagentId: nativeSubagentId,
              origin: "provider_native",
              childThreadId: null,
              providerInstanceId: claudeInstanceId,
              title: "native helper",
            },
            {
              id: TurnItemId.make(`turn_item:${delegatedTaskId}`),
              runId: activeRunId,
              nodeId: delegatedTaskId,
              providerThreadId: idleProviderThreadId,
              type: "subagent",
              status: "running",
              subagentId: delegatedTaskId,
              origin: "app_owned",
              childThreadId: ThreadId.make("thread:delegated-task"),
              providerInstanceId: claudeInstanceId,
              title: "delegated child",
            },
          ],
        }),
      ]);
      assert.equal(summary.terminalizedRuns, 1);
      const events = committed[0]?.events ?? [];
      const cancelledSubagents = events
        .filter((event) => event.type === "subagent.updated")
        .map((event) => event.payload.id);
      assert.deepEqual(cancelledSubagents, [nativeSubagentId]);
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "subagent" &&
            event.payload.subagentId === delegatedTaskId,
        ),
      );
      const nullRunSubagentEvent = events.find(
        (event) => event.type === "turn-item.updated" && event.payload.id === nullRunSubagentId,
      );
      assert.equal(nullRunSubagentEvent?.providerInstanceId, subagentInstanceId);
      const nullRunCmdEvent = events.find(
        (event) => event.type === "turn-item.updated" && event.payload.id === nullRunCommandId,
      );
      assert.equal(nullRunCmdEvent?.providerInstanceId, secondaryInstanceId);
      const idleUpdate = events.find(
        (event) =>
          event.type === "provider-thread.updated" && event.payload.id === idleProviderThreadId,
      );
      assert.deepEqual(
        idleUpdate?.type === "provider-thread.updated"
          ? idleUpdate.payload.pendingBackgroundTasks
          : undefined,
        [],
      );
    }),
);
