import {
  acpRegistryPromptFailure,
  extractDevinSubagentUpdate,
  makeAcpRegistryAdapterV2,
  makeCopilotSubagentRouting,
  normalizeDevinSessionUpdate,
  normalizeDevinToolCall,
  registerMistralVibeAcpExtensions,
} from "@cheche/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@cheche/provider-acp-registry/server/AcpRegistrySupport";
import { AcpRegistrySettings } from "@cheche/provider-acp-registry/settings";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2UserInputQuestion,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  type ProviderUserInputAnswers,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { resolveSelfInvocation } from "@cheche/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";
import {
  AcpProviderCapabilitiesV2,
  acpPerTurnPromptUsage,
  acpScopedNativeId,
  acpToolCallDiffPatch,
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2Options,
  type AcpAdapterV2RuntimeInput,
  type AcpPromptBackgroundActivity,
} from "@cheche/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@cheche/provider-acp/server/AcpSessionRuntime";
import { ACP_EMPTY_OPTION_VALUE } from "@cheche/provider-acp/server/sessionConfig";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as DocumentText from "../../provider/DocumentText.ts";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
  makeTurnInput,
} from "./AcpAdapterV2.testkit.ts";

type Ev = ProviderAdapter.ProviderAdapterV2Event;
type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
type Frame = Record<string, unknown>;
const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const DROID_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "factory-droid" });
const OPENCODE_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/usr/local/bin/opencode",
  commandArgs: ["acp"],
});
const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerRegistryHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((req) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(req, Response.json({ version: "1.0.0", agents: [] })),
    ),
  ),
);
const layerTest = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
  layerRegistryHttp,
);
const layerRegistryTest = AcpRegistrySupport.layerFromHost.pipe(Layer.provideMerge(layerTest));

const bundledAgents = Deferred.makeUnsafe<{
  readonly mock: string;
  readonly replay: string;
  readonly compileCache: string;
}>();
const bundledMockAgentPath = Deferred.await(bundledAgents).pipe(Effect.map((a) => a.mock));
const bundledReplayAgentPath = Deferred.await(bundledAgents).pipe(Effect.map((a) => a.replay));
const bundleAgents = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const outDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-acp-agents-" });
  const input = {
    mock: yield* path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url)),
    replay: yield* path.fromFileUrl(
      new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
    ),
  };
  const { build } = yield* Effect.promise(() => import("vite-plus"));
  yield* Effect.promise(() =>
    build({
      configFile: false,
      logLevel: "silent",
      root: path.dirname(input.mock),
      ssr: { noExternal: true },
      build: {
        ssr: true,
        outDir,
        rollupOptions: { input, output: { format: "es", entryFileNames: "[name].mjs" } },
      },
    }),
  );
  yield* Deferred.succeed(bundledAgents, {
    mock: path.join(outDir, "mock.mjs"),
    replay: path.join(outDir, "replay.mjs"),
    compileCache: path.join(outDir, "compile-cache"),
  });
}).pipe(Effect.provide(NodeServices.layer));

const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const isProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isCancelledToolCall = Schema.is(
  Schema.Struct({
    update: Schema.Struct({
      toolCallId: Schema.Literals(["native-cancel-tool", "native-unseen-cancel-tool"]),
    }),
  }),
);
const outReq = (method: string, params: unknown = "<any>"): Frame => ({
  type: "expect_outbound",
  frame: { kind: "request", method, params },
});
const inRes = (method: string, result: unknown): Frame => ({
  type: "emit_inbound",
  frame: { kind: "response", method, result },
});
const upd = (sessionId: string, update: Record<string, unknown>): Frame => ({
  type: "emit_inbound",
  frame: { kind: "notification", method: "session/update", params: { sessionId, update } },
});
const openFrames = (sessionId: string, init: Record<string, unknown>): Array<Frame> => [
  outReq("initialize"),
  inRes("initialize", init),
  outReq("session/new"),
  inRes("session/new", { sessionId }),
];
const promptText = (p: {
  readonly prompt: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}) =>
  p.prompt
    .flatMap((b) => (b.type === "text" && typeof b.text === "string" ? [b.text] : []))
    .join("\n");

const decodeRawRequest = (e: EffectAcpProtocol.AcpProtocolLogEvent) => {
  if (e.stage !== "raw" || typeof e.payload !== "string") return undefined;
  for (const line of e.payload.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    const d = Option.getOrUndefined(decodeUnknownJson(t));
    if (typeof d === "object" && d !== null && "method" in d)
      return d as { readonly method?: unknown; readonly params?: unknown };
  }
  return undefined;
};
const rawMethod = (e: EffectAcpProtocol.AcpProtocolLogEvent) => {
  const m = decodeRawRequest(e)?.method;
  return typeof m === "string" ? m : undefined;
};
const rawParam = (e: EffectAcpProtocol.AcpProtocolLogEvent, k: string) => {
  const p = decodeRawRequest(e)?.params;
  return typeof p === "object" && p !== null ? Reflect.get(p, k) : undefined;
};
const rawPromptBlocks = (e: EffectAcpProtocol.AcpProtocolLogEvent) => {
  const p = rawParam(e, "prompt");
  return Array.isArray(p)
    ? p.flatMap((b) =>
        typeof b === "object" &&
        b !== null &&
        Reflect.get(b, "type") === "text" &&
        typeof Reflect.get(b, "text") === "string"
          ? [{ type: "text" as const, text: Reflect.get(b, "text") as string }]
          : [],
      )
    : [];
};
const pollMethods = (q: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>) =>
  Effect.gen(function* () {
    const out: string[] = [];
    for (let i = 0; i < 256; i++) {
      const e = yield* Queue.poll(q);
      if (Option.isNone(e)) break;
      const m = rawMethod(e.value);
      if (m !== undefined) out.push(m);
    }
    return out;
  });
const waitOut = (q: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>, method: string) =>
  Stream.fromQueue(q).pipe(
    Stream.filter((e) => e.direction === "outgoing" && rawMethod(e) === method),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

describe("acp pure helpers", () => {
  it("maps standard and Antigravity token usage samples", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2453,
          outputTokens: 4,
          totalTokens: 2457,
          cachedReadTokens: 512,
          cachedWriteTokens: 32,
          thoughtTokens: 3,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 2453,
        outputTokens: 4,
        cachedInputTokens: 512,
        cacheCreationTokens: 32,
        reasoningTokens: 3,
      },
    );
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2181,
          outputTokens: 23,
          totalTokens: 14323,
          cachedReadTokens: 12119,
          cachedWriteTokens: 0,
          thoughtTokens: 19,
        },
        false,
        "completed",
        true,
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 14300,
        outputTokens: 23,
        cachedInputTokens: 12119,
        cacheCreationTokens: 0,
        reasoningTokens: 19,
      },
    );
  });
  it("builds per-file patches from ACP hunks and recorded old/new text", () => {
    assert.equal(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" },
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/a.ts" }],
          patch: { format: "git_patch", text: "@@ -1 +1 @@\n-a\n+A\n" },
        },
        { type: "diff", path: "/repo/same.ts", oldText: "x\n", newText: "x\n" },
      ]),
      'diff --git "a//repo/new.txt" "b//repo/new.txt"\n--- /dev/null\n+++ /repo/new.txt\n@@ -0,0 +1,1 @@\n+hello\n\ndiff --git "a//repo/a.ts" "b//repo/a.ts"\n--- "a//repo/a.ts"\n+++ "b//repo/a.ts"\n@@ -1 +1 @@\n-a\n+A\n',
    );
    assert.equal(
      acpToolCallDiffPatch([
        {
          type: "diff",
          changes: [{ operation: "delete", path: "/repo/d.ts" }],
          patch: { format: "git_patch", text: "@@ -1 +0,0 @@\n-x\n" },
        },
      ]),
      'diff --git "a//repo/d.ts" "b//repo/d.ts"\n--- "a//repo/d.ts"\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n',
    );
  });
});

interface MockRuntimeOptions {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly mockAgentPath: string;
  readonly environment?:
    | Readonly<Record<string, string>>
    | ((ordinal: number) => Readonly<Record<string, string>>);
  readonly protocolEvents?: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>;
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  readonly ownDetachedProcessGroup?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly windowsProcessTreeTerminator?: AcpSessionRuntime.AcpSessionRuntimeOptions["windowsProcessTreeTerminator"];
  readonly wrapCancel?: (c: RuntimeService["cancel"]) => RuntimeService["cancel"];
  readonly wrapRuntime?: (r: RuntimeService, ordinal: number) => RuntimeService;
}
function makeMockRuntime(input: MockRuntimeOptions): AcpAdapterV2Flavor["makeRuntime"] {
  let ordinal = 0;
  return (ri) =>
    Effect.gen(function* () {
      ordinal += 1;
      const protocolLogging =
        input.protocolEvents === undefined
          ? ri.protocolLogging
          : {
              ...ri.protocolLogging,
              logIncoming: true,
              logOutgoing: true,
              logger: (e: EffectAcpProtocol.AcpProtocolLogEvent) =>
                Queue.offer(input.protocolEvents!, e).pipe(
                  Effect.andThen(ri.protocolLogging.logger?.(e) ?? Effect.void),
                  Effect.asVoid,
                ),
            };
      const ctx = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...ri,
          ...(input.cancelBehavior ? { cancelBehavior: input.cancelBehavior } : {}),
          ...(input.sessionLoadReplayIdleGap !== undefined
            ? {
                sessionLoadReplayIdleGap: input.sessionLoadReplayIdleGap,
                sessionLoadReplayIdleReadiness: true,
              }
            : {}),
          ...(input.ownDetachedProcessGroup !== undefined
            ? { ownDetachedProcessGroup: input.ownDetachedProcessGroup }
            : {}),
          ...(input.ownDetachedProcessGroup === true
            ? { processGroupPlatform: input.processGroupPlatform ?? "linux" }
            : {}),
          ...(input.processGroupTerminationGrace !== undefined
            ? { processGroupTerminationGrace: input.processGroupTerminationGrace }
            : {}),
          ...(input.windowsProcessTreeTerminator
            ? { windowsProcessTreeTerminator: input.windowsProcessTreeTerminator }
            : {}),
          protocolLogging,
          spawn: {
            command: process.execPath,
            args: [input.mockAgentPath],
            cwd: ri.cwd,
            env: {
              Che_ACP_SESSION_LIFECYCLE: "1",
              NODE_COMPILE_CACHE: (yield* Deferred.await(bundledAgents)).compileCache,
              ...(typeof input.environment === "function"
                ? input.environment(ordinal)
                : input.environment),
            },
          },
          authMethodId: "test",
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      const rt = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(ctx),
      );
      const wrapped = {
        ...rt,
        ...(input.wrapCancel ? { cancel: input.wrapCancel(rt.cancel) } : {}),
      };
      return input.wrapRuntime?.(wrapped, ordinal) ?? wrapped;
    });
}

it.effect("detaches owned ACP processes on POSIX hosts but not on Windows", () =>
  Effect.gen(function* () {
    for (const [platform, expected] of [
      ["win32", false],
      ["linux", true],
    ] as const) {
      let detached: boolean | undefined;
      yield* AcpSessionRuntime.make({
        spawn: { command: "acp-agent", args: [] },
        cwd: process.cwd(),
        clientInfo: { name: "test", version: "1" },
        ownDetachedProcessGroup: true,
        processGroupPlatform: platform,
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((cmd) => {
            if (ChildProcess.isStandardCommand(cmd)) detached = cmd.options.detached;
            return Effect.die(new Error("stop"));
          }),
        ),
        Effect.scoped,
        Effect.exit,
      );
      assert.equal(detached, expected, platform);
    }
  }).pipe(Effect.provide(layerTest)),
);

interface CapturedHandlers {
  sessionUpdate?: Parameters<RuntimeService["handleSessionUpdate"]>[0];
  requestPermission?: Parameters<RuntimeService["handleRequestPermission"]>[0];
  createTerminal?: Parameters<RuntimeService["handleCreateTerminal"]>[0];
  readTerminalOutput?: Parameters<RuntimeService["handleTerminalOutput"]>[0];
  waitForTerminalExit?: Parameters<RuntimeService["handleTerminalWaitForExit"]>[0];
  mcpConnect?: Parameters<RuntimeService["handleMcpConnect"]>[0];
  mcpMessage?: Parameters<RuntimeService["handleMcpMessage"]>[0];
  extNotification?: ((event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>) | undefined;
  runtimeInputs: Array<AcpAdapterV2RuntimeInput>;
  natives: Array<RuntimeService>;
}

const openAcp = Effect.fnUntraced(function* (input: {
  readonly name: string;
  readonly driver?: ProviderDriverKind;
  readonly flavor?: Partial<AcpAdapterV2Flavor>;
  readonly runtime?: Omit<MockRuntimeOptions, "childProcessSpawner" | "mockAgentPath">;
  readonly runtimeMode?: "full-access" | "approval-required" | "auto-accept-edits";
  readonly cwd?: string;
  readonly model?: string;
  readonly initialNativeThreadId?: string;
  readonly clientTerminals?: AcpAdapterV2Options["clientTerminals"];
  readonly continuationRequests?: AcpAdapterV2Options["continuationRequests"];
  readonly testHooks?: AcpAdapterV2Options["testHooks"];
  readonly mcp?: {
    readonly endpoint?: string;
    readonly authorizationHeader?: string;
    readonly browserToolsAvailable?: boolean;
  };
  readonly recordEvents?: boolean;
  readonly sessionScope?: Scope.Scope;
  readonly wrapRuntime?: MockRuntimeOptions["wrapRuntime"];
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mockAgentPath = yield* bundledMockAgentPath;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
  const instanceId = ProviderInstanceId.make(`acp-test-${input.name}`);
  const threadId = ThreadId.make(`thread-acp-${input.name}`);
  const driver = input.driver ?? ACP_TEST_DRIVER;
  const handlers: CapturedHandlers = { runtimeInputs: [], natives: [] };
  if (input.mcp) {
    yield* (yield* McpProviderSessions.McpProviderSessions).set({
      environmentId: EnvironmentId.make(`env-${input.name}`),
      threadId,
      providerSessionId: `mcp-${input.name}`,
      providerInstanceId: instanceId,
      endpoint: input.mcp.endpoint ?? "http://127.0.0.1:43123/mcp",
      authorizationHeader: input.mcp.authorizationHeader ?? `Bearer ${input.name}-token`,
      browserToolsAvailable: input.mcp.browserToolsAvailable ?? false,
    });
  }
  const baseMake =
    input.flavor?.makeRuntime ??
    makeMockRuntime({
      childProcessSpawner,
      mockAgentPath,
      protocolEvents,
      ...input.runtime,
      wrapRuntime: (rt, ord) => {
        const cap: RuntimeService = {
          ...rt,
          handleSessionUpdate: (h) =>
            Effect.sync(() => void (handlers.sessionUpdate = h)).pipe(
              Effect.andThen(rt.handleSessionUpdate(h)),
            ),
          handleRequestPermission: (h) =>
            Effect.sync(() => void (handlers.requestPermission = h)).pipe(
              Effect.andThen(rt.handleRequestPermission(h)),
            ),
          handleCreateTerminal: (h) =>
            Effect.sync(() => void (handlers.createTerminal = h)).pipe(
              Effect.andThen(rt.handleCreateTerminal(h)),
            ),
          handleTerminalOutput: (h) =>
            Effect.sync(() => void (handlers.readTerminalOutput = h)).pipe(
              Effect.andThen(rt.handleTerminalOutput(h)),
            ),
          handleTerminalWaitForExit: (h) =>
            Effect.sync(() => void (handlers.waitForTerminalExit = h)).pipe(
              Effect.andThen(rt.handleTerminalWaitForExit(h)),
            ),
          handleMcpConnect: (h) =>
            Effect.sync(() => void (handlers.mcpConnect = h)).pipe(
              Effect.andThen(rt.handleMcpConnect(h)),
            ),
          handleMcpMessage: (h) =>
            Effect.sync(() => void (handlers.mcpMessage = h)).pipe(
              Effect.andThen(rt.handleMcpMessage(h)),
            ),
          handleExtNotification: (m, p, next) =>
            Effect.sync(() => {
              if (m === "github.com/copilot/sessionEvent")
                handlers.extNotification = next as typeof handlers.extNotification;
            }).pipe(Effect.andThen(rt.handleExtNotification(m, p, next))),
        };
        const fin = (input.wrapRuntime ?? input.runtime?.wrapRuntime)?.(cap, ord) ?? cap;
        handlers.natives.push(fin);
        return fin;
      },
    });
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    ...(input.clientTerminals ? { clientTerminals: input.clientTerminals } : {}),
    ...(input.continuationRequests ? { continuationRequests: input.continuationRequests } : {}),
    ...(input.testHooks ? { testHooks: input.testHooks } : {}),
    flavor: {
      driver,
      capabilities: AcpProviderCapabilitiesV2,
      ...input.flavor,
      makeRuntime: (ri) =>
        Effect.sync(() => void handlers.runtimeInputs.push(ri)).pipe(Effect.andThen(baseMake(ri))),
    },
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: input.cwd ?? process.cwd(),
  });
  const modelSelection: ModelSelection = { instanceId, model: input.model ?? "default" };
  const opened = adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-${input.name}`),
    modelSelection,
    runtimePolicy,
    ...(input.initialNativeThreadId ? { initialNativeThreadId: input.initialNativeThreadId } : {}),
  });
  const runtime = yield* input.sessionScope
    ? opened.pipe(Effect.provideService(Scope.Scope, input.sessionScope))
    : opened;
  const events = yield* Queue.unbounded<Ev>();
  if (input.recordEvents)
    yield* runtime.events.pipe(
      Stream.runForEach((e) => Queue.offer(events, e)),
      Effect.forkScoped,
    );
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  const turnInput = (ordinal = 1, o: Partial<Parameters<typeof makeTurnInput>[0]> = {}) =>
    makeTurnInput({
      threadId,
      providerThread,
      instanceId,
      runtimePolicy,
      modelSelection,
      now,
      ordinal,
      ...o,
    });
  const collectTurn = (ordinal = 1, o: Partial<Parameters<typeof makeTurnInput>[0]> = {}) =>
    runtime.startTurn(turnInput(ordinal, o)).pipe(
      Effect.andThen(
        runtime.events.pipe(
          Stream.takeUntil((e) => e.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ),
    );
  const providerTurnId = (ordinal: number, sessionId = "mock-session-1") =>
    idAllocator.derive.providerTurn({
      driver,
      nativeTurnId: acpScopedNativeId(instanceId, `${sessionId}:turn:${ordinal}`),
    });
  const nextTerminal = (target?: string) =>
    Effect.gen(function* () {
      while (true) {
        const e = yield* Queue.take(events);
        if (e.type === "turn.terminal" && (!target || e.providerTurnId === target)) return e;
      }
    });
  return {
    instanceId,
    threadId,
    adapter,
    runtime,
    providerThread,
    runtimePolicy,
    modelSelection,
    protocolEvents,
    events,
    handlers,
    now,
    turnInput,
    startTurn: (o = 1, ov: Partial<Parameters<typeof makeTurnInput>[0]> = {}) =>
      runtime.startTurn(turnInput(o, ov)),
    collectTurn,
    providerTurnId,
    nextTerminal,
    terminals: (n: number) =>
      runtime.events.pipe(
        Stream.filter((e) => e.type === "turn.terminal"),
        Stream.take(n),
        Stream.runCollect,
        Effect.map((l) => Array.from(l)),
      ),
    headEvent: <E extends Ev = Ev>(pred: ((e: Ev) => e is E) | ((e: Ev) => boolean)) =>
      runtime.events.pipe(
        Stream.filter(pred as (e: Ev) => e is E),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
  };
});

const openReplayAcp = Effect.fnUntraced(function* (input: {
  readonly name: string;
  readonly entries: ReadonlyArray<Frame>;
  readonly flavor?: Partial<AcpAdapterV2Flavor>;
  readonly withCompleteness?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: `che-acp-${input.name}-` });
  const statusPath = NodePath.join(directory, "status.json");
  const transcript = yield* decodeAcpReplayTranscript(
    {
      provider: ACP_TEST_DRIVER,
      protocol: "acp.ndjson-jsonrpc",
      version: "1",
      scenario: input.name,
      entries: input.entries as never,
    },
    ACP_TEST_DRIVER,
  );
  const makeRuntime = makeAcpReplayRuntime({
    transcript,
    statusPath,
    scriptPath: yield* bundledReplayAgentPath,
    childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
    fileSystem: fs,
  });
  return {
    ...(yield* openAcp({
      name: input.name,
      cwd: directory,
      flavor: {
        makeRuntime,
        ...(input.withCompleteness
          ? { assertComplete: makeAcpReplayCompletenessAssertion(fs, statusPath, transcript) }
          : {}),
        ...input.flavor,
      },
    })),
    directory,
    fileSystem: fs,
    statusPath,
    transcript,
  };
});

const makeInactivityHarness = Effect.fnUntraced(function* (input: {
  readonly environment: (ord: number) => Readonly<Record<string, string>>;
  readonly runtimeMode?: "full-access" | "approval-required";
  readonly watchPromptOutcome?: AcpAdapterV2Flavor["watchPromptOutcome"];
  readonly readPromptBackgroundActivity?: AcpAdapterV2Flavor["readPromptBackgroundActivity"];
  readonly unsettledReplyVerifyGrace?: Duration.Input;
  readonly wrapPrompt?: (p: RuntimeService["prompt"]) => RuntimeService["prompt"];
  readonly cancelled?: Deferred.Deferred<void>;
  readonly followAgentWorkState?: boolean;
}) {
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const ctx = yield* openAcp({
    name: "inactivity",
    ...(input.runtimeMode ? { runtimeMode: input.runtimeMode } : {}),
    runtime: { environment: input.environment },
    ...(input.followAgentWorkState ? { continuationRequests: { offer: () => Effect.void } } : {}),
    testHooks: { onPromptInactivityCheck: (o) => Queue.offer(inactivityChecks, o) },
    flavor: {
      promptInactivityTimeout: "15 minutes",
      ...(input.watchPromptOutcome ? { watchPromptOutcome: input.watchPromptOutcome } : {}),
      ...(input.readPromptBackgroundActivity
        ? { readPromptBackgroundActivity: input.readPromptBackgroundActivity }
        : {}),
      ...(input.unsettledReplyVerifyGrace !== undefined
        ? {
            replyEndsWithUsageUpdate: true,
            unsettledReplyVerifyGrace: input.unsettledReplyVerifyGrace,
          }
        : {}),
      ...(input.followAgentWorkState ? { followAgentWorkState: true } : {}),
    },
    wrapRuntime: (r) => ({
      ...r,
      prompt: input.wrapPrompt?.(r.prompt) ?? r.prompt,
      cancel: input.cancelled
        ? Deferred.succeed(input.cancelled, undefined).pipe(Effect.andThen(r.cancel))
        : r.cancel,
    }),
  });
  return {
    ...ctx,
    inactivityChecks,
    natives: ctx.handlers.natives,
    nextTurnRejected: (o: number) =>
      ctx.startTurn(o).pipe(
        Effect.flip,
        Effect.map((e) => isProtocolError(e.cause) && e.cause.reason === "previous_turn_active"),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    emitUpdate: (n: EffectAcpSchema.SessionNotification) =>
      ctx.handlers.natives.at(-1)!.request("_test/emit-update", n),
  };
});

const makeCompactionHarness = Effect.fnUntraced(function* (
  env: Readonly<Record<string, string>>,
  prepareAttachments = false,
) {
  let duringPrep: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let nextStop: "cancelled" | "refusal" | "error" | undefined;
  let duringPrompt: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let afterPrompt: Effect.Effect<void> = Effect.void;
  const prep = Effect.suspend(() => {
    const d = duringPrep;
    duringPrep = Effect.void;
    return d.pipe(Effect.orDie);
  });
  const ctx = yield* openAcp({
    name: "compaction",
    mcp: { browserToolsAvailable: true },
    runtime: { environment: env },
    flavor: {
      supportsCompaction: true,
      rewriteUserText: (t) => (prepareAttachments ? Effect.succeed(t) : prep.pipe(Effect.as(t))),
      ...(prepareAttachments ? { buildAttachmentPrompt: () => prep.pipe(Effect.as([])) } : {}),
      registerExtensions: makeCopilotSubagentRouting().registerExtensions,
      normalizeSessionUpdate: normalizeDevinSessionUpdate,
    },
    testHooks: {
      afterPromptCallback: () => {
        const a = afterPrompt;
        afterPrompt = Effect.void;
        return a;
      },
    },
    wrapRuntime: (r) => ({
      ...r,
      prompt: (p, o) =>
        r.prompt(p, o).pipe(
          Effect.tap(() => r.drainEvents),
          Effect.tap(() => {
            const d = duringPrompt;
            duringPrompt = Effect.void;
            return d;
          }),
          Effect.map((res) => {
            if (!nextStop) return res;
            const s = nextStop;
            nextStop = undefined;
            return { ...res, stopReason: s };
          }),
        ),
    }),
  });
  let ordinal = 0;
  let lastEvents: ReadonlyArray<Ev> = [];
  return {
    lastTurnEvents: () => lastEvents,
    runTurn: Effect.fnUntraced(function* (text: string, expected = "completed") {
      lastEvents = Array.from(yield* ctx.collectTurn(++ordinal, { messageText: text }));
      const last = lastEvents.at(-1);
      assert.equal(last?.type === "turn.terminal" ? last.status : undefined, expected);
      while (true) {
        const e = yield* Queue.take(ctx.protocolEvents);
        if (e.direction === "outgoing" && rawMethod(e) === "session/prompt")
          return rawPromptBlocks(e);
      }
    }),
    idleUpdate: (update: EffectAcpSchema.SessionUpdate) =>
      ctx.handlers.sessionUpdate!({ sessionId: "mock-session-1", update }),
    idleCopilot: (ev: { type: string; agentId?: string; data: Record<string, unknown> }) =>
      ctx.handlers.extNotification!({ sessionId: "mock-session-1", ...ev }),
    reportNextStopped: (s: "cancelled" | "refusal" | "error") =>
      Effect.sync(() => void (nextStop = s)),
    exitAfterNextPrompt: Effect.sync(() => {
      afterPrompt = Effect.suspend(() => ctx.handlers.natives[0]!.notify("_test/exit", {})).pipe(
        Effect.orDie,
      );
    }),
    updateDuringNextPrompt: (u: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringPrompt = Effect.suspend(() =>
          ctx.handlers.sessionUpdate!({ sessionId: "mock-session-1", update: u }),
        );
      }),
    updateDuringNextPreparation: (u: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringPrep = Effect.suspend(() =>
          ctx.handlers.sessionUpdate!({ sessionId: "mock-session-1", update: u }),
        );
      }),
  };
});
const assertReinjected = (blocks: Array<{ type: "text"; text: string }>, req: string) => {
  assert.include(blocks[0]?.text ?? "", "CheCode interaction mode: Default");
  assert.include(blocks[0]?.text ?? "", `<user_request>\n${req}\n</user_request>`);
  assert.include(blocks[1]?.text ?? "", "<runtime_info>");
};

const runForm = (input: {
  readonly name: string;
  readonly requestedSchema: unknown;
  readonly answer: (
    qs: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  ) => ProviderUserInputAnswers | undefined;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "che-acp-form-" });
    const log = NodePath.join(dir, "responses.jsonl");
    const ctx = yield* openAcp({
      name: `form-${input.name}`,
      runtimeMode: "approval-required",
      runtime: {
        environment: {
          Che_ACP_EMIT_ELICITATION: "1",
          Che_ACP_ELICITATION_SCHEMA: JSON.stringify(input.requestedSchema),
          Che_ACP_ELICITATION_RESPONSE_LOG_PATH: log,
        },
      },
    });
    yield* ctx.startTurn(1);
    const first = yield* ctx.headEvent(
      (e) =>
        e.type === "turn.terminal" ||
        (e.type === "turn_item.updated" && e.turnItem.type === "user_input_request"),
    );
    let questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined;
    if (first.type === "turn_item.updated" && first.turnItem.type === "user_input_request") {
      questions = first.turnItem.questions;
      const answers = input.answer(questions);
      yield* ctx.runtime.respondToRuntimeRequest({
        requestId: first.turnItem.requestId,
        ...(answers === undefined ? {} : { answers }),
      });
      yield* ctx.headEvent((e) => e.type === "turn.terminal");
    }
    const responses = (yield* fs.readFileString(log))
      .split("\n")
      .filter(Boolean)
      .map((l) => Option.getOrThrow(decodeUnknownJson(l)));
    assert.lengthOf(responses, 1);
    return { questions, response: responses[0] };
  });
const optVals = (q: OrchestrationV2UserInputQuestion | undefined) =>
  q?.options.map((o) => o.value ?? o.label);

const startPermTurn = Effect.fnUntraced(function* (input: {
  readonly name: string;
  readonly runtimeMode: "approval-required" | "auto-accept-edits";
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, string>>;
}) {
  const ctx = yield* openAcp({
    name: input.name,
    runtimeMode: input.runtimeMode,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    clientTerminals: {},
    flavor: { interruptPromptOnCancel: true },
    runtime: { environment: { Che_ACP_HANG_PROMPT_FOREVER: "1", ...input.environment } },
  });
  const turnFiber = yield* ctx.startTurn(1).pipe(Effect.forkScoped);
  return {
    ...ctx,
    turnFiber,
    requestPermission: ctx.handlers.requestPermission!,
    createTerminal: ctx.handlers.createTerminal!,
    sessionUpdate: ctx.handlers.sessionUpdate!,
    acknowledge: ctx.handlers.runtimeInputs[0]!.onOutgoingResponse!,
  };
});

const makeCarryover = Effect.fnUntraced(function* (input: {
  readonly name: string;
  readonly flavor?: Partial<AcpAdapterV2Flavor>;
  readonly childSessionId?: string | null;
  readonly continuationRequests?: AcpAdapterV2Options["continuationRequests"];
  readonly testHooks?: AcpAdapterV2Options["testHooks"];
  readonly wrapCancel?: MockRuntimeOptions["wrapCancel"];
}) {
  let phase: "spawn" | "complete" = "spawn";
  const ctx = yield* openAcp({
    name: input.name,
    recordEvents: true,
    ...(input.continuationRequests ? { continuationRequests: input.continuationRequests } : {}),
    ...(input.testHooks ? { testHooks: input.testHooks } : {}),
    runtime: {
      environment: { Che_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
      ...(input.wrapCancel ? { wrapCancel: input.wrapCancel } : {}),
    },
    flavor: {
      extractSubagentUpdate: (tc) =>
        tc.toolCallId !== "tool-call-generic-1"
          ? undefined
          : phase === "spawn"
            ? {
                nativeTaskId: "task-generic-1",
                prompt: "bg",
                title: "bg",
                model: null,
                status: "running",
                childSessionId: input.childSessionId ?? null,
                result: null,
              }
            : {
                nativeTaskId: "task-generic-1",
                prompt: "",
                title: null,
                model: null,
                status: "completed",
                childSessionId: input.childSessionId ?? null,
                result: "SUB_DONE",
              },
      ...input.flavor,
    },
  });
  return {
    ...ctx,
    setPhase: (p: "spawn" | "complete") => {
      phase = p;
    },
  };
});

const makeHardTeardown = Effect.fnUntraced(function* (input: {
  readonly name: string;
  readonly withTerminator?: boolean;
}) {
  const teardownStarted = yield* Deferred.make<void>();
  const releaseTeardown = yield* Deferred.make<void>();
  let ord = 0;
  const ctx = yield* openAcp({
    name: input.name,
    flavor: {
      interruptPromptOnCancel: input.withTerminator === true,
      restartRuntimeAfterInterrupt: true,
      terminateRuntimeProcessGroupOnInterrupt: true,
    },
    runtime: {
      ...(input.withTerminator
        ? {
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32" as const,
            windowsProcessTreeTerminator: () =>
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTeardown)),
              ),
          }
        : {}),
      environment: (o) => {
        ord = o;
        return o === 1 ? { Che_ACP_HANG_PROMPT_FOREVER: "1" } : {};
      },
    },
  });
  return { ...ctx, teardownStarted, releaseTeardown, runtimeOrdinal: () => ord };
});

describe("AcpAdapterV2", () => {
  beforeAll(() => bundleAgents);

  it.live("reports per-turn usage unavailable on continuation turns without prompting", () =>
    Effect.gen(function* () {
      let ord = 0;
      const usages = [
        { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
        { inputTokens: 130, outputTokens: 30, totalTokens: 160 },
      ];
      const ctx = yield* openAcp({
        name: "usage-cont",
        continuationRequests: { offer: () => Effect.void },
        flavor: { reportsPerTurnPromptUsage: true, enablePostSettleContinuation: true },
        wrapRuntime: (r) => ({
          ...r,
          prompt: () => Effect.succeed({ stopReason: "end_turn" as const, usage: usages[ord++]! }),
        }),
      });
      const usage = (n: number, o: Partial<Parameters<typeof makeTurnInput>[0]> = {}) =>
        ctx.collectTurn(n, o).pipe(
          Effect.map((es) => {
            const c = es.find(
              (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "completed",
            );
            return c?.type === "provider_turn.updated" ? c.providerTurn.turnTokenUsage : null;
          }),
        );
      assert.deepInclude(yield* usage(1), {
        usageStatus: "complete",
        inputTokens: 60,
        outputTokens: 15,
      });
      assert.deepInclude(
        yield* usage(2, {
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "BG done.",
        }),
        { usageStatus: "unavailable" },
      );
      assert.deepInclude(yield* usage(3), {
        usageStatus: "complete",
        inputTokens: 130,
        outputTokens: 30,
      });
      assert.equal(ord, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "fails end_turn rejected by outcome check, poisons broken threads, and handles interrupt during check",
    () =>
      Effect.gen(function* () {
        const checking = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const cancelled = yield* Deferred.make<void>();
        const quota = {
          class: "usage_limit",
          message: "Quota.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "2030-01-01T00:00:00.000Z",
        } as const;
        const poisoned = {
          class: "provider_error",
          message: "Bad history.",
          code: "INVALID_THINKING_SIGNATURE",
          retryable: true,
        } as const;
        const runtimes: number[] = [];
        const sessions: string[] = [];
        const ctx = yield* openAcp({
          name: "prompt-outcome",
          flavor: {
            watchPromptOutcome: (sid) =>
              Effect.sync(() => {
                sessions.push(sid);
                const outcome =
                  sessions.length === 1
                    ? { failure: quota, threadDisposition: "reusable" as const }
                    : sessions.length >= 3
                      ? { failure: poisoned, threadDisposition: "broken" as const }
                      : undefined;
                const hold = sessions.length === 4;
                return () =>
                  hold
                    ? Deferred.succeed(checking, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.as(outcome),
                      )
                    : Effect.succeed(outcome);
              }),
          },
          wrapRuntime: (r, ord) => ({
            ...r,
            cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
            prompt: () =>
              Effect.sync(() => (runtimes.push(ord), { stopReason: "end_turn" as const })),
          }),
        });
        const f1 = (yield* ctx.collectTurn(1)).at(-1);
        assert.isTrue(
          f1?.type === "turn.terminal" &&
            f1.status === "failed" &&
            f1.failure?.code === "RESOURCE_EXHAUSTED",
        );
        assert.equal(
          (yield* ctx.collectTurn(2)).at(-1)?.type === "turn.terminal" &&
            (yield* Effect.succeed(true)),
          true,
        );
        assert.deepEqual(runtimes, [1, 2]);
        const broken = (yield* ctx.collectTurn(3)).at(-1);
        assert.isTrue(
          broken?.type === "turn.terminal" &&
            broken.status === "failed" &&
            broken.threadDisposition === "broken",
        );
        assert.equal(
          (yield* Effect.flip(
            ctx.runtime.resumeThread({
              threadId: ctx.threadId,
              providerThread: { ...ctx.providerThread, status: "error" },
              modelSelection: ctx.modelSelection,
              runtimePolicy: ctx.runtimePolicy,
            }),
          ))._tag,
          "ProviderAdapterResumeThreadError",
        );
        const turn = yield* Effect.forkChild(ctx.collectTurn(4));
        yield* Deferred.await(checking);
        const stop = yield* Effect.forkChild(
          ctx.runtime.interruptTurn({
            providerThread: ctx.providerThread,
            providerTurnId: ctx.providerTurnId(4, sessions[3]),
          }),
        );
        yield* Deferred.await(cancelled);
        yield* Deferred.succeed(release, undefined);
        const int = (yield* Fiber.join(turn)).at(-1);
        yield* Fiber.join(stop);
        assert.isTrue(
          int?.type === "turn.terminal" &&
            int.status === "interrupted" &&
            int.threadDisposition === "broken",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "resends resumable outcome failure once and pairs concurrent same-method responses in order",
    () =>
      Effect.gen(function* () {
        const notFound = {
          class: "provider_error",
          message: "Missing.",
          code: "NOT_FOUND",
          retryable: true,
        } as const;
        const texts: string[] = [];
        let checks = 0;
        const ctx = yield* openAcp({
          name: "prompt-resume",
          flavor: {
            steersWithPrompt: () => true,
            watchPromptOutcome: () =>
              Effect.sync(() => {
                checks++;
                const out =
                  checks === 2
                    ? undefined
                    : {
                        failure: notFound,
                        threadDisposition: "reusable" as const,
                        resumeWith: "continue",
                      };
                return () => Effect.succeed(out);
              }),
          },
          wrapRuntime: (r) => ({
            ...r,
            prompt: (p) =>
              Effect.sync(() => (texts.push(promptText(p)), { stopReason: "end_turn" as const })),
          }),
        });
        const ok = (yield* ctx.collectTurn(1)).at(-1);
        assert.isTrue(ok?.type === "turn.terminal" && ok.status === "completed");
        assert.deepEqual(texts.slice(1), ["continue"]);
        const fail = (yield* ctx.collectTurn(2)).at(-1);
        assert.isTrue(fail?.type === "turn.terminal" && fail.status === "failed");

        const sid = "concurrent-s";
        const rCtx = yield* openReplayAcp({
          name: "conc-prompts",
          withCompleteness: true,
          flavor: { steersWithPrompt: () => true },
          entries: [
            ...openFrames(sid, {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { close: {} } },
              authMethods: [],
            }),
            outReq("session/prompt"),
            upd(sid, { sessionUpdate: "session_info_update", title: "before" }),
            outReq("session/prompt"),
            inRes("session/prompt", { stopReason: "cancelled" }),
            upd(sid, {
              sessionUpdate: "agent_message_chunk",
              messageId: "reply",
              content: { type: "text", text: "after steer" },
            }),
            inRes("session/prompt", { stopReason: "end_turn" }),
            outReq("session/close"),
            inRes("session/close", {}),
          ],
        });
        yield* rCtx.startTurn(1);
        yield* rCtx.headEvent(
          (e) =>
            e.type === "provider_thread.updated" &&
            e.providerThread.nativeMetadata?.title === "before",
        );
        yield* rCtx.runtime.steerTurn({
          threadId: rCtx.threadId,
          runId: RunId.make(`run:${rCtx.threadId}:1`),
          providerThread: rCtx.providerThread,
          providerTurnId: rCtx.providerTurnId(1, sid),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("sm"),
            text: "steer",
            attachments: [],
          },
        });
        const evs = Array.from(
          yield* rCtx.runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        assert.isTrue(
          evs.some((e) => e.type === "message.updated" && e.message.text.includes("after steer")),
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live(
    "fails turn on ACP v2 idle error while keeping subagent/monitor live, and projects Mistral retries without secrets",
    () =>
      Effect.gen(function* () {
        const ctx = yield* openAcp({
          name: "idle-error",
          runtime: { environment: { Che_ACP_IDLE_ERROR: "details" } },
          flavor: {
            extractBackgroundTaskId: (t) =>
              t.toolCallId === "tool-call-idle-error-monitor" ? "idle-error-monitor" : undefined,
            extractSubagentUpdate: (t) =>
              t.toolCallId === "tool-call-idle-error-subagent"
                ? {
                    nativeTaskId: "task-idle-error",
                    prompt: "child",
                    title: "child",
                    model: null,
                    status: t.status === "completed" ? "completed" : "running",
                    childSessionId: "mock-child-session-idle-error",
                    result: null,
                    suppressNormalTool: true,
                  }
                : undefined,
          },
        });
        const failed = (yield* ctx.collectTurn(1)).at(-1);
        assert.isTrue(
          failed?.type === "turn.terminal" &&
            failed.status === "failed" &&
            failed.childTurnsContinue === true,
        );
        assert.equal((yield* ctx.collectTurn(2)).at(-1)?.type, "turn.terminal");

        const vibe = yield* openAcp({
          name: "vibe-retry",
          driver: ProviderDriverKind.make("acpRegistry"),
          runtime: { environment: { Che_ACP_VIBE_RETRY_OUTCOME: "failed" } },
          flavor: {
            registerExtensions: registerMistralVibeAcpExtensions,
            promptFailure: (c) => acpRegistryPromptFailure("mistral-vibe", c),
          },
        });
        const evs = yield* vibe.collectTurn(1);
        const retries = evs.flatMap((e) =>
          e.type === "turn_item.updated" && e.turnItem.type === "error" ? [e.turnItem] : [],
        );
        assert.isTrue(retries.every((i) => !i.failure.message.includes("private-key")));
        const vt = evs.find((e) => e.type === "turn.terminal");
        assert.isTrue(
          vt?.type === "turn.terminal" &&
            vt.status === "failed" &&
            vt.failure?.class === "usage_limit",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  const droidChoice = {
    type: "string",
    title: "Format",
    description: "Which reply format?",
    oneOf: [
      { const: "option_0", title: "JSON" },
      { const: "option_1", title: "Plain text" },
      { const: "other", title: "Other answer" },
    ],
  };
  const droidSchema = {
    type: "object",
    properties: {
      question_1: droidChoice,
      question_1_other: { type: "string" },
      question_2: { ...droidChoice, title: "Alternative" },
      question_2_other: { type: "string" },
    },
    required: ["question_1", "question_2"],
  };
  const droidQs = ["question_1", "question_2"].map((id, i) => ({
    id,
    header: i === 0 ? "Format" : "Alternative",
    question: "Which reply format?",
    options: [
      { label: "JSON", description: "JSON", value: "option_0" },
      { label: "Plain text", description: "Plain text", value: "option_1" },
    ],
  }));
  const ocSchema = {
    type: "object",
    properties: {
      q0: {
        type: "string",
        title: "Color preference",
        description: "Which color?",
        oneOf: [
          { const: "red", title: "Red" },
          { const: "blue", title: "Blue" },
        ],
        default: "red",
      },
      q0_custom: {
        type: "string",
        title: "Color preference (other)",
        description: "Type your own answer",
        minLength: 1,
      },
    },
    required: ["q0"],
  };
  const ocQs = [
    {
      id: "q0",
      header: "Color preference",
      question: "Which color?",
      options: [
        { label: "Red", description: "Red", value: "red" },
        { label: "Blue", description: "Blue", value: "blue" },
      ],
      allowCustomAnswer: true,
    },
  ];

  it.live.each([
    {
      scenario: "Droid selected and custom",
      schema: droidSchema,
      questions: droidQs,
      answers: { question_1: "option_1", question_2: "Markdown" },
      result: {
        action: "accept",
        content: { question_1: "option_1", question_2: "other", question_2_other: "Markdown" },
      },
    },
    {
      scenario: "Droid cancel",
      schema: droidSchema,
      questions: droidQs,
      answers: undefined,
      result: { action: "cancel" },
    },
    {
      scenario: "OpenCode required empty cancels",
      settings: OPENCODE_SETTINGS,
      schema: ocSchema,
      questions: ocQs,
      answers: {},
      result: { action: "cancel" },
    },
  ])("Registry elicitation $scenario", (f) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "che-reg-form-" });
      const driver = ProviderDriverKind.make("acpRegistry");
      const tx = yield* decodeAcpReplayTranscript(
        {
          provider: driver,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "reg-form",
          entries: [
            ...openFrames("ds", { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }),
            outReq("session/prompt"),
            {
              type: "emit_inbound",
              frame: {
                kind: "request",
                method: "elicitation/create",
                params: {
                  mode: "form",
                  sessionId: "ds",
                  message: "Your answer?",
                  requestedSchema: f.schema,
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "response", method: "elicitation/create", result: f.result },
            },
            inRes("session/prompt", { stopReason: "end_turn" }),
            { type: "runtime_exit", status: "success" },
          ] as never,
        },
        driver,
      );
      const instanceId = ProviderInstanceId.make("droid-form-test");
      const adapter = yield* makeAcpRegistryAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        settings: "settings" in f ? f.settings : DROID_SETTINGS,
        environment: {},
        makeRuntime: makeAcpReplayRuntime({
          transcript: tx,
          statusPath: NodePath.join(dir, "s.json"),
          fileSystem: fs,
          scriptPath: yield* bundledReplayAgentPath,
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        }),
      });
      const tid = ThreadId.make("reg-form-t");
      const ms = { instanceId, model: "default" } as const;
      const rp = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: dir,
      });
      const rt = yield* adapter.openSession({
        threadId: tid,
        modelSelection: ms,
        runtimePolicy: rp,
        providerSessionId: ProviderSessionId.make("df-1"),
      });
      const pt = yield* rt.ensureThread({ threadId: tid, modelSelection: ms, runtimePolicy: rp });
      yield* rt.startTurn(
        makeTurnInput({
          threadId: tid,
          providerThread: pt,
          instanceId,
          runtimePolicy: rp,
          ordinal: 1,
          now: yield* DateTime.now,
        }),
      );
      const item = Option.getOrThrow(
        yield* rt.events.pipe(
          Stream.filter(
            (e) => e.type === "turn_item.updated" && e.turnItem.type === "user_input_request",
          ),
          Stream.runHead,
        ),
      );
      if (item.type !== "turn_item.updated" || item.turnItem.type !== "user_input_request")
        return yield* Effect.die(new Error("expected q"));
      assert.deepEqual(item.turnItem.questions, f.questions);
      yield* rt.respondToRuntimeRequest({
        requestId: item.turnItem.requestId,
        ...(f.answers === undefined ? {} : { answers: f.answers }),
      });
      assert.equal(
        Option.getOrThrow(
          yield* rt.events.pipe(
            Stream.filter((e) => e.type === "turn.terminal"),
            Stream.runHead,
          ),
        ).status,
        "completed",
      );
    }).pipe(Effect.provide(layerRegistryTest)),
  );

  it.live(
    "refreshes instructions/modes across transitions and reinjects after compaction or idle events",
    () =>
      Effect.gen(function* () {
        const ctx = yield* openAcp({ name: "instr-trans", mcp: {} });
        const run = (ord: number, interactionMode: "default" | "plan", messageText: string) =>
          Effect.gen(function* () {
            yield* ctx.collectTurn(ord, {
              messageText,
              runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "full-access",
                interactionMode,
                cwd: process.cwd(),
              }),
            });
            const modeSets: unknown[] = [];
            while (true) {
              const e = yield* Queue.take(ctx.protocolEvents);
              if (e.direction !== "outgoing") continue;
              const m = rawMethod(e);
              if (m === "session/set_config_option" && rawParam(e, "configId") === "mode")
                modeSets.push(rawParam(e, "value"));
              if (m === "session/prompt")
                return {
                  modeSets,
                  prompt: rawPromptBlocks(e)
                    .map((b) => b.text)
                    .join("\n"),
                };
            }
          });
        assert.notInclude((yield* run(0, "default", "/compact")).prompt, "<che_code_instructions>");
        assert.include(
          (yield* run(1, "default", "First.")).prompt,
          "CheCode interaction mode: Default",
        );
        assert.equal((yield* run(2, "default", "Second.")).prompt, "Second.");
        const plan = yield* run(3, "plan", "Plan.");
        assert.include(plan.prompt, "CheCode interaction mode: Plan");
        assert.deepEqual(plan.modeSets, ["architect"]);

        const h = yield* makeCompactionHarness({ Che_ACP_COMPACTION_PROMPT_ORDINALS: "2" }, true);
        yield* h.reportNextStopped("error");
        assertReinjected(yield* h.runTurn("Start.", "failed"), "Start.");
        assertReinjected(yield* h.runTurn("Compact."), "Compact.");
        assertReinjected(yield* h.runTurn("After."), "After.");
        yield* h.idleUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "ci",
          status: "completed",
        });
        assertReinjected(yield* h.runTurn("After idle."), "After idle.");
        yield* h.idleCopilot({
          type: "session.compaction_complete",
          agentId: "sub",
          data: { success: true, outcome: "applied", trigger: "threshold" },
        });
        assert.deepEqual(yield* h.runTurn("After sub."), [{ type: "text", text: "After sub." }]);
        yield* h.idleCopilot({
          type: "session.compaction_complete",
          data: { success: true, outcome: "applied", trigger: "threshold" },
        });
        assertReinjected(yield* h.runTurn("After copilot."), "After copilot.");
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([{ agentExits: false }, { agentExits: true }])(
    "settles unrequested cancel (exits=$agentExits)",
    ({ agentExits }) =>
      Effect.gen(function* () {
        const h = yield* makeCompactionHarness({});
        yield* h.updateDuringNextPrompt({
          sessionUpdate: "tool_call",
          toolCallId: "ot",
          title: "sleep",
          kind: "execute",
          status: "in_progress",
        });
        yield* h.reportNextStopped("cancelled");
        if (agentExits) yield* h.exitAfterNextPrompt;
        yield* h.runTurn("Start.", agentExits ? "failed" : "cancelled");
        assert.equal(
          h
            .lastTurnEvents()
            .flatMap((e) =>
              e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === "ot"
                ? [e.turnItem.status]
                : [],
            )
            .at(-1),
          agentExits ? "failed" : "interrupted",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "validates advertised /compact, reports agent-initiated mode updates, and handles reopen failure",
    () =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const ctx = yield* openAcp({
          name: "adv-cmp",
          runtime: {
            environment: {
              Che_ACP_AVAILABLE_COMMANDS: "compact,plan",
              Che_ACP_LOADED_COMMANDS: "plan",
            },
          },
          flavor: {
            compactViaAdvertisedCommand: true,
            onAvailableCommandsUpdate: () => Deferred.succeed(ready, undefined),
          },
        });
        yield* Deferred.await(ready);
        assert.isTrue(
          Exit.isSuccess(
            yield* Effect.exit(
              ctx.runtime.compactThread!(
                ctx.turnInput(1, {
                  messageText: "Compact.",
                  providerThread: { ...ctx.providerThread, contextUsage: { usedTokens: 1234 } },
                }),
              ),
            ),
          ),
        );
        assert.deepEqual(rawPromptBlocks(yield* waitOut(ctx.protocolEvents, "session/prompt")), [
          { type: "text", text: "/compact" },
        ]);
        yield* ctx.runtime.events.pipe(
          Stream.takeUntil((e) => e.type === "turn.terminal"),
          Stream.runDrain,
        );
        const err = yield* ctx.runtime.compactThread!(
          ctx.turnInput(2, {
            providerThread: {
              ...ctx.providerThread,
              nativeThreadRef: { driver: ACP_TEST_DRIVER, nativeId: "other-s", strength: "strong" },
            },
          }),
        ).pipe(Effect.flip);
        assert.isTrue(isTurnStartError(err) && err.refusedBeforePrompt === true);

        const reopen = yield* openAcp({
          name: "reopen-fail",
          runtime: { environment: { Che_ACP_FAIL_LOAD_SESSION: "1" } },
        });
        const reErr = yield* reopen.runtime
          .startTurn(
            reopen.turnInput(1, {
              providerThread: {
                ...reopen.providerThread,
                nativeThreadRef: { driver: ACP_TEST_DRIVER, nativeId: "lost", strength: "strong" },
              },
            }),
          )
          .pipe(Effect.flip);
        assert.isTrue(isTurnStartError(reErr) && reErr.refusedBeforePrompt !== true);

        const sid = "mode-s";
        const opt = (v: string) => ({
          id: "mode",
          name: "Mode",
          category: "mode",
          type: "select",
          currentValue: v,
          options: [
            { value: "ask", name: "Ask" },
            { value: "architect", name: "Architect" },
            { value: ACP_EMPTY_OPTION_VALUE, name: "Lit" },
          ],
        });
        const mCtx = yield* openReplayAcp({
          name: "mode-only",
          entries: [
            ...openFrames(sid, {
              protocolVersion: 1,
              agentCapabilities: {},
              authMethods: [],
            }).slice(0, 3),
            inRes("session/new", { sessionId: sid, configOptions: [opt("ask")] }),
            outReq("session/set_config_option", {
              sessionId: sid,
              configId: "mode",
              value: "architect",
            }),
            inRes("session/set_config_option", { configOptions: [opt("architect")] }),
            outReq("session/prompt"),
            upd(sid, { sessionUpdate: "current_mode_update", currentModeId: "ask" }),
            inRes("session/prompt", { stopReason: "end_turn" }),
          ],
        });
        const events = yield* mCtx.collectTurn(1, {
          modelSelection: {
            instanceId: mCtx.instanceId,
            model: "default",
            options: [{ id: "mode", value: "architect" }],
          },
        });
        assert.isTrue(
          events.some(
            (e) => e.type === "thread_model_selection.updated" && e.changes[0]?.to === "ask",
          ),
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "replays history cleanly without monitor XML and isolates Devin/Copilot subagents",
    () =>
      Effect.gen(function* () {
        const ctx = yield* openAcp({ name: "replay-order" });
        const rep = (
          sessionUpdate: "user_message_chunk" | "agent_message_chunk",
          messageId: string,
          text: string,
        ) =>
          ctx.handlers.sessionUpdate!({
            sessionId: "mock-session-1",
            update: { sessionUpdate, messageId, content: { type: "text", text } },
          });
        yield* rep("user_message_chunk", "u1", "hi");
        yield* rep("agent_message_chunk", "a1", "there");
        yield* rep(
          "user_message_chunk",
          "u4",
          '\n<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">\nline\n</monitor-event>',
        );
        assert.deepEqual(
          (yield* ctx.runtime.readThreadSnapshot({
            providerThread: ctx.providerThread,
          })).messages.map((m) => `${m.role}:${m.text}`),
          ["user:hi", "assistant:there"],
        );

        let devRef: { handlers: CapturedHandlers } | undefined;
        const dev = yield* openAcp({
          name: "devin-rep",
          flavor: {
            normalizeSessionUpdate: normalizeDevinSessionUpdate,
            normalizeToolCall: normalizeDevinToolCall,
            extractSubagentUpdate: extractDevinSubagentUpdate,
          },
          wrapRuntime: (r) => ({
            ...r,
            prompt: () =>
              Effect.gen(function* () {
                const send = (update: EffectAcpSchema.SessionUpdate) =>
                  devRef!.handlers.sessionUpdate!({ sessionId: "mock-session-1", update });
                yield* send({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "child-a",
                  status: "in_progress",
                  _meta: {
                    "cognition.ai/subagent_started": {
                      agentId: "child-a",
                      title: "Map",
                      task: "ONE",
                      model: "SWE",
                      isBackground: true,
                    },
                  },
                });
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Parent" },
                  _meta: { "cognition.ai/streamingMessageId": "pm" },
                });
                yield* send({
                  sessionUpdate: "tool_call",
                  toolCallId: "cw",
                  title: "Weather",
                  status: "completed",
                  rawInput: { server: "weather", tool: "get_weather" },
                  _meta: {
                    is_mcp_tool_call: true,
                    "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                  },
                });
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "ONE" },
                  _meta: {
                    "cognition.ai/streamingMessageId": "cm",
                    "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                  },
                });
                yield* send({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "child-a",
                  status: "completed",
                  _meta: {
                    "cognition.ai/subagent_completed": {
                      agentId: "child-a",
                      success: true,
                      summary: "Final: ONE",
                    },
                  },
                });
                return { stopReason: "end_turn" as const };
              }),
          }),
        });
        devRef = dev;
        const evs = Array.from(yield* dev.collectTurn(1));
        const task = evs.findLast(
          (e): e is Extract<Ev, { type: "subagent.updated" }> => e.type === "subagent.updated",
        )?.subagent;
        assert.isTrue(task?.status === "completed" && task.result === "Final: ONE");
        assert.isTrue(
          evs.some(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.threadId === task?.childThreadId &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.toolName === "weather.get_weather",
          ),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "eagerly resumes persisted sessions, falls back when stale, reports canResumeAfterRestart, and recovers termination",
    () =>
      Effect.gen(function* () {
        const ctx = yield* openAcp({ name: "eager-res", initialNativeThreadId: "persisted-s" });
        assert.equal(ctx.providerThread.nativeThreadRef?.nativeId, "persisted-s");
        assert.include(yield* pollMethods(ctx.protocolEvents), "session/resume");
        assert.notInclude(yield* pollMethods(ctx.protocolEvents), "session/new");

        const cap = yield* openReplayAcp({
          name: "can-res",
          entries: openFrames("s", {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            authMethods: [],
          }),
        });
        assert.isTrue(cap.runtime.canResumeAfterRestart);

        const stale = yield* openAcp({
          name: "stale-res",
          initialNativeThreadId: "stale-s",
          runtime: { environment: (o) => (o === 1 ? { Che_ACP_FAIL_LOAD_SESSION: "1" } : {}) },
        });
        assert.notEqual(stale.providerThread.nativeThreadRef?.nativeId, "stale-s");
        assert.equal(stale.providerThread.nativeMetadata?.itemIdentityVersion, 2);

        const term = yield* openAcp({ name: "unexp-term" });
        yield* term.handlers.runtimeInputs[0]!.onTermination!(
          new EffectAcpErrors.AcpTransportError({ detail: "boom", cause: "test" }),
        );
        yield* term.startTurn(1);
        yield* term.headEvent((e) => e.type === "turn.terminal");
        assert.lengthOf(term.handlers.runtimeInputs, 2);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "enforces prompt inactivity timeouts, background activity extensions, host sleep, tool holds, and approval holds",
    () =>
      Effect.gen(function* () {
        let activity: AcpPromptBackgroundActivity | undefined = {
          holdsDeadline: false,
          progressTokens: ["w1:10:0"],
        };
        const h = yield* makeInactivityHarness({
          environment: (o) => (o === 1 ? { Che_ACP_HANG_PROMPT_FOREVER: "1" } : {}),
          readPromptBackgroundActivity: () => Effect.sync(() => activity),
        });
        yield* h.startTurn(1);
        activity = { holdsDeadline: false, progressTokens: ["w1:40:1"] };
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(h.inactivityChecks), "rearm");
        activity = { holdsDeadline: true, progressTokens: ["w1:40:1"] };
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(h.inactivityChecks), "rearm");
        activity = undefined;
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(h.inactivityChecks), "retired");
        assert.equal((yield* h.terminals(1))[0]?.status, "failed");

        const defect = yield* makeInactivityHarness({
          environment: () => ({ Che_ACP_HANG_PROMPT_FOREVER: "1" }),
          readPromptBackgroundActivity: () => Effect.die(new Error("crash")),
        });
        yield* defect.startTurn(1);
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(defect.inactivityChecks), "retired");

        const testClock = yield* TestClock.testClockWith(Effect.succeed);
        const awake = yield* Latch.make(true);
        yield* Effect.gen(function* () {
          const sl = yield* makeInactivityHarness({
            environment: (o) => (o === 1 ? { Che_ACP_HANG_PROMPT_FOREVER: "1" } : {}),
          });
          yield* sl.startTurn(1);
          yield* awake.close;
          yield* TestClock.adjust("2 hours");
          yield* awake.open;
          yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
          assert.isTrue(yield* sl.nextTurnRejected(2));
          yield* TestClock.adjust("1 millis");
          yield* sl.startTurn(2);
          assert.deepEqual(
            (yield* sl.terminals(2)).map((t) => t.status),
            ["failed", "completed"],
          );
        }).pipe(
          Effect.provideService(Clock.Clock, {
            ...testClock,
            sleep: (d) => testClock.sleep(d).pipe(Effect.andThen(awake.await)),
          }),
        );

        const app = yield* makeInactivityHarness({
          environment: () => ({ Che_ACP_EMIT_TOOL_CALLS: "1" }),
          runtimeMode: "approval-required",
        });
        yield* app.startTurn(1);
        const pending = yield* app.headEvent(
          (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending",
        );
        if (pending.type !== "runtime_request.updated")
          return yield* Effect.die(new Error("expected req"));
        yield* TestClock.adjust("1 hour");
        assert.isTrue(yield* app.nextTurnRejected(2));
        yield* app.runtime.respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          decision: "accept",
        });
        assert.equal((yield* app.terminals(1))[0]?.status, "completed");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "settles open tool call on process exit or error, negotiates isolated native fork, and rejects client fs",
    () =>
      Effect.gen(function* () {
        const h = yield* makeInactivityHarness({
          followAgentWorkState: true,
          environment: () => ({ Che_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" }),
        });
        yield* h.startTurn(1);
        let exited = false;
        const evs = Array.from(
          yield* h.runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.tap((e) =>
              exited ||
              e.type !== "turn_item.updated" ||
              e.turnItem.nativeItemRef?.nativeId !== "tracked-tool-call"
                ? Effect.void
                : Effect.sync(() => void (exited = true)).pipe(
                    Effect.andThen(h.natives[0]!.notify("_test/exit", {})),
                  ),
            ),
            Stream.runCollect,
          ),
        );
        assert.equal(
          evs
            .flatMap((e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.nativeItemRef?.nativeId === "tracked-tool-call"
                ? [e.turnItem.status]
                : [],
            )
            .at(-1),
          "failed",
        );

        const dst = ThreadId.make("t-acp-fork-dst");
        const fk = yield* openAcp({
          name: "nat-fork",
          clientTerminals: {},
          mcp: { authorizationHeader: "Bearer src-tok", browserToolsAvailable: true },
        });
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("env-fk-dst"),
          threadId: dst,
          providerSessionId: "mcp-fk-dst",
          providerInstanceId: fk.instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer dst-tok",
          browserToolsAvailable: true,
        });
        const forked = yield* fk.runtime.forkThread({
          sourceProviderThread: fk.providerThread,
          targetThreadId: dst,
        });
        assert.equal(forked.appThreadId, dst);
        const term = yield* fk.handlers.createTerminal!(
          {
            sessionId: "mock-session-1-fork",
            command: process.execPath,
            args: ["-e", "process.stdout.write(process.env.Che_ACP_MCP_AUTHORIZATION ?? '')"],
          },
          { requestId: "tf", method: "terminal/create" },
        );
        yield* fk.handlers.waitForTerminalExit!(
          { sessionId: "mock-session-1-fork", terminalId: term.terminalId },
          { requestId: "wf", method: "terminal/wait_for_exit" },
        );
        assert.equal(
          (yield* fk.handlers.readTerminalOutput!(
            { sessionId: "mock-session-1-fork", terminalId: term.terminalId },
            { requestId: "of", method: "terminal/output" },
          )).output,
          "Bearer dst-tok",
        );

        const fs = yield* FileSystem.FileSystem;
        const ws = yield* fs.makeTempDirectoryScoped({ prefix: "che-acp-nofs-" });
        const log = NodePath.join(ws, "fs.jsonl");
        const nf = yield* openAcp({
          name: "no-fs",
          cwd: ws,
          runtime: {
            environment: {
              Che_ACP_CLIENT_FS_PROBE_PATH: NodePath.join(ws, "x.txt"),
              Che_ACP_CLIENT_FS_PROBE_LOG_PATH: log,
            },
          },
        });
        yield* nf.collectTurn(1);
        assert.deepEqual(
          (yield* fs.readFileString(log))
            .trim()
            .split("\n")
            .map((l) => Option.getOrThrow(decodeUnknownJson(l))),
          [
            { method: "fs/write_text_file", errorCode: -32601 },
            { method: "fs/read_text_file", errorCode: -32601 },
          ],
        );
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect.each([
    { label: "grants ID-only execute", kind: "execute", granted: true },
    { label: "denies ID-only non-execute", kind: "other", granted: false },
    { label: "denies switch_mode", kind: "execute", requestKind: "switch_mode", granted: false },
  ] as const)("$label permission approval", ({ kind, granted, ...tc }) =>
    Effect.gen(function* () {
      const p = yield* startPermTurn({
        name: "id-perm",
        runtimeMode: "approval-required",
        environment: { Che_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: kind },
      });
      yield* p.headEvent(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
      );
      const pf = yield* p
        .requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "tracked-tool-call",
              ...("requestKind" in tc ? { kind: tc.requestKind } : {}),
            },
            options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
          },
          { requestId: "req", method: "session/request_permission" },
        )
        .pipe(Effect.forkScoped);
      const ap = yield* p.headEvent(
        (e) => e.type === "turn_item.updated" && e.turnItem.type === "approval_request",
      );
      if (
        ap.type !== "turn_item.updated" ||
        ap.turnItem.type !== "approval_request" ||
        ap.turnItem.providerTurnId === null
      )
        return yield* Effect.die(new Error("expected approval"));
      const rf = yield* p.runtime
        .respondToRuntimeRequest({ requestId: ap.turnItem.requestId, decision: "accept" })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(pf);
      yield* p.acknowledge("req");
      yield* Fiber.join(rf);
      assert.equal(
        Exit.isSuccess(
          yield* p
            .createTerminal(
              { sessionId: "mock-session-1", command: process.execPath, args: ["-e", ""] },
              { requestId: "t", method: "terminal/create" },
            )
            .pipe(Effect.exit),
        ),
        granted,
      );
      yield* p.runtime.interruptTurn({
        providerThread: p.providerThread,
        providerTurnId: ap.turnItem.providerTurnId,
      });
      yield* Fiber.join(p.turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("auto-accepts edits inside workspace and asks outside or after path changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const ws = yield* fs.makeTempDirectoryScoped({ prefix: "che-edit-ws-" });
      const out = yield* fs.makeTempDirectoryScoped({ prefix: "che-edit-out-" });
      const p = yield* startPermTurn({
        name: "edit-scope",
        runtimeMode: "auto-accept-edits",
        cwd: ws,
      });
      const opts = [
        { optionId: "allow-once", name: "Allow", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ] as const;
      const ask = (id: string, target?: string) =>
        p
          .requestPermission(
            {
              sessionId: "mock-session-1",
              toolCall: {
                toolCallId: id,
                title: "Edit",
                kind: "edit",
                ...(target ? { locations: [{ path: target }] } : {}),
              },
              options: opts,
            },
            { requestId: `${id}-r`, method: "session/request_permission" },
          )
          .pipe(Effect.forkScoped);
      const inside = yield* ask("e-in", NodePath.join(ws, "a.ts")).pipe(Effect.flatMap(Fiber.join));
      yield* p.acknowledge("e-in-r");
      assert.deepEqual(inside.outcome, { outcome: "selected", optionId: "allow-once" });
      yield* p.sessionUpdate({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "e-tr",
          title: "Edit",
          kind: "edit",
          status: "pending",
          locations: [{ path: NodePath.join(out, "b.ts") }],
        },
      } as EffectAcpSchema.SessionNotification);
      yield* p.sessionUpdate({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "e-tr",
          locations: [{ path: NodePath.join(ws, "a.ts") }],
        },
      } as EffectAcpSchema.SessionNotification);
      const outside = yield* ask("e-tr");
      const pend = yield* p.headEvent(
        (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending",
      );
      if (pend.type !== "runtime_request.updated" || pend.runtimeRequest.providerTurnId === null)
        return yield* Effect.die(new Error("expected approval"));
      const rf = yield* p.runtime
        .respondToRuntimeRequest({ requestId: pend.runtimeRequest.id, decision: "decline" })
        .pipe(Effect.forkScoped);
      assert.deepEqual((yield* Fiber.join(outside)).outcome, {
        outcome: "selected",
        optionId: "reject-once",
      });
      yield* p.acknowledge("e-tr-r");
      yield* Fiber.join(rf);
      yield* p.runtime.interruptTurn({
        providerThread: p.providerThread,
        providerTurnId: pend.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(p.turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "replaces session on rollback, drains native cancel, and cancels pending permission on interrupt",
    () =>
      Effect.gen(function* () {
        const target = ThreadId.make("t-acp-rb-dst");
        const ctx = yield* openAcp({ name: "rb", recordEvents: true });
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("env-rb"),
          threadId: target,
          providerSessionId: "mcp-rb",
          providerInstanceId: ctx.instanceId,
          endpoint: "http://127.0.0.1:43124/mcp",
          authorizationHeader: "Bearer rb-tok",
          browserToolsAvailable: false,
        });
        yield* ctx.startTurn(1);
        assert.equal(
          (yield* ctx.runtime
            .rollbackThread({
              providerThread: ctx.providerThread,
              providerThreadTurns: [],
              target: {
                type: "thread_start",
                checkpointId: CheckpointId.make("cp-act"),
                appRunOrdinal: 0,
              },
            })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        yield* ctx.nextTerminal(ctx.providerTurnId(1));
        const rb = yield* ctx.runtime.rollbackThread({
          providerThread: { ...ctx.providerThread, appThreadId: target },
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("cp-rb"),
            appRunOrdinal: 0,
          },
        });
        assert.equal(
          ctx.handlers.runtimeInputs[1]?.processEnvironment?.Che_ACP_MCP_AUTHORIZATION,
          "Bearer rb-tok",
        );
        assert.deepEqual(
          (yield* ctx.runtime.readThreadSnapshot({ providerThread: rb.providerThread })).messages,
          [],
        );

        const can = yield* openAcp({
          name: "nat-cancel",
          runtime: {
            environment: { Che_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1" },
            cancelBehavior: "wait-for-prompt",
          },
          flavor: { isCancelledToolCall },
        });
        yield* can.startTurn(1);
        const started = yield* can.headEvent(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.nativeItemRef?.nativeId === "native-cancel-tool",
        );
        if (started.type !== "turn_item.updated" || started.turnItem.providerTurnId === null)
          return yield* Effect.die(new Error("expected cmd"));
        const intr = yield* can.runtime
          .interruptTurn({
            providerThread: can.providerThread,
            providerTurnId: started.turnItem.providerTurnId,
          })
          .pipe(Effect.forkScoped);
        yield* Stream.fromQueue(can.protocolEvents).pipe(
          Stream.filter(
            (e) =>
              e.direction === "incoming" &&
              typeof e.payload === "string" &&
              e.payload.includes("native-cancel-received"),
          ),
          Stream.runHead,
        );
        yield* can.handlers.natives[0]!.request("_test/finish-cancel", {});
        yield* Fiber.join(intr);
        const evs = Array.from(
          yield* can.runtime.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const lastEvent = evs.at(-1);
        assert.isTrue(lastEvent?.type === "turn.terminal" && lastEvent.status === "interrupted");
        yield* can.startTurn(2);
        assert.equal(
          (yield* can.headEvent(
            (e): e is Extract<Ev, { type: "turn.terminal" }> =>
              e.type === "turn.terminal" && e.providerTurnId !== started.turnItem.providerTurnId,
          )).status,
          "completed",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "handles typed form elicitations, invalid/unsupported forms, double hard Stop, and SSE Stop",
    () =>
      Effect.gen(function* () {
        const typed = yield* runForm({
          name: "typed",
          requestedSchema: {
            type: "object",
            properties: {
              color: { type: "string", enum: ["red", "green"] },
              confirm: { type: "boolean" },
              count: { type: "integer" },
            },
            required: ["color", "confirm", "count"],
          },
          answer: (qs) => ({
            color: optVals(qs[0])?.[1],
            confirm: optVals(qs[1])?.[1],
            count: "3",
          }),
        });
        assert.deepStrictEqual(typed.response, {
          action: "accept",
          content: { color: "green", confirm: false, count: 3 },
        });
        assert.deepStrictEqual(
          (yield* runForm({
            name: "bad",
            requestedSchema: {
              type: "object",
              properties: { count: { type: "integer" } },
              required: ["count"],
            },
            answer: () => ({ count: "two" }),
          })).response,
          { action: "cancel" },
        );
        assert.deepStrictEqual(
          (yield* runForm({
            name: "unsup",
            requestedSchema: {
              type: "object",
              properties: { files: { type: "array", items: { type: "_upload" } } },
            },
            answer: () => assert.fail("must not ask"),
          })).response,
          { action: "decline" },
        );

        const started = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((res) => {
                const s = NodeHttp.createServer((_req, r) => {
                  r.on("close", () => Deferred.doneUnsafe(closed, Effect.void));
                  r.writeHead(200, { "content-type": "text/event-stream" });
                  r.write('data: {"jsonrpc":"2.0"}\n\n');
                  Deferred.doneUnsafe(started, Effect.void);
                });
                s.listen(0, "127.0.0.1", () => res(s));
              }),
          ),
          (s) => Effect.sync(() => (s.closeAllConnections(), s.close())),
        );
        const addr = server.address();
        if (!addr || typeof addr === "string") return yield* Effect.die(new Error("no tcp"));
        const mcp = yield* openAcp({
          name: "stop-sse",
          clientTerminals: {},
          mcp: { endpoint: `http://127.0.0.1:${addr.port}/mcp` },
          flavor: { interruptPromptOnCancel: true },
          runtime: { environment: { Che_ACP_HANG_PROMPT_FOREVER: "1" } },
        });
        const tf = yield* mcp.startTurn(1).pipe(Effect.forkScoped);
        const { connectionId } = yield* mcp.handlers.mcpConnect!(
          { serverId: "che-code" },
          { requestId: "mc", method: "mcp/connect" },
        );
        const call = yield* mcp.handlers.mcpMessage!(
          { connectionId, method: "tools/call", params: { name: "task_status", arguments: {} } },
          { requestId: "mm", method: "mcp/message" },
        ).pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(started);
        yield* mcp.runtime.interruptTurn({
          providerThread: mcp.providerThread,
          providerTurnId: mcp.providerTurnId(1),
        });
        assert.isTrue(Exit.isFailure(yield* Fiber.join(call)));
        yield* Deferred.await(closed);
        yield* Fiber.join(tf);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "retains prompts until wire settle, clears replay bg work, carries/cancels deferred subagents, and keeps buffered wakes",
    () =>
      Effect.gen(function* () {
        const prompts =
          yield* Queue.unbounded<
            Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>
          >();
        const callbacks = yield* Queue.unbounded<void>();
        let reportFg: AcpAdapterV2ExtensionContext["reportForegroundWork"] | undefined;
        const wr = yield* openAcp({
          name: "wire-ret",
          testHooks: {
            afterPromptCallback: () => Queue.offer(callbacks, undefined).pipe(Effect.asVoid),
          },
          flavor: {
            registerExtensions: (c) => Effect.sync(() => void (reportFg = c.reportForegroundWork)),
          },
          wrapRuntime: (r) => ({
            ...r,
            prompt: () =>
              Effect.gen(function* () {
                const g = yield* Deferred.make<
                  EffectAcpSchema.PromptResponse,
                  EffectAcpErrors.AcpError
                >();
                yield* Queue.offer(prompts, g);
                return yield* Deferred.await(g);
              }),
          }),
        });
        yield* wr.startTurn(1);
        const p1 = yield* Queue.take(prompts);
        yield* reportFg!({ sessionId: "mock-session-1", state: "running" });
        yield* reportFg!({ sessionId: "mock-session-1", state: "idle" });
        yield* wr.headEvent((e) => e.type === "turn.terminal");
        assert.isTrue(yield* wr.runtime.hasPendingBackgroundWork!);
        yield* Deferred.succeed(p1, { stopReason: "end_turn" });
        yield* Queue.take(callbacks);
        assert.isFalse(yield* wr.runtime.hasPendingBackgroundWork!);

        const settled = yield* Deferred.make<void>();
        let cancelCalled = false;
        const co = yield* makeCarryover({
          name: "soft-steer",
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(settled, undefined).pipe(Effect.asVoid),
          },
          wrapCancel: (c) => Effect.sync(() => void (cancelCalled = true)).pipe(Effect.andThen(c)),
          flavor: {
            deferFinalizeForBackgroundWork: true,
            restartRuntimeAfterInterrupt: true,
            restartRuntimeOnEveryInterrupt: true,
            terminateRuntimeProcessGroupOnInterrupt: true,
            preserveRuntimeOnSettledInterrupt: true,
          },
        });
        yield* co.startTurn(1);
        yield* Deferred.await(settled);
        yield* co.runtime.interruptTurn({
          providerThread: co.providerThread,
          providerTurnId: co.providerTurnId(1),
        });
        yield* co.nextTerminal(co.providerTurnId(1));
        co.setPhase("complete");
        yield* co.startTurn(2);
        yield* co.nextTerminal(co.providerTurnId(2));
        assert.isFalse(cancelCalled);
        assert.lengthOf(co.handlers.natives, 1);

        const dir = yield* Deferred.make<void>();
        const ds = yield* makeCarryover({
          name: "direct-stop",
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(dir, undefined).pipe(Effect.asVoid),
          },
          flavor: { deferFinalizeForBackgroundWork: true, restartRuntimeAfterInterrupt: true },
        });
        yield* ds.startTurn(1);
        yield* Deferred.await(dir);
        yield* ds.runtime.interruptTurn({
          providerThread: ds.providerThread,
          providerTurnId: ds.providerTurnId(1),
          requestRuntimeRestart: true,
        });
        let subStatus: string | undefined;
        for (;;) {
          const e = yield* Queue.take(ds.events);
          if (e.type === "turn_item.updated" && e.turnItem.type === "subagent")
            subStatus = e.turnItem.status;
          if (e.type === "turn.terminal" && e.providerTurnId === ds.providerTurnId(1)) break;
        }
        assert.equal(subStatus, "interrupted");
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "poisons session without hard teardown, serializes start behind teardown, handles appContext, images, and steer _meta",
    () =>
      Effect.gen(function* () {
        const bad = yield* makeHardTeardown({ name: "no-td" });
        yield* bad.startTurn(1).pipe(Effect.forkScoped);
        yield* waitOut(bad.protocolEvents, "session/prompt");
        for (const eff of [
          bad.runtime.interruptTurn({
            providerThread: bad.providerThread,
            providerTurnId: bad.providerTurnId(1),
            requestRuntimeRestart: true,
          }),
          bad.startTurn(2),
        ]) {
          const ex = yield* eff.pipe(Effect.exit);
          assert.isTrue(
            Exit.isFailure(ex) && Cause.pretty(ex.cause).includes("session is poisoned"),
          );
        }

        const good = yield* makeHardTeardown({ name: "conc-td", withTerminator: true });
        yield* good.startTurn(1).pipe(Effect.forkScoped);
        yield* waitOut(good.protocolEvents, "session/prompt");
        const intF = yield* good.runtime
          .interruptTurn({
            providerThread: good.providerThread,
            providerTurnId: good.providerTurnId(1),
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(good.teardownStarted);
        const startF = yield* good.startTurn(2).pipe(Effect.forkScoped);
        assert.isUndefined(startF.pollUnsafe());
        yield* Deferred.succeed(good.releaseTeardown, undefined);
        yield* Fiber.join(intF);
        yield* Fiber.join(startF);
        assert.equal(good.runtimeOrdinal(), 2);

        const prompts: string[] = [];
        const ac = yield* openAcp({
          name: "app-ctx",
          wrapRuntime: (r) => ({
            ...r,
            prompt: (p, o) =>
              Effect.sync(() => void prompts.push(promptText(p))).pipe(
                Effect.andThen(r.prompt(p, o)),
              ),
          }),
        });
        const sid = ac.providerThread.nativeThreadRef!.nativeId!;
        const runAc = (ord: number, text: string, note: string) =>
          ac.runtime
            .startTurn({
              ...ac.turnInput(ord, { messageText: text }),
              appContext: [
                { key: "mcp_app_item-1", text: note, updatedAt: "2026-11-23T14:02:17.000Z" },
              ],
            })
            .pipe(
              Effect.andThen(
                ac.runtime.events.pipe(
                  Stream.takeUntil((e) => e.type === "turn.terminal"),
                  Stream.runDrain,
                ),
              ),
            );
        yield* runAc(1, "  /skill", "PROJ-42");
        assert.notInclude(prompts.at(-1), "external_mcp_app_item-1");
        yield* runAc(2, "Report?", "PROJ-42");
        assert.include(prompts.at(-1), "PROJ-42");
        yield* runAc(3, "Again", "PROJ-42");
        assert.notInclude(prompts.at(-1), "PROJ-42");
        yield* ac.handlers.sessionUpdate!({
          sessionId: sid,
          update: { sessionUpdate: "compaction_update", compactionId: "ca", status: "completed" },
        });
        yield* runAc(4, "Post", "PROJ-42");
        assert.include(prompts.at(-1), "PROJ-42");

        const sent: Array<{ text: string; meta: unknown }> = [];
        const firstStarted = yield* Deferred.make<void>();
        const firstGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerSent = yield* Deferred.make<void>();
        const st = yield* openAcp({
          name: "steer-meta",
          flavor: { steersWithPrompt: () => true, steerPromptMeta: { agent: { steer: true } } },
          wrapRuntime: (r) => ({
            ...r,
            prompt: (p, o) =>
              Effect.gen(function* () {
                sent.push({ text: promptText(p), meta: p._meta });
                if (o?.dispatched) yield* Deferred.succeed(o.dispatched, undefined);
                if (sent.length === 1) {
                  yield* Deferred.succeed(firstStarted, undefined);
                  return yield* Deferred.await(firstGate);
                }
                if (p._meta !== undefined) {
                  yield* Deferred.succeed(steerSent, undefined);
                  yield* Deferred.succeed(firstGate, { stopReason: "end_turn" });
                  return yield* new EffectAcpErrors.AcpRequestError({
                    code: -32600,
                    errorMessage: "no active turn",
                    method: "session/prompt",
                  });
                }
                return { stopReason: "end_turn" as const };
              }),
          }),
        });
        yield* st.startTurn(1, { messageText: "Start" });
        yield* Deferred.await(firstStarted);
        yield* st.runtime.steerTurn({
          threadId: st.threadId,
          runId: RunId.make(`run:${st.threadId}:1`),
          providerThread: st.providerThread,
          providerTurnId: st.providerTurnId(1, st.providerThread.nativeThreadRef!.nativeId!),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("sm1"),
            text: "PINEAPPLE",
            attachments: [],
          },
        });
        yield* Deferred.await(steerSent);
        yield* st.runtime.events.pipe(
          Stream.takeUntil((e) => e.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.deepEqual(
          sent.slice(1).map((p) => [p.text, p.meta]),
          [
            ["PINEAPPLE", { agent: { steer: true } }],
            ["PINEAPPLE", undefined],
          ],
        );
      }).pipe(Effect.provide(layerTest)),
  );
});
