import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type ModelSelection,
  type ProviderApprovalDecision,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderTurnId,
  type RuntimeMode,
  type RuntimeRequestId,
  ThreadId,
} from "@cheche/contracts";
import type * as AcpSessionRuntime from "@cheche/provider-acp/server/AcpSessionRuntime";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import {
  ProviderAdapterTurnStartError,
  type ProviderAdapterV2Error,
  type ProviderAdapterV2Event,
  ProviderAdapterV2RuntimePolicy,
  ProviderCompactionUnsupportedError,
} from "@cheche/provider-core/server/ProviderAdapter";
import { KiroSettings } from "@cheche/provider-kiro/settings";
import {
  KIRO_PROVIDER,
  kiroApprovalOptions,
  kiroAutopilotValue,
  kiroPermissionDisposition,
  makeKiroAdapterV2,
} from "@cheche/provider-kiro/testing";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@cheche/provider-testing/replayGate";
import { readProviderReplayTranscript } from "@cheche/provider-testing/replayTranscript";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@cheche/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const SESSION_ID = "sess_abb5e0cf-d4a2-4360-9f03-2f8f0889a707";
const ENABLED_KIRO_SETTINGS = Schema.decodeSync(KiroSettings)({ enabled: true });

type Frame = Record<string, unknown>;
const outbound = (method: string, params: unknown = "<any>", label = method): Frame => ({
  type: "expect_outbound",
  label,
  frame: { kind: "request", method, params },
});
const answer = (method: string, result: unknown, label = `${method}.result`): Frame => ({
  type: "emit_inbound",
  label,
  frame: { kind: "response", method, result },
});
const update = (sessionUpdate: Record<string, unknown>): Frame => ({
  type: "emit_inbound",
  label: `update.${String(sessionUpdate.sessionUpdate)}`,
  frame: {
    kind: "notification",
    method: "session/update",
    params: { sessionId: SESSION_ID, update: sessionUpdate },
  },
});
const kiroNotification = (method: string, params: unknown): Frame => ({
  type: "emit_inbound",
  label: method,
  frame: { kind: "notification", method, params },
});

const KIRO_V3_INITIALIZE = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true },
    sessionCapabilities: { close: {} },
    _meta: {
      kiro: {
        extensionMethods: ["_kiro/session/compact"],
      },
    },
  },
  authMethods: [],
};

const KIRO_V3_INITIALIZE_WITHOUT_EXTENSIONS = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, embeddedContext: true },
    mcpCapabilities: { http: true, sse: true },
  },
  authMethods: [],
};

const option = (value: string, name = value) => ({ value, name });
const autopilotOption = (currentValue: "on" | "off") => ({
  type: "select",
  id: "autopilot",
  name: "Autopilot",
  currentValue,
  options: [option("on", "Autopilot"), option("off", "Supervised")],
});
const modeOption = {
  type: "select",
  id: "mode",
  name: "Mode",
  category: "mode",
  currentValue: "vibe",
  options: [option("vibe", "Default"), option("spec", "Spec"), option("plan", "Plan")],
};
const modelOption = (currentValue: string) => ({
  type: "select",
  id: "model",
  name: "Model",
  category: "model",
  currentValue,
  options: [option("auto", "Auto"), option("claude-sonnet", "Claude Sonnet")],
});
const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const kiroModelChoice = (
  value: string,
  name: string,
  effort?: { readonly levels: ReadonlyArray<string>; readonly defaultLevel: string },
) => ({
  value,
  name,
  _meta: {
    kiro:
      effort === undefined
        ? { hasEffort: false, thinkingToggleable: false }
        : {
            hasEffort: true,
            effortSchemaPath: "output_config",
            effortLevels: effort.levels,
            defaultEffortLevel: effort.defaultLevel,
            thinkingToggleable: false,
          },
  },
});
const kiroModelOption = (currentValue: string) => ({
  type: "select",
  id: "model",
  name: "Model",
  category: "model",
  currentValue,
  options: [
    kiroModelChoice("auto", "Auto"),
    kiroModelChoice("claude-opus-5.5", "Claude Opus 5.5", {
      levels: CLAUDE_EFFORT_LEVELS,
      defaultLevel: "medium",
    }),
    kiroModelChoice("claude-sonnet-4.5", "Claude Sonnet 4.5"),
  ],
});
const effortOption = (currentValue: string, levels: ReadonlyArray<string>) => ({
  type: "select",
  id: "effortLevel",
  name: "Effort",
  category: "thought_level",
  currentValue,
  options: levels.map((level) => option(level)),
});
const setConfig = (
  configId: string,
  value: string,
  configOptions: ReadonlyArray<unknown>,
): ReadonlyArray<Frame> => [
  outbound("session/set_config_option", { sessionId: SESSION_ID, configId, value }),
  answer("session/set_config_option", { configOptions }),
];
const reasoning = (value: string) => [{ id: "reasoningEffort", value }];
const sessionSetup = (configOptions: ReadonlyArray<unknown>) => ({
  _meta: { schemaVersion: "1.0.0", id: SESSION_ID, agentMode: "vibe", source: "local" },
  sessionId: SESSION_ID,
  modes: {
    currentModeId: "vibe",
    availableModes: [
      { id: "vibe", name: "Default" },
      { id: "spec", name: "Spec" },
      { id: "plan", name: "Plan" },
    ],
  },
  configOptions,
});
const closeSession: ReadonlyArray<Frame> = [
  outbound("session/close", { sessionId: SESSION_ID }),
  answer("session/close", {}),
];
const turnPrompt = outbound("session/prompt", { sessionId: SESSION_ID, prompt: "<any>" });
const completedPrompt: ReadonlyArray<Frame> = [
  turnPrompt,
  answer("session/prompt", { stopReason: "end_turn" }),
];
const newSessionFrames = (
  configOptions: ReadonlyArray<unknown>,
  initialize: unknown = KIRO_V3_INITIALIZE,
  withNoise = false,
): ReadonlyArray<Frame> => [
  outbound("initialize"),
  answer("initialize", initialize),
  outbound("session/new", { cwd: "<workspace>", mcpServers: "<any>" }),
  ...(withNoise
    ? [
        kiroNotification("_kiro/mcp/status", { sessionId: SESSION_ID, servers: [] }),
        kiroNotification("_kiro/sessions/changed", { upserted: [], deleted: [] }),
      ]
    : []),
  answer("session/new", sessionSetup(configOptions)),
];
const openSessionFrames = (configOptions: ReadonlyArray<unknown>): ReadonlyArray<Frame> => [
  ...newSessionFrames(configOptions, KIRO_V3_INITIALIZE, true),
  ...setConfig(
    "autopilot",
    "off",
    configOptions.map((entry) =>
      (entry as { id: string }).id === "autopilot" ? autopilotOption("off") : entry,
    ),
  ),
];

const runKiroScript = Effect.fn("runKiroScript")(function* (input: {
  readonly scenario: string;
  readonly frames: ReadonlyArray<Frame>;
  readonly model?: string;
  readonly options?: ModelSelection["options"];
  readonly runtimeMode?: RuntimeMode;
  readonly replayGate?: ProviderReplayGate;
  readonly testHooks?: Parameters<typeof makeKiroAdapterV2>[0]["testHooks"];
  readonly wrapCancel?: (
    send: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly drive: (session: {
    readonly events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>;
    readonly startTurn: Effect.Effect<void, ProviderAdapterV2Error>;
    readonly startTurnOn: (
      ordinal: number,
      model: string,
      options?: ModelSelection["options"],
    ) => Effect.Effect<void, ProviderAdapterV2Error>;
    readonly compact: (ordinal: number) => Effect.Effect<void, ProviderAdapterV2Error>;
    readonly interrupt: (
      providerTurnId: ProviderTurnId,
    ) => Effect.Effect<void, ProviderAdapterV2Error>;
    readonly respond: (
      requestId: RuntimeRequestId,
      decision: ProviderApprovalDecision,
    ) => Effect.Effect<void, ProviderAdapterV2Error>;
  }) => Effect.Effect<void, ProviderAdapterV2Error>;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: `che-kiro-${input.scenario}-`,
  });
  const statusPath = path.join(replayDir, "status.json");
  const transcript = yield* decodeAcpReplayTranscript(
    {
      provider: KIRO_PROVIDER,
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: input.scenario,
      entries: input.frames as never,
    },
    KIRO_PROVIDER,
  );
  const instanceId = ProviderInstanceId.make(`kiro-${input.scenario}`);
  const scriptPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
  );
  const adapter = yield* makeKiroAdapterV2({
    instanceId,
    settings: ENABLED_KIRO_SETTINGS,
    environment: {},
    selfInvocation: yield* resolveSelfInvocation(),
    makeRuntime: (runtimeInput) =>
      makeAcpReplayRuntime({
        transcript,
        statusPath,
        scriptPath,
        childProcessSpawner,
        fileSystem,
        ...(input.replayGate === undefined ? {} : { replayGate: input.replayGate }),
      })(runtimeInput).pipe(
        Effect.map((runtime) =>
          input.wrapCancel === undefined
            ? runtime
            : { ...runtime, cancel: input.wrapCancel(runtime.cancel) },
        ),
      ),
    ...(input.testHooks === undefined ? {} : { testHooks: input.testHooks }),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => input.replayGate?.releaseAll()));
  const threadId = ThreadId.make(`thread-kiro-${input.scenario}`);
  const modelSelection = {
    instanceId,
    model: input.model ?? "default",
    ...(input.options === undefined ? {} : { options: input.options }),
  };
  const runtimePolicy = ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode ?? "approval-required",
    interactionMode: "default",
    cwd: replayDir,
  });
  yield* Effect.gen(function* () {
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-kiro-${input.scenario}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
    const now = yield* DateTime.now;
    const turnInput = (
      ordinal: number,
      model: string,
      options?: ModelSelection["options"],
      messageText = "Say hello",
    ) =>
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now,
        ordinal,
        modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
        messageText,
      });
    const startTurnOn = (ordinal: number, model: string, options?: ModelSelection["options"]) =>
      session.startTurn(turnInput(ordinal, model, options));
    yield* input.drive({
      events: session.events,
      startTurn: startTurnOn(1, modelSelection.model, input.options),
      startTurnOn,
      compact: (ordinal) =>
        session.compactThread === undefined
          ? Effect.die(new Error("Kiro adapter does not offer compactThread"))
          : session.compactThread(
              turnInput(ordinal, modelSelection.model, input.options, "/compact"),
            ),
      interrupt: (providerTurnId) => session.interruptTurn({ providerThread, providerTurnId }),
      respond: (requestId, decision) => session.respondToRuntimeRequest({ requestId, decision }),
    });
  }).pipe(Effect.scoped);
  yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
});

const collectTurn = (events: Stream.Stream<ProviderAdapterV2Event, ProviderAdapterV2Error>) =>
  events.pipe(
    Stream.takeUntil((event) => event.type === "turn.terminal"),
    Stream.runCollect,
    Effect.map((collected) => Array.from(collected)),
  );
const terminalStatus = (events: ReadonlyArray<ProviderAdapterV2Event>) => {
  const terminal = events.find((event) => event.type === "turn.terminal");
  return terminal?.type === "turn.terminal" ? terminal.status : undefined;
};

describe("KiroAdapterV2", () => {
  it.effect("opens a session and refuses compaction on a deployment with no Kiro extensions", () =>
    runKiroScript({
      scenario: "no-extensions",
      frames: [
        ...newSessionFrames([modeOption], KIRO_V3_INITIALIZE_WITHOUT_EXTENSIONS),
        turnPrompt,
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } }),
        answer("session/prompt", { stopReason: "end_turn" }),
      ],
      drive: ({ events, startTurn, compact }) =>
        Effect.gen(function* () {
          yield* startTurn;
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          const compacted = yield* Effect.exit(compact(2));
          const error = Exit.isFailure(compacted) ? Cause.squash(compacted.cause) : undefined;
          assert.instanceOf(error, ProviderAdapterTurnStartError);
          assert.instanceOf(
            (error as ProviderAdapterTurnStartError).cause,
            ProviderCompactionUnsupportedError,
          );
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("switches back to Kiro's default model after a named one", () =>
    runKiroScript({
      scenario: "default-after-named",
      frames: [
        ...openSessionFrames([modeOption, modelOption("auto"), autopilotOption("on")]),
        ...completedPrompt,
        ...setConfig("model", "claude-sonnet", [
          modeOption,
          modelOption("claude-sonnet"),
          autopilotOption("off"),
        ]),
        ...completedPrompt,
        ...setConfig("model", "auto", [modeOption, modelOption("auto"), autopilotOption("off")]),
        ...completedPrompt,
        ...closeSession,
      ],
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          for (const [ordinal, model] of [
            [1, "default"],
            [2, "claude-sonnet"],
            [3, "default"],
          ] as const) {
            yield* startTurnOn(ordinal, model);
            assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          }
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sets the thread's effort once the model write advertises it, and after a switch", () =>
    runKiroScript({
      scenario: "effort-after-model",
      model: "claude-opus-5.5",
      options: reasoning("high"),
      frames: [
        ...newSessionFrames([modeOption, kiroModelOption("auto"), autopilotOption("on")]),
        ...setConfig("model", "claude-opus-5.5", [
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("on"),
          effortOption("medium", CLAUDE_EFFORT_LEVELS),
        ]),
        ...setConfig("effortLevel", "high", [
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("on"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
        ]),
        ...setConfig("autopilot", "off", [
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
        ]),
        ...completedPrompt,
        ...completedPrompt,
        ...setConfig("model", "claude-sonnet-4.5", [
          modeOption,
          kiroModelOption("claude-sonnet-4.5"),
          autopilotOption("off"),
        ]),
        ...completedPrompt,
        ...setConfig("model", "claude-opus-5.5", [
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
          effortOption("medium", CLAUDE_EFFORT_LEVELS),
        ]),
        ...setConfig("effortLevel", "high", [
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
        ]),
        ...completedPrompt,
        ...closeSession,
      ],
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          for (const [ordinal, model] of [
            [1, "claude-opus-5.5"],
            [2, "claude-opus-5.5"],
            [3, "claude-sonnet-4.5"],
            [4, "claude-opus-5.5"],
          ] as const) {
            yield* startTurnOn(ordinal, model, reasoning("high"));
            assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          }
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("waits for Kiro to advertise the model before setting its effort", () =>
    runKiroScript({
      scenario: "effort-after-advert",
      model: "claude-opus-5.5",
      options: reasoning("high"),
      frames: [
        ...newSessionFrames([modeOption, autopilotOption("on")]),
        ...setConfig("model", "claude-opus-5.5", [modeOption, autopilotOption("on")]),
        update({
          sessionUpdate: "config_option_update",
          configOptions: [
            modeOption,
            kiroModelOption("claude-opus-5.5"),
            effortOption("medium", CLAUDE_EFFORT_LEVELS),
            autopilotOption("on"),
          ],
        }),
        ...setConfig("effortLevel", "high", [
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
          autopilotOption("on"),
        ]),
        ...setConfig("autopilot", "off", [
          modeOption,
          kiroModelOption("claude-opus-5.5"),
          effortOption("high", CLAUDE_EFFORT_LEVELS),
          autopilotOption("off"),
        ]),
        ...completedPrompt,
        ...closeSession,
      ],
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          yield* startTurnOn(1, "claude-opus-5.5", reasoning("high"));
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("answers a stale 'this session' approval with Kiro's allow_once", () =>
    runKiroScript({
      scenario: "stale-session-approval",
      frames: [
        ...openSessionFrames([modeOption, autopilotOption("on")]),
        turnPrompt,
        {
          type: "emit_inbound",
          label: "session/request_permission",
          frame: {
            kind: "request",
            method: "session/request_permission",
            params: {
              sessionId: SESSION_ID,
              toolCall: { toolCallId: "call-1", title: "Write File", kind: "edit" },
              options: [
                { optionId: "accept", name: "Allow", kind: "allow_once" },
                { optionId: "always-accept", name: "Always allow", kind: "allow_always" },
                { optionId: "reject", name: "Deny", kind: "reject_once" },
              ],
            },
          },
        },
        {
          type: "expect_outbound",
          label: "session/request_permission.result",
          frame: {
            kind: "response",
            method: "session/request_permission",
            result: { outcome: { outcome: "selected", optionId: "accept" } },
          },
        },
        answer("session/prompt", { stopReason: "end_turn" }),
        ...closeSession,
      ],
      drive: ({ events, startTurn, respond }) =>
        Effect.gen(function* () {
          const pending = yield* Deferred.make<RuntimeRequestId>();
          const turn = yield* collectTurn(
            events.pipe(
              Stream.tap((event) =>
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
                  ? Deferred.succeed(pending, event.runtimeRequest.id)
                  : Effect.void,
              ),
            ),
          ).pipe(Effect.forkChild);
          yield* startTurn;
          yield* respond(yield* Deferred.await(pending), "acceptForSession");
          assert.equal(terminalStatus(yield* Fiber.join(turn)), "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("KiroAdapterV2 agents", () => {
  const agentModeOption = (currentValue: string) => ({
    ...modeOption,
    currentValue,
    options: [...modeOption.options, option("reviewer", "reviewer")],
  });
  const agent = (value: string) => [{ id: "mode", value }];

  it.effect("selects the thread's agent before its model, which the agent would replace", () =>
    runKiroScript({
      scenario: "agent-then-model",
      model: "claude-opus-5.5",
      options: agent("reviewer"),
      frames: [
        ...newSessionFrames([
          agentModeOption("vibe"),
          kiroModelOption("auto"),
          autopilotOption("on"),
        ]),
        ...setConfig("mode", "reviewer", [
          agentModeOption("reviewer"),
          kiroModelOption("claude-sonnet-4.5"),
          autopilotOption("on"),
        ]),
        ...setConfig("model", "claude-opus-5.5", [
          agentModeOption("reviewer"),
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("on"),
        ]),
        ...setConfig("autopilot", "off", [
          agentModeOption("reviewer"),
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
        ]),
        ...completedPrompt,
        ...setConfig("mode", "spec", [
          agentModeOption("spec"),
          kiroModelOption("claude-opus-5.5"),
          autopilotOption("off"),
        ]),
        ...completedPrompt,
        ...closeSession,
      ],
      drive: ({ events, startTurnOn }) =>
        Effect.gen(function* () {
          yield* startTurnOn(1, "claude-opus-5.5", agent("reviewer"));
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
          yield* startTurnOn(2, "claude-opus-5.5", agent("spec"));
          assert.equal(terminalStatus(yield* collectTurn(events)), "completed");
        }),
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("KiroAdapterV2 early Stop", () => {
  const kiroInfo = (label: string, kiro: Record<string, unknown>): Frame => ({
    ...update({ sessionUpdate: "session_info_update", _meta: { kiro } }),
    label,
  });
  const messageIdEcho = kiroInfo("message-id", {
    userMessageId: "message-2",
    kind: "user_message_id_assigned",
  });
  const focusUpdate = kiroInfo("focus", {
    focus: { status: "in_progress" },
    kind: "focus_update",
    status: "in_progress",
  });
  const turnStart = kiroInfo("turn-start", {
    turnStart: true,
    kind: "turn_start",
    messageId: "message-2-turn-start",
  });
  const cancel: Frame = {
    type: "expect_outbound",
    label: "session/cancel",
    frame: { kind: "notification", method: "session/cancel", params: { sessionId: SESSION_ID } },
  };
  const cancelled = answer("session/prompt", { stopReason: "cancelled" });

  const earlyStop = (input: {
    readonly frames: ReadonlyArray<Frame>;
    readonly gates: ReadonlyArray<string>;
    readonly drive: (stop: {
      readonly replayGate: ProviderReplayGate;
      readonly cancelSent: Deferred.Deferred<void>;
      readonly cancelWritten: Deferred.Deferred<void>;
      readonly stopFiber: Fiber.Fiber<Exit.Exit<void, ProviderAdapterV2Error>>;
    }) => Effect.Effect<void>;
  }) =>
    Effect.gen(function* () {
      const replayGate = makeProviderReplayGate(input.gates);
      const cancelHeld = yield* Deferred.make<void>();
      const cancelSent = yield* Deferred.make<void>();
      const cancelWritten = yield* Deferred.make<void>();
      yield* runKiroScript({
        scenario: "early-stop",
        replayGate,
        testHooks: {
          onCancelHeld: () => Deferred.succeed(cancelHeld, undefined).pipe(Effect.asVoid),
        },
        wrapCancel: (send) =>
          Deferred.succeed(cancelSent, undefined).pipe(
            Effect.andThen(send),
            Effect.andThen(Deferred.succeed(cancelWritten, undefined)),
            Effect.asVoid,
          ),
        frames: [
          ...openSessionFrames([modeOption, autopilotOption("on")]),
          turnPrompt,
          ...input.frames,
          ...closeSession,
        ],
        drive: ({ events, startTurn, interrupt }) =>
          Effect.gen(function* () {
            const running = yield* Deferred.make<ProviderTurnId>();
            const turn = yield* collectTurn(
              events.pipe(
                Stream.tap((event) =>
                  event.type === "provider_turn.updated" && event.providerTurn.status === "running"
                    ? Deferred.succeed(running, event.providerTurn.id)
                    : Effect.void,
                ),
              ),
            ).pipe(Effect.forkChild);
            yield* startTurn;
            const stop = yield* interrupt(yield* Deferred.await(running)).pipe(
              Effect.exit,
              Effect.forkChild,
            );
            yield* Deferred.await(cancelHeld);
            yield* input.drive({ replayGate, cancelSent, cancelWritten, stopFiber: stop });
            if (Exit.isSuccess(yield* Fiber.join(stop))) {
              assert.equal(terminalStatus(yield* Fiber.join(turn)), "interrupted");
            } else {
              assert.isUndefined(turn.pollUnsafe());
            }
          }),
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped);

  it.effect("holds Stop past Kiro's message-id echo until its turn_start", () =>
    earlyStop({
      gates: ["message-id", "turn-start"],
      frames: [messageIdEcho, focusUpdate, turnStart, cancel, cancelled],
      drive: ({ replayGate, cancelSent, stopFiber }) =>
        Effect.gen(function* () {
          replayGate.release("message-id");
          yield* Effect.promise(() => replayGate.waitForReached("turn-start"));
          assert.isFalse(yield* Deferred.isDone(cancelSent));
          replayGate.release("turn-start");
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(stopFiber)));
          assert.isTrue(yield* Deferred.isDone(cancelSent));
        }),
    }),
  );

  it.effect("cancels 2 s after the prompt when Kiro shows nothing but the echo", () =>
    earlyStop({
      gates: ["message-id", "focus"],
      frames: [messageIdEcho, focusUpdate, cancel, cancelled],
      drive: ({ replayGate, cancelSent, stopFiber }) =>
        Effect.gen(function* () {
          replayGate.release("message-id");
          yield* Effect.promise(() => replayGate.waitForReached("focus"));
          yield* TestClock.adjust("1999 millis");
          assert.isFalse(yield* Deferred.isDone(cancelSent));
          yield* TestClock.adjust("1 millis");
          yield* Deferred.await(cancelSent);
          replayGate.release("focus");
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(stopFiber)));
        }),
    }),
  );

  it.effect("fails a Stop Kiro never acknowledges after the 10 s wait and keeps the turn", () =>
    earlyStop({
      gates: [],
      frames: [messageIdEcho, cancel],
      drive: ({ cancelWritten, stopFiber }) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("2 seconds");
          yield* Deferred.await(cancelWritten);
          yield* TestClock.adjust("9999 millis");
          assert.isUndefined(stopFiber.pollUnsafe());
          yield* TestClock.adjust("1 millis");
          const error = Exit.findErrorOption(yield* Fiber.join(stopFiber));
          assert.equal(Option.getOrUndefined(error)?._tag, "ProviderAdapterInterruptTimeoutError");
        }),
    }),
  );
});

describe("KiroAdapterV2 unknown model", () => {
  it.effect("fails the turn with Kiro's own unavailable-model message", () =>
    Effect.gen(function* () {
      const recorded = yield* readProviderReplayTranscript(
        new URL("../testkit/fixtures/kiro_unknown_model/kiro_transcript.ndjson", import.meta.url),
      );
      const firstPromptAnswer = recorded.entries.findIndex(
        (entry) =>
          entry.type === "emit_inbound" &&
          (entry.frame as { kind?: unknown; method?: unknown }).kind === "response" &&
          (entry.frame as { method?: unknown }).method === "session/prompt",
      );
      const frames = recorded.entries.slice(0, firstPromptAnswer + 1).map((entry) => {
        const frame = entry.type === "runtime_exit" ? undefined : (entry.frame as Frame);
        return frame?.method === "session/prompt" && frame.kind === "request"
          ? { ...entry, frame: { ...frame, params: "<any>" } }
          : entry;
      });
      const sessionId = recorded.entries.flatMap((entry) => {
        const frame = entry.type === "runtime_exit" ? undefined : (entry.frame as Frame);
        const result = frame?.result as { sessionId?: unknown } | undefined;
        return frame?.method === "session/new" && typeof result?.sessionId === "string"
          ? [result.sessionId]
          : [];
      })[0];
      yield* runKiroScript({
        scenario: "unknown-model",
        model: "not-a-kiro-model",
        runtimeMode: "full-access",
        frames: [
          ...(frames as ReadonlyArray<Frame>),
          outbound("session/close", { sessionId }),
          answer("session/close", {}),
        ],
        drive: ({ events, startTurn }) =>
          Effect.gen(function* () {
            yield* startTurn;
            const terminal = (yield* collectTurn(events)).find(
              (event) => event.type === "turn.terminal",
            );
            if (terminal?.type !== "turn.terminal" || terminal.status !== "failed") {
              return yield* Effect.die(new Error("the unknown model must fail its turn"));
            }
            assert.include(terminal.failure.message, "not-a-kiro-model");
            assert.include(terminal.failure.message, "is not available");
            assert.equal(terminal.failure.code, "-32000");
          }),
      });
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("Kiro permission policy", () => {
  const policy = (input: {
    readonly runtimeMode: RuntimeMode;
    readonly approvalPolicy?: unknown;
    readonly sandboxPolicy?: unknown;
  }) =>
    ProviderAdapterV2RuntimePolicy.make({
      interactionMode: "default",
      cwd: "/workspace",
      ...input,
    });

  it("keeps Autopilot on only for an unrestricted Full access thread", () => {
    assert.equal(kiroAutopilotValue(policy({ runtimeMode: "full-access" })), "on");
    assert.equal(kiroAutopilotValue(policy({ runtimeMode: "approval-required" })), "off");
    assert.equal(
      kiroAutopilotValue(policy({ runtimeMode: "full-access", approvalPolicy: "on-request" })),
      "off",
    );
    assert.equal(
      kiroAutopilotValue(
        policy({ runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } }),
      ),
      "off",
    );
  });

  it("never lets a policy approval persist Kiro's workspace-wide allow_always", () => {
    const request = (
      options: EffectAcpSchema.RequestPermissionRequest["options"],
    ): EffectAcpSchema.RequestPermissionRequest => ({
      sessionId: "session-1",
      toolCall: { toolCallId: "call-1", title: "Write File", kind: "edit" },
      options,
    });
    const fullAccess = policy({ runtimeMode: "full-access" });
    assert.equal(
      kiroPermissionDisposition(
        fullAccess,
        request([
          { optionId: "accept", name: "Allow", kind: "allow_once" },
          { optionId: "always-accept", name: "Always allow", kind: "allow_always" },
        ]),
      ),
      "allow",
    );
    const alwaysOnly = request([
      { optionId: "always-accept", name: "Always allow", kind: "allow_always" },
      { optionId: "reject", name: "Deny", kind: "reject_once" },
    ]);
    assert.equal(kiroPermissionDisposition(fullAccess, alwaysOnly), "ask");
    assert.deepEqual(
      kiroApprovalOptions(alwaysOnly).map((entry) => entry.decision),
      ["acceptForSession", "decline", "cancel"],
    );
  });
});
