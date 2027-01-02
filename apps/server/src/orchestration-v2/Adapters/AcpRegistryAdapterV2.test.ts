import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@cheche/contracts";
import { pendingBackgroundTurnItems } from "@cheche/shared/orchestrationV2PendingBackgroundWork";
import { resolveSelfInvocation, selfInvocationArgs } from "@cheche/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeProviderFailure } from "@cheche/provider-core/server/failure";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@cheche/provider-core/server/ProviderContinuationRequests";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@cheche/provider-testing/replayGate";
import { AcpRegistryAdapterV2Driver } from "@cheche/provider-acp-registry/server";
import * as AcpRegistryRuntimeCoordinator from "@cheche/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@cheche/provider-acp-registry/server/AcpRegistrySupport";
import {
  ACP_REGISTRY_PROVIDER,
  makeAcpRegistryAdapterV2,
  type AcpRegistryLiveConfiguration,
} from "@cheche/provider-acp-registry/testing";
import * as AcpSessionRuntime from "@cheche/provider-acp/server/AcpSessionRuntime";
import { ACP_SESSION_MODE_OPTION_ID } from "@cheche/provider-acp/server/sessionConfig";
import * as ServerSettings from "../../serverSettings.ts";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";

type Frame = Record<string, unknown>;
type Ev = ProviderAdapter.ProviderAdapterV2Event;

const decodeSettings = Schema.decodeUnknownEffect(AcpRegistryAdapterV2Driver.configSchema);
const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerRegistry = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json({ version: "1.0.0", agents: [] })),
    ),
  ),
);
const layerTest = AcpRegistrySupport.layerFromHost.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      IdAllocator.layer,
      McpProviderSessions.layer,
      layerHost,
      layerRegistry,
      ServerSettings.layerTest(),
    ),
  ),
);

const withCatalogResolve = <A, E, R>(
  resolve: AcpRegistrySupport.AcpRegistryCatalog["Service"]["resolve"],
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.flatMap(AcpRegistrySupport.AcpRegistryCatalog, (catalog) =>
    effect.pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, { ...catalog, resolve }),
    ),
  );

const replayScriptUrl = new URL("../../../scripts/acp-replay-agent.ts", import.meta.url);
const mockAgentUrl = new URL("../../../scripts/acp-mock-agent.ts", import.meta.url);

const outReq = (method: string, params: unknown = "<any>"): Frame => ({
  type: "expect_outbound",
  frame: { kind: "request", method, params },
});
const outRes = (method: string, result: unknown): Frame => ({
  type: "expect_outbound",
  frame: { kind: "response", method, result },
});
const inRes = (method: string, result: unknown): Frame => ({
  type: "emit_inbound",
  frame: { kind: "response", method, result },
});
const inErr = (
  method: string,
  error: { readonly code: number; readonly message: string },
  label?: string,
): Frame => ({
  type: "emit_inbound",
  ...(label === undefined ? {} : { label }),
  frame: { kind: "response", method, error },
});
const inReq = (method: string, params: unknown, label?: string): Frame => ({
  type: "emit_inbound",
  ...(label === undefined ? {} : { label }),
  frame: { kind: "request", method, params },
});
const inNotify = (method: string, params: unknown): Frame => ({
  type: "emit_inbound",
  frame: { kind: "notification", method, params },
});
const upd = (sessionId: string, update: Record<string, unknown>, label?: string): Frame => ({
  type: "emit_inbound",
  ...(label === undefined ? {} : { label }),
  frame: { kind: "notification", method: "session/update", params: { sessionId, update } },
});
const msg = (
  sessionId: string,
  text: string,
  extra: Record<string, unknown> = {},
  label?: string,
) =>
  upd(
    sessionId,
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...extra },
    label,
  );
const tool = (
  sessionId: string,
  toolCallId: string,
  fields: Record<string, unknown>,
  label?: string,
) => upd(sessionId, { sessionUpdate: "tool_call_update", toolCallId, ...fields }, label);
const bashTool = (sessionId: string, toolCallId: string, command: string, label?: string) =>
  tool(
    sessionId,
    toolCallId,
    { name: "Bash", title: "Run", kind: "execute", status: "in_progress", rawInput: { command } },
    label,
  );
const marker = (sessionId: string, title: string) =>
  upd(sessionId, { sessionUpdate: "session_info_update", title });
const childState = (parent: string, child: string, state: string, label?: string) =>
  upd(parent, { sessionUpdate: "subagent_update", sessionId: child, state: { state } }, label);
const openFrames = (sessionId: string, init: Record<string, unknown>): Array<Frame> => [
  outReq("initialize"),
  inRes("initialize", init),
  outReq("session/new"),
  inRes("session/new", { sessionId }),
];

const CS = "claude-session";
const COP = "copilot-session";
const claudeOpen = openFrames(CS, {
  protocolVersion: 2,
  info: { name: "@agentclientprotocol/claude-agent-acp", version: "0.90.0" },
  capabilities: { session: {} },
  authMethods: [],
});
const claudePrompt = (n: number): Array<Frame> => [
  outReq("session/prompt"),
  upd(CS, {
    sessionUpdate: "user_message",
    messageId: `user-${n}`,
    content: [{ type: "text", text: "test prompt" }],
  }),
  inRes("session/prompt", { messageId: `user-${n}` }),
  upd(CS, { sessionUpdate: "state_update", state: "running" }),
];
const claudeIdle = (stopReason: string, extra: Record<string, unknown> = {}) =>
  upd(CS, { sessionUpdate: "state_update", state: "idle", stopReason, ...extra });
const claudeClose = [outReq("session/close", { sessionId: CS }), inRes("session/close", {})];
const claudeChild = [
  tool(CS, "agent-1", {
    name: "Agent",
    title: "Review",
    kind: "think",
    status: "in_progress",
    rawInput: { prompt: "Review the code", description: "Review", run_in_background: true },
  }),
  childState(CS, "child-1", "running"),
  upd("child-1", {
    sessionUpdate: "session_message",
    messageId: "agent-1",
    senderSessionId: CS,
    recipientSessionId: "child-1",
    content: [{ type: "text", text: "Review the code" }],
  }),
  tool(CS, "agent-1", {
    status: "completed",
    _meta: { claudeCode: { toolResponse: { isAsync: true } } },
  }),
];
const copilotOpen = (sessionId: string, version = "1.0.112") =>
  openFrames(sessionId, {
    protocolVersion: 1,
    agentInfo: { name: "Copilot", version },
    agentCapabilities: { loadSession: true },
    authMethods: [],
  });
const copilotEvent = (type: string) =>
  inNotify("github.com/copilot/sessionEvent", { sessionId: COP, type, data: {} });
const agyOpen = openFrames(CS, {
  protocolVersion: 1,
  agentInfo: { name: "Antigravity ACP Server", version: "1.5.9" },
  agentCapabilities: { loadSession: true },
  authMethods: [],
});

const makeTranscriptRuntime = Effect.fn("makeTranscriptRuntime")(function* (input: {
  readonly entries: ReadonlyArray<Frame>;
  readonly name: string;
  readonly replayDir: string;
  readonly childProcessSpawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly replayGate?: ProviderReplayGate;
  readonly customModels?: ReadonlyArray<string>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const childProcessSpawner =
    input.childProcessSpawner ?? (yield* ChildProcessSpawner.ChildProcessSpawner);
  const statusPath = path.join(input.replayDir, `${input.name}.json`);
  const transcript = yield* decodeAcpReplayTranscript(
    {
      provider: ACP_REGISTRY_PROVIDER,
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: input.name,
      entries: input.entries as never,
    },
    ACP_REGISTRY_PROVIDER,
  );
  const makeRuntime = makeAcpReplayRuntime({
    transcript,
    statusPath,
    scriptPath: yield* path.fromFileUrl(replayScriptUrl),
    childProcessSpawner,
    fileSystem,
    ...(input.replayGate === undefined ? {} : { replayGate: input.replayGate }),
    ...(input.customModels === undefined ? {} : { customModels: input.customModels }),
  });
  return { makeRuntime, transcript, statusPath, fileSystem };
});

const openReplaySession = Effect.fn("openReplaySession")(function* (
  entries: ReadonlyArray<Frame>,
  options: {
    readonly replayGate?: ProviderReplayGate;
    readonly continuationEnabled?: boolean;
    readonly agent?: string | Record<string, unknown>;
    readonly replacementEntries?: ReadonlyArray<Frame>;
  } = {},
) {
  const {
    replayGate,
    continuationEnabled = true,
    agent = "claude-acp",
    replacementEntries,
  } = options;
  const fileSystem = yield* FileSystem.FileSystem;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-registry-replay-" });
  const primary = yield* makeTranscriptRuntime({
    entries,
    name: "primary",
    replayDir,
    ...(replayGate === undefined ? {} : { replayGate }),
  });
  const replacement =
    replacementEntries === undefined
      ? primary
      : yield* makeTranscriptRuntime({
          entries: replacementEntries,
          name: "replacement",
          replayDir,
          ...(replayGate === undefined ? {} : { replayGate }),
        });
  const offers: Array<ProviderContinuationRequest> = [];
  const offered = yield* Queue.unbounded<void>();
  const outgoing = yield* Queue.unbounded<Record<string, unknown>>();
  let onTermination: NonNullable<
    AcpSessionRuntime.AcpSessionRuntimeOptions["onTermination"]
  > = () => Effect.die(new Error("Runtime has not started"));
  let spawned = 0;
  let retiredRuntimes = 0;
  const instanceId = ProviderInstanceId.make("registry-lifecycle");
  const adapter = yield* makeAcpRegistryAdapterV2({
    selfInvocation: yield* resolveSelfInvocation(),
    instanceId,
    settings: yield* decodeSettings(typeof agent === "string" ? { agentId: agent } : agent),
    environment: {},
    ...(continuationEnabled
      ? {
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => void offers.push(request)).pipe(
                Effect.andThen(Queue.offer(offered, undefined)),
                Effect.asVoid,
              ),
          },
        }
      : {}),
    makeRuntime: (runtimeInput) => {
      onTermination = runtimeInput.onTermination;
      const target = spawned++ > 0 ? replacement : primary;
      return target
        .makeRuntime({
          ...runtimeInput,
          protocolLogging: {
            logIncoming: false,
            logOutgoing: true,
            logger: (event) =>
              event.stage === "raw" && typeof event.payload === "string"
                ? Queue.offer(outgoing, JSON.parse(event.payload) as Record<string, unknown>).pipe(
                    Effect.asVoid,
                  )
                : Effect.void,
          },
        })
        .pipe(
          Effect.tap(() =>
            Effect.addFinalizer(() => Effect.sync(() => void (retiredRuntimes += 1))),
          ),
        );
    },
  });
  const threadId = ThreadId.make("thread-registry-lifecycle");
  const modelSelection = { instanceId, model: "default" } as const;
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd: replayDir,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("session-registry-lifecycle"),
    modelSelection,
    runtimePolicy,
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => replayGate?.releaseAll()));
  if (continuationEnabled && agent === "claude-acp")
    assert.isDefined(runtime.hasPendingBackgroundWork);
  const events = yield* Queue.unbounded<Ev>();
  yield* runtime.events.pipe(
    Stream.runForEach((e) => Queue.offer(events, e)),
    Effect.forkScoped,
  );
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  const turnInput = (ordinal: number, turnOptions: { readonly continuation?: boolean } = {}) =>
    makeTurnInput({
      threadId,
      providerThread,
      instanceId,
      runtimePolicy,
      now,
      ordinal,
      ...(turnOptions.continuation === true
        ? { messageCreatedBy: "agent" as const, messageCreationSource: "provider" as const }
        : {}),
    });
  const until = (predicate: (event: Ev) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<Ev> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (predicate(event)) return seen;
      }
    });
  const throughMarker = (title: string) =>
    until(
      (e) =>
        e.type === "provider_thread.updated" && e.providerThread.nativeMetadata?.title === title,
    );
  const terminal = until((e) => e.type === "turn.terminal").pipe(
    Effect.map((seen) => {
      const last = seen.at(-1);
      if (last?.type !== "turn.terminal") throw new Error("Missing terminal");
      return last;
    }),
  );
  const pendingRequest = () =>
    until(
      (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending",
    ).pipe(
      Effect.map((seen) => {
        const last = seen.at(-1);
        if (last?.type !== "runtime_request.updated") throw new Error("Missing pending request");
        return { seen, request: last.runtimeRequest };
      }),
    );
  const dispatchWake = (ordinal: number) =>
    Effect.gen(function* () {
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* runtime.startTurn(turnInput(ordinal, { continuation: true }));
    });
  const runningTurnAt = (title: string) =>
    throughMarker(title).pipe(
      Effect.map((seen) => {
        const last = seen.findLast((e) => e.type === "provider_turn.updated");
        if (last?.type !== "provider_turn.updated") throw new Error(`Missing turn at ${title}`);
        return last.providerTurn;
      }),
    );
  return {
    runtime,
    providerThread,
    turnInput,
    until,
    throughMarker,
    terminal,
    pendingRequest,
    dispatchWake,
    runningTurnAt,
    offers,
    offered,
    outgoing,
    spawned: () => spawned,
    retiredRuntimes: () => retiredRuntimes,
    terminate: () =>
      onTermination(
        new EffectAcpErrors.AcpTransportError({ detail: "Injected fixture exit", cause: "test" }),
      ),
  };
});

describe("AcpRegistryAdapterV2", () => {
  it.effect.each([
    { commandPath: "/root/.local/bin/agy", offers: 1 },
    { commandPath: "/opt/bin/other-agent", offers: 0 },
  ])("continues late output only for agy ($commandPath)", ({ commandPath, offers }) =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["wake"]);
      const session = yield* openReplaySession(
        [
          ...agyOpen,
          outReq("session/prompt"),
          inRes("session/prompt", { stopReason: "end_turn" }),
          msg(CS, "Background work finished.", {}, "wake"),
          // agy ends each reply with usage_update before the continuation starts.
          upd(CS, { sessionUpdate: "usage_update", used: 100, size: 1000 }),
          marker(CS, "late output received"),
        ],
        { replayGate: gate, agent: { source: "local", commandPath, commandArgs: ["acp"] } },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.equal((yield* session.terminal).status, "completed");
      gate.release("wake");
      yield* session.throughMarker("late output received");
      assert.lengthOf(session.offers, offers);
      if (offers === 0) return;
      yield* session.offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
      yield* TestClock.adjust("3 seconds");
      const continued = yield* session.until((e) => e.type === "turn.terminal");
      assert.include(JSON.stringify(continued), "Background work finished.");
      const continuedLast = continued.at(-1);
      assert.equal(
        continuedLast?.type === "turn.terminal" ? continuedLast.status : null,
        "completed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("continues an agy permission request after the prompt settles", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["wake", "reply"]);
      const session = yield* openReplaySession(
        [
          ...agyOpen,
          outReq("session/prompt"),
          inRes("session/prompt", { stopReason: "end_turn" }),
          inReq(
            "session/request_permission",
            {
              sessionId: CS,
              toolCall: {
                toolCallId: "late-command",
                title: "Run command",
                kind: "execute",
                status: "pending",
              },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            },
            "wake",
          ),
          marker(CS, "late permission received"),
          outRes("session/request_permission", {
            outcome: { outcome: "selected", optionId: "allow" },
          }),
          msg(CS, "Command approved.", {}, "reply"),
          upd(CS, { sessionUpdate: "usage_update", used: 100, size: 1000 }),
          marker(CS, "reply ended"),
        ],
        {
          replayGate: gate,
          agent: { source: "local", commandPath: "/root/.local/bin/agy", commandArgs: ["acp"] },
        },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.equal((yield* session.terminal).status, "completed");
      gate.release("wake");
      yield* session.throughMarker("late permission received");
      assert.lengthOf(session.offers, 1);
      yield* session.dispatchWake(2);
      const { request } = yield* session.pendingRequest();
      yield* TestClock.adjust("5 seconds");
      yield* session.runtime.respondToRuntimeRequest({
        requestId: request.id,
        decision: "accept",
      });
      yield* TestClock.adjust("10 seconds");
      gate.release("reply");
      const output = yield* session.throughMarker("reply ended");
      assert.isTrue(
        output.some((e) => e.type === "message.updated" && e.message.text === "Command approved."),
      );
      assert.isFalse(output.some((e) => e.type === "turn.terminal"));
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* session.terminal).status, "completed");
    }).pipe(Effect.provide(layerTest)),
  );

  describe("the agent's own pickers", () => {
    const modeOpt = (currentValue: string) => ({
      id: "permission-mode",
      name: "Permission mode",
      category: "mode",
      type: "select",
      currentValue,
      options: ["ask", "auto"].map((value) => ({ value, name: value })),
    });
    const modelOpt = (id: string, currentValue: string, grouped = false) => ({
      id,
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: grouped
        ? [{ group: "models", name: "Models", options: [{ value: "default", name: "Default" }] }]
        : [{ value: "auto", name: "Auto" }],
    });
    const configUpdate = (configOptions: ReadonlyArray<unknown>): Frame =>
      upd("agent-session", { sessionUpdate: "config_option_update", configOptions });
    const prompt = (...updates: ReadonlyArray<Frame>): Array<Frame> => [
      outReq("session/prompt"),
      ...updates,
      inRes("session/prompt", { stopReason: "end_turn" }),
    ];
    const setModel = (modelId: string) => [
      outReq("session/set_model", { sessionId: "agent-session", modelId }),
      inRes("session/set_model", {}),
    ];
    const setConfig = (configId: string, value: string, configOptions: ReadonlyArray<unknown>) => [
      outReq("session/set_config_option", { sessionId: "agent-session", configId, value }),
      inRes("session/set_config_option", { configOptions }),
    ];

    const openWithStoredPicks = Effect.fn("openWithStoredPicks")(function* (input: {
      readonly setup: Record<string, unknown>;
      readonly pickFrames: ReadonlyArray<Frame>;
      readonly agentId?: string;
      readonly customModels?: ReadonlyArray<string>;
      readonly storedModel?: string;
      readonly storedModePick?: string;
      readonly turnModels?: ReadonlyArray<string>;
      readonly rejectedModel?: string;
      readonly storedOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
      readonly liveConfiguration?: AcpRegistryLiveConfiguration;
    }) {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const agentExits: Array<Effect.Effect<void>> = [];
      const childProcessSpawner = ChildProcessSpawner.make((command) =>
        spawner
          .spawn(command)
          .pipe(
            Effect.tap((h) => Effect.sync(() => void agentExits.push(Effect.ignore(h.exitCode)))),
          ),
      );
      const fileSystem = yield* FileSystem.FileSystem;
      const replayDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "che-registry-picks-",
      });
      const replay = yield* makeTranscriptRuntime({
        entries: [
          ...openFrames("agent-session", {
            protocolVersion: 1,
            agentCapabilities: { loadSession: false },
            authMethods: [{ id: "test", name: "Test" }],
          }).slice(0, 3),
          inRes("session/new", { sessionId: "agent-session", ...input.setup }),
          ...input.pickFrames,
        ],
        name: "stored-picks",
        replayDir,
        childProcessSpawner,
        ...(input.customModels === undefined ? {} : { customModels: input.customModels }),
      });
      const instanceId = ProviderInstanceId.make("registry-stored-picks");
      const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
      if (input.liveConfiguration !== undefined)
        yield* coordinator.publishLiveConfiguration(instanceId, input.liveConfiguration);
      const adapter = yield* makeAcpRegistryAdapterV2({
        selfInvocation: yield* resolveSelfInvocation(),
        instanceId,
        settings: yield* decodeSettings({
          agentId: input.agentId ?? "fixture-agent",
          authMethodId: "test",
          customModels: input.customModels ?? [],
        }),
        environment: {},
        makeRuntime: replay.makeRuntime,
      });
      const threadId = ThreadId.make("thread-registry-stored-picks");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: replayDir,
      });
      const stored: ModelSelection = {
        instanceId,
        model: input.storedModel ?? "default",
        ...(input.storedOptions !== undefined
          ? { options: input.storedOptions }
          : input.storedModePick !== undefined
            ? { options: [{ id: ACP_SESSION_MODE_OPTION_ID, value: input.storedModePick }] }
            : {}),
      };
      const configurations: Array<AcpRegistryLiveConfiguration | undefined> = [];
      const readPublished = () =>
        coordinator.getLiveConfiguration(instanceId).pipe(Effect.map(Option.getOrUndefined));
      yield* Effect.gen(function* () {
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-stored-picks"),
          modelSelection: stored,
          runtimePolicy,
        });
        configurations.push(yield* readPublished());
        if (input.turnModels === undefined) return;
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection: stored,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        let current = stored;
        for (const [index, model] of input.turnModels.entries()) {
          const target: ModelSelection = { instanceId, model };
          assert.equal(
            (yield* adapter.planSelectionTransition({
              current,
              target,
              sessionCapabilities: runtime.providerSession.capabilities,
            })).type,
            "apply_on_next_turn",
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now,
              ordinal: index + 1,
              modelSelection: target,
            }),
          );
          yield* runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runForEach((e) =>
              Effect.sync(() => {
                if (e.type === "turn.terminal")
                  assert.equal(e.status, "completed", e.failure?.message);
              }),
            ),
          );
          configurations.push(yield* readPublished());
          current = target;
        }
      }).pipe(
        Effect.match({
          onFailure: (error) => {
            assert.isDefined(input.rejectedModel);
            assert.equal(
              makeProviderFailure({ cause: error }).message,
              `The agent did not accept the model "${input.rejectedModel}". Choose another model for this provider, then retry.`,
            );
          },
          onSuccess: () => assert.isUndefined(input.rejectedModel),
        }),
        Effect.scoped,
      );
      yield* Effect.all(agentExits, { discard: true });
      yield* makeAcpReplayCompletenessAssertion(
        replay.fileSystem,
        replay.statusPath,
        replay.transcript,
      );
      return { configurations };
    });

    it.effect("switches an agent that only advertises modes with session/set_mode", () =>
      openWithStoredPicks({
        setup: {
          modes: {
            currentModeId: "default",
            availableModes: ["default", "autoEdit"].map((id) => ({ id, name: id })),
          },
        },
        pickFrames: [
          outReq("session/set_mode", { sessionId: "agent-session", modeId: "autoEdit" }),
          inRes("session/set_mode", {}),
        ],
        storedModePick: "autoEdit",
      }).pipe(Effect.provide(layerTest)),
    );

    it.effect("switches a mode config option under its own id", () =>
      openWithStoredPicks({
        setup: { configOptions: [modeOpt("ask")] },
        pickFrames: setConfig("permission-mode", "auto", [modeOpt("auto")]),
        storedModePick: "auto",
      }).pipe(Effect.provide(layerTest)),
    );

    // Cline 3.0.76: model catalog updates only after provider=cline-pass is applied.
    it.effect("applies the selected provider before checking the model it offers", () => {
      const providerOpt = (currentValue: string) => ({
        id: "provider",
        name: "Provider",
        category: "_provider",
        type: "select",
        currentValue,
        options: ["cline", "cline-pass"].map((value) => ({ value, name: value })),
      });
      const clineModels = (currentValue: string, values: ReadonlyArray<string>) => ({
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue,
        options: values.map((value) => ({ value, name: value })),
      });
      const passModel = "cline-pass/deepseek-v4.1-flash-1017";
      const freeModel = "cline-free/nemotron-3.5-super-vl";
      return openWithStoredPicks({
        setup: { configOptions: [providerOpt("cline"), clineModels(freeModel, [freeModel])] },
        storedModel: passModel,
        storedOptions: [{ id: "provider", value: "cline-pass" }],
        pickFrames: [
          ...setConfig("provider", "cline-pass", [
            providerOpt("cline-pass"),
            clineModels(freeModel, [passModel, freeModel]),
          ]),
          ...setConfig("model", passModel, [
            providerOpt("cline-pass"),
            clineModels(passModel, [passModel, freeModel]),
          ]),
        ],
      }).pipe(Effect.provide(layerTest));
    });

    it.effect(
      "discovers session models and switches through live model configuration changes",
      () =>
        Effect.gen(function* () {
          const flat = (current: string) => modelOpt("live-model", current);
          const grouped = (current: string) => modelOpt("replacement-model", current, true);
          const { configurations } = yield* openWithStoredPicks({
            setup: {
              models: {
                currentModelId: "hermes",
                availableModels: ["hermes", "auto", "default"].map((modelId) => ({
                  modelId,
                  name: modelId,
                })),
              },
            },
            customModels: ["custom-model"],
            storedModel: "default",
            turnModels: ["hermes", "custom-model", "default", "auto"],
            pickFrames: [
              ...setModel("default"),
              ...setModel("hermes"),
              ...prompt(configUpdate([flat("hermes")])),
              ...setConfig("live-model", "custom-model", [flat("custom-model")]),
              ...prompt(configUpdate([grouped("custom-model")])),
              ...setConfig("replacement-model", "default", [grouped("default")]),
              ...prompt(configUpdate([])),
              ...setModel("auto"),
              ...prompt(),
            ],
          });
          assert.deepEqual(
            configurations.map((c) => ({
              models: c?.models.map((m) => m.id),
              current: c?.currentModelId,
            })),
            [
              { models: ["hermes", "auto", "default"], current: "default" },
              { models: ["auto"], current: null },
              { models: ["default"], current: null },
              { models: ["hermes", "auto", "default"], current: "default" },
              { models: [], current: "auto" },
            ],
          );
        }).pipe(Effect.provide(layerTest)),
    );

    // Copilot reports its built-in default on session/new (github/copilot-cli#5363).
    it.effect(
      "writes the selected Copilot model and the shown effort when session/new reports defaults",
      () => {
        const copilotModel = (currentValue: string) => ({
          ...modelOpt("model", currentValue),
          options: ["claude-sonnet-5.5", "claude-haiku-4.5"].map((value) => ({
            value,
            name: value,
          })),
        });
        const effort = (currentValue: string) => ({
          id: "reasoning_effort",
          name: "Reasoning effort",
          category: "thought_level",
          type: "select",
          currentValue,
          options: ["medium", "xhigh"].map((value) => ({ value, name: value })),
        });
        return openWithStoredPicks({
          agentId: "github-copilot-cli",
          setup: { configOptions: [copilotModel("claude-sonnet-5.5"), effort("medium")] },
          storedModel: "claude-sonnet-5.5",
          liveConfiguration: {
            models: [],
            currentModelId: null,
            configOptions: [
              {
                id: "reasoning_effort",
                label: "Reasoning effort",
                type: "select",
                role: "reasoning",
                currentValue: "xhigh",
                options: [
                  { id: "medium", label: "medium" },
                  { id: "xhigh", label: "xhigh" },
                ],
              },
            ],
          },
          pickFrames: [
            configUpdate([copilotModel("claude-sonnet-5.5"), effort("medium")]),
            ...setConfig("model", "claude-sonnet-5.5", [
              copilotModel("claude-sonnet-5.5"),
              effort("medium"),
            ]),
            ...setConfig("reasoning_effort", "xhigh", [
              copilotModel("claude-sonnet-5.5"),
              effort("xhigh"),
            ]),
          ],
        }).pipe(Effect.provide(layerTest));
      },
    );

    it.effect.each(["config", "legacy", "updated-config"] as const)(
      "rejects an unavailable explicit model in a %s catalog before inference",
      (catalog) => {
        const duringTurn = catalog === "updated-config";
        const model = duringTurn ? "hermes" : "missing";
        const restricted = {
          ...modelOpt("model", "other"),
          options: [{ value: "other", name: "Other" }],
        };
        return openWithStoredPicks({
          setup:
            catalog === "legacy"
              ? {
                  models: {
                    currentModelId: "other",
                    availableModels: [{ modelId: "other", name: "Other" }],
                  },
                  configOptions: [],
                }
              : {
                  configOptions: [
                    {
                      ...modelOpt("model", "hermes"),
                      options: [{ value: "hermes", name: "Hermes" }],
                    },
                  ],
                },
          storedModel: model,
          ...(duringTurn ? { turnModels: [model, model] } : {}),
          rejectedModel: model,
          pickFrames: duringTurn ? prompt(configUpdate([restricted])) : [],
        }).pipe(Effect.provide(layerTest));
      },
    );

    // regression: #19519 unadvertised default/auto stay agent-controlled.
    it.effect("keeps unadvertised default and auto selections agent-controlled", () =>
      Effect.gen(function* () {
        const { configurations } = yield* openWithStoredPicks({
          setup: {
            models: {
              currentModelId: "hermes",
              availableModels: ["hermes", "other"].map((modelId) => ({ modelId, name: modelId })),
            },
          },
          storedModel: "default",
          turnModels: ["auto", "other", "default"],
          pickFrames: [
            ...prompt(),
            ...setModel("other"),
            ...prompt(
              configUpdate([
                {
                  ...modelOpt("live-model", "other"),
                  options: [{ value: "other", name: "Other" }],
                },
              ]),
            ),
            ...prompt(),
          ],
        });
        assert.deepEqual(
          configurations.map((c) => c?.currentModelId),
          ["hermes", "hermes", "other", "other"],
        );
      }).pipe(Effect.provide(layerTest)),
    );
  });

  // regression: #21618 Claude Agent needs ACP v2 for native background lifecycle.
  it.effect("launches Claude Agent on ACP v2 unless its instance environment decides", () =>
    Effect.gen(function* () {
      const launchSwitch = Effect.fn("launchSwitch")(function* (
        config: Record<string, unknown>,
        environment: NodeJS.ProcessEnv = {},
      ) {
        let launched: NodeJS.ProcessEnv | undefined;
        const instanceId = ProviderInstanceId.make("registry-launch-env");
        const adapter = yield* withCatalogResolve(
          (_settings, _cwd, env) => {
            launched = env;
            return Effect.fail(
              new AcpRegistrySupport.AcpRegistryError({
                reason: "runner_unavailable",
                detail: "Recorded launch env.",
              }),
            );
          },
          makeAcpRegistryAdapterV2({
            selfInvocation: yield* resolveSelfInvocation(),
            instanceId,
            settings: yield* decodeSettings(config),
            environment,
          }),
        );
        yield* adapter
          .openSession({
            threadId: ThreadId.make("thread-launch-env"),
            providerSessionId: ProviderSessionId.make("session-launch-env"),
            modelSelection: { instanceId, model: "default" },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: process.cwd(),
            }),
          })
          .pipe(Effect.flip);
        return launched?.CLAUDE_AGENT_ACP_EXPERIMENTAL_V2;
      });
      assert.equal(yield* launchSwitch({ agentId: "claude-acp" }), "1");
      assert.equal(
        yield* launchSwitch(
          { source: "local", commandPath: "/opt/bin/claude-agent-acp" },
          { PATH: "/opt/bin" },
        ),
        "1",
      );
      assert.equal(
        yield* launchSwitch({ agentId: "claude-acp" }, { CLAUDE_AGENT_ACP_EXPERIMENTAL_V2: "0" }),
        "0",
      );
      assert.isUndefined(yield* launchSwitch({ agentId: "gemini" }));
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: #26695 cancelling a Copilot prompt kills its background agents.
  it.effect("never steers Copilot by cancelling its prompt", () =>
    Effect.gen(function* () {
      const steering = Effect.fn("steering")(function* (config: Record<string, unknown>) {
        const adapter = yield* makeAcpRegistryAdapterV2({
          selfInvocation: yield* resolveSelfInvocation(),
          instanceId: ProviderInstanceId.make("registry-steering"),
          settings: yield* decodeSettings(config),
          environment: {},
        });
        const { turns } = yield* adapter.getCapabilities();
        return {
          supportsInterrupt: turns.supportsInterrupt,
          supportsActiveSteering: turns.supportsActiveSteering,
          supportsSteeringByInterruptRestart: turns.supportsSteeringByInterruptRestart,
        };
      });
      const copilot = {
        supportsInterrupt: true,
        supportsActiveSteering: false,
        supportsSteeringByInterruptRestart: false,
      };
      assert.deepEqual(yield* steering({ agentId: "github-copilot-cli" }), copilot);
      assert.deepEqual(
        yield* steering({ source: "local", commandPath: "C:\\tools\\copilot.cmd" }),
        copilot,
      );
      assert.deepEqual(yield* steering({ agentId: "gemini" }), {
        ...copilot,
        supportsSteeringByInterruptRestart: true,
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("forwards MCP transports and names the thread in the agent process env", () =>
    Effect.gen(function* () {
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* (yield* Path.Path).fromFileUrl(mockAgentUrl);
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const endpoint = "http://127.0.0.1:43123/mcp";
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnEnvs: Array<Record<string, unknown> | undefined> = [];
      const capturingSpawner = ChildProcessSpawner.make((command) =>
        Effect.sync(() => {
          if (command._tag === "StandardCommand") spawnEnvs.push(command.options.env);
        }).pipe(Effect.andThen(spawner.spawn(command))),
      );
      const run = Effect.fn("sessionMcpServers")(function* (
        config: Record<string, unknown>,
        env: Record<string, string> = {},
      ) {
        const requests: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
        const instanceId = ProviderInstanceId.make("registry-mcp");
        const threadId = ThreadId.make("thread-registry-mcp");
        const mcpSession = {
          environmentId: EnvironmentId.make("env-registry-mcp"),
          threadId,
          providerSessionId: "mcp-registry-mcp",
          providerInstanceId: instanceId,
          endpoint,
          browserToolsAvailable: false,
        };
        yield* mcpSessions.set({ ...mcpSession, authorizationHeader: "Bearer opened-token" });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        return yield* Effect.gen(function* () {
          const adapter = yield* withCatalogResolve(
            () =>
              Effect.succeed({
                distribution: "local" as const,
                spawn: {
                  command: process.execPath,
                  args: [mockAgentPath],
                  env: { Che_ACP_SESSION_LIFECYCLE: "1", ...env },
                },
              }),
            makeAcpRegistryAdapterV2({
              selfInvocation,
              instanceId,
              settings: yield* decodeSettings(config),
              environment: {},
              nativeLogging: () => ({
                requestLogger: (e) =>
                  Effect.sync(() => {
                    if (e.status === "started") requests.push(e);
                  }),
              }),
            }),
          );
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("session-registry-mcp"),
            modelSelection,
            runtimePolicy,
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          yield* mcpSessions.set({ ...mcpSession, authorizationHeader: "Bearer rotated-token" });
          yield* runtime.resumeThread({
            providerThread: {
              ...providerThread,
              nativeThreadRef: {
                driver: ACP_REGISTRY_PROVIDER,
                nativeId: "mock-session-2",
                strength: "strong",
              },
            },
          });
          const sent = (method: string) => {
            const payload = requests.find((e) => e.method === method)?.payload;
            return typeof payload === "object" && payload !== null
              ? Reflect.get(payload, "mcpServers")
              : undefined;
          };
          return { new: sent("session/new"), load: sent("session/load") };
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, capturingSpawner));
      });
      const http = (auth: string, extra: Array<{ name: string; value: string }> = []) => [
        {
          type: "http",
          name: "che-code",
          url: endpoint,
          headers: [{ name: "Authorization", value: auth }, ...extra],
        },
      ];
      const deferredHttp = (auth: string) =>
        http(auth, [{ name: "che-tool-exposure", value: "deferred" }]);
      const stdio = (auth: string, extra: Array<{ name: string; value: string }> = []) => [
        {
          name: "che-code",
          command: selfInvocation.command,
          args: [...selfInvocationArgs(selfInvocation, ["acp-mcp-bridge"])],
          env: [
            { name: "ELECTRON_RUN_AS_NODE", value: "1" },
            { name: "Che_ACP_MCP_ENDPOINT", value: endpoint },
            { name: "Che_ACP_MCP_AUTHORIZATION", value: auth },
            ...extra,
          ],
        },
      ];
      const acp = [{ type: "acp", name: "che-code", serverId: "che-code" }];
      const check = (
        config: Record<string, unknown>,
        env: Record<string, string>,
        make: (auth: string) => ReadonlyArray<Record<string, unknown>>,
        newOnly = false,
      ) =>
        run(config, env).pipe(
          Effect.map((result) =>
            newOnly
              ? assert.deepEqual(result.new, make("Bearer opened-token"))
              : assert.deepEqual(result, {
                  new: make("Bearer opened-token"),
                  load: make("Bearer rotated-token"),
                }),
          ),
        );
      yield* check({ agentId: "github-copilot-cli" }, { Che_ACP_MCP_HTTP: "1" }, deferredHttp);
      const agentEnv = spawnEnvs.find((env) => env?.Che_ACP_SESSION_LIFECYCLE === "1");
      assert.equal(agentEnv?.CHECODE_THREAD_ID, "thread-registry-mcp");
      assert.equal(agentEnv?.Che_ACP_MCP_ENDPOINT, endpoint);
      assert.equal(agentEnv?.Che_ACP_MCP_AUTHORIZATION, "Bearer opened-token");
      yield* check(
        { agentId: "github-copilot-cli" },
        { Che_ACP_MCP_HTTP: "1", Che_ACP_MCP_ACP: "1" },
        () => acp,
      );
      yield* check({ agentId: "github-copilot-cli" }, {}, stdio);
      yield* check({ agentId: "gemini" }, { Che_ACP_MCP_HTTP: "1" }, stdio);
      yield* check(
        { source: "local", commandPath: "agy", commandArgs: ["acp"] },
        {},
        (auth) => stdio(auth, [{ name: "Che_ACP_MCP_TOOL_EXPOSURE", value: "deferred-proxy" }]),
        true,
      );
      yield* check(
        { source: "local", commandPath: "C:\\tools\\cmdc.exe", commandArgs: ["acp"] },
        { Che_ACP_MCP_HTTP: "1" },
        http,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("settles Claude's accepted foreground reply while retaining child output", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["accepted", "child-output", "wake"]);
      const session = yield* openReplaySession(
        [
          ...claudeOpen,
          claudePrompt(1)[0]!,
          claudeIdle("end_turn"),
          marker(CS, "before acceptance"),
          { ...claudePrompt(1)[1]!, label: "accepted" },
          ...claudePrompt(1).slice(2),
          ...claudeChild.slice(0, 2),
          msg("child-1", "First review result.", { messageId: "early-reply" }),
          childState(CS, "child-1", "idle"),
          ...claudeChild.slice(2),
          upd("child-1", { sessionUpdate: "state_update", state: "running" }),
          msg(CS, "The review is running.", { messageId: "reply" }),
          claudeIdle("end_turn"),
          msg("child-1", "Found the regression.", { messageId: "child-reply" }, "child-output"),
          upd("child-1", {
            sessionUpdate: "usage_update",
            used: 2_500,
            size: 10_000,
            cost: { amount: 0.42, currency: "USD" },
          }),
          upd("child-1", { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" }),
          marker(CS, "child output"),
          upd(
            CS,
            {
              sessionUpdate: "user_message",
              messageId: "wake-user",
              content: [{ type: "text", text: "Continue." }],
            },
            "wake",
          ),
          claudeIdle("end_turn"),
          marker(CS, "continuation idle"),
          ...claudeClose,
        ],
        { replayGate: gate },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.isFalse(
        (yield* session.throughMarker("before acceptance")).some((e) => e.type === "turn.terminal"),
      );
      gate.release("accepted");
      const foreground = yield* session.until((e) => e.type === "turn.terminal");
      const foregroundLast = foreground.at(-1);
      assert.equal(
        foregroundLast?.type === "turn.terminal" ? foregroundLast.status : null,
        "completed",
      );
      assert.equal(
        foreground.findLast(
          (e): e is Extract<typeof e, { readonly type: "subagent.updated" }> =>
            e.type === "subagent.updated" && e.subagent.status === "completed",
        )?.subagent.result,
        "First review result.",
      );
      assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);
      gate.release("child-output");
      const childOutput = yield* session.throughMarker("child output");
      const message = childOutput.find(
        (e) => e.type === "message.updated" && e.message.text === "Found the regression.",
      );
      if (message?.type !== "message.updated") throw new Error("Missing child output");
      assert.notEqual(message.message.threadId, session.turnInput(1).threadId);
      assert.deepEqual(
        childOutput
          .flatMap((e) =>
            e.type === "provider_thread.updated" &&
            e.providerThread.appThreadId === message.message.threadId
              ? [e.providerThread.contextUsage]
              : [],
          )
          .at(-1),
        { usedTokens: 2_500, maxTokens: 10_000, cost: { amount: 0.42, currency: "USD" } },
      );
      assert.isFalse(childOutput.some((e) => e.type === "turn.terminal"));
      const rootItems = new Map(
        [...foreground, ...childOutput].flatMap((e) =>
          e.type === "turn_item.updated" && e.turnItem.threadId === session.turnInput(1).threadId
            ? [[e.turnItem.id, e.turnItem] as const]
            : [],
        ),
      );
      assert.isFalse(
        [...rootItems.values()].some(
          (item) => item.type === "dynamic_tool" && item.nativeItemRef?.nativeId === "agent-1",
        ),
      );
      assert.deepEqual(pendingBackgroundTurnItems({ turnItems: [...rootItems.values()] }), []);
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      gate.release("wake");
      yield* Queue.take(session.offered);
      yield* session.throughMarker("continuation idle");
      yield* session.dispatchWake(2);
      const continuation = yield* session.until((e) => e.type === "turn.terminal");
      const continuationLast = continuation.at(-1);
      assert.equal(
        continuationLast?.type === "turn.terminal" ? continuationLast.status : null,
        "completed",
      );
      assert.isFalse(
        continuation.some(
          (e) => e.type === "turn_item.updated" && e.turnItem.type === "user_message",
        ),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  // Copilot holds session/prompt during attached async shells (github/copilot-cli#5293).
  it.effect("settles Copilot's reply on assistant.idle while an async shell holds the prompt", () =>
    Effect.gen(function* () {
      const session = yield* openReplaySession(
        [
          ...copilotOpen(COP, "1.0.110"),
          outReq("session/prompt"),
          copilotEvent("assistant.idle"),
          marker(COP, "stale"),
          copilotEvent("assistant.turn_start"),
          upd(COP, {
            sessionUpdate: "tool_call",
            toolCallId: "shell-1",
            title: "sleep 120",
            kind: "execute",
            status: "completed",
            rawInput: { command: "sleep 120", mode: "async", detach: false },
          }),
          msg(COP, "ok"),
          copilotEvent("assistant.idle"),
          marker(COP, "idle-1"),
          outReq("session/prompt"),
          copilotEvent("assistant.turn_start"),
          msg(COP, "two"),
          copilotEvent("assistant.idle"),
          marker(COP, "idle-2"),
        ],
        { continuationEnabled: false, agent: "github-copilot-cli" },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.isFalse(
        (yield* session.throughMarker("stale")).some((e) => e.type === "turn.terminal"),
      );
      const first = (yield* session.throughMarker("idle-1")).find(
        (e) => e.type === "turn.terminal",
      );
      assert.equal(first?.type === "turn.terminal" ? first.status : null, "completed");
      yield* session.runtime.startTurn(session.turnInput(2));
      const second = (yield* session.throughMarker("idle-2")).find(
        (e) => e.type === "turn.terminal",
      );
      assert.equal(second?.type === "turn.terminal" ? second.runOrdinal : null, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not drop Copilot's root reply when a finished background agent wakes it", () =>
    Effect.gen(function* () {
      const session = yield* openReplaySession(
        [
          ...copilotOpen(COP),
          outReq("session/prompt"),
          copilotEvent("assistant.turn_start"),
          msg(COP, "Agents are still working."),
          copilotEvent("assistant.idle"),
          marker(COP, "fg-idle"),
          copilotEvent("assistant.turn_start"),
          upd(COP, {
            sessionUpdate: "tool_call",
            toolCallId: "read-agent-1",
            title: "read_agent",
            kind: "other",
            status: "completed",
            rawInput: { agent_id: "agent-1" },
          }),
          msg(COP, "Agent 1 finished"),
          copilotEvent("assistant.idle"),
          inRes("session/prompt", { stopReason: "end_turn" }),
          marker(COP, "wake-idle"),
        ],
        { agent: "github-copilot-cli" },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.isDefined(
        (yield* session.throughMarker("fg-idle")).find((e) => e.type === "turn.terminal"),
      );
      const wake = yield* session.throughMarker("wake-idle");
      assert.isTrue(session.offers.length > 0 || JSON.stringify(wake).includes("Agent 1 finished"));
      yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
      const continuation = yield* session.until((e) => e.type === "turn.terminal");
      assert.include(JSON.stringify(continuation), "Agent 1 finished");
      assert.include(JSON.stringify(continuation.at(-1)), '"status":"completed"');
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { trigger: "process exit" as const, expectedStatus: "failed" as const },
    { trigger: "settled-turn Stop" as const, expectedStatus: "interrupted" as const },
  ])(
    "clears Copilot background work and allows session replacement after $trigger",
    ({ trigger, expectedStatus }) =>
      Effect.gen(function* () {
        const session = yield* openReplaySession(
          [
            ...copilotOpen(COP, "1.0.114"),
            outReq("session/prompt"),
            copilotEvent("assistant.turn_start"),
            upd(COP, {
              sessionUpdate: "tool_call",
              toolCallId: "task-1",
              title: "Review",
              kind: "other",
              status: "completed",
              rawInput: {
                agent_type: "general-purpose",
                prompt: "Review diff",
                description: "Review",
                mode: "background",
              },
            }),
            msg(COP, "Running in background."),
            copilotEvent("assistant.idle"),
            marker(COP, "fg-idle"),
          ],
          {
            agent: "github-copilot-cli",
            replacementEntries: copilotOpen("copilot-session-2", "1.0.114"),
          },
        );
        const firstTurn = session.turnInput(1);
        yield* session.runtime.startTurn(firstTurn);
        const terminal = (yield* session.throughMarker("fg-idle")).find(
          (e) => e.type === "turn.terminal",
        );
        if (terminal?.type !== "turn.terminal") throw new Error("Missing foreground terminal");
        assert.equal(terminal.status, "completed");
        assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);
        if (trigger === "process exit") yield* session.terminate();
        else {
          yield* session.runtime.interruptTurn({
            providerThread: session.providerThread,
            providerTurnId: terminal.providerTurnId,
            requestRuntimeRestart: true,
          });
          assert.equal(session.retiredRuntimes(), 1);
        }
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
        const settled = yield* session.until(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "subagent" &&
            e.turnItem.status === expectedStatus,
        );
        assert.isTrue(
          settled.some(
            (e) => e.type === "subagent.updated" && e.subagent.status === expectedStatus,
          ),
        );
        const replacement = yield* session.runtime.ensureThread({
          threadId: firstTurn.threadId,
          modelSelection: firstTurn.modelSelection,
          runtimePolicy: firstTurn.runtimePolicy,
          forceNewNativeThread: true,
        });
        assert.equal(replacement.nativeThreadRef?.nativeId, "copilot-session-2");
      }).pipe(Effect.provide(layerTest)),
  );

  // regression: #38599 Hermes replies autonomously after a background process exits.
  it.effect("does not drop Hermes' reply after a background process finishes", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["process-exit"]);
      const sid = "hermes-session";
      const session = yield* openReplaySession(
        [
          ...openFrames(sid, {
            protocolVersion: 1,
            agentInfo: { name: "hermes-agent", version: "0.23.1" },
            agentCapabilities: { loadSession: true },
            authMethods: [],
          }),
          outReq("session/prompt"),
          msg(sid, "Started it."),
          inRes("session/prompt", { stopReason: "end_turn" }),
          msg(sid, "Background printed DONE", {}, "process-exit"),
          marker(sid, "after-exit"),
        ],
        {
          replayGate: gate,
          agent: { source: "local", commandPath: "node", commandArgs: ["hermes-acp.mjs"] },
        },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.equal((yield* session.terminal).status, "completed");
      gate.release("process-exit");
      yield* Queue.take(session.offered);
      yield* session.throughMarker("after-exit");
      yield* session.offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* session.runtime.startTurn(session.turnInput(2, { continuation: true }));
      yield* TestClock.adjust("10 seconds");
      const continuation = yield* session.until((e) => e.type === "turn.terminal");
      assert.include(JSON.stringify(continuation), "printed DONE");
      assert.include(JSON.stringify(continuation.at(-1)), '"status":"completed"');
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { kind: "approval", stopReason: "end_turn", status: "completed" },
    { kind: "question", stopReason: "error", status: "failed" },
  ] as const)("continues Claude's background $kind and preserves $status idle", (tc) =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["wake", "stop-request", "refused-response"]);
      const method = tc.kind === "approval" ? "session/request_permission" : "elicitation/create";
      const params =
        tc.kind === "approval"
          ? {
              sessionId: "child-1",
              title: "Run tests?",
              subject: {
                type: "tool_call",
                toolCall: {
                  toolCallId: "test-cmd",
                  name: "Bash",
                  title: "Run tests",
                  kind: "execute",
                  status: "pending",
                  rawInput: { command: "vp test run" },
                },
              },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            }
          : {
              sessionId: "child-1",
              mode: "form",
              message: "Which file?",
              requestedSchema: {
                type: "object",
                properties: { file: { type: "string", title: "File", enum: ["a.ts", "b.ts"] } },
                required: ["file"],
              },
            };
      const session = yield* openReplaySession(
        [
          ...claudeOpen,
          ...claudePrompt(1),
          ...claudeChild,
          claudeIdle("end_turn"),
          upd(CS, { sessionUpdate: "state_update", state: "running" }, "wake"),
          upd(CS, {
            sessionUpdate: "user_message",
            messageId: "wake-user",
            content: [{ type: "text", text: "Continue." }],
          }),
          claudeClose[0]!,
          inReq(method, params),
          inErr("session/close", { code: -32603, message: "Close refused" }, "refused-response"),
          outRes(
            method,
            tc.kind === "approval"
              ? { outcome: { outcome: "selected", optionId: "allow" } }
              : { action: "accept", content: { file: "a.ts" } },
          ),
          childState(CS, "child-1", "idle"),
          claudeIdle(
            tc.stopReason,
            tc.status === "failed"
              ? { error: { code: -32603, message: "API Error: 529 overloaded" } }
              : {},
          ),
          inReq(method, params, "stop-request"),
          ...claudeClose,
          outRes(
            method,
            tc.kind === "approval" ? { outcome: { outcome: "cancelled" } } : { action: "cancel" },
          ),
          marker(CS, "detached-cancelled"),
        ],
        { replayGate: gate },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.equal((yield* session.terminal).status, "completed");
      assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);
      gate.release("wake");
      yield* Queue.take(session.offered);
      yield* session.dispatchWake(2);
      const running = (yield* session.until(
        (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "running",
      )).at(-1);
      if (running?.type !== "provider_turn.updated") throw new Error("Missing active continuation");
      const closing = yield* session.runtime
        .interruptTurn({
          providerThread: session.providerThread,
          providerTurnId: running.providerTurn.id,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.exit, Effect.forkScoped);
      const { seen, request } = yield* session.pendingRequest();
      assert.isFalse(
        seen.some((e) => e.type === "turn_item.updated" && e.turnItem.type === "user_message"),
      );
      assert.isTrue(
        seen.some(
          (e) =>
            e.type === "node.updated" &&
            e.node.id === request.nodeId &&
            e.node.runId === session.turnInput(2).runId,
        ),
      );
      yield* Effect.promise(() => gate.waitForReached("refused-response"));
      gate.release("refused-response");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(closing)));
      assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);
      yield* session.runtime.respondToRuntimeRequest({
        requestId: request.id,
        ...(tc.kind === "approval"
          ? { decision: "accept" as const }
          : { answers: { file: "a.ts" } }),
      });
      const terminal = yield* session.terminal;
      assert.equal(terminal.status, tc.status);
      if (terminal.status === "failed") {
        assert.include(terminal.failure?.message ?? "", "529 overloaded");
        assert.isUndefined(terminal.childTurnsContinue);
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
      }
      gate.release("stop-request");
      yield* Queue.take(session.offered);
      yield* session.runtime.interruptTurn({
        providerThread: session.providerThread,
        providerTurnId: terminal.providerTurnId,
        requestRuntimeRestart: true,
      });
      assert.isFalse(
        (yield* session.throughMarker("detached-cancelled")).some(
          (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending",
        ),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("approves Devin's plan without choosing a bypass option it lists first", () =>
    Effect.gen(function* () {
      const session = yield* openReplaySession(
        [
          ...openFrames(CS, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }),
          outReq("session/prompt"),
          upd(CS, {
            sessionUpdate: "tool_call",
            toolCallId: "exit-plan",
            title: "Exit plan mode",
            kind: "switch_mode",
            status: "pending",
          }),
          inReq("session/request_permission", {
            sessionId: CS,
            toolCall: { toolCallId: "exit-plan" },
            options: [
              {
                optionId: "plan_bypass",
                name: "Yes, implement plan and bypass permissions",
                kind: "allow_once",
              },
              {
                optionId: "plan_accept_edits",
                name: "Yes, implement plan and accept edits",
                kind: "allow_once",
              },
              { optionId: "reject_once", name: "No, plan needs changes", kind: "reject_once" },
            ],
          }),
          outRes("session/request_permission", {
            outcome: { outcome: "selected", optionId: "<any>" },
          }),
          inRes("session/prompt", { stopReason: "end_turn" }),
          ...claudeClose,
        ],
        { continuationEnabled: false, agent: "devin" },
      );
      yield* session.runtime.startTurn(session.turnInput(1)).pipe(Effect.forkScoped);
      const { request } = yield* session.pendingRequest();
      yield* session.runtime.respondToRuntimeRequest({
        requestId: request.id,
        decision: "accept",
      });
      let answer: unknown;
      while (answer === undefined) {
        const result = (yield* Queue.take(session.outgoing)).result;
        if (typeof result === "object" && result !== null) answer = Reflect.get(result, "outcome");
      }
      assert.deepEqual(answer, { outcome: "selected", optionId: "plan_accept_edits" });
      assert.equal((yield* session.terminal).status, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "hands live Claude child tools to the next run after error and keeps nested output in the child",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["nested-output", "nested-idle"]);
        const session = yield* openReplaySession(
          [
            ...claudeOpen,
            ...claudePrompt(1),
            tool(CS, "agent-1", {
              name: "Agent",
              title: "Review",
              kind: "think",
              status: "in_progress",
              rawInput: { prompt: "Review the code", description: "Review" },
            }),
            ...claudeChild.slice(1, -1),
            bashTool("child-1", "child-tool", "cat package.json"),
            msg("child-1", "Review in progress.", { messageId: "progress" }),
            claudeIdle("error"),
            ...claudePrompt(2),
            childState(CS, "child-1", "running"),
            upd("child-1", {
              sessionUpdate: "session_message",
              messageId: "resume-child",
              senderSessionId: CS,
              recipientSessionId: "child-1",
              content: [{ type: "text", text: "Continue." }],
            }),
            marker(CS, "resumed"),
            childState("child-1", "grandchild", "running"),
            childState(CS, "child-1", "idle"),
            tool(CS, "agent-1", {
              name: "Agent",
              status: "completed",
              rawInput: { prompt: "Review the code", description: "Review" },
            }),
            claudeIdle("end_turn"),
            bashTool("grandchild", "nested-tool", "cat nested/package.json", "nested-output"),
            upd("grandchild", {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: "nested-tool",
              content: { type: "content", content: { type: "text", text: "onetwo" } },
            }),
            tool("grandchild", "nested-tool", { status: "completed" }),
            msg("grandchild", "Nested output", { messageId: "nested-reply" }),
            upd(CS, {
              sessionUpdate: "user_message",
              messageId: "nested-wake",
              content: [{ type: "text", text: "Continue." }],
            }),
            claudeIdle("end_turn"),
            marker(CS, "nested"),
            childState("child-1", "grandchild", "idle", "nested-idle"),
            marker(CS, "nested idle"),
            ...claudeClose,
          ],
          { replayGate: gate },
        );
        yield* session.runtime.startTurn(session.turnInput(1));
        const settled = yield* session.terminal;
        assert.equal(settled.status, "failed");
        if (settled.status === "failed") assert.isTrue(settled.childTurnsContinue);
        yield* session.runtime.startTurn(session.turnInput(2));
        const resumed = yield* session.throughMarker("resumed");
        const row = resumed.find((e) => e.type === "subagent.updated");
        if (row?.type !== "subagent.updated") throw new Error("Missing resumed child");
        assert.equal(row.subagent.runId, session.turnInput(2).runId);
        assert.equal(row.subagent.result, "Review in progress.");
        assert.lengthOf(
          resumed.filter(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.status === "running",
          ),
          1,
        );
        yield* session.until((e) => e.type === "turn.terminal");
        assert.isTrue(yield* session.runtime.hasPendingBackgroundWork!);
        gate.release("nested-output");
        const childOutput = yield* session.throughMarker("nested");
        yield* Queue.take(session.offered);
        yield* session.dispatchWake(3);
        const continued = yield* session.until((e) => e.type === "turn.terminal");
        const continuedNestedLast = continued.at(-1);
        assert.equal(
          continuedNestedLast?.type === "turn.terminal" ? continuedNestedLast.status : null,
          "completed",
        );
        const nested = [...childOutput, ...continued];
        assert.equal(
          nested.find(
            (e): e is Extract<typeof e, { readonly type: "message.updated" }> =>
              e.type === "message.updated" && e.message.text === "Nested output",
          )?.message.threadId,
          row.subagent.childThreadId,
        );
        assert.equal(
          nested.findLast(
            (e): e is Extract<typeof e, { readonly type: "turn_item.updated" }> =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.nativeItemRef?.nativeId === "agent-1:session:grandchild:tool:nested-tool",
          )?.turnItem.threadId,
          row.subagent.childThreadId,
        );
        assert.isFalse(
          nested.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.threadId === session.turnInput(1).threadId &&
              e.turnItem.type === "dynamic_tool" &&
              JSON.stringify(e.turnItem.output).includes("onetwo"),
          ),
        );
        gate.release("nested-idle");
        yield* session.throughMarker("nested idle");
        assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);
        assert.lengthOf(session.offers, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails active Claude work and releases its children when the process exits", () =>
    Effect.gen(function* () {
      const session = yield* openReplaySession([
        ...claudeOpen,
        ...claudePrompt(1),
        ...claudeChild,
        marker(CS, "ready"),
      ]);
      yield* session.runtime.startTurn(session.turnInput(1));
      yield* session.throughMarker("ready");
      yield* session.terminate();
      const terminal = yield* session.terminal;
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.failure?.class, "transport_error");
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);

      const settled = yield* openReplaySession([
        ...claudeOpen,
        ...claudePrompt(1),
        ...claudeChild,
        childState("child-1", "grandchild", "running"),
        bashTool("grandchild", "nested-tool", "cat package.json"),
        childState(CS, "child-1", "idle"),
        claudeIdle("end_turn"),
      ]);
      yield* settled.runtime.startTurn(settled.turnInput(1));
      const foreground = yield* settled.until((e) => e.type === "turn.terminal");
      const settledLast = foreground.at(-1);
      assert.equal(settledLast?.type === "turn.terminal" ? settledLast.status : null, "completed");
      assert.isTrue(yield* settled.runtime.hasPendingBackgroundWork!);
      yield* settled.terminate();
      assert.isFalse(yield* settled.runtime.hasPendingBackgroundWork!);
      const exited = yield* settled.until(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.type === "subagent" &&
          e.turnItem.status === "failed",
      );
      const items = new Map(
        [...foreground, ...exited].flatMap((e) =>
          e.type === "turn_item.updated" ? [[e.turnItem.id, e.turnItem] as const] : [],
        ),
      );
      assert.deepEqual(pendingBackgroundTurnItems({ turnItems: [...items.values()] }), []);
      assert.isTrue(
        exited.some(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "dynamic_tool" &&
            e.turnItem.status === "interrupted",
        ),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { stopReason: "refusal", childUpdate: "state_update" },
    { stopReason: "max_tokens", childUpdate: "subagent_update" },
  ])(
    "fails Claude's turn and child and closes its running tool on $stopReason via $childUpdate",
    ({ stopReason, childUpdate }) =>
      Effect.gen(function* () {
        const session = yield* openReplaySession([
          ...claudeOpen,
          ...claudePrompt(1),
          ...claudeChild,
          bashTool(CS, "root-tool", "cat package.json"),
          upd("child-1", { sessionUpdate: "state_update", state: "running" }),
          childUpdate === "state_update"
            ? upd("child-1", { sessionUpdate: "state_update", state: "idle", stopReason })
            : upd(CS, {
                sessionUpdate: "subagent_update",
                sessionId: "child-1",
                state: { state: "idle", stopReason },
              }),
          claudeIdle(stopReason),
        ]);
        yield* session.runtime.startTurn(session.turnInput(1));
        const events = yield* session.until((e) => e.type === "turn.terminal");
        const terminal = events.at(-1);
        if (terminal?.type !== "turn.terminal") throw new Error("Missing root terminal");
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.code, stopReason);
        const child = events.findLast((e) => e.type === "subagent.updated");
        if (child?.type !== "subagent.updated") throw new Error("Missing child update");
        assert.equal(child.subagent.status, "failed");
        assert.isNotNull(child.subagent.result);
        assert.isFalse(
          events.some(
            (e) =>
              e.type === "message.updated" &&
              e.message.threadId === child.subagent.childThreadId &&
              e.message.role === "assistant",
          ),
        );
        assert.equal(
          events.findLast(
            (e): e is Extract<typeof e, { readonly type: "turn_item.updated" }> =>
              e.type === "turn_item.updated" && e.turnItem.type === "command_execution",
          )?.turnItem.status,
          "failed",
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps Claude activity after a refused Stop and closes it on retry", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["close-response", "queued-close-response"]);
      const session = yield* openReplaySession(
        [
          ...claudeOpen,
          ...claudePrompt(1),
          ...claudeChild,
          marker(CS, "before-stop"),
          claudeClose[0]!,
          msg("child-1", "Finished during close.", { messageId: "closing-reply" }),
          childState(CS, "child-1", "idle"),
          claudeIdle("end_turn"),
          marker(CS, "idle-during-close"),
          inErr("session/close", { code: -32603, message: "Close refused" }, "close-response"),
          ...claudePrompt(2),
          marker(CS, "before-retry"),
          claudeClose[0]!,
          claudeIdle("cancelled"),
          claudeClose[1]!,
        ],
        { replayGate: gate },
      );
      yield* session.runtime.startTurn(session.turnInput(1));
      const running = yield* session.runningTurnAt("before-stop");
      const stop = {
        providerThread: session.providerThread,
        providerTurnId: running.id,
        requestRuntimeRestart: true,
      };
      const closing = yield* session.runtime
        .interruptTurn(stop)
        .pipe(Effect.exit, Effect.forkScoped);
      const idle = yield* session.throughMarker("idle-during-close");
      gate.release("close-response");
      assert.isTrue(Exit.isFailure(yield* Fiber.join(closing)));
      assert.equal(idle.findLast((e) => e.type === "turn.terminal")?.status, "completed");
      assert.equal(
        idle.findLast((e) => e.type === "subagent.updated")?.subagent.result,
        "Finished during close.",
      );
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);

      yield* session.runtime.startTurn(session.turnInput(2));
      const retryRunning = yield* session.runningTurnAt("before-retry");
      yield* session.runtime.interruptTurn({ ...stop, providerTurnId: retryRunning.id });
      assert.equal((yield* session.terminal).status, "interrupted");
      assert.isFalse(yield* session.runtime.hasPendingBackgroundWork!);

      const queued = yield* openReplaySession(
        [
          ...claudeOpen,
          outReq("session/prompt"),
          marker(CS, "before-queued"),
          claudeClose[0]!,
          inErr("session/prompt", { code: -32800, message: "Request cancelled" }),
          { ...claudeClose[1]!, label: "queued-close-response" },
        ],
        { replayGate: gate },
      );
      yield* queued.runtime.startTurn(queued.turnInput(3));
      const queuedRunning = yield* queued.runningTurnAt("before-queued");
      const queuedClosing = yield* queued.runtime
        .interruptTurn({
          providerThread: queued.providerThread,
          providerTurnId: queuedRunning.id,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      const queuedTerminal = yield* queued.terminal;
      gate.release("queued-close-response");
      yield* Fiber.join(queuedClosing);
      assert.equal(queuedTerminal.providerTurnId, queuedRunning.id);
      assert.equal(queuedTerminal.status, "interrupted");
      assert.isNull(queuedTerminal.failure);
      assert.isFalse(yield* queued.runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      failure: "a lost session reported in the message",
      error: {
        code: -32603,
        message:
          "Request session.send failed with message: session event delivery failed: session not found: copilot-session",
      },
      restarts: true,
    },
    {
      failure: "an unrelated internal error",
      error: {
        code: -32603,
        message: "Request session.send failed with message: Session directory no longer exists",
      },
      restarts: false,
    },
  ] as const)("runs Copilot's next message after $failure", ({ error, restarts }) =>
    Effect.gen(function* () {
      const start = (sessionId: string) =>
        openFrames(sessionId, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
      const failed = [...start(COP), outReq("session/prompt"), inErr("session/prompt", error)];
      const ok = [outReq("session/prompt"), inRes("session/prompt", { stopReason: "end_turn" })];
      const session = yield* openReplaySession(restarts ? failed : [...failed, ...ok], {
        continuationEnabled: false,
        agent: "github-copilot-cli",
        ...(restarts
          ? {
              replacementEntries: [
                ...start("replacement-session"),
                outReq("session/load", { sessionId: COP, cwd: "<workspace>", mcpServers: "<any>" }),
                inRes("session/load", {}),
                ...ok,
              ],
            }
          : {}),
      });
      yield* session.runtime.startTurn(session.turnInput(1));
      assert.equal((yield* session.terminal).status, "failed");
      yield* session.runtime.startTurn(session.turnInput(2));
      assert.equal((yield* session.terminal).status, "completed");
      assert.equal(session.spawned(), restarts ? 2 : 1);
    }).pipe(Effect.provide(layerTest)),
  );
});
