import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  DEFAULT_SERVER_SETTINGS,
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  OrchestrationV2UserInputQuestion,
  type OrchestrationV2ProviderTurn,
} from "@cheche/contracts";
import * as Cause from "effect/Cause";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as HostProcess from "@cheche/shared/HostProcess";
import { AgentScope } from "@cheche/shared/AgentScope";
import {
  makePiAdapterV2,
  piProjectTrusted,
  PiAdapterV2Driver,
  PI_PROVIDER,
  type PiAdapterV2Options,
} from "./adapter.ts";
import { resolvePiLaunchArgs } from "./mcpInjection.ts";
import { makePiRpcConnection, PiRpcTimeoutError, type PiRpcRecord } from "./rpc.ts";
import { PI_Che_SERVICE_TIER_COMMAND } from "./mcpExtensionSource.ts";

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(Layer.provide(NodeServices.layer)),
);

const decodeUserInputQuestions = Schema.decodeUnknownSync(
  Schema.Array(OrchestrationV2UserInputQuestion),
);
const decodeJsonLine = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const PI_INSTANCE_ID = ProviderInstanceId.make("pi");
const THREAD_ID = ThreadId.make("thread-pi-test");
const SESSION_ID = ProviderSessionId.make("provider-session-pi-test");
const FAKE_SESSION_FILE = "/fake/.pi/agent/sessions/--workspace--/0001_abc.jsonl";
/** Deliberately outside the valid pid range so a group-kill can never land. */
const FAKE_PID = 999_999_999;

const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: null,
});

const modelSelection = (model: string): ModelSelection => ({
  instanceId: PI_INSTANCE_ID,
  model,
});

const recordedIdleState = (sessionFile: string) => ({
  thinkingLevel: "high",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  sessionFile,
  sessionId: "00000000-0000-4000-8000-000000000002",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
});

interface FakePi {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly emit: (record: PiRpcRecord) => Effect.Effect<void>;
  readonly takeRequest: (type: string) => Effect.Effect<PiRpcRecord>;
  readonly queueMessages: (data: unknown) => void;
  readonly vetoNextSwitch: () => void;
  readonly queueState: (data: Record<string, unknown>) => void;
  readonly setStreaming: (streaming: boolean) => void;
  readonly setCompacting: (compacting: boolean) => void;
  readonly deferNextState: (started?: Deferred.Deferred<void>) => void;
  readonly resolveDeferredState: (data: unknown) => Effect.Effect<void>;
  readonly deferNextLifecycle: (
    type: "switch_session" | "new_session" | "fork" | "prompt" | "abort",
  ) => void;
  readonly queueModels: (models: ReadonlyArray<unknown>) => void;
  readonly allRequests: () => ReadonlyArray<PiRpcRecord>;
  readonly promptThinkingLevels: ReadonlyArray<string>;
  readonly promptServiceTiers: ReadonlyArray<string | null>;
  readonly reloadExtensions: (newSessionFile?: string) => void;
  readonly queueStats: (data: unknown) => void;
  readonly setClearQueue: (result: {
    readonly steering: ReadonlyArray<string>;
    readonly followUp: ReadonlyArray<string>;
  }) => void;
  readonly closeStdout: Effect.Effect<void>;
  readonly lastSpawn: () => {
    readonly args: ReadonlyArray<string>;
    readonly env: NonNullable<ChildProcess.CommandOptions["env"]>;
  };
}

const PI_COMPACTING_PROMPT_ERROR =
  "Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.";

const makeFakePiWithResponses = Effect.fnUntraced(function* (
  override?: (request: PiRpcRecord, response: PiRpcRecord) => Effect.Effect<PiRpcRecord>,
) {
  const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
  const requests = yield* Queue.unbounded<PiRpcRecord>();
  const messagesQueue: Array<unknown> = [];
  const stateQueue: Array<Record<string, unknown>> = [];
  const statsQueue: Array<unknown> = [];
  const allRequests: Array<PiRpcRecord> = [];
  let deferState = false;
  let deferredStateStarted: Deferred.Deferred<void> | undefined;
  let deferredStateRequest: PiRpcRecord | undefined;
  let vetoSwitch = false;
  let deferredLifecycle: string | undefined;
  let sessionFile = FAKE_SESSION_FILE;
  let sessionGeneration = 0;
  let models: ReadonlyArray<unknown> = [];
  let isStreaming: boolean | null = null;
  let isCompacting = false;
  let clearQueue: Parameters<FakePi["setClearQueue"]>[0] = { steering: [], followUp: [] };
  let stdinBuffer = "";
  let thinkingLevel = "high";
  const promptThinkingLevels: Array<string> = [];
  const promptServiceTiers: Array<string | null> = [];
  let serviceTier: string | null = null;
  let currentModel = "default";
  const serviceTierCommand = `/${PI_Che_SERVICE_TIER_COMMAND}`;

  const emit = (record: PiRpcRecord) =>
    Queue.offer(stdout, new TextEncoder().encode(`${encodeJsonLine(record)}\n`)).pipe(
      Effect.asVoid,
    );

  const respondTo = (record: PiRpcRecord): PiRpcRecord | null => {
    if (
      typeof record["id"] !== "string" &&
      !(record["type"] === "prompt" && (isStreaming !== null || isCompacting))
    )
      return null;
    const base = {
      type: "response",
      id: record["id"],
      command: String(record["type"]),
      success: true,
    };
    switch (record["type"]) {
      case "get_state":
        return {
          ...base,
          data: {
            ...recordedIdleState(sessionFile),
            thinkingLevel,
            ...(currentModel === "default"
              ? {}
              : {
                  model: {
                    provider: currentModel.slice(0, currentModel.indexOf("/")),
                    id: currentModel.slice(currentModel.indexOf("/") + 1),
                  },
                }),
            isStreaming: isStreaming ?? false,
            ...stateQueue.shift(),
          },
        };
      case "set_model":
        thinkingLevel = "low";
        currentModel = `${String(record["provider"])}/${String(record["modelId"])}`;
        return base;
      case "set_thinking_level":
        thinkingLevel = String(record["level"]);
        return base;
      case "prompt":
        if (String(record["message"]).startsWith(serviceTierCommand)) {
          serviceTier = String(record["message"]).slice(serviceTierCommand.length).trim() || null;
          return { ...base, data: { disposition: "handled" } };
        }
        if (isCompacting) return { ...base, success: false, error: PI_COMPACTING_PROMPT_ERROR };
        return isStreaming ? { ...base, data: { disposition: "queued" } } : base;
      case "get_available_models":
        return { ...base, data: { models } };
      case "new_session":
        sessionFile = `/fake/new-${++sessionGeneration}.jsonl`;
        serviceTier = null;
        return { ...base, data: { cancelled: false } };
      case "switch_session": {
        const cancelled = vetoSwitch;
        vetoSwitch = false;
        if (!cancelled) serviceTier = null;
        return { ...base, data: { cancelled } };
      }
      case "get_entries":
        return { ...base, data: { entries: [], leafId: null } };
      case "get_messages":
        return { ...base, data: messagesQueue.shift() ?? { messages: [] } };
      case "get_session_stats":
        return { ...base, data: statsQueue.shift() ?? {} };
      case "fork":
        serviceTier = null;
        return { ...base, data: { text: "Hello pi", cancelled: false } };
      case "clear_queue":
        return { ...base, data: clearQueue };
      default:
        return base;
    }
  };

  const handleStdinChunk = (chunk: Uint8Array) =>
    Effect.gen(function* () {
      stdinBuffer += new TextDecoder().decode(chunk);
      while (true) {
        const newline = stdinBuffer.indexOf("\n");
        if (newline === -1) return;
        const line = stdinBuffer.slice(0, newline);
        stdinBuffer = stdinBuffer.slice(newline + 1);
        if (line.length === 0) continue;
        const record = decodeJsonLine(line) as PiRpcRecord;
        if (
          record["type"] === "prompt" &&
          !String(record["message"]).startsWith(serviceTierCommand)
        ) {
          promptThinkingLevels.push(thinkingLevel);
          promptServiceTiers.push(serviceTier);
        }
        allRequests.push(record);
        yield* Queue.offer(requests, record);
        if (record["type"] === "get_state" && deferState) {
          deferState = false;
          deferredStateRequest = record;
          if (deferredStateStarted !== undefined) {
            yield* Deferred.succeed(deferredStateStarted, undefined);
            deferredStateStarted = undefined;
          }
          continue;
        }
        if (record["type"] === deferredLifecycle) {
          deferredLifecycle = undefined;
          continue;
        }
        const response = respondTo(record);
        if (response !== null)
          yield* emit(override === undefined ? response : yield* override(record, response));
      }
    });

  let lastSpawn: ReturnType<FakePi["lastSpawn"]> = { args: [], env: {} };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      if (ChildProcess.isStandardCommand(command)) {
        lastSpawn = { args: command.args.map(String), env: command.options.env ?? {} };
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(FAKE_PID),
        exitCode: Effect.never,
        exitStatus: Effect.never,
        isRunning: Effect.succeed(true),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.forEach(handleStdinChunk),
        stdout: Stream.fromQueue(stdout),
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );

  const takeRequest = (type: string): Effect.Effect<PiRpcRecord> =>
    Effect.gen(function* () {
      while (true) {
        const record = yield* Queue.take(requests);
        if (record["type"] === type) return record;
      }
    });

  return {
    spawner,
    promptThinkingLevels,
    promptServiceTiers,
    reloadExtensions: (newSessionFile) => {
      serviceTier = null;
      if (newSessionFile !== undefined) sessionFile = newSessionFile;
    },
    emit,
    takeRequest,
    queueMessages: (data) => messagesQueue.push(data),
    deferNextState: (started) => {
      deferState = true;
      deferredStateStarted = started;
    },
    resolveDeferredState: (data) =>
      Effect.gen(function* () {
        const record = deferredStateRequest;
        assert.isDefined(record);
        deferredStateRequest = undefined;
        yield* emit({
          type: "response",
          id: record!["id"],
          command: "get_state",
          success: true,
          data,
        });
      }),
    deferNextLifecycle: (type) => {
      deferredLifecycle = type;
    },
    queueModels: (value) => {
      models = value;
    },
    allRequests: () => allRequests,
    vetoNextSwitch: () => {
      vetoSwitch = true;
    },
    queueState: (data) => stateQueue.push(data),
    setStreaming: (streaming) => {
      isStreaming = streaming;
    },
    setCompacting: (compacting) => {
      isCompacting = compacting;
    },
    queueStats: (data) => statsQueue.push(data),
    setClearQueue: (result) => {
      clearQueue = result;
    },
    closeStdout: Queue.end(stdout),
    lastSpawn: () => lastSpawn,
  } satisfies FakePi;
});

const makeFakePi: Effect.Effect<FakePi> = makeFakePiWithResponses();

const makeAdapter = Effect.fnUntraced(function* (
  fake: FakePi,
  forkFake?: FakePi,
  continuationRequests?: PiAdapterV2Options["continuationRequests"],
) {
  const spawner =
    forkFake === undefined
      ? fake.spawner
      : ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) && command.args.includes("--fork")
            ? forkFake.spawner.spawn(command)
            : fake.spawner.spawn(command),
        );
  if (continuationRequests !== undefined) {
    return yield* PiAdapterV2Driver.create({
      instanceId: PI_INSTANCE_ID,
      displayName: undefined,
      enabled: true,
      environment: [],
      config: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
        ...continuationRequests,
        take: Effect.never,
      }),
    );
  }
  return yield* makePiAdapterV2({
    instanceId: PI_INSTANCE_ID,
    settings: { enabled: true, binaryPath: "pi", launchArgs: "", customModels: [] },
    environment: {},
  }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
});

const openRuntime = Effect.fnUntraced(function* (
  fake: FakePi,
  options: {
    readonly threadId?: ThreadId;
    readonly forkFake?: FakePi;
    readonly continuationRequests?: PiAdapterV2Options["continuationRequests"];
    readonly initialNativeThreadId?: string;
  } = {},
) {
  const threadId = options.threadId ?? THREAD_ID;
  const adapter = yield* makeAdapter(fake, options.forkFake, options.continuationRequests);
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: SESSION_ID,
    modelSelection: modelSelection("default"),
    runtimePolicy,
    ...(options.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: options.initialNativeThreadId }),
  });
  const emitted = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* runtime.events.pipe(
    Stream.runForEach((event) => Queue.offer(emitted, event)),
    Effect.forkScoped,
  );
  const takeEvent = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(emitted);
        if (predicate(event)) return event;
      }
    });
  return { runtime, takeEvent };
});

const startTurn = Effect.fnUntraced(function* (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  providerThread: OrchestrationV2ProviderThread,
  options: {
    readonly text?: string;
    readonly attachments?: ReadonlyArray<ChatAttachment>;
    readonly selection?: ModelSelection;
    readonly runOrdinal?: number;
    readonly threadId?: ThreadId;
    readonly continuation?: boolean;
    readonly policy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  } = {},
) {
  const now = yield* DateTime.now;
  const threadId = options.threadId ?? THREAD_ID;
  const runOrdinal = options.runOrdinal ?? 1;
  const selection = options.selection ?? modelSelection("default");
  const runId = RunId.make(`run:${threadId}:${runOrdinal}`);
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: "project:fixture:pi" as OrchestrationV2AppThread["projectId"],
    title: "Pi test thread",
    providerInstanceId: PI_INSTANCE_ID,
    modelSelection: selection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  yield* runtime.startTurn({
    appThread,
    threadId,
    runId,
    runOrdinal,
    providerTurnOrdinal: runOrdinal,
    attemptId: RunAttemptId.make(`run-attempt:${runId}:1`),
    rootNodeId: NodeId.make(`node:${runId}:root`),
    providerThread,
    message: {
      messageId: `message:${threadId}:${runOrdinal}` as never,
      text: options.text ?? "Hello pi",
      attachments: options.attachments ?? [],
      createdBy: options.continuation ? "agent" : "user",
      creationSource: options.continuation ? "provider" : "web",
    },
    modelSelection: selection,
    runtimePolicy: options.policy ?? runtimePolicy,
  });
});

const openTurn = Effect.fnUntraced(function* (
  fake: FakePi,
  options: Parameters<typeof startTurn>[2] & Parameters<typeof openRuntime>[1] = {},
) {
  const ctx = yield* openRuntime(fake, options);
  const providerThread = yield* ctx.runtime.ensureThread({
    threadId: options.threadId ?? THREAD_ID,
    modelSelection: options.selection ?? modelSelection("default"),
    runtimePolicy,
  });
  yield* startTurn(ctx.runtime, providerThread, options);
  const prompt = yield* fake.takeRequest("prompt");
  return { ...ctx, providerThread, prompt };
});

const providerTurnFixture = (
  providerThreadId: ProviderThreadId,
  ordinal: number,
  entryId: string | null,
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(`turn-${ordinal}`),
  providerThreadId,
  nodeId: NodeId.make(`node-${ordinal}`),
  runAttemptId: null,
  nativeTurnRef:
    entryId === null ? null : { driver: PI_PROVIDER, nativeId: entryId, strength: "strong" },
  ordinal,
  status: "completed",
  startedAt: null,
  completedAt: null,
});

const makeWakeQueue = () =>
  Effect.gen(function* () {
    const offers =
      yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
    const continuationRequests = {
      offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
        Queue.offer(offers, request).pipe(Effect.asVoid),
    };
    return { offers, continuationRequests };
  });

const finishTurn = (
  fake: FakePi,
  takeEvent: (
    p: (e: ProviderAdapter.ProviderAdapterV2Event) => boolean,
  ) => Effect.Effect<ProviderAdapter.ProviderAdapterV2Event>,
) =>
  Effect.gen(function* () {
    yield* fake.emit({ type: "agent_start" });
    yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
    yield* fake.emit({ type: "agent_settled" });
    return yield* takeEvent((event) => event.type === "turn.terminal");
  });

describe("PiAdapterV2", () => {
  it.each([
    ["-a", true],
    ["--approve -na", false],
    ["--name=--approve", false],
    ["--name -na --approve", true],
    ["--no-approve -a", false],
  ] as const)(
    "uses Pi project trust flags, excluding option values (%s)",
    (launchArgs, trusted) => {
      const parsed = resolvePiLaunchArgs(launchArgs);
      assert.isTrue(parsed.ok);
      if (parsed.ok) assert.equal(piProjectTrusted(parsed.args), trusted);
    },
  );

  it.effect(
    "runs background compaction on a private tool-free copy and cancels it when disabled",
    () =>
      Effect.gen(function* () {
        const settings = yield* TestProviderHost.TestProviderHostSettings;
        yield* settings.set({ ...DEFAULT_SERVER_SETTINGS, backgroundCompactionEnabled: true });
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const live = path.join(root, "live.jsonl");
        const content = '{"type":"message","id":"leaf","parentId":"keep"}\n';
        yield* fs.writeFileString(live, content);
        const fake = yield* makeFakePi;
        const compacting = yield* Deferred.make<void>();
        const helper = yield* makeFakePiWithResponses((record, response) =>
          record["type"] === "compact"
            ? Deferred.succeed(compacting, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(response),
        );
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command) && command.args.includes("--no-mcp")) {
            helper.reloadExtensions(String(command.args[command.args.indexOf("--session") + 1]));
            return helper.spawner.spawn(command);
          }
          return fake.spawner.spawn(command);
        });
        const adapter = yield* makePiAdapterV2({
          instanceId: PI_INSTANCE_ID,
          settings: {
            enabled: true,
            binaryPath: "pi",
            launchArgs: "--extension user.ts",
            customModels: [],
          },
          environment: { PI_CODING_AGENT_DIR: root, Che_MCP_BEARER_TOKEN: "not-in-helper" },
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        const runtime = yield* adapter.openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        assert.isTrue(
          fake.lastSpawn().args.some((arg) => arg.endsWith("che-background-compaction.ts")),
        );
        yield* startTurn(runtime, providerThread);
        yield* fake.takeRequest("prompt");
        fake.reloadExtensions(live);
        fake.queueState({ sessionFile: live, model: { provider: "test", id: "current" } });
        fake.queueStats({ contextUsage: { tokens: 70_000, contextWindow: 116_384 } });
        yield* fake.emit({ type: "agent_settled" });
        yield* Deferred.await(compacting);
        const { args, env } = helper.lastSpawn();
        const snapshot = args[args.indexOf("--session") + 1]!;
        assert.notEqual(snapshot, live);
        assert.equal(yield* fs.readFileString(snapshot), content);
        assert.includeMembers(
          [...args],
          ["--no-tools", "--no-skills", "--no-extensions", "--no-mcp"],
        );
        assert.notInclude(args, "user.ts");
        assert.notProperty(env, "Che_MCP_BEARER_TOKEN");
        assert.notProperty(env, "CHECODE_THREAD_ID");
        assert.isTrue(
          helper.allRequests().some((r) => r.type === "set_model" && r.modelId === "current"),
        );
        yield* settings.set(DEFAULT_SERVER_SETTINGS);
        yield* startTurn(runtime, providerThread, { text: "next", runOrdinal: 2 });
        assert.isFalse(yield* fs.exists(snapshot));
        assert.equal(yield* fs.readFileString(live), content);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rejects unsupported Plan mode before opening a session or starting a turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const adapter = yield* makeAdapter(fake);
      const planPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...runtimePolicy,
        interactionMode: "plan",
      });
      const error = yield* adapter
        .openSession({
          threadId: THREAD_ID,
          providerSessionId: SESSION_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy: planPolicy,
        })
        .pipe(Effect.flip);
      assert.match(error.message, /does not support dedicated Plan mode/);
      assert.isEmpty(fake.allRequests());
      const { runtime } = yield* openRuntime(fake);
      const thread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const turnError = yield* startTurn(runtime, thread, {
        text: "Plan",
        policy: planPolicy,
      }).pipe(Effect.flip);
      assert.include(turnError.cause, { detail: "Pi does not support dedicated Plan mode" });
      assert.isFalse(fake.allRequests().some((r) => r["type"] === "prompt"));
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      id: "image",
      name: "image.png",
      declared: "image/png",
      bytes: [1, 2, 3],
      expectedMime: "image/png",
      data: "AQID",
    },
    {
      id: "mislabelled",
      name: "screenshot.jpg",
      declared: "image/jpeg",
      bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      expectedMime: "image/png",
      data: "iVBORw0KGgo=",
    },
  ])("sends native image $id with detected media type and saved path", (spec) =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fileSystem = yield* FileSystem.FileSystem;
      const attachment: ChatAttachment = {
        id: ChatAttachmentId.make(spec.id),
        type: "image",
        name: spec.name,
        mimeType: spec.declared,
        sizeBytes: spec.bytes.length,
      };
      const path = host.resolveAttachmentPath(attachment)!;
      yield* fileSystem.writeFile(path, new Uint8Array(spec.bytes));
      const fake = yield* makeFakePi;
      const { prompt } = yield* openTurn(fake, { attachments: [attachment] });
      assert.include(String(prompt["message"]), path);
      assert.deepEqual(prompt["images"], [
        { type: "image", data: spec.data, mimeType: spec.expectedMime },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("adopts a wake during same-file registration without sending a prompt", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { offers, continuationRequests } = yield* makeWakeQueue();
      const { runtime, takeEvent } = yield* openRuntime(fake, { continuationRequests });
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime.resumeThread({ providerThread }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* fake.emit({ type: "agent_start" });
      const offer = yield* Queue.take(offers);
      assert.equal(offer.delivery, "adapter_buffered");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      yield* fake.resolveDeferredState(recordedIdleState(FAKE_SESSION_FILE));
      yield* Fiber.join(registering);
      let committed = false;
      yield* offer.dispatchIfCurrent!(Effect.sync(() => (committed = true)));
      assert.isTrue(committed);
      yield* fake.emit({ type: "message_start", message: { role: "assistant" } });
      yield* fake.emit({
        type: "message_update",
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "Background finished",
        },
      });
      yield* fake.emit({ type: "message_end", message: { role: "assistant" } });
      yield* fake.emit({ type: "agent_settled" });
      yield* takeEvent(
        (e) => e.type === "provider_session.updated" && e.providerSession.status === "ready",
      );
      yield* startTurn(runtime, providerThread, { text: "Synthetic wake", continuation: true });
      const message = yield* takeEvent((e) => e.type === "message.updated");
      assert.equal(
        message.type === "message.updated" && message.message.text,
        "Background finished",
      );
      yield* takeEvent((e) => e.type === "turn.terminal");
      assert.equal(fake.allRequests().filter((r) => r["type"] === "prompt").length, 0);
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["archive", "stop", "transport death"] as const)(
    "retiring a wake by %s cancels visible dialogs and invalidates its offer",
    (retirement) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { offers, continuationRequests } = yield* makeWakeQueue();
        const { runtime, takeEvent } = yield* openRuntime(fake, { continuationRequests });
        const providerThread = yield* runtime.ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
        });
        yield* fake.emit({ type: "agent_start" });
        const offer = yield* Queue.take(offers);
        yield* fake.emit({
          type: "extension_ui_request",
          id: "wake-dialog",
          method: "confirm",
          title: "Continue background work?",
        });
        const dialog = yield* takeEvent((e) => e.type === "runtime_request.updated");
        if (dialog.type !== "runtime_request.updated") return;
        assert.isNull(dialog.runtimeRequest.providerTurnId);
        if (retirement === "archive") yield* offer.clearIfCurrent!();
        else if (retirement === "stop") {
          yield* runtime.interruptTurn({
            providerThread,
            providerTurnId: ProviderTurnId.make("settled-turn"),
            requestRuntimeRestart: true,
          });
        } else yield* fake.closeStdout;
        let requestCancelled = false;
        yield* takeEvent((e) => {
          if (
            e.type === "runtime_request.updated" &&
            e.runtimeRequest.id === dialog.runtimeRequest.id
          )
            requestCancelled = e.runtimeRequest.status === "cancelled";
          return (
            e.type === "provider_session.updated" &&
            e.providerSession.status === (retirement === "transport death" ? "error" : "stopped")
          );
        });
        assert.isTrue(requestCancelled);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
        let dispatched = false;
        yield* offer.dispatchIfCurrent!(Effect.sync(() => (dispatched = true)));
        assert.isFalse(dispatched);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("stops provider-initiated work that has no Che turn owner", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({ type: "agent_start" });
      const err = yield* takeEvent(
        (e) => e.type === "provider_session.updated" && e.providerSession.status === "error",
      );
      assert.isTrue(
        err.type === "provider_session.updated" &&
          err.providerSession.lastError?.includes("invisible tool execution") === true,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each(["session", "process"] as const)("cleans up detached work on Pi %s exit", (exit) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
      const scopeStopped = yield* Deferred.make<void>();
      let processReleased = false;
      const stopped: Array<{ unit: string; processReleased: boolean }> = [];
      yield* Effect.gen(function* () {
        yield* openRuntime({
          ...fake,
          spawner: ChildProcessSpawner.make((command) =>
            Effect.acquireRelease(
              fake.spawner
                .spawn(command)
                .pipe(
                  Effect.map((child) =>
                    ChildProcessSpawner.makeHandle({ ...child, exitCode: Deferred.await(exited) }),
                  ),
                ),
              () => Effect.sync(() => (processReleased = true)),
            ),
          ),
        });
        if (exit === "process") {
          yield* Deferred.succeed(exited, ChildProcessSpawner.ExitCode(19));
          yield* Deferred.await(scopeStopped);
          assert.isFalse(processReleased);
        }
      }).pipe(
        Effect.scoped,
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "checode-pi-test.scope" }),
          stop: (unit) =>
            Effect.sync(() => void stopped.push({ unit, processReleased })).pipe(
              Effect.andThen(Deferred.succeed(scopeStopped, undefined)),
              Effect.asVoid,
            ),
        }),
      );
      assert.deepStrictEqual(stopped, [
        { unit: "checode-pi-test.scope", processReleased: exit === "session" },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("ends the session as stopped when Pi exits while no turn is running", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const statuses: Array<{ status: string; lastError: string | null | undefined }> = [];
      const drained = yield* runtime.events.pipe(
        Stream.runForEach((e) =>
          Effect.sync(() => {
            if (e.type === "provider_session.updated")
              statuses.push({
                status: e.providerSession.status,
                lastError: e.providerSession.lastError,
              });
          }),
        ),
        Effect.exit,
        Effect.forkScoped,
      );
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.closeStdout;
      assert.isTrue(Exit.isSuccess(yield* Fiber.join(drained)));
      assert.deepEqual(statuses.at(-1), { status: "stopped", lastError: null });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("injects the Che MCP extension and bearer when a session exists", () =>
    Effect.gen(function* () {
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-pi-mcp"),
        threadId: THREAD_ID,
        providerSessionId: "mcp-session-pi",
        providerInstanceId: PI_INSTANCE_ID,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer secret-pi-token",
        browserToolsAvailable: true,
      });
      const fake = yield* makeFakePi;
      yield* openRuntime(fake);
      const spawn = fake.lastSpawn();
      const extensions = spawn.args.flatMap((arg, i) =>
        arg === "--extension" ? [spawn.args[i + 1]] : [],
      );
      assert.isFalse(spawn.args.includes("--no-extensions"));
      assert.notInclude(spawn.args, "--offline");
      assert.isUndefined(spawn.env.PI_OFFLINE);
      assert.isTrue(extensions.some((path) => path?.endsWith("pi-che-mcp-extension.ts")));
      assert.equal(spawn.env.Che_MCP_URL, "http://127.0.0.1:43123/mcp");
      assert.equal(spawn.env.Che_MCP_BEARER_TOKEN, "secret-pi-token");
      assert.equal(spawn.env.Che_PI_RUNTIME_MODE, "full-access");
      assert.equal(spawn.env.CHECODE_THREAD_ID, THREAD_ID);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("resumes a persisted session at spawn without replacing it", () =>
    Effect.gen(function* () {
      const original = yield* openRuntime(yield* makeFakePi);
      const persisted = yield* original.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake, {
        initialNativeThreadId: FAKE_SESSION_FILE,
      });
      const args = fake.lastSpawn().args;
      assert.equal(args[args.indexOf("--session") + 1], FAKE_SESSION_FILE);
      assert.notInclude(args, "--no-session");
      const reading = yield* Deferred.make<void>();
      fake.deferNextState(reading);
      const registering = yield* runtime
        .ensureThread({
          threadId: THREAD_ID,
          modelSelection: modelSelection("default"),
          runtimePolicy,
          existingProviderThread: persisted,
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      yield* TestClock.adjust(Duration.millis(16_820));
      yield* fake.resolveDeferredState(
        recordedIdleState(FAKE_SESSION_FILE.replace("/--workspace--/", "/--workspace--/./")),
      );
      const providerThread = yield* Fiber.join(registering);
      assert.equal(providerThread.id, persisted.id);
      assert.isFalse(fake.allRequests().some((r) => r.type === "switch_session"));
      yield* startTurn(runtime, providerThread, {
        selection: modelSelection("anthropic/claude-sonnet"),
      });
      yield* fake.takeRequest("prompt");
      yield* finishTurn(fake, takeEvent);
      const resumed = yield* runtime.resumeThread({ providerThread });
      yield* startTurn(runtime, resumed, {
        text: "Continue",
        selection: modelSelection("anthropic/claude-sonnet"),
        runOrdinal: 2,
      });
      assert.equal((yield* fake.takeRequest("prompt"))["message"], "Continue");
      assert.equal(fake.allRequests().filter((r) => r.type === "set_model").length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("respawns without --session when Pi exits on an unusable spawn session", () =>
    Effect.gen(function* () {
      const original = yield* openRuntime(yield* makeFakePi);
      const persisted = yield* original.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      for (const providerThread of [persisted, { ...persisted, nativeThreadRef: null }]) {
        const failed = yield* makeFakePi;
        const replacement = yield* makeFakePi;
        const transportDown = yield* Deferred.make<void>();
        let spawnCount = 0;
        const fake = {
          ...replacement,
          spawner: ChildProcessSpawner.make((command) => {
            spawnCount++;
            if (spawnCount > 1) return replacement.spawner.spawn(command);
            return failed.spawner.spawn(command).pipe(
              Effect.map((child) =>
                ChildProcessSpawner.makeHandle({
                  ...child,
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
                  exitStatus: Effect.succeed({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(1),
                  }),
                  stdin: child.stdin.pipe(
                    Sink.ensuring(Deferred.succeed(transportDown, undefined)),
                  ),
                }),
              ),
            );
          }),
        };
        yield* failed.closeStdout;
        const { runtime, takeEvent } = yield* openRuntime(fake, {
          initialNativeThreadId: FAKE_SESSION_FILE,
        });
        yield* Deferred.await(transportDown);
        replacement.queueState({ sessionFile: "/fake/default-session.jsonl" });
        const resumed = yield* runtime.resumeThread({ providerThread });
        assert.equal(spawnCount, 2);
        assert.notInclude(replacement.lastSpawn().args, "--session");
        const switched = replacement.allRequests().find((r) => r.type === "switch_session");
        if (providerThread.nativeThreadRef === null) assert.isUndefined(switched);
        else assert.equal(switched?.sessionPath, FAKE_SESSION_FILE);
        yield* startTurn(runtime, resumed);
        yield* replacement.takeRequest("prompt");
        const terminal = yield* finishTurn(replacement, takeEvent);
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "completed");
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("forks a resumed session recorded in another cwd into the runtime cwd", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost;
      const fs = yield* FileSystem.FileSystem;
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked-into-worktree.jsonl";
      const { runtime } = yield* openRuntime(fake, { forkFake });
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const dir = yield* fs.makeTempDirectoryScoped();
      const sessionAt = (cwd: string) =>
        Effect.gen(function* () {
          const file = `${dir}/${cwd.length}.jsonl`;
          yield* fs.writeFileString(
            file,
            `${JSON.stringify({ type: "session", version: 3, id: "s", cwd })}\n{}\n`,
          );
          return {
            ...providerThread,
            nativeThreadRef: { driver: PI_PROVIDER, nativeId: file, strength: "strong" as const },
          };
        });
      const sameCwd = yield* sessionAt(host.paths.cwd);
      yield* runtime.resumeThread({ providerThread: sameCwd });
      assert.isFalse(forkFake.allRequests().some((r) => r.type === "get_state"));
      const otherCwd = yield* sessionAt(`${host.paths.cwd}-original-checkout`);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: FAKE_SESSION_FILE });
      fake.queueState({ sessionFile: forkFile });
      const resumed = yield* runtime.resumeThread({ providerThread: otherCwd });
      const args = forkFake.lastSpawn().args;
      assert.equal(args[args.indexOf("--fork") + 1], otherCwd.nativeThreadRef?.nativeId);
      assert.equal(resumed.nativeThreadRef?.nativeId, forkFile);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("creates a distinct native session after a failed resume", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueState({ sessionFile: "/fake/other-session.jsonl" });
      fake.vetoNextSwitch();
      const error = yield* runtime.resumeThread({ providerThread }).pipe(Effect.flip);
      assert.match(String(error.cause), /cancelled the session switch/);
      const replacement = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        existingProviderThread: { ...providerThread, nativeThreadRef: null },
      });
      assert.equal(replacement.id, providerThread.id);
      assert.notEqual(
        replacement.nativeThreadRef?.nativeId,
        providerThread.nativeThreadRef?.nativeId,
      );
      assert.equal(fake.allRequests().filter((r) => r.type === "new_session").length, 1);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("selects provider and model id when either contains a slash", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const hub = "hub=https://hub.example:8318/v1";
      fake.queueModels([{ provider: "openrouter", id: "openrouter/auto" }]);
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, {
        selection: modelSelection("openrouter/openrouter/auto"),
      });
      const first = yield* fake.takeRequest("set_model");
      assert.deepEqual(
        { provider: first["provider"], modelId: first["modelId"] },
        { provider: "openrouter", modelId: "openrouter/auto" },
      );
      yield* fake.takeRequest("prompt");
      yield* finishTurn(fake, takeEvent);
      fake.queueModels([
        { provider: "openrouter", id: "openrouter/auto" },
        { provider: hub, id: "claude-haiku-4-5" },
      ]);
      yield* startTurn(runtime, providerThread, {
        selection: modelSelection(`${hub}/claude-haiku-4-5`),
        runOrdinal: 2,
      });
      const second = yield* fake.takeRequest("set_model");
      assert.deepEqual(
        { provider: second["provider"], modelId: second["modelId"] },
        { provider: hub, modelId: "claude-haiku-4-5" },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("preserves explicit thinking and applies service tier across turns", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const run = (model: string, serviceTier: string | undefined, ordinal: number) =>
        Effect.gen(function* () {
          yield* startTurn(runtime, providerThread, {
            text: `turn-${ordinal}`,
            runOrdinal: ordinal,
            selection: {
              instanceId: PI_INSTANCE_ID,
              model,
              options: [
                { id: "thinking", value: "high" },
                ...(serviceTier === undefined ? [] : [{ id: "serviceTier", value: serviceTier }]),
              ],
            },
          });
          while (String((yield* fake.takeRequest("prompt"))["message"]).startsWith("/")) {}
          yield* finishTurn(fake, takeEvent);
        });
      yield* run("anthropic/model-a", "priority", 1);
      fake.reloadExtensions();
      yield* run("anthropic/model-b", "priority", 2);
      yield* run("anthropic/model-b", "default", 3);
      assert.deepEqual(fake.promptThinkingLevels, ["high", "high", "high"]);
      assert.deepEqual(fake.promptServiceTiers, ["priority", "priority", null]);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("tracks the session file a user extension switches to during a turn", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const childFile = "/fake/extension-child.jsonl";
      const { runtime, providerThread, takeEvent } = yield* openTurn(fake, { text: "/handoff" });
      fake.reloadExtensions(childFile);
      yield* fake.emit({ type: "response", command: "prompt", success: true });
      yield* takeEvent((e) => e.type === "turn.terminal");
      yield* startTurn(runtime, providerThread, { text: "prompt B", runOrdinal: 2 });
      yield* fake.takeRequest("prompt");
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: false });
      yield* fake.emit({ type: "agent_settled" });
      const completed = yield* takeEvent(
        (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "completed",
      );
      assert.equal(
        completed.type === "provider_turn.updated"
          ? completed.providerTurn.nativeThreadRef?.nativeId
          : undefined,
        childFile,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("natively forks a historical turn into an independent session", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const forkFake = yield* makeFakePi;
      const forkFile = "/fake/forked.jsonl";
      const { runtime, providerThread, takeEvent } = yield* openTurn(fake, { forkFake });
      yield* finishTurn(fake, takeEvent);
      forkFake.queueState({ sessionFile: forkFile });
      fake.queueState({ sessionFile: FAKE_SESSION_FILE });
      fake.queueState({ sessionFile: forkFile });
      const target = ThreadId.make("fork-target");
      const forked = yield* runtime.forkThread({
        sourceProviderThread: providerThread,
        sourceProviderTurns: [
          providerTurnFixture(providerThread.id, 1, "u1"),
          providerTurnFixture(providerThread.id, 2, "u2"),
        ],
        providerTurnId: ProviderTurnId.make("turn-1"),
        targetThreadId: target,
      });
      assert.equal(forked.appThreadId, target);
      assert.equal(forked.nativeThreadRef?.nativeId, forkFile);
      assert.notEqual(forked.id, providerThread.id);
      const args = forkFake.lastSpawn().args;
      assert.equal(args[args.indexOf("--fork") + 1], FAKE_SESSION_FILE);
      assert.includeMembers([...args], ["--no-extensions", "--no-tools", "--offline"]);
      assert.deepEqual(
        forkFake
          .allRequests()
          .filter((r) => r.type === "fork")
          .map((r) => r.entryId),
        ["u2"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("presents namespaced MCP tools and nests child tool calls under their caller", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent } = yield* openTurn(fake);
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "weather-call",
        toolName: "mcp__weather__get_weather",
        args: { city: "Berlin" },
        result: { content: [{ type: "text", text: "Sunny" }] },
        isError: false,
      });
      const mcp = yield* takeEvent(
        (e) => e.type === "turn_item.updated" && e.turnItem.type === "dynamic_tool",
      );
      assert.isTrue(
        mcp.type === "turn_item.updated" &&
          mcp.turnItem.type === "dynamic_tool" &&
          mcp.turnItem.title === "get weather" &&
          mcp.turnItem.toolSource?.key === "mcp:weather",
      );
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "call_code",
        toolName: "codemode",
        args: {},
      });
      const caller = yield* takeEvent(
        (e) => e.type === "node.updated" && e.node.nativeItemRef?.nativeId === "call_code",
      );
      const callerItem = yield* takeEvent(
        (e) => e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === "call_code",
      );
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_code/1",
        toolName: "read",
        parentToolCallId: "call_code",
        isError: true,
        result: { content: [{ type: "text", text: "ENOENT" }] },
      });
      const nested = yield* takeEvent(
        (e) => e.type === "node.updated" && e.node.nativeItemRef?.nativeId === "call_code/1",
      );
      const nestedItem = yield* takeEvent(
        (e) =>
          e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === "call_code/1",
      );
      if (
        caller.type !== "node.updated" ||
        nested.type !== "node.updated" ||
        callerItem.type !== "turn_item.updated" ||
        nestedItem.type !== "turn_item.updated"
      )
        return assert.fail("expected nested tool events");
      assert.equal(nested.node.status, "failed");
      assert.equal(nested.node.parentNodeId, caller.node.id);
      assert.equal(nestedItem.turnItem.parentItemId, callerItem.turnItem.id);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("persists edit patches and write content on file change items", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent } = yield* openTurn(fake);
      yield* fake.emit({ type: "agent_start" });
      const patch = "--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+new\n";
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_edit",
        toolName: "edit",
        args: { path: "a.ts" },
        isError: false,
        result: { content: [{ type: "text", text: "ok" }], details: { patch } },
      });
      const edit = yield* takeEvent(
        (e) => e.type === "turn_item.updated" && e.turnItem.type === "file_change",
      );
      assert.isTrue(
        edit.type === "turn_item.updated" &&
          edit.turnItem.type === "file_change" &&
          edit.turnItem.fileName === "a.ts" &&
          edit.turnItem.diffStr === patch,
      );
      yield* fake.emit({
        type: "tool_execution_end",
        toolCallId: "call_write",
        toolName: "write",
        args: { path: "b.ts", content: "export {};\n" },
        isError: false,
        result: { content: [{ type: "text", text: "ok" }] },
      });
      const write = yield* takeEvent(
        (e) => e.type === "turn_item.updated" && e.turnItem.type === "file_change",
      );
      assert.isTrue(
        write.type === "turn_item.updated" &&
          write.turnItem.type === "file_change" &&
          write.turnItem.newStr === "export {};\n",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reports cached input as a share of input in live and completed token usage", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      fake.queueState({
        sessionFile: FAKE_SESSION_FILE,
        model: { provider: "anthropic", id: "large", contextWindow: 1_000_000 },
      });
      const { takeEvent } = yield* openTurn(fake);
      fake.queueStats({
        tokens: {
          input: 1_206,
          cacheRead: 90_202,
          cacheWrite: 60_622,
          output: 250,
          total: 152_280,
        },
        contextUsage: { tokens: 50_791, contextWindow: 1_000_000 },
      });
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({
        type: "message_end",
        message: {
          role: "assistant",
          usage: {
            input: 6,
            cacheRead: 40_101,
            cacheWrite: 10_561,
            output: 123,
            totalTokens: 50_791,
          },
        },
      });
      const live = yield* takeEvent(
        (e) => e.type === "provider_turn.updated" && e.providerTurn.tokenUsage !== undefined,
      );
      assert.deepInclude(
        live.type === "provider_turn.updated" ? live.providerTurn.tokenUsage : undefined,
        {
          inputTokens: 50_668,
          cachedInputTokens: 40_101,
        },
      );
      yield* fake.emit({ type: "agent_settled" });
      const done = yield* takeEvent(
        (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "completed",
      );
      assert.deepInclude(
        done.type === "provider_turn.updated" ? done.providerTurn.tokenUsage : undefined,
        {
          inputTokens: 50_668,
          cachedInputTokens: 40_101,
        },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("rolls back past empty turns and restores a persisted thread on a fresh runtime", () =>
    Effect.gen(function* () {
      const prev = yield* openRuntime(yield* makeFakePi);
      const providerThread = yield* prev.runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      const sessionFile = providerThread.nativeThreadRef!.nativeId!;
      const turns = [
        providerTurnFixture(providerThread.id, 1, "u1"),
        providerTurnFixture(providerThread.id, 2, null),
        providerTurnFixture(providerThread.id, 3, "u3"),
      ];
      const fake = yield* makeFakePi;
      const adapter = yield* makeAdapter(fake);
      const runtime = yield* adapter.openSession({
        threadId: THREAD_ID,
        providerSessionId: SESSION_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
        initialNativeThreadId: sessionFile,
      });
      yield* runtime.events.pipe(Stream.runDrain, Effect.forkScoped);
      fake.queueState({ sessionFile });
      fake.queueState({ sessionFile: "/fake/rolled-back-session.jsonl" });
      const restored = yield* runtime.rollbackThread({
        providerThread,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-1"),
          appRunOrdinal: 1,
          providerTurn: turns[0]!,
        },
        providerThreadTurns: turns,
      });
      assert.equal(
        fake.lastSpawn().args[fake.lastSpawn().args.indexOf("--session") + 1],
        sessionFile,
      );
      assert.deepEqual(
        fake
          .allRequests()
          .filter((r) => r.type === "fork")
          .map((r) => r.entryId),
        ["u3"],
      );
      assert.equal(
        restored.providerThread.nativeThreadRef?.nativeId,
        "/fake/rolled-back-session.jsonl",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { compactionEnd: null, error: "Nothing to compact (session too small)" },
    {
      compactionEnd: { aborted: false, errorMessage: "Compaction failed: model request failed" },
      error: "model request failed",
    },
  ])("fails compact cleanly: $error", ({ compactionEnd, error }) =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* startTurn(runtime, providerThread, { text: "/compact" });
      yield* fake.takeRequest("compact");
      if (compactionEnd !== null) {
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        yield* fake.emit({
          type: "compaction_end",
          reason: "manual",
          result: null,
          ...compactionEnd,
        });
      }
      yield* fake.emit({ type: "response", command: "compact", success: false, error });
      const terminal = yield* takeEvent((e) => e.type === "turn.terminal");
      assert.deepEqual(
        terminal.type === "turn.terminal"
          ? { status: terminal.status, failure: terminal.failure?.message }
          : null,
        { status: "failed", failure: error },
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect(
    "steers /compact as RPC compact and restarts Pi when Stop interrupts a user compact",
    () =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { runtime, providerThread, takeEvent } = yield* openTurn(fake);
        const running = yield* takeEvent(
          (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "running",
        );
        const providerTurnId =
          running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
        yield* fake.emit({ type: "agent_start" });
        const sent = yield* runtime.steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make("run:thread-pi-test:1"),
          providerThread,
          providerTurnId: providerTurnId!,
          message: {
            messageId: "message:steer-compact" as never,
            text: "/compact keep the tests",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        const compact = yield* fake.takeRequest("compact");
        assert.deepEqual(sent, { delivery: "delivered" });
        assert.equal(compact["customInstructions"], "keep the tests");
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        yield* takeEvent((e) => e.type === "turn_item.updated" && e.turnItem.type === "compaction");
        fake.queueState({ isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
        yield* fake.emit({
          type: "compaction_end",
          reason: "manual",
          result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
          aborted: false,
          willRetry: false,
        });
        yield* takeEvent(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "compaction" &&
            e.turnItem.status === "completed",
        );
        yield* fake.emit({ type: "response", command: "compact", success: true });
        yield* fake.emit({ type: "agent_settled" });
        assert.isTrue(
          (yield* takeEvent((e) => e.type === "turn.terminal")).type === "turn.terminal",
        );

        yield* startTurn(runtime, providerThread, { text: "/compact", runOrdinal: 2 });
        yield* fake.takeRequest("compact");
        const second = yield* takeEvent(
          (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "running",
        );
        yield* fake.emit({ type: "compaction_start", reason: "manual" });
        yield* takeEvent((e) => e.type === "turn_item.updated" && e.turnItem.type === "compaction");
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId:
            second.type === "provider_turn.updated" ? second.providerTurn.id : providerTurnId!,
        });
        assert.isFalse(fake.allRequests().some((r) => r["type"] === "abort"));
        yield* fake.closeStdout;
        const terminal = yield* takeEvent((e) => e.type === "turn.terminal");
        assert.isTrue(terminal.type === "turn.terminal" && terminal.status === "interrupted");
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([
    { toolName: "bash", exitCode: 0, legacy: false },
    { toolName: "powershell", exitCode: 2, legacy: false },
    { toolName: "bash", exitCode: 1, legacy: true },
  ])(
    "normalizes $toolName command results (exit=$exitCode legacy=$legacy)",
    ({ toolName, exitCode, legacy }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        const { takeEvent } = yield* openTurn(fake);
        yield* fake.emit({
          type: "tool_execution_start",
          toolCallId: "shell-call",
          toolName,
          args: { command: "echo hello" },
        });
        yield* takeEvent(
          (e) => e.type === "turn_item.updated" && e.turnItem.type === "command_execution",
        );
        yield* fake.emit({
          type: "tool_execution_update",
          toolCallId: "shell-call",
          toolName,
          partialResult: { content: [{ type: "text", text: "hel" }] },
        });
        yield* fake.emit({
          type: "tool_execution_update",
          toolCallId: "shell-call",
          toolName,
          partialResult: { content: [{ type: "text", text: "hello" }] },
        });
        yield* fake.emit({
          type: "tool_execution_end",
          toolCallId: "shell-call",
          toolName,
          isError: exitCode !== 0,
          result: {
            content: [{ type: "text", text: "hello" }],
            details: { exitCode: legacy ? exitCode : 99 },
            ...(legacy ? {} : { structuredContent: { exit_code: exitCode } }),
          },
        });
        const chunks: Array<string> = [];
        let completed: ProviderAdapter.ProviderAdapterV2Event;
        while (true) {
          completed = yield* takeEvent(
            (e) =>
              e.type === "command_output.delta" ||
              (e.type === "turn_item.updated" && e.turnItem.type === "command_execution"),
          );
          if (completed.type !== "command_output.delta") break;
          chunks.push(completed.chunk);
        }
        assert.deepStrictEqual(chunks, ["hel", "lo"]);
        assert.isTrue(
          completed.type === "turn_item.updated" &&
            completed.turnItem.type === "command_execution" &&
            completed.turnItem.exitCode === exitCode &&
            completed.turnItem.status === (exitCode === 0 ? "completed" : "failed"),
        );
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("remembers session approvals only for identical confirmation content", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openRuntime(fake);
      yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .pi/extensions.",
      });
      const pending = yield* takeEvent(
        (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending",
      );
      if (pending.type !== "runtime_request.updated") return;
      yield* runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        decision: "acceptForSession",
      });
      assert.deepInclude(yield* fake.takeRequest("extension_ui_response"), {
        id: "ui-trust",
        confirmed: true,
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-trust-again",
        method: "confirm",
        title: "Run project extensions?",
        message: "This project has .pi/extensions.",
      });
      assert.equal((yield* fake.takeRequest("extension_ui_response"))["id"], "ui-trust-again");
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-other",
        method: "confirm",
        title: "Run project extensions?",
        message: "A different project.",
      });
      const other = yield* takeEvent(
        (e) => e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending",
      );
      assert.isTrue(
        other.type === "runtime_request.updated" &&
          other.runtimeRequest.nativeRequestRef?.nativeId === "ui-other",
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("renders ask_user_question selects and classifies edit approvals", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, takeEvent } = yield* openTurn(fake);
      yield* fake.emit({
        type: "tool_execution_start",
        toolCallId: "ask-call",
        toolName: "ask_user_question",
        args: {
          questions: [
            {
              header: "Area",
              question: "Which area?",
              options: [
                { label: "Docker", description: "Compose" },
                { label: "Home", description: "YAML" },
              ],
            },
          ],
        },
      });
      yield* fake.emit({
        type: "extension_ui_request",
        id: "ui-ask",
        method: "select",
        title: "[Area] Which area?",
        options: ["1. Docker — Compose", "2. Home — YAML", "3. Type something."],
      });
      const event = yield* takeEvent(
        (e) => e.type === "turn_item.updated" && e.turnItem.type === "user_input_request",
      );
      if (event.type !== "turn_item.updated" || event.turnItem.type !== "user_input_request")
        return assert.fail("expected user_input_request");
      const question = decodeUserInputQuestions(event.turnItem.questions)[0]!;
      yield* runtime.respondToRuntimeRequest({
        requestId: event.turnItem.requestId,
        answers: { [question.id]: question.options[0]!.value },
      });
      assert.equal(
        (yield* fake.takeRequest("extension_ui_response"))["value"],
        "1. Docker — Compose",
      );
      for (const [id, title, kind] of [
        ["ui-edit", "Allow edit?", "file-change"],
        ["ui-bash", "Allow bash?", "command"],
      ] as const) {
        yield* fake.emit({ type: "extension_ui_request", id, method: "confirm", title });
        const item = yield* takeEvent(
          (e) => e.type === "turn_item.updated" && e.turnItem.type === "approval_request",
        );
        assert.isTrue(
          item.type === "turn_item.updated" &&
            item.turnItem.type === "approval_request" &&
            item.turnItem.requestKind === kind,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("reads a thread snapshot from pi's active branch", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime } = yield* openRuntime(fake);
      const providerThread = yield* runtime.ensureThread({
        threadId: THREAD_ID,
        modelSelection: modelSelection("default"),
        runtimePolicy,
      });
      fake.queueMessages({
        messages: [
          { role: "user", content: "hello pi", timestamp: 1700000000000 },
          {
            role: "assistant",
            content: [{ type: "text", text: "hello back" }],
            timestamp: 1700000001000,
          },
          { role: "toolResult", content: [] },
        ],
      });
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      assert.deepEqual(
        snapshot.messages.map((m) => [m.role, m.text]),
        [
          ["user", "hello pi"],
          ["assistant", "hello back"],
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("tracks auto-retry progress through final failure", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { takeEvent } = yield* openTurn(fake);
      yield* fake.emit({ type: "agent_start" });
      yield* fake.emit({ type: "agent_end", messages: [], willRetry: true });
      yield* fake.emit({
        type: "auto_retry_start",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 3_000,
        errorMessage: "529 overloaded",
      });
      const first = yield* takeEvent(
        (e) => e.type === "turn_item.updated" && e.turnItem.type === "error",
      );
      yield* fake.emit({
        type: "auto_retry_end",
        success: false,
        attempt: 3,
        finalError: "529 overloaded",
      });
      const failed = yield* takeEvent(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.type === "error" &&
          e.turnItem.status === "failed",
      );
      assert.isTrue(
        first.type === "turn_item.updated" &&
          failed.type === "turn_item.updated" &&
          failed.turnItem.id === first.turnItem.id,
      );
      yield* fake.emit({ type: "agent_settled" });
      const terminal = yield* takeEvent((e) => e.type === "turn.terminal");
      assert.isTrue(
        terminal.type === "turn.terminal" &&
          terminal.status === "failed" &&
          terminal.retry?.attempt === 3 &&
          terminal.retry.maxAttempts === 3,
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect("holds a steer until Pi accepts it after compaction", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakePi;
      const { runtime, providerThread, takeEvent } = yield* openTurn(fake);
      const running = yield* takeEvent(
        (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "running",
      );
      const providerTurnId =
        running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
      yield* fake.emit({ type: "agent_start" });
      fake.queueState({ isStreaming: false, isCompacting: true, pendingMessageCount: 0 });
      yield* fake.emit({ type: "agent_settled" });
      yield* fake.takeRequest("get_state");
      fake.setCompacting(true);
      yield* fake.emit({ type: "compaction_start", reason: "manual" });
      yield* takeEvent((e) => e.type === "turn_item.updated" && e.turnItem.type === "compaction");
      const messageId = MessageId.make("message:steer-during-compaction");
      const held = yield* runtime.steerTurn({
        threadId: THREAD_ID,
        runId: RunId.make("run:thread-pi-test:1"),
        providerThread,
        providerTurnId: providerTurnId!,
        message: {
          messageId,
          text: "Steer during compaction",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.deepEqual(held, { delivery: "held" });
      assert.deepInclude(yield* takeEvent((e) => e.type === "steer.updated"), {
        messageId,
        status: "pending",
      });
      fake.setCompacting(false);
      fake.deferNextLifecycle("prompt");
      yield* fake.emit({
        type: "compaction_end",
        reason: "manual",
        result: { summary: "smaller", tokensBefore: 10_000, estimatedTokensAfter: 2_000 },
        aborted: false,
        willRetry: false,
      });
      const delivered = yield* fake.takeRequest("prompt");
      assert.equal(delivered["message"], "Steer during compaction");
      yield* fake.emit({ type: "response", command: "prompt", id: delivered["id"], success: true });
      assert.deepInclude(yield* takeEvent((e) => e.type === "steer.updated"), {
        messageId,
        status: "completed",
      });
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.effect.each([{ status: "completed" as const }, { status: "cancelled" as const }])(
    "reports a queued steer unread until settled ($status)",
    ({ status }) =>
      Effect.gen(function* () {
        const fake = yield* makeFakePi;
        fake.setClearQueue({ steering: ["Steer behind a command"], followUp: [] });
        fake.setStreaming(false);
        const { runtime, providerThread, takeEvent } = yield* openTurn(fake);
        const running = yield* takeEvent(
          (e) => e.type === "provider_turn.updated" && e.providerTurn.status === "running",
        );
        const providerTurnId =
          running.type === "provider_turn.updated" ? running.providerTurn.id : undefined;
        fake.setStreaming(true);
        yield* fake.emit({ type: "agent_start" });
        const messageId = "message:queued-steer" as never;
        const offered = yield* runtime.steerTurn({
          threadId: THREAD_ID,
          runId: RunId.make("run:thread-pi-test:1"),
          providerThread,
          providerTurnId: providerTurnId!,
          message: {
            messageId,
            text: "Steer behind a command",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        assert.deepEqual(offered, { delivery: "pending" });
        assert.deepInclude(yield* takeEvent((e) => e.type === "steer.updated"), {
          messageId,
          status: "pending",
        });
        if (status === "completed")
          yield* fake.emit({ type: "message_start", message: { role: "user" } });
        else {
          yield* runtime.interruptTurn({ providerThread, providerTurnId: providerTurnId! });
          yield* fake.takeRequest("abort");
          fake.setStreaming(false);
          yield* fake.emit({ type: "agent_settled", aborted: true });
        }
        assert.deepInclude(yield* takeEvent((e) => e.type === "steer.updated"), {
          messageId,
          status,
        });
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});

describe("PiRpc framing", () => {
  it.effect("reassembles records and warns when dropping oversized records", () => {
    const warnings: Array<ReadonlyArray<unknown>> = [];
    const warned = Deferred.makeUnsafe<void>();
    const logCapture = Logger.make<unknown, void>(({ logLevel, message }) => {
      if (logLevel === "Warn" && Array.isArray(message)) {
        warnings.push(message);
        Deferred.doneUnsafe(warned, Effect.void);
      }
    });
    return Effect.gen(function* () {
      const stdout = yield* Queue.unbounded<Uint8Array>();
      const requested = yield* Deferred.make<void>();
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(FAKE_PID),
            exitCode: Effect.never,
            exitStatus: Effect.never,
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.forEach(() => Deferred.succeed(requested, undefined)),
            stdout: Stream.fromQueue(stdout),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const push = (text: string) =>
        Queue.offer(stdout, new TextEncoder().encode(text)).pipe(Effect.asVoid);
      yield* push('{"type":"agent_');
      yield* push('start"}\r\n{"type":"agent_settled"}\nnot json\n{"type":"queue_update"}\n');
      const listing = yield* connection
        .request({ type: "get_entries" }, 15_000)
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(requested);
      const head =
        '{"id":"che-0","type":"response","command":"get_entries","success":true,"data":{"text":"';
      yield* push(head);
      const chunk = new TextEncoder().encode("x".repeat(8 * 1024 * 1024));
      for (let i = 0; i < 32; i++) yield* Queue.offer(stdout, chunk);
      yield* Deferred.await(warned);
      yield* push('"}}\n{"type":"after_oversized"}\n');
      assert.equal((yield* Queue.take(connection.events))["type"], "agent_start");
      assert.equal((yield* Queue.take(connection.events))["type"], "agent_settled");
      assert.equal((yield* Queue.take(connection.events))["type"], "queue_update");
      assert.equal((yield* Queue.take(connection.events))["type"], "after_oversized");
      yield* TestClock.adjust(Duration.millis(15_000));
      const exit = yield* Fiber.join(listing);
      assert.isTrue(Exit.isFailure(exit));
      assert.notInstanceOf(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined,
        PiRpcTimeoutError,
      );
      assert.lengthOf(warnings, 1);
      assert.deepEqual(warnings[0], [
        "Dropping oversized pi stdout record.",
        { recordLength: head.length + 28 * chunk.length, maxRecordLength: 232084864 },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(NodeServices.layer, Logger.layer([logCapture], { mergeWithExisting: false })),
      ),
    );
  });
});

describe("PiRpc early process exit", () => {
  it.effect("reports a nonzero exit code without leaking stderr secrets", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(FAKE_PID),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
            isRunning: Effect.succeed(true),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.empty,
            stderr: Stream.fromIterable([new TextEncoder().encode("API_KEY=super-secret\n")]),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
      const connection = yield* makePiRpcConnection({
        command: "pi",
        args: ["--mode", "rpc"],
        cwd: undefined,
        env: {},
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const error = yield* Queue.take(connection.events).pipe(Effect.flip);
      assert.equal(error._tag, "PiRpcError");
      assert.equal(error.operation, "read");
      assert.equal(error.detail, "pi process exited with code 1");
      assert.notInclude(error.message, "API_KEY");
      assert.notInclude(error.message, "super-secret");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("PiRpc teardown", () => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "returns once the pi process group exits instead of waiting out the grace",
    () =>
      Effect.gen(function* () {
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const childExit = yield* Deferred.make<
          ChildProcessSpawner.ExitCode,
          PlatformError.PlatformError
        >();
        const spawner = ChildProcessSpawner.make((command) =>
          realSpawner
            .spawn(command)
            .pipe(
              Effect.tap((handle) =>
                handle.exitCode.pipe(Deferred.into(childExit), Effect.forkDetach),
              ),
            ),
        );
        const scope = yield* Scope.make();
        const connection = yield* makePiRpcConnection({
          command: process.execPath,
          args: [
            "-e",
            'process.on("SIGTERM",()=>process.exit(0));process.stdin.resume();' +
              'process.stdout.write(\'{"type":"ready"}\\n\');',
          ],
          cwd: undefined,
          env: {},
        }).pipe(
          Scope.provide(scope),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        assert.equal((yield* Queue.take(connection.events))["type"], "ready");
        const closing = yield* Scope.close(scope, Exit.void).pipe(Effect.forkChild);
        yield* Deferred.await(childExit);
        yield* TestClock.adjust(Duration.millis(999));
        const closedBeforeGrace = closing.pollUnsafe() !== undefined;
        yield* TestClock.adjust(Duration.seconds(1));
        yield* Fiber.join(closing);
        assert.isTrue(closedBeforeGrace);
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
