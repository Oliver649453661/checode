import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatFileAttachment,
  EnvironmentId,
  MessageId,
  type OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import type * as AcpSessionRuntime from "@cheche/provider-acp/server/AcpSessionRuntime";
import { makeAcpAdapterV2 } from "@cheche/provider-acp/server/adapter";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import { resolveSelfInvocation } from "@cheche/shared/nodeRuntime";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@cheche/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import {
  type AntigravityAdapterV2Options,
  type AntigravityAdapterV2RuntimeInput,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "./AntigravityAdapterV2.ts";

type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];

const MOCK_AGENT_URL = new URL("../../../scripts/acp-mock-agent.ts", import.meta.url);
const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

const flavor = makeAntigravityAcpAdapterFlavor({
  instanceId: ProviderInstanceId.make("antigravity-test"),
  random: undefined as never,
  fileSystem: undefined as never,
  path: undefined as never,
  host: undefined as never,
  selfInvocation: undefined as never,
  makeRuntime: () => Effect.die(new Error("not spawned in this test")),
  withProcess: (_stop, task) => task,
  defaultModel: Effect.undefined,
});

const brainDir = (path: Path.Path, profile: string, conversationId: string, kind: string) =>
  path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);

const writeBrainFile = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
  name: string,
  body: string,
) =>
  fileSystem
    .makeDirectory(directory, { recursive: true })
    .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));

const writeBrainJson = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  profile: string,
  conversationId: string,
  kind: string,
  name: string,
  value: unknown,
) =>
  writeBrainFile(
    fileSystem,
    path,
    brainDir(path, profile, conversationId, kind),
    name,
    JSON.stringify(value),
  );

const writeTranscript = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  profile: string,
  conversationId: string,
  lines: ReadonlyArray<unknown>,
) =>
  writeBrainFile(
    fileSystem,
    path,
    brainDir(path, profile, conversationId, "logs"),
    "transcript.jsonl",
    `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
  );

const writeSwarmMembers = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  profile: string,
  workerId: string,
  workerRole: string,
  wakeMode: "working" | "mentions",
) =>
  writeBrainJson(fileSystem, path, profile, "mock-session-1", "swarm", "members.json", {
    title: "Swarm",
    members: {
      coordinator: {
        conversation_id: "mock-session-1",
        role: "coordinator",
        wake_mode: "mentions",
      },
      [workerRole]: {
        conversation_id: workerId,
        role: "worker",
        desired_state: "RUNNING",
        phase: "RUNNING",
        wake_mode: wakeMode,
      },
    },
  });

const writeStepRow = (
  databasePath: string,
  stepType: number,
  status: number,
  payload: Uint8Array,
  options?: { readonly idx?: number; readonly withFormat?: boolean },
) => {
  const database = new NodeSqlite.DatabaseSync(databasePath);
  try {
    database.exec(
      options?.withFormat === true
        ? "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)"
        : "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
    );
    if (options?.withFormat === true) {
      database
        .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
        .run(options.idx ?? 0, stepType, status, 0, payload);
    } else {
      database
        .prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)")
        .run(stepType, status, payload);
    }
  } finally {
    database.close();
  }
};

const writePlannerStep = (
  databasePath: string,
  index: number,
  options?: { readonly status?: number; readonly withToolCall?: boolean },
) => {
  const varint = (value: number) => {
    const bytes: number[] = [];
    let remaining = value;
    do {
      let byte = remaining & 0x7f;
      remaining >>>= 7;
      if (remaining > 0) byte |= 0x80;
      bytes.push(byte);
    } while (remaining > 0);
    return Buffer.from(bytes);
  };
  const protoField = (field: number, body: Uint8Array) =>
    Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
  const body =
    options?.withToolCall === true
      ? Buffer.concat([
          protoField(1, Buffer.from("Running tool.")),
          protoField(7, protoField(1, Buffer.from("call_1"))),
        ])
      : protoField(1, Buffer.from("Recovered reply."));
  writeStepRow(databasePath, 15, options?.status ?? 3, protoField(20, body), {
    idx: index,
    withFormat: true,
  });
};

const policyFor = (
  cwd: string,
  overrides: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {},
) =>
  ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd,
    ...overrides,
  });

const makeAgyRuntimeFactory = Effect.fn("makeAgyRuntimeFactory")(function* (options?: {
  readonly env?: Record<string, string>;
  readonly mapRuntime?: (
    runtime: RuntimeService,
    input: AntigravityAdapterV2RuntimeInput,
  ) => RuntimeService;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const mockAgentPath = yield* path.fromFileUrl(MOCK_AGENT_URL);
  return (input: AntigravityAdapterV2RuntimeInput) =>
    makeAntigravityAcpRuntime({
      ...input,
      childProcessSpawner,
      spawn: {
        command: process.execPath,
        args: [mockAgentPath],
        cwd: input.cwd,
        env: { Che_ACP_ANTIGRAVITY: "1", ...options?.env },
      },
    }).pipe(
      Effect.provideService(SecureRandom.SecureRandom, crypto),
      Effect.map((runtime) =>
        options?.mapRuntime === undefined ? runtime : options.mapRuntime(runtime, input),
      ),
    );
});

const openAgySession = Effect.fn("openAgySession")(function* (input: {
  readonly name: string;
  readonly cwd?: string;
  readonly env?: Record<string, string>;
  readonly profileDirectory?: string;
  readonly initialNativeThreadId?: string;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly modelOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly supportsNativeGoals?: AntigravityAdapterV2Options["supportsNativeGoals"];
  readonly onSessionEvent?: AntigravityAdapterV2Options["onSessionEvent"];
  readonly withProcess?: AntigravityAdapterV2Options["withProcess"];
  readonly mapRuntime?: (
    runtime: RuntimeService,
    runtimeInput: AntigravityAdapterV2RuntimeInput,
  ) => RuntimeService;
}) {
  const instanceId = ProviderInstanceId.make(`antigravity-${input.name}-test`);
  const threadId = ThreadId.make(`thread-antigravity-${input.name}`);
  const modelSelection = {
    instanceId,
    model: "gemini-test-low",
    ...(input.modelOptions === undefined ? {} : { options: input.modelOptions }),
  };
  const runtimePolicy = input.runtimePolicy ?? policyFor(input.cwd ?? process.cwd());
  const makeRuntime = yield* makeAgyRuntimeFactory({
    ...(input.env === undefined ? {} : { env: input.env }),
    ...(input.mapRuntime === undefined ? {} : { mapRuntime: input.mapRuntime }),
  });
  const adapter = yield* makeAntigravityAdapterV2({
    instanceId,
    selfInvocation: yield* resolveSelfInvocation(),
    makeRuntime,
    withProcess: input.withProcess ?? ((_stop, task) => task),
    defaultModel: Effect.undefined,
    ...(input.profileDirectory === undefined ? {} : { profileDirectory: input.profileDirectory }),
    ...(input.supportsNativeGoals === undefined
      ? {}
      : { supportsNativeGoals: input.supportsNativeGoals }),
    ...(input.onSessionEvent === undefined ? {} : { onSessionEvent: input.onSessionEvent }),
  });
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`provider-session-antigravity-${input.name}`),
    modelSelection,
    runtimePolicy,
    ...(input.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: input.initialNativeThreadId }),
  });
  const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const now = yield* DateTime.now;
  const startTurn = (ordinal = 1, override?: Partial<ProviderAdapter.ProviderAdapterV2TurnInput>) =>
    session.startTurn({
      ...makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        modelSelection,
        runtimePolicy,
        now,
        ordinal,
      }),
      ...override,
    });
  const nextTerminal = () =>
    Stream.fromQueue(events).pipe(
      Stream.filter((event) => event.type === "turn.terminal"),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
    );
  const collectTurn = () =>
    Stream.fromQueue(events).pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
      Effect.map((collected) => Array.from(collected)),
    );
  return {
    adapter,
    session,
    providerThread,
    instanceId,
    threadId,
    modelSelection,
    runtimePolicy,
    events,
    now,
    startTurn,
    nextTerminal,
    collectTurn,
  };
});

const readRequests = (fileSystem: FileSystem.FileSystem, requestLog: string) =>
  fileSystem.readFileString(requestLog).pipe(
    Effect.map((content) =>
      content
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> }),
    ),
  );

describe("AntigravityAdapterV2 flavor", () => {
  it("relays one provider session grant without guessing among remembered choices", () => {
    const once = { optionId: "once", name: "Allow once", kind: "allow_once" as const };
    const session = {
      optionId: "session",
      name: "Allow for this thread",
      kind: "allow_always" as const,
    };
    const choices = (options: EffectAcpSchema.RequestPermissionRequest["options"]) =>
      flavor
        .approvalOptions?.({
          sessionId: "worker",
          toolCall: { toolCallId: "command", kind: "execute", title: "Run tests" },
          options,
        })
        .map((option) => option.decision);
    assert.deepEqual(choices([once, session]), ["accept", "acceptForSession", "cancel"]);
    assert.deepEqual(choices([once, session, { ...session, optionId: "other" }]), [
      "accept",
      "cancel",
    ]);
  });

  it("keeps a successful subagent launch running until the parent turn becomes idle", () => {
    const batch = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:4",
      title: "Running start_subagent",
      kind: "other",
      status: "completed",
      data: { rawOutput: "Started two agents." },
    });
    assert.equal(batch?.status, "running");
    assert.equal(batch?.prompt, "Started two agents.");
    assert.isNull(batch?.result);
    assert.isTrue(flavor.subagentsIdleOnTurnCompletion);

    const launch = flavor.extractSubagentUpdate?.({
      toolCallId: "35bea692fa95447fbdae6333fec5515f",
      title: "Run invoke_subagent?",
      kind: "other",
      status: "pending",
      data: {
        rawInput: {
          Subagents: [{ TypeName: "research", Role: "Readme Reader", Prompt: "Read README.md" }],
        },
      },
    });
    assert.equal(launch?.title, "Readme Reader");
    assert.equal(launch?.prompt, "Read README.md");

    const single = flavor.extractSubagentUpdate?.({
      toolCallId: "call_16976942396429577770",
      title: "Run invoke_subagent",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Read README.md" },
      },
    });
    assert.equal(single?.status, "running");
    assert.equal(single?.title, "Codebase Researcher");
    assert.equal(single?.prompt, "Read README.md");
  });

  it("routes interaction_* permission requests to the question card", () => {
    const req = (toolCallId: string, options: ReadonlyArray<EffectAcpSchema.PermissionOption>) => ({
      sessionId: "session-1",
      options,
      toolCall: { toolCallId, title: "Which branch?" },
    });
    const question = flavor.extractPermissionQuestion?.(
      req("interaction_1", [
        { optionId: "main", name: "main", kind: "allow_once" },
        { optionId: "dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.deepEqual(
      question?.question.options.map((option) => option.label),
      ["main", "dev"],
    );
    assert.deepEqual(question?.respond({ interaction_1: "dev" }), {
      outcome: { outcome: "selected", optionId: "dev" },
    });
    assert.isUndefined(question?.respond({ interaction_1: "nope" }));
    assert.isUndefined(
      flavor.extractPermissionQuestion?.(
        req("tool_1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
      ),
    );
  });
});

describe("AntigravityAdapterV2 compaction", () => {
  it.live.each([
    { nativeGoals: true, compact: false },
    { nativeGoals: false, compact: true },
  ])(
    "negotiates native goals ($nativeGoals) and advertised compaction ($compact)",
    ({ nativeGoals, compact }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-ag-compact-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const instanceId = ProviderInstanceId.make("antigravity-compaction-test");
        const goalSupport = yield* Ref.make(false);
        const startupMilestone = yield* Deferred.make<void>();
        const consumeStartupCommands = yield* Deferred.make<void>();
        const workspaceCommands = yield* Ref.make<{
          readonly names: ReadonlyArray<string>;
          readonly cwd: string;
        } | null>(null);
        const makeRuntime = yield* makeAgyRuntimeFactory({
          env: {
            Che_ACP_AVAILABLE_COMMANDS: compact ? "compact" : "",
            Che_ACP_REQUEST_LOG_PATH: requestLog,
          },
          mapRuntime: (runtime) => ({
            ...runtime,
            drainEvents: Deferred.succeed(startupMilestone, undefined).pipe(
              Effect.andThen(runtime.drainEvents),
            ),
          }),
        });
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          supportsNativeGoals: Ref.get(goalSupport).pipe(
            Effect.tap(() => Deferred.succeed(startupMilestone, undefined)),
          ),
          onSessionEvent: (event, cwd) =>
            event._tag === "AvailableCommandsUpdated"
              ? Deferred.await(consumeStartupCommands).pipe(
                  Effect.andThen(Ref.set(goalSupport, nativeGoals)),
                  Effect.andThen(
                    Ref.set(workspaceCommands, {
                      names: event.availableCommands.map((c) => c.name),
                      cwd,
                    }),
                  ),
                )
              : Effect.void,
        });
        const threadId = ThreadId.make("thread-antigravity-compaction");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = policyFor(process.cwd());
        const opening = yield* adapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-antigravity-compaction"),
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(startupMilestone);
        yield* Deferred.succeed(consumeStartupCommands, undefined);
        const session = yield* Fiber.join(opening);
        assert.deepEqual(yield* Ref.get(workspaceCommands), {
          names: compact ? ["compact"] : ["plan", "logout"],
          cwd: process.cwd(),
        });
        assert.equal(session.providerSession.capabilities.turns.supportsNativeGoals, nativeGoals);
        assert.equal((yield* adapter.getCapabilities()).turns.supportsNativeGoals, nativeGoals);
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Compact the conversation.",
        });
        if (compact) {
          yield* session.compactThread!(turnInput);
          const events = yield* session.events.pipe(
            Stream.takeUntil((e) => e.type === "turn.terminal"),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (e) =>
                e.type === "turn_item.updated" &&
                e.turnItem.type === "compaction" &&
                e.turnItem.status === "completed",
            ),
          );
        } else {
          const error = yield* session.compactThread!(turnInput).pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        }
        const prompts = (yield* readRequests(fileSystem, requestLog))
          .filter((request) => request.method === "session/prompt")
          .map((request) => request.params?.prompt);
        assert.deepEqual(prompts, compact ? [[{ type: "text", text: "/compact" }]] : []);

        const goalEvents = yield* session.events.pipe(
          Stream.takeUntil((e) => e.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* session.startTurn({
          ...turnInput,
          message: { ...turnInput.message, text: "/goal Count to 3" },
        });
        const goals = Array.from(yield* Fiber.join(goalEvents)).flatMap((e) =>
          e.type === "provider_thread.updated" && e.providerThread.goal !== undefined
            ? [e.providerThread.goal]
            : [],
        );
        assert.deepEqual(
          goals,
          nativeGoals ? [{ objective: "Count to 3", status: "active" }, null] : [],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 profile MCP wait", () => {
  it.effect("Stop during the wait settles the prompt without sending it to agy", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      yield* writeBrainFile(
        fileSystem,
        path,
        path.join(profileDirectory, "config"),
        "mcp_config.json",
        '{"mcpServers":{"slow":{"command":"x"}}}',
      );
      const calls: Array<string> = [];
      const inner = {
        prompt: () =>
          Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
        cancel: Effect.sync(() => void calls.push("cancel")),
      } as unknown as RuntimeService;
      const localFlavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-mcp-wait-test"),
        random: undefined as never,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.succeed(inner),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* localFlavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof localFlavor.makeRuntime>[0]);
      const dispatched = yield* Deferred.make<void>();
      const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }, { dispatched }), {
        startImmediately: true,
      });
      yield* runtime.cancel;
      assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
      assert.isTrue(yield* Deferred.isDone(dispatched));
      assert.deepEqual(calls, ["cancel"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 session open", () => {
  it.effect.each([
    {
      name: "browser sign-in",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
        cause: undefined,
      }),
      requiresSignIn: true,
    },
    {
      name: "ACP authentication required",
      cause: EffectAcpErrors.AcpRequestError.authRequired(),
      requiresSignIn: true,
    },
    {
      name: "transport failure",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: "Connection closed",
        cause: undefined,
      }),
      requiresSignIn: undefined,
    },
  ] as const)("classifies $name during session open", ({ cause, requiresSignIn }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-sign-in-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: () => Effect.fail(cause),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const error = yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-antigravity-sign-in"),
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-sign-in"),
          modelSelection: { instanceId, model: "gemini-test-low" },
          runtimePolicy: policyFor(process.cwd()),
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn,
        requiresSignIn,
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
      const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-antigravity-log-" });
      const requestLog = path.join(logs, "requests.ndjson");
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "che-antigravity-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "che-antigravity-outside-",
      });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      yield* openAgySession({
        name: "containment",
        cwd: workspace,
        env: { Che_ACP_REQUEST_LOG_PATH: requestLog },
        mapRuntime: (runtime) => ({
          ...runtime,
          handleReadTextFile: (handler) =>
            Effect.sync(() => void (readTextFile = handler)).pipe(
              Effect.andThen(runtime.handleReadTextFile(handler)),
            ),
          handleWriteTextFile: (handler) =>
            Effect.sync(() => void (writeTextFile = handler)).pipe(
              Effect.andThen(runtime.handleWriteTextFile(handler)),
            ),
        }),
      });
      const requests = yield* readRequests(fileSystem, requestLog);
      const initialize = requests.find((request) => request.method === "initialize");
      assert.isUndefined(
        requests.find((request) => request.method === "session/new")?.params?.additionalDirectories,
      );
      assert.deepEqual(
        (initialize?.params?.clientCapabilities as { fs?: unknown } | undefined)?.fs,
        { readTextFile: true, writeTextFile: false },
      );
      assert.equal(
        (initialize?.params?.clientInfo as { name?: string } | undefined)?.name,
        "che-code",
      );
      assert.isUndefined(writeTextFile);
      if (readTextFile === undefined)
        return yield* Effect.die(new Error("Antigravity sessions must serve client file reads"));
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");

      assert.equal(
        (yield* readTextFile({ sessionId: "mock-session-1", path: attachment }, context)).content,
        "pasted",
      );
      const binaryPath = path.join(workspace, "data.bin");
      yield* fileSystem.writeFile(binaryPath, new Uint8Array([0x61, 0, 0x62]));
      assert.propertyVal(
        yield* readTextFile({ sessionId: "mock-session-1", path: binaryPath }, context).pipe(
          Effect.flip,
        ),
        "code",
        -32602,
      );
      assert.isTrue(
        Exit.isFailure(
          yield* readTextFile({ sessionId: "mock-session-1", path: outsideFile }, context).pipe(
            Effect.exit,
          ),
        ),
      );

      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      assert.isTrue(
        Exit.isFailure(
          yield* readTextFile({ sessionId: "mock-session-1", path: linkPath }, context).pipe(
            Effect.exit,
          ),
        ),
      );

      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      assert.equal(
        (yield* readTextFile({ sessionId: "mock-session-1", path: insideLink }, context)).content,
        "inside",
      );
      assert.equal(
        (yield* readTextFile(
          { sessionId: "mock-session-1", path: path.join("src", "inside.ts") },
          context,
        )).content,
        "inside",
      );
      assert.isTrue(
        Exit.isFailure(
          yield* readTextFile(
            { sessionId: "mock-session-1", path: path.relative(workspace, outsideFile) },
            context,
          ).pipe(Effect.exit),
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = host.resolveAttachmentPath(document)!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");

      const opened = yield* openAgySession({
        name: "workspace-change",
        cwd: workspaceA,
        env: { Che_ACP_HANG_PROMPT_FOREVER: "1" },
        mapRuntime: (runtime) => ({
          ...runtime,
          prompt: (request) =>
            Deferred.succeed(promptReceived, request).pipe(Effect.andThen(runtime.prompt(request))),
          start: () =>
            runtime.start().pipe(
              Effect.map((started) => ({
                ...started,
                initializeResult: {
                  ...started.initializeResult,
                  agentCapabilities: {
                    ...started.initializeResult.agentCapabilities,
                    promptCapabilities: { image: true, audio: true, embeddedContext: true },
                  },
                },
              })),
            ),
          handleReadTextFile: (handler) =>
            Effect.sync(() => void (readTextFile = handler)).pipe(
              Effect.andThen(runtime.handleReadTextFile(handler)),
            ),
        }),
      });
      yield* opened
        .startTurn(1, {
          runtimePolicy: policyFor(workspaceB),
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("msg-ws-change"),
            text: "read b.txt",
            attachments: [document],
          },
        })
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(opened.events).pipe(
        Stream.filter((e) => e.type === "provider_turn.updated"),
        Stream.runHead,
      );
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((b) => b.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
            size: 8,
          },
        ],
      );
      if (readTextFile === undefined)
        return yield* Effect.die(new Error("Antigravity sessions must serve client file requests"));
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      assert.equal(
        (yield* readTextFile(
          { sessionId: "mock-session-1", path: path.join(workspaceB, "b.txt") },
          context,
        )).content,
        "from b",
      );
      assert.isTrue(
        Exit.isFailure(
          yield* readTextFile(
            { sessionId: "mock-session-1", path: path.join(workspaceA, "a.txt") },
            context,
          ).pipe(Effect.exit),
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("reads the folders the policy adds until they change or are removed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const folderWith = Effect.fn(function* (name: string) {
        const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: `che-ag-${name}-` });
        const file = path.join(folder, "note.txt");
        yield* fileSystem.writeFileString(file, `from ${name}`);
        return { folder, file };
      });
      const primary = yield* folderWith("primary");
      const added = yield* folderWith("added");
      const replacement = yield* folderWith("replacement");
      const linkTarget = yield* folderWith("link-target");
      const unrelated = yield* folderWith("unrelated");
      const linkedFolder = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-ag-links-" }),
        "linked",
      );
      yield* fileSystem.symlink(linkTarget.folder, linkedFolder);
      const escapingLink = path.join(added.folder, "escape.txt");
      yield* fileSystem.symlink(unrelated.file, escapingLink);

      const withRoots = (extraRoots: ReadonlyArray<string>) =>
        policyFor(
          primary.folder,
          extraRoots.length === 0
            ? {}
            : {
                workspace: {
                  folders: extraRoots.map((folder) => ({
                    name: path.basename(folder),
                    path: folder,
                    isGitRepository: false,
                  })),
                  extraRoots,
                },
              },
        );
      const opened = yield* openAgySession({
        name: "added-folders",
        runtimePolicy: withRoots([added.folder, linkedFolder]),
        mapRuntime: (runtime) => ({
          ...runtime,
          handleReadTextFile: (handler) =>
            Effect.sync(() => void (readTextFile = handler)).pipe(
              Effect.andThen(runtime.handleReadTextFile(handler)),
            ),
        }),
      });
      if (readTextFile === undefined)
        return yield* Effect.die(new Error("Antigravity sessions must serve client file requests"));
      const handleRead = readTextFile;
      const read = (filePath: string) =>
        handleRead(
          { sessionId: "mock-session-1", path: filePath },
          { requestId: "test-read", method: "fs/read_text_file" },
        ).pipe(
          Effect.match({
            onFailure: (error) => error.message,
            onSuccess: (response) => response.content,
          }),
        );
      const outside = (filePath: string) => `Path '${filePath}' is outside the session workspace.`;
      const settleTurnWith = (ordinal: number, extraRoots: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const terminal = yield* opened.nextTerminal().pipe(Effect.forkScoped);
          yield* opened
            .startTurn(ordinal, { runtimePolicy: withRoots(extraRoots) })
            .pipe(Effect.forkScoped);
          yield* Fiber.join(terminal);
        });

      assert.equal(yield* read(added.file), "from added");
      assert.equal(yield* read(path.join(linkedFolder, "note.txt")), "from link-target");
      assert.equal(yield* read(escapingLink), outside(escapingLink));
      assert.equal(yield* read(unrelated.file), outside(unrelated.file));

      yield* settleTurnWith(1, [replacement.folder]);
      assert.equal(yield* read(replacement.file), "from replacement");
      assert.equal(yield* read(added.file), outside(added.file));
      assert.equal(yield* read(linkTarget.file), outside(linkTarget.file));

      yield* settleTurnWith(2, []);
      assert.equal(yield* read(replacement.file), outside(replacement.file));
      assert.equal(yield* read(primary.file), "from primary");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 html_render pages", () => {
  it.effect(
    "recovers html_render pages on omitted output, rejects failures, and configures deferred-proxy",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-antigravity-html-render");
        const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("env-antigravity-html-render"),
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer antigravity-html-render-token",
          browserToolsAvailable: true,
        });
        const page = (name: string) => ({
          attachmentId: `${threadId}-${name}-html`,
          title: "Revenue",
          height: 240,
        });
        const report = {
          html: `<table>${"<tr><td>Row</td></tr>".repeat(500)}</table>`,
          title: "Revenue",
          height: 240,
        };
        const errored = { ...report, html: "<p>Revenue error</p>" };
        const proxied = { html: "<p>Proxied chart</p>", title: "Proxied", height: 300 };
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let capturedMcpServers:
          | {
              readonly stdio: ReadonlyArray<EffectAcpSchema.McpServer>;
              readonly http: ReadonlyArray<EffectAcpSchema.McpServer>;
            }
          | undefined;

        const opened = yield* openAgySession({
          name: "html-render",
          mapRuntime: (runtime, input) => {
            capturedMcpServers = {
              stdio: input.mcpServers ?? [],
              http: input.httpMcpServers ?? [],
            };
            return {
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => void (sessionUpdate = handler)).pipe(
                  Effect.andThen(runtime.handleSessionUpdate(handler)),
                ),
              prompt: () =>
                Effect.gen(function* () {
                  const send = (
                    toolCallId: string,
                    title: string,
                    rawInput: Record<string, unknown>,
                    rawOutput?: unknown,
                  ) =>
                    sessionUpdate!(
                      normalizeAntigravitySessionUpdate({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "tool_call",
                          toolCallId,
                          title,
                          kind: "other",
                          status: "in_progress",
                          rawInput,
                        },
                      }),
                    ).pipe(
                      Effect.andThen(
                        rawOutput === undefined && toolCallId === "published"
                          ? mcpSessions.recordHtmlRender(threadId, report, page("report"))
                          : toolCallId === "error"
                            ? mcpSessions.recordHtmlRender(threadId, errored, page("error"))
                            : mcpSessions.recordHtmlRender(threadId, proxied, page("proxy")),
                      ),
                      Effect.andThen(
                        sessionUpdate!(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update: {
                              sessionUpdate: "tool_call_update",
                              toolCallId,
                              status: "completed",
                              ...(rawOutput === undefined ? {} : { rawOutput }),
                            },
                          }),
                        ),
                      ),
                    );
                  yield* send("published", "Run mcp_che-code_html_render", {
                    ...report,
                    toolSummary: "Render",
                  });
                  yield* send("error", "Running html_render", errored, {
                    result: { isError: true, content: [] },
                  });
                  yield* send("proxy", "Run mcp_che-code_tool_call", {
                    name: "html_render",
                    arguments: proxied,
                  });
                  return { stopReason: "end_turn" as const };
                }),
            };
          },
        });
        yield* opened.startTurn(1);
        const events = yield* opened.collectTurn();
        const tool = (nativeId: string) => {
          const event = events.findLast(
            (e) =>
              e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? {
                status: event.turnItem.status,
                toolName: event.turnItem.toolName,
                page: htmlRenderFromToolItem(event.turnItem),
              }
            : undefined;
        };
        assert.deepEqual(tool("published"), {
          status: "completed",
          toolName: "che-code.html_render",
          page: page("report"),
        });
        assert.deepEqual(tool("error"), {
          status: "completed",
          toolName: "che-code.html_render",
          page: undefined,
        });
        assert.deepEqual(tool("proxy"), {
          status: "completed",
          toolName: "che-code.html_render",
          page: page("proxy"),
        });
        assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, report), undefined);
        assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, errored), undefined);
        const stdioServer = capturedMcpServers?.stdio[0];
        const httpServer = capturedMcpServers?.http[0];
        const stdioEnv =
          stdioServer !== undefined && !("type" in stdioServer) ? (stdioServer.env ?? []) : [];
        const httpHeaders =
          httpServer !== undefined &&
          "type" in httpServer &&
          httpServer.type === "http" &&
          Array.isArray(httpServer.headers)
            ? httpServer.headers
            : [];
        assert.isTrue(
          stdioEnv.some(
            (e) => e.name === "Che_ACP_MCP_TOOL_EXPOSURE" && e.value === "deferred-proxy",
          ),
        );
        assert.isTrue(
          httpHeaders.some(
            (e) =>
              typeof e === "object" &&
              e !== null &&
              "name" in e &&
              e.name === "che-tool-exposure" &&
              "value" in e &&
              e.value === "deferred-proxy",
          ),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recovers Che MCP tool results across omitted outputs, errors, sibling failures, epochs, and image bounds",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const threadId = ThreadId.make("thread-antigravity-mcp-result");
        const instanceId = ProviderInstanceId.make("antigravity-mcp-result-test");
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let promptIndex = 0;
        let turn1Epoch = 0;
        const statusUpdate = "### Current Status\n\nAll checks are passing.";
        const unfinishedText = "Still running when turn ended.";
        const largeShot = "A".repeat(12 * 1024 * 1024);

        const opened = yield* openAgySession({
          name: "mcp-result",
          mapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => void (sessionUpdate = handler)).pipe(
                Effect.andThen(runtime.handleSessionUpdate(handler)),
              ),
            prompt: () =>
              Effect.gen(function* () {
                promptIndex += 1;
                const send = (update: EffectAcpSchema.SessionUpdate) =>
                  sessionUpdate!(
                    normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                  );
                const startTool = (
                  toolCallId: string,
                  toolName: string,
                  rawInput: Record<string, unknown>,
                ) =>
                  send({
                    sessionUpdate: "tool_call",
                    toolCallId,
                    title: `Run mcp_che-code_${toolName}`,
                    kind: "other",
                    status: "in_progress",
                    rawInput,
                  });
                const updateTool = (
                  toolCallId: string,
                  status: "in_progress" | "completed" | "failed",
                  rawOutput?: unknown,
                ) =>
                  send({
                    sessionUpdate: "tool_call_update",
                    toolCallId,
                    status,
                    ...(rawOutput === undefined ? {} : { rawOutput }),
                  });
                const recordSend = (message: string) =>
                  mcpSessions.recordToolResult(
                    threadId,
                    "send_to_user",
                    { message },
                    { sentMessage: message },
                  );

                if (promptIndex === 2) {
                  yield* mcpSessions.recordToolResult(
                    threadId,
                    "send_to_user",
                    { message: unfinishedText },
                    { sentMessage: unfinishedText },
                    { epoch: turn1Epoch },
                  );
                  yield* startTool("turn2-leaked-check", "send_to_user", {
                    message: unfinishedText,
                  });
                  yield* updateTool("turn2-leaked-check", "completed", "Summary of turn 2");
                  return { stopReason: "end_turn" as const };
                }

                turn1Epoch = yield* mcpSessions.toolResultEpoch(threadId);
                yield* startTool("send-empty", "send_to_user", {
                  message: statusUpdate,
                  toolSummary: "Send",
                });
                yield* recordSend(statusUpdate);
                yield* updateTool("send-empty", "completed");
                yield* updateTool("send-empty", "completed", "Summary replay");

                yield* startTool("send-errored", "send_to_user", { message: "Denied" });
                yield* updateTool("send-errored", "completed", {
                  result: {
                    isError: true,
                    structuredContent: { sentMessage: "Denied" },
                    content: [{ type: "text", text: "Denied by policy" }],
                  },
                });
                yield* updateTool("send-errored", "completed", "Summary of denied");

                yield* startTool("send-bare-fail", "send_to_user", { message: "Shared ready" });
                yield* startTool("send-bare-fail-sibling", "send_to_user", {
                  message: "Shared ready",
                });
                yield* recordSend("Shared ready");
                yield* updateTool("send-bare-fail", "failed");
                yield* updateTool("send-bare-fail-sibling", "completed");

                for (const tabId of ["tab-1", "tab-2", "tab-3"]) {
                  yield* startTool(`large-${tabId}`, "preview_snapshot", { tabId });
                  yield* mcpSessions.recordToolResult(
                    threadId,
                    "preview_snapshot",
                    { tabId },
                    { content: [{ type: "image", mimeType: "image/png", data: largeShot }] },
                  );
                  yield* updateTool(`large-${tabId}`, "completed");
                }
                yield* startTool("send-unfinished", "send_to_user", { message: unfinishedText });
                yield* recordSend(unfinishedText);
                return { stopReason: "end_turn" as const };
              }),
          }),
        });
        yield* opened.startTurn(1);
        const turn1Events = yield* opened.collectTurn();
        yield* opened.startTurn(2);
        const turn2Events = yield* opened.collectTurn();
        const toolIn = (
          events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          nativeId: string,
        ) => {
          const event = events.findLast(
            (e) =>
              e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? event.turnItem
            : undefined;
        };
        assert.strictEqual(
          sentMessageFromToolItem(toolIn(turn1Events, "send-empty")!),
          statusUpdate,
        );
        const errored = toolIn(turn1Events, "send-errored")!;
        assert.strictEqual(compactDynamicToolOutput(errored.output)?.isError, true);
        assert.include(JSON.stringify(errored.output), "Denied by policy");
        assert.strictEqual(sentMessageFromToolItem(errored), undefined);
        assert.strictEqual(
          sentMessageFromToolItem(toolIn(turn1Events, "send-bare-fail-sibling")!),
          "Shared ready",
        );
        assert.strictEqual(
          sentMessageFromToolItem(toolIn(turn1Events, "send-unfinished")!),
          undefined,
        );
        assert.strictEqual(
          sentMessageFromToolItem(toolIn(turn2Events, "turn2-leaked-check")!),
          undefined,
        );
        assert.isTrue(yield* mcpSessions.areToolResultImagesRecovered(instanceId));
        assert.deepEqual(
          ["tab-1", "tab-2", "tab-3"].map((tabId) =>
            toolOutputImages(toolIn(turn1Events, `large-${tabId}`)?.output).map(
              (img) => img.data?.length,
            ),
          ),
          [[largeShot.length], [largeShot.length], [undefined]],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

const openSessionWithRunningCommand = Effect.fn("openSessionWithRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  detachedChildProfile?: string,
  steering?: { readonly agentVersion: string; readonly holdsFirstPrompt: boolean },
  options?: {
    readonly profileDirectory?: string;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly onSteerPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
  },
) {
  let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
  let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    sessionUpdate === undefined
      ? Effect.die(new Error("the adapter must handle session updates"))
      : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  let cancels = 0;
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
  }> = [];
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const promptCallbacks = yield* Queue.unbounded<void>();
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
  const instanceId = ProviderInstanceId.make("antigravity-wake-test");
  const threadId = ThreadId.make("thread-antigravity-wake");
  const selfInvocation = yield* resolveSelfInvocation();
  const profileDirectory = options?.profileDirectory ?? detachedChildProfile;
  const makeRuntime = yield* makeAgyRuntimeFactory({
    env: steering === undefined ? {} : { Che_ACP_AGENT_VERSION: steering.agentVersion },
    mapRuntime: (runtime, input) => {
      terminate = input.onTermination;
      return {
        ...runtime,
        cancel: Effect.sync(() => void (cancels += 1)),
        handleSessionUpdate: (handler) =>
          Effect.sync(() => void (sessionUpdate = handler)).pipe(
            Effect.andThen(runtime.handleSessionUpdate(handler)),
          ),
        handleRequestPermission: (handler) =>
          Effect.sync(() => void (requestPermission = handler)).pipe(
            Effect.andThen(runtime.handleRequestPermission(handler)),
          ),
        prompt: (payload, promptOptions) =>
          Effect.gen(function* () {
            prompts.push({ prompt: payload.prompt, released: promptOptions?.released });
            if (promptOptions?.dispatched !== undefined)
              yield* Deferred.succeed(promptOptions.dispatched, undefined);
            if (prompts.length > 1) {
              yield* Deferred.succeed(steered, undefined);
              if (options?.onSteerPrompt !== undefined) {
                const handled = yield* options.onSteerPrompt({
                  attempt: prompts.length - 1,
                  prompt: payload.prompt,
                  send,
                });
                if (handled !== undefined) return handled;
              }
              yield* Deferred.await(releaseSteer);
              return { stopReason: "end_turn" as const };
            }
            if (options?.initialToolCalls !== undefined) {
              for (const toolUpdate of options.initialToolCalls) yield* send(toolUpdate);
            } else {
              yield* send(
                detachedChildProfile === undefined
                  ? { sessionUpdate: "tool_call", ...command, status: "in_progress" }
                  : {
                      sessionUpdate: "tool_call",
                      toolCallId: "call_research",
                      kind: "other",
                      title: "Run invoke_subagent",
                      status: "completed",
                      rawInput: { TypeName: "research", Role: "Researcher", Prompt: "Read it" },
                    },
              );
            }
            if (options?.skipInitialReply !== true) {
              yield* send({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "I'll render once the fetch finishes." },
              });
            }
            if (options?.skipInitialUsage !== true) yield* send(usage);
            if (steering?.holdsFirstPrompt === true) yield* Deferred.await(steered);
            return { stopReason: "end_turn" as const };
          }),
      };
    },
  });
  const adapterOptions: AntigravityAdapterV2Options = {
    instanceId,
    selfInvocation,
    continuationRequests: { offer: (request) => Effect.sync(() => void offers.push(request)) },
    makeRuntime,
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    ...(profileDirectory === undefined ? {} : { profileDirectory }),
  };
  const baseFlavor =
    options === undefined
      ? undefined
      : makeAntigravityAcpAdapterFlavor({
          ...adapterOptions,
          random: yield* SecureRandom.SecureRandom,
          fileSystem: yield* FileSystem.FileSystem,
          path: yield* Path.Path,
          host: yield* ProviderHost.ProviderHost,
        });
  const adapter =
    baseFlavor === undefined
      ? yield* makeAntigravityAdapterV2(adapterOptions)
      : yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            ...baseFlavor,
            ...(options?.hasPendingReply === undefined
              ? {}
              : { hasPendingReply: () => options.hasPendingReply!() }),
          },
          selfInvocation,
          ...(adapterOptions.continuationRequests === undefined
            ? {}
            : { continuationRequests: adapterOptions.continuationRequests }),
          testHooks: {
            afterPromptCallback: () => Queue.offer(promptCallbacks, undefined),
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
            afterPromptSettledWithBackgroundWork: () =>
              Queue.offer(promptSettledWithBackgroundWork, undefined),
            onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
          },
        });
  const runtimePolicy = policyFor(process.cwd());
  const modelSelection = { instanceId, model: "gemini-test-low" } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const until = (done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  const providerThread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  const startTurn = (ordinal: number, continuation: boolean) =>
    session.startTurn({
      ...makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        modelSelection,
        runtimePolicy,
        now,
        ordinal,
        messageCreatedBy: continuation ? "agent" : "user",
        messageCreationSource: continuation ? "provider" : "web",
        messageText: "chart the throughput",
      }),
    });
  return {
    session,
    providerThread,
    threadId,
    command,
    usage,
    offers,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    promptCallbacks,
    inactivityChecks,
    send,
    events,
    startTurn,
    until,
    throughTerminal: until((event) => event.type === "turn.terminal"),
    throughPromptSettled: until(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed",
    ),
    requestPermission: (...args: Parameters<NonNullable<typeof requestPermission>>) =>
      requestPermission === undefined
        ? Effect.die(new Error("the adapter must handle permission requests"))
        : requestPermission(...args),
    cancels: () => cancels,
    prompts,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
    runtimeDies: Effect.suspend(
      () =>
        terminate?.(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        ) ?? Effect.die(new Error("the adapter must watch its runtime")),
    ),
  };
});

describe("AntigravityAdapterV2 work after the prompt ends", () => {
  it.effect("continues in one run when a finished daemon wakes the agent", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, throughTerminal, requestPermission } =
        yield* openSessionWithRunningCommand({ IsDaemon: true, WaitMsBeforeAsync: 500 });
      yield* startTurn(1, false);
      const firstTerminal = (yield* throughTerminal).at(-1);
      assert.equal(firstTerminal?.type === "turn.terminal" && firstTerminal.status, "completed");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1);
      const followUp = { toolCallId: "call_analyze", kind: "execute", title: "node analyze.mjs" };
      const permission = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { ...followUp, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "permission-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      assert.deepEqual(yield* Fiber.join(permission), {
        outcome: { outcome: "selected", optionId: "allow" },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "completed" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const continued = yield* throughTerminal;
      const terminal = continued.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.isTrue(
        continued.some(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.runId === RunId.make("run:thread-antigravity-wake:2"),
        ),
      );
      const finished = continued.findLast(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      assert.lengthOf(offers, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("settles a silent background command after the post-settle hold timeout", () =>
    Effect.gen(function* () {
      const { session, command, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;
      yield* TestClock.adjust("20 minutes");
      yield* TestClock.adjust("11 minutes");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(terminal?.type === "turn.terminal" && terminal.failure, null);
      assert.lengthOf(offers, 0);
      const commandItem = [...prompt, ...run].findLast(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(
        commandItem?.type === "turn_item.updated" && commandItem.turnItem.status,
        "running",
      );
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
      assert.isTrue(yield* session.hasRunningDetachedCommand!);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* until(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          e.turnItem.status === "completed",
      );
      assert.isFalse(yield* session.hasRunningDetachedCommand!);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps a separate second background command wake inside the same run", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agy-race-" });
      const cmd1 = {
        toolCallId: "call_gates",
        kind: "execute",
        title: "bin/gates back",
        rawInput: { CommandLine: "bin/gates back", WaitMsBeforeAsync: 10000 },
      } as const;
      const cmd2 = {
        toolCallId: "call_tests",
        kind: "execute",
        title: "bin/session test",
        rawInput: { CommandLine: "bin/session test", WaitMsBeforeAsync: 10000 },
      } as const;
      const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...cmd1, status: "in_progress" },
            { sessionUpdate: "tool_call", ...cmd2, status: "in_progress" },
          ],
        });
      const step = (step_index: number, type: string, content: string) => ({
        step_index,
        type,
        status: "DONE",
        content,
      });
      const msg = (id: string, task: string) =>
        writeBrainJson(fileSystem, path, profile, "mock-session-1", "messages", `${id}.json`, {
          id,
          priority: "MESSAGE_PRIORITY_HIGH",
          sender: `mock-session-1/${task}`,
        });
      yield* startTurn(1, false);
      yield* throughPromptSettled;

      yield* msg("msg-1", "task-1");
      yield* writeBrainJson(fileSystem, path, profile, "mock-session-1", "messages", "read.json", {
        "msg-1": true,
      });
      yield* writeTranscript(fileSystem, path, profile, "mock-session-1", [
        step(1, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-1"),
      ]);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...cmd1,
        status: "completed",
        rawOutput: { output: "ok larastan", exit_code: 0 },
      });
      yield* TestClock.adjust("500 millis");
      yield* msg("msg-2", "task-2");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...cmd2,
        status: "completed",
        rawOutput: { output: "34 passed", exit_code: 0 },
      });
      assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");

      yield* TestClock.adjust("8 seconds");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "gates passed; waiting for tests." },
      });
      assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
      yield* writeBrainJson(fileSystem, path, profile, "mock-session-1", "messages", "read.json", {
        "msg-1": true,
        "msg-2": true,
      });
      yield* writeTranscript(fileSystem, path, profile, "mock-session-1", [
        step(1, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-1"),
        step(2, "PLANNER_RESPONSE", "gates passed; waiting for tests."),
        step(3, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-2"),
      ]);
      yield* send(usage);
      assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
      yield* TestClock.adjust("3 seconds");
      assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");

      yield* TestClock.adjust("6 seconds");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "All 34 tests passed." },
      });
      assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
      yield* writeTranscript(fileSystem, path, profile, "mock-session-1", [
        step(1, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-1"),
        step(2, "PLANNER_RESPONSE", "gates passed; waiting for tests."),
        step(3, "SYSTEM_MESSAGE", "priority=MESSAGE_PRIORITY_HIGH task-2"),
        step(4, "PLANNER_RESPONSE", "All 34 tests passed."),
      ]);
      yield* send(usage);
      assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      const runLast = run.at(-1);
      assert.equal(runLast?.type === "turn.terminal" && runLast.status, "completed");
      assert.include(JSON.stringify(run), "All 34 tests passed.");
      assert.lengthOf(offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends the run when che_background_wait releases a running command", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, offers, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const beforeRelease = yield* run.throughPromptSettled;
      const originalItem = beforeRelease.findLast(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const taskIds = ["mock-session-1/task-2"];
      assert.deepEqual(
        (yield* session.awaitBackgroundTasks!({ providerThread, taskIds, awaited: false })).matched,
        taskIds,
      );
      yield* TestClock.adjust("5 seconds");
      const settled = yield* run.throughTerminal;
      const settledLast = settled.at(-1);
      assert.equal(settledLast?.type === "turn.terminal" && settledLast.status, "completed");
      assert.equal(run.cancels(), 0);
      const atSettle = [...beforeRelease, ...settled].findLast(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(atSettle?.type === "turn_item.updated" && atSettle.turnItem.status, "running");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      const completedUpdate = (yield* run.until(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          e.turnItem.status === "completed",
      )).at(-1);
      assert.equal(
        completedUpdate?.type === "turn_item.updated" && completedUpdate.turnItem.id,
        originalItem?.type === "turn_item.updated" && originalItem.turnItem.id,
      );
      assert.lengthOf(offers, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers a running prompt with the next one and leaves its work running", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: true,
      });
      const { session, providerThread, command, usage, send, startTurn, until } = opened;
      assert.isTrue(session.providerSession.capabilities.turns.supportsActiveSteering);
      yield* startTurn(1, false);
      const started = yield* until(
        (e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const providerTurnId = started.flatMap((e) =>
        e.type === "provider_turn.updated" ? [e.providerTurn.id] : [],
      )[0]!;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_artist",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { Role: "Artist", Prompt: "Paint the scooter" },
      });
      yield* session.steerTurn({
        threadId: opened.threadId,
        runId: RunId.make("run:thread-antigravity-wake:1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Use opus subagents from now on",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0);
      assert.deepEqual(opened.prompts[1]!.prompt, [
        { type: "text", text: "Use opus subagents from now on" },
      ]);
      assert.isTrue(yield* Deferred.isDone(opened.prompts[0]!.released!));
      yield* TestClock.adjust("10 seconds");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Switching to opus subagents." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...started, ...(yield* until((e) => e.type === "turn.terminal"))];
      const runLast = run.at(-1);
      assert.equal(runLast?.type === "turn.terminal" && runLast.status, "completed");
      const subagentStatuses = run.flatMap((e) =>
        e.type === "subagent.updated" ? [e.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "keeps a silent coordinator turn open while a woken swarm worker makes progress or runs a background command",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "che-antigravity-swarm-watchdog-",
        });
        const workerId = "11111111-1111-4000-8000-111111111111";
        const step = (step_index: number, content: string) => ({
          step_index,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content,
        });
        yield* writeSwarmMembers(fileSystem, path, profile, workerId, "worker", "working");
        yield* writeTranscript(fileSystem, path, profile, workerId, [step(0, "Starting work")]);
        const opened = yield* openSessionWithRunningCommand(
          {},
          profile,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_post_message",
                kind: "other",
                title: "Post to swarm board",
                status: "completed",
                rawInput: { text: "@worker take the follow-up" },
              },
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_wait",
                kind: "other",
                title: "Wait for swarm board",
                status: "completed",
                rawInput: { since: 3 },
              },
            ],
          },
        );
        yield* opened.startTurn(1, false);
        yield* opened.until(
          (e) => e.type === "turn_item.updated" && e.turnItem.type === "assistant_message",
        );
        const terminal = yield* opened.throughTerminal.pipe(
          Effect.forkScoped({ startImmediately: true }),
        );

        yield* writeTranscript(fileSystem, path, profile, workerId, [
          step(0, "Starting work"),
          step(1, "Editing files"),
        ]);
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(opened.inactivityChecks), "rearm");
        assert.isUndefined(terminal.pollUnsafe());

        const taskId = `${workerId}/task-4`;
        const rendering = [
          step(0, "Starting work"),
          step(1, "Editing files"),
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [
              { name: "run_command", args: { CommandLine: '"blender -b scene.blend"' } },
            ],
          },
          {
            step_index: 3,
            type: "RUN_COMMAND",
            status: "RUNNING",
            created_at: "2026-12-06T05:13:40Z",
            content: `Tool is running as a background task with task id: ${taskId}`,
          },
          {
            step_index: 4,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "swarm_wait", args: { since: 4 } }],
          },
        ];
        yield* writeTranscript(fileSystem, path, profile, workerId, rendering);
        yield* writeSwarmMembers(fileSystem, path, profile, workerId, "worker", "mentions");
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(opened.inactivityChecks), "rearm");
        assert.isUndefined(terminal.pollUnsafe());

        yield* writeTranscript(fileSystem, path, profile, workerId, [
          ...rendering,
          {
            step_index: 5,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: `[Message] timestamp=2026-12-06T06:00:00Z sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:`,
          },
        ]);
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(opened.inactivityChecks), "retired");
        const failed = (yield* Fiber.join(terminal)).at(-1);
        assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
        assert.include(failed?.type === "turn.terminal" && failed.failure?.message, "15 minutes");
      }).pipe(Effect.provide(layerSession)),
  );

  describe("deferred mid-turn prompt steers", () => {
    const steerEvents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((e) =>
        e.type === "steer.updated"
          ? [[e.messageId, e.status, e.atPromptStart ?? false] as const]
          : [],
      );
    const finalAssistantTexts = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((e) =>
        e.type === "turn_item.updated" &&
        e.turnItem.type === "assistant_message" &&
        e.turnItem.phase === "final_answer"
          ? [e.turnItem.text]
          : [],
      );
    const makeSteerMessage = (id: string, text: string) => ({
      messageId: MessageId.make(id),
      text,
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
    });
    const openSteerTurn = () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        yield* opened.startTurn(1, false);
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking." },
        });
        const beforeSteer = yield* opened.until(
          (e) => e.type === "turn_item.updated" && e.turnItem.type === "reasoning",
        );
        const providerTurnId = beforeSteer.flatMap((e) =>
          e.type === "provider_turn.updated" ? [e.providerTurn.id] : [],
        )[0]!;
        return { opened, beforeSteer, providerTurnId };
      });

    it.effect("marks a mid-reasoning steer completed after the first final reply", () =>
      Effect.gen(function* () {
        const { opened, providerTurnId } = yield* openSteerTurn();
        const { session, providerThread, threadId, usage, send, until } = opened;
        const steerId = MessageId.make("message-antigravity-mid-reasoning-steer");
        assert.deepEqual(
          yield* session.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Also check the second case"),
          }),
          { delivery: "pending" },
        );
        const firstAnswer = "I'll fix this in the next release. For now, restart the server.";
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: firstAnswer },
        });
        yield* send(usage);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the second case." },
        });
        const secondAnswer =
          "The second case also looks good after checking the handler, projection store, and ordering invariants across both replies in detail.";
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: secondAnswer },
        });
        yield* send(usage);
        yield* opened.releaseSteer;
        const afterSteer = yield* until((e) => e.type === "turn.terminal");
        assert.deepEqual(steerEvents(afterSteer), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
        const finals = finalAssistantTexts(afterSteer);
        assert.include(finals, firstAnswer);
        assert.include(finals, secondAnswer);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("marks a steer read at the next model step when no assistant text preceded it", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, threadId, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-tool-only-steer");
        const tool = (toolCallId: string, status: "in_progress" | "completed") =>
          ({
            sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
            toolCallId,
            kind: "execute",
            title: `run ${toolCallId}`,
            status,
            rawInput: { CommandLine: `run ${toolCallId}` },
          }) as const;
        yield* startTurn(1, false);
        yield* send(tool("call_step_1", "in_progress"));
        const beforeSteer = yield* until(
          (e) => e.type === "turn_item.updated" && e.turnItem.type !== "user_message",
        );
        const providerTurnId = beforeSteer.flatMap((e) =>
          e.type === "provider_turn.updated" ? [e.providerTurn.id] : [],
        )[0]!;
        yield* session.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Also run integration"),
        });
        yield* send(tool("call_step_1", "completed"));
        yield* send(usage);
        yield* send(tool("call_step_2", "in_progress"));
        yield* send(tool("call_step_2", "completed"));
        yield* send(usage);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking output." },
        });
        const midTurn = yield* until(
          (e) => e.type === "turn_item.updated" && e.turnItem.type === "reasoning",
        );
        assert.deepEqual(
          steerEvents([...beforeSteer, ...midTurn]).filter(([id]) => id === steerId),
          [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ],
        );
        yield* opened.releaseSteer;
        yield* until((e) => e.type === "turn.terminal");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "leaves a deferred steer pending on Stop so orchestration reports delivery unconfirmed",
      () =>
        Effect.gen(function* () {
          const { opened, providerTurnId } = yield* openSteerTurn();
          const steerId = MessageId.make("message-antigravity-stop-steer");
          yield* opened.session.steerTurn({
            threadId: opened.threadId,
            runId: RunId.make(`run:${opened.threadId}:1`),
            providerThread: opened.providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Stop before reading this"),
          });
          const stop = yield* opened.session
            .interruptTurn({
              providerThread: opened.providerThread,
              providerTurnId,
              requestRuntimeRestart: true,
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* opened.releaseSteer;
          yield* Fiber.join(stop);
          assert.deepEqual(steerEvents(yield* opened.until((e) => e.type === "turn.terminal")), [
            [steerId, "pending", false],
          ]);
        }).pipe(Effect.provide(layerSession)),
    );
  });

  const setupSubagentProfile = (
    prefix: string,
    role: string,
    content: string,
    steps: ReadonlyArray<unknown>,
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix });
      yield* writeBrainJson(
        fileSystem,
        path,
        profile,
        "mock-session-1",
        "subagents",
        "child-1.json",
        {
          conversationId: "child-1",
          subagentDescriptor: { role },
        },
      );
      yield* writeBrainJson(fileSystem, path, profile, "child-1", "messages", "launch.json", {
        sender: "mock-session-1",
        content,
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      if (steps.length > 0) yield* writeTranscript(fileSystem, path, profile, "child-1", steps);
      return { fileSystem, path, profile };
    });

  const setupSwarmWorker = (
    prefix: string,
    brief: string,
    roundOneSteps: ReadonlyArray<unknown>,
    wakeMode: "working" | "mentions",
  ) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix });
      yield* writeBrainJson(
        fileSystem,
        path,
        profile,
        "mock-session-1",
        "subagents",
        "worker-1.json",
        {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        },
      );
      yield* writeBrainJson(fileSystem, path, profile, "worker-1", "messages", "launch.json", {
        sender: "mock-session-1",
        content: brief,
        sourceMetadata: {
          tool: {
            conversationId: "mock-session-1",
            toolCall: {
              id: "call_swarm_author",
              name: "swarm",
              argumentsJson: JSON.stringify({ action: "add", name: "author", brief }),
            },
          },
        },
      });
      yield* writeTranscript(fileSystem, path, profile, "worker-1", roundOneSteps);
      yield* writeSwarmMembers(fileSystem, path, profile, "worker-1", "author", wakeMode);
      const opened = yield* openSessionWithRunningCommand({}, undefined, undefined, {
        profileDirectory: profile,
        initialToolCalls: [
          {
            sessionUpdate: "tool_call",
            toolCallId: "call_swarm_author",
            kind: "other",
            title: "Run swarm",
            status: "completed",
            rawInput: { action: "add", name: "author", brief },
            rawOutput: { conversation_id: "worker-1", name: "author" },
          },
        ],
      });
      return { fileSystem, path, profile, opened };
    });

  it.effect("keeps a detached subagent running until it reports after the prompt ends", () =>
    Effect.gen(function* () {
      const { fileSystem, path, profile } = yield* setupSubagentProfile(
        "che-antigravity-kids-",
        "Researcher",
        "Read it",
        [],
      );
      const report = writeBrainJson(
        fileSystem,
        path,
        profile,
        "mock-session-1",
        "messages",
        "report.json",
        { sender: "child-1" },
      );
      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      const statuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((e) => (e.type === "subagent.updated" ? [e.subagent.status] : []));
      const prompt = yield* throughPromptSettled;
      assert.equal(statuses(prompt).at(-1), "running");
      yield* TestClock.adjust("10 minutes");
      yield* report;
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The researcher found it." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((e) => e.type === "turn.terminal");
      const runLast = run.at(-1);
      assert.equal(runLast?.type === "turn.terminal" && runLast.status, "completed");
      assert.equal(statuses([...prompt, ...run]).at(-1), "idle");
      assert.include(JSON.stringify(run), "The researcher found it.");
      assert.lengthOf(offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "projects subagent transcript thinking, typed tools, and assistant reply live and keeps them when Idle",
    () =>
      Effect.gen(function* () {
        const initialSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-neon-high",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: { Path: '"/project/README.md"', Target: '"old"', Replacement: '"new"' },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          { step_index: 3, type: "GENERIC", status: "DONE", content: "Updated README.md" },
        ];
        const { fileSystem, path, profile } = yield* setupSubagentProfile(
          "che-antigravity-subagent-live-",
          "Codebase Researcher",
          "Read README.md",
          initialSteps,
        );
        const { usage, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, profile);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;
        const childThreadId = promptEvents.find((e) => e.type === "app_thread.created")?.appThread
          .id;
        assert.isDefined(childThreadId);
        yield* TestClock.adjust("1 second");
        yield* writeTranscript(fileSystem, path, profile, "child-1", [
          ...initialSteps,
          { step_index: 4, type: "GENERIC", status: "DONE", content: "All tests passed." },
          {
            step_index: 5,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Updated README.md and verified all tests pass.",
          },
        ]);
        yield* writeBrainJson(
          fileSystem,
          path,
          profile,
          "mock-session-1",
          "messages",
          "report.json",
          { sender: "child-1" },
        );
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher finished." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const allEvents = [...promptEvents, ...(yield* until((e) => e.type === "turn.terminal"))];
        const byId = new Map<string, OrchestrationV2TurnItem>();
        for (const e of allEvents) {
          if (e.type === "turn_item.updated" && e.turnItem.threadId === childThreadId)
            byId.set(String(e.turnItem.id), e.turnItem);
        }
        const childItems = [...byId.values()].toSorted((a, b) => a.ordinal - b.ordinal);
        assert.deepEqual(
          childItems.map((i) => i.type),
          [
            "user_message",
            "reasoning",
            "dynamic_tool",
            "file_change",
            "command_execution",
            "assistant_message",
          ],
        );
        assert.equal(
          childItems[2]?.type === "dynamic_tool" ? childItems[2].toolName : null,
          "Read",
        );
        assert.include(
          childItems[3]?.type === "file_change" ? (childItems[3].diffStr ?? "") : "",
          "+new",
        );
        assert.equal(
          childItems[4]?.type === "command_execution" ? childItems[4].output : null,
          "All tests passed.",
        );
        assert.equal(
          childItems[5]?.type === "assistant_message" ? childItems[5].text : null,
          "Updated README.md and verified all tests pass.",
        );
        const lastSubagent = allEvents.findLast((e) => e.type === "subagent.updated");
        assert.equal(lastSubagent?.subagent.status, "idle");
        assert.equal(lastSubagent?.subagent.model, "gemini-4-neon-high");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "captures a subagent's closing assistant reply written shortly after send_message marks it Idle",
    () =>
      Effect.gen(function* () {
        const preReplySteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Format a summary" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "send_message", args: { Message: '"Done!"' } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "Message sent." },
        ];
        const { fileSystem, path, profile } = yield* setupSubagentProfile(
          "che-antigravity-subagent-trailing-",
          "Rich Format Tester",
          "Format a summary",
          preReplySteps,
        );
        yield* writeBrainJson(
          fileSystem,
          path,
          profile,
          "mock-session-1",
          "messages",
          "report.json",
          { sender: "child-1" },
        );
        const { startTurn, until, throughPromptSettled, session, providerThread } =
          yield* openSessionWithRunningCommand({}, profile);
        const runKeepsIngesting = session.hasPendingBackgroundWorkForThread!(providerThread);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;
        const childThreadId = promptEvents.find((e) => e.type === "app_thread.created")?.appThread
          .id;
        assert.isDefined(childThreadId);
        assert.equal(
          promptEvents.findLast((e) => e.type === "subagent.updated")?.subagent.status,
          "idle",
        );
        assert.isTrue(yield* runKeepsIngesting);
        const closingText = "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |";
        yield* writeTranscript(fileSystem, path, profile, "child-1", [
          ...preReplySteps,
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: closingText },
        ]);
        yield* TestClock.adjust("2 seconds");
        const trailing = yield* until(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.threadId === childThreadId &&
            e.turnItem.type === "assistant_message",
        );
        const assistant = trailing.findLast(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.threadId === childThreadId &&
            e.turnItem.type === "assistant_message",
        );
        assert.equal(
          assistant?.type === "turn_item.updated" && assistant.turnItem.type === "assistant_message"
            ? assistant.turnItem.text
            : null,
          closingText,
        );
        let pending = true;
        for (let attempt = 0; attempt < 2 && pending; attempt += 1) {
          yield* until((e) => e.type === "subagent.updated");
          pending = yield* runKeepsIngesting;
        }
        assert.isFalse(pending);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "reactivates a parked swarm worker in a later turn without duplicating Round 1 items and settles back to idle",
    () =>
      Effect.gen(function* () {
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Fix bug 1" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 1 completed.",
          },
        ];
        const { fileSystem, path, profile, opened } = yield* setupSwarmWorker(
          "che-antigravity-swarm-reactivate-",
          "Fix bug 1",
          roundOneSteps,
          "working",
        );
        const { usage, send, startTurn, until, throughPromptSettled, releaseSteer } = opened;
        yield* startTurn(1, false);
        const turn1Prompt = yield* throughPromptSettled;
        const childThreadId = turn1Prompt.find((e) => e.type === "app_thread.created")?.appThread
          .id;
        assert.isDefined(childThreadId);
        yield* writeBrainJson(
          fileSystem,
          path,
          profile,
          "mock-session-1",
          "messages",
          "board-1.json",
          { sender: "worker-1", content: "[swarm] new board message #1" },
        );
        yield* writeSwarmMembers(fileSystem, path, profile, "worker-1", "author", "mentions");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Round 1 summary." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Tail = yield* until((e) => e.type === "turn.terminal");
        assert.equal(
          [...turn1Prompt, ...turn1Tail].findLast((e) => e.type === "subagent.updated")?.subagent
            .status,
          "idle",
        );

        yield* startTurn(2, false);
        yield* writeTranscript(fileSystem, path, profile, "worker-1", [
          ...roundOneSteps,
          {
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] sender=mock-session-1 content=@author please run round 2\n</SYSTEM_MESSAGE>",
          },
          { step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", content: "Round 2 verified." },
        ]);
        yield* writeSwarmMembers(fileSystem, path, profile, "worker-1", "author", "working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_round2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author please run round 2" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author for round 2." },
        });
        const reactivatedEvents = yield* until((e) =>
          JSON.stringify(e).includes("Waiting on @author for round 2."),
        );
        const reactivated = reactivatedEvents.findLast((e) => e.type === "subagent.updated");
        assert.equal(reactivated?.subagent.status, "running");
        assert.equal(reactivated?.subagent.runId, RunId.make("run:thread-antigravity-wake:2"));
        const isRound2Reply = (e: ProviderAdapter.ProviderAdapterV2Event) =>
          e.type === "turn_item.updated" &&
          e.turnItem.threadId === childThreadId &&
          e.turnItem.type === "assistant_message" &&
          e.turnItem.text === "Round 2 verified.";
        const liveRound2 = reactivatedEvents.some(isRound2Reply) ? [] : yield* until(isRound2Reply);
        assert.lengthOf(
          [...reactivatedEvents, ...liveRound2].filter(
            (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.threadId === childThreadId &&
              e.turnItem.type === "assistant_message" &&
              e.turnItem.text === "Round 1 completed.",
          ),
          0,
        );

        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_swarm_helper",
          kind: "other",
          title: "Run swarm",
          status: "in_progress",
          rawInput: { action: "add", name: "helper", brief: "Assist round 2" },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_midturn",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "Status update while @helper spawns" },
        });
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_swarm_helper",
          status: "completed",
          rawOutput: { conversation_id: "worker-2", name: "helper" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Helper spawned." },
        });
        const helperUpdates = (yield* until((e) =>
          JSON.stringify(e).includes("Helper spawned."),
        )).flatMap((e) =>
          e.type === "subagent.updated" &&
          e.subagent.nativeTaskRef?.nativeId === "call_swarm_helper"
            ? [e.subagent]
            : [],
        );
        assert.isFalse(helperUpdates.some((s) => s.status === "idle"));
        assert.isString(helperUpdates.at(-1)?.providerThreadId);

        yield* writeSwarmMembers(fileSystem, path, profile, "worker-1", "author", "mentions");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Round 2 summary." },
        });
        yield* send(usage);
        yield* releaseSteer;
        yield* TestClock.adjust("3 seconds");
        const finalSubagent = (yield* until((e) => e.type === "turn.terminal")).findLast(
          (e): e is Extract<typeof e, { readonly type: "subagent.updated" }> =>
            e.type === "subagent.updated" &&
            e.subagent.nativeTaskRef?.nativeId === "call_swarm_author",
        );
        assert.equal(finalSubagent?.subagent.status, "idle");
        assert.equal(finalSubagent?.subagent.result, "Round 2 verified.");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases a post-settle held turn when a reactivated swarm worker parks without another root update",
    () =>
      Effect.gen(function* () {
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Initial task" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 1 completed.",
          },
        ];
        const { fileSystem, path, profile, opened } = yield* setupSwarmWorker(
          "che-antigravity-swarm-post-settle-park-",
          "Initial task",
          roundOneSteps,
          "mentions",
        );
        const {
          usage,
          send,
          startTurn,
          until,
          releaseSteer,
          scheduledFinalizes,
          promptSettledWithBackgroundWork,
        } = opened;
        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        yield* until((e) => e.type === "turn.terminal");
        yield* Queue.clear(scheduledFinalizes);
        yield* Queue.clear(promptSettledWithBackgroundWork);

        yield* startTurn(2, false);
        yield* writeTranscript(fileSystem, path, profile, "worker-1", [
          ...roundOneSteps,
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 2 done after prompt settlement.",
          },
        ]);
        yield* writeSwarmMembers(fileSystem, path, profile, "worker-1", "author", "working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_round2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author continue after settle" },
        });
        yield* until(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Round 2 done after prompt settlement.",
        );
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author after settle." },
        });
        yield* until((e) => JSON.stringify(e).includes("Waiting on @author after settle."));
        yield* send(usage);
        yield* releaseSteer;
        yield* Queue.take(promptSettledWithBackgroundWork);

        yield* writeSwarmMembers(fileSystem, path, profile, "worker-1", "author", "mentions");
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        const turn2Tail = yield* until((e) => e.type === "turn.terminal");
        const idleUpdate = turn2Tail.findLast(
          (e): e is Extract<typeof e, { readonly type: "subagent.updated" }> =>
            e.type === "subagent.updated" &&
            e.subagent.nativeTaskRef?.nativeId === "call_swarm_author",
        );
        assert.equal(idleUpdate?.subagent.status, "idle");
        assert.equal(idleUpdate?.subagent.result, "Round 2 done after prompt settlement.");
        const turn2TailLast = turn2Tail.at(-1);
        assert.equal(
          turn2TailLast?.type === "turn.terminal" ? turn2TailLast.status : null,
          "completed",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { ending: "Stop", cancels: 1, status: "interrupted" },
    { ending: "a new message", cancels: 0, status: "interrupted" },
    { ending: "the agent exiting", cancels: 0, status: "failed" },
  ] as const)(
    "ends a run held open by a running command on $ending",
    ({ ending, cancels, status }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        const turn = (yield* opened.throughPromptSettled).find(
          (e) => e.type === "provider_turn.updated",
        );
        if (turn?.type !== "provider_turn.updated") return assert.fail("the turn must start");
        if (ending === "the agent exiting") yield* opened.runtimeDies;
        else
          yield* opened.session.interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn.providerTurn.id,
            ...(ending === "Stop" ? { requestRuntimeRestart: true } : {}),
          });
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, status);
        assert.equal(opened.cancels(), cancels);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 runtime mode ceiling", () => {
  const modesSetFor = (
    pickedMode: string,
    modes: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "runtimeMode" | "maxRuntimeMode">,
  ) =>
    Effect.gen(function* () {
      const modesSet: Array<string> = [];
      yield* openAgySession({
        name: "ceiling",
        runtimePolicy: policyFor(process.cwd(), modes),
        modelOptions: [{ id: "_che/session-mode", value: pickedMode }],
        mapRuntime: (runtime) => ({
          ...runtime,
          setMode: (modeId) =>
            Effect.sync(() => void modesSet.push(modeId)).pipe(
              Effect.andThen(runtime.setMode(modeId)),
            ),
        }),
      });
      return modesSet;
    }).pipe(Effect.provide(layerSession), Effect.scoped);

  it.effect("does not apply a picked session mode above the thread's runtime mode", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* modesSetFor("yolo", { runtimeMode: "approval-required" }), [
        "default",
      ]);
      assert.deepEqual(
        yield* modesSetFor("auto_edit", {
          runtimeMode: "approval-required",
          maxRuntimeMode: "auto-accept-edits",
        }),
        ["default"],
      );
      assert.deepEqual(yield* modesSetFor("default", { runtimeMode: "auto-accept-edits" }), [
        "auto_edit",
        "default",
      ]);
    }),
  );

  it.effect("leaving Plan keeps the permission mode the thread has now", () =>
    Effect.gen(function* () {
      let runtime: RuntimeService | undefined;
      const opened = yield* openAgySession({
        name: "plan-exit",
        runtimePolicy: policyFor(process.cwd(), { interactionMode: "plan" }),
        mapRuntime: (made) => (runtime = made),
      });
      yield* opened.startTurn(1, {
        runtimePolicy: policyFor(process.cwd(), { runtimeMode: "approval-required" }),
      });
      yield* opened.nextTerminal();
      assert.equal((yield* runtime!.getModeState)?.currentModeId, "default");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 runtime restart", () => {
  const threadAfterAgentExit = (env: Record<string, string>) =>
    Effect.gen(function* () {
      const activations: Array<"load" | "resume"> = [];
      let configOmitted = false;
      let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
      const opened = yield* openAgySession({
        name: "restart",
        env,
        mapRuntime: (runtime, input) => {
          terminate = input.onTermination;
          return {
            ...runtime,
            loadSession: (sessionId, options) =>
              Effect.sync(() => void activations.push("load")).pipe(
                Effect.andThen(runtime.loadSession(sessionId, options)),
                Effect.tap((result) =>
                  Effect.sync(() => {
                    configOmitted = result.sessionSetupResult.configOptions === undefined;
                  }),
                ),
              ),
            resumeSession: (sessionId, options) =>
              Effect.sync(() => void activations.push("resume")).pipe(
                Effect.andThen(runtime.resumeSession(sessionId, options)),
                Effect.tap((result) =>
                  Effect.sync(() => {
                    configOmitted = result.sessionSetupResult.configOptions === undefined;
                  }),
                ),
              ),
            setConfigOption: (configId, value, options) =>
              configOmitted && configId === "model"
                ? Effect.fail(
                    EffectAcpErrors.AcpRequestError.invalidParams(
                      "Unknown session config option: model",
                    ),
                  )
                : runtime.setConfigOption(configId, value, options),
          };
        },
      });
      const send = (ordinal: number) =>
        opened.startTurn(ordinal).pipe(
          Effect.andThen(opened.nextTerminal()),
          Effect.map((t) => t?.status),
        );
      assert.equal(yield* send(1), "completed");
      yield* terminate!(
        new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
      );
      return { send, activations };
    });

  it.effect("resumes the session when loading it would drop the model list", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ Che_ACP_LOAD_OMITS_CONFIG_OPTIONS: "1" });
      assert.equal(yield* thread.send(2), "completed");
      assert.deepEqual(thread.activations, ["resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("activates the session again on the send after its model was rejected", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ Che_ACP_RESUMES_OMITTING_CONFIG_OPTIONS: "1" });
      assert.instanceOf(
        yield* Effect.flip(thread.send(2)),
        ProviderAdapter.ProviderAdapterTurnStartError,
      );
      assert.equal(yield* thread.send(3), "completed");
      assert.deepEqual(thread.activations, ["resume", "resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 workspace change", () => {
  const NATIVE_SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
  const openAfterMove = Effect.fn("openAfterMove")(function* (recordedCwd: "old" | "new") {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profileDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agy-move-" });
    const checkout = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agy-checkout-" });
    const worktree = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agy-worktree-" });
    yield* writeBrainFile(
      fileSystem,
      path,
      path.join(profileDir, "antigravity-acp", "conversations"),
      `${NATIVE_SESSION_ID}.meta`,
      JSON.stringify({ cwd: recordedCwd === "old" ? checkout : worktree }),
    );
    const resumeSessionIds: Array<string | undefined> = [];
    const eagerServers: Array<ReadonlyArray<string> | undefined> = [];
    let withProcessCalls = 0;
    yield* openAgySession({
      name: "move",
      cwd: worktree,
      profileDirectory: profileDir,
      initialNativeThreadId: NATIVE_SESSION_ID,
      withProcess: (_stop, task) =>
        Effect.sync(() => void (withProcessCalls += 1)).pipe(Effect.andThen(task)),
      mapRuntime: (runtime, input) => {
        resumeSessionIds.push(input.resumeSessionId);
        eagerServers.push(input.eagerMcpServers);
        return runtime;
      },
    });
    return { resumeSessionIds, eagerServers, withProcessCalls };
  });

  it.effect(
    "starts a fresh session when the native session belongs to another checkout, else resumes it",
    () =>
      Effect.gen(function* () {
        assert.deepEqual(yield* openAfterMove("old"), {
          resumeSessionIds: [undefined],
          eagerServers: [["che-code"]],
          withProcessCalls: 1,
        });
        assert.deepEqual(yield* openAfterMove("new"), {
          resumeSessionIds: [NATIVE_SESSION_ID],
          eagerServers: [["che-code"]],
          withProcessCalls: 1,
        });
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 command exits", () => {
  it.effect("records a completed run_command with a nonzero exit code as failed", () =>
    Effect.gen(function* () {
      const shell = {
        toolCallId: "call_nonzero_cmd",
        kind: "execute",
        title: "Running vp test",
        rawInput: { CommandLine: "vp test" },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...shell, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...shell,
              status: "completed",
              rawOutput: { output: "1 test failed", exit_code: 1 },
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((e) => e.type === "turn.terminal")));
      const lastNode = events.findLast(
        (e) => e.type === "node.updated" && e.node.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.equal(lastNode?.type === "node.updated" ? lastNode.node.status : undefined, "failed");
      const lastItem = events.findLast(
        (e) =>
          e.type === "turn_item.updated" && e.turnItem.nativeItemRef?.nativeId === shell.toolCallId,
      );
      const item = lastItem?.type === "turn_item.updated" ? lastItem.turnItem : undefined;
      assert.equal(item?.type, "command_execution");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "command_execution" ? item.exitCode : undefined, 1);
      assert.equal(events.findLast((e) => e.type === "turn.terminal")?.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 mid-turn restart recovery", () => {
  it.effect(
    "completes a silent prompt after usage_update once the native log finishes and recycles the runtime",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agy-silent-" });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        let runtimeCount = 0;
        let pendingReply = true;
        const resumedSessions: Array<string> = [];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const pendingReplyHeld = yield* Deferred.make<void>();
        const replyVerified = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-silent-verify-test");
        const selfInvocation = yield* resolveSelfInvocation();
        const makeRuntime = yield* makeAgyRuntimeFactory({
          mapRuntime: (runtime) => {
            const runtimeOrdinal = ++runtimeCount;
            return {
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => void (sessionUpdate = handler)).pipe(
                  Effect.andThen(runtime.handleSessionUpdate(handler)),
                ),
              resumeSession: (targetSessionId, activationOptions) =>
                Effect.sync(() => void resumedSessions.push(targetSessionId)).pipe(
                  Effect.andThen(runtime.resumeSession(targetSessionId, activationOptions)),
                ),
              prompt: (payload, promptOptions) => {
                if (runtimeOrdinal > 1) return runtime.prompt(payload, promptOptions);
                return Effect.gen(function* () {
                  if (promptOptions?.dispatched)
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  yield* sessionUpdate!({
                    sessionId,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Recovered reply." },
                    },
                  });
                  writePlannerStep(databasePath, 0, { status: 3 });
                  yield* sessionUpdate!({
                    sessionId,
                    update: { sessionUpdate: "usage_update", used: 9000, size: 1048576 },
                  });
                  yield* Deferred.succeed(usageSent, undefined);
                  return yield* Effect.never;
                });
              },
            };
          },
        });
        const baseFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId,
          selfInvocation,
          profileDirectory: profile,
          random: yield* SecureRandom.SecureRandom,
          fileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime,
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            ...baseFlavor,
            hasPendingReply: () =>
              Effect.sync(() => pendingReply).pipe(
                Effect.tap((pending) =>
                  Deferred.succeed(pending ? pendingReplyHeld : replyVerified, undefined),
                ),
              ),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-antigravity-silent-verify");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = policyFor(process.cwd());
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-silent-verify"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((e) => Queue.offer(events, e)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const start = (ordinal: number) =>
          session.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal,
            }),
          );

        yield* start(1);
        yield* Deferred.await(usageSent);
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(pendingReplyHeld);
        assert.isTrue(Exit.isFailure(yield* start(2).pipe(Effect.exit)));

        pendingReply = false;
        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " Done." },
          },
        });
        writePlannerStep(databasePath, 1, { status: 3 });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 9100, size: 1048576 },
        });
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(replyVerified);
        yield* start(2);
        const next = () =>
          Stream.fromQueue(events).pipe(
            Stream.filter((e) => e.type === "turn.terminal"),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
        const firstTerminal = yield* next();
        const secondTerminal = yield* next();
        assert.equal(firstTerminal.status, "completed");
        assert.equal(secondTerminal.status, "completed");
        assert.equal(runtimeCount, 2);
        assert.deepEqual(resumedSessions, [sessionId]);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "detaches a running background command after reply end so queued turns run and its completion wakes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agy-detach-" });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        const turn2UsageSent = yield* Deferred.make<void>();
        const {
          session,
          command,
          usage,
          offers,
          send,
          startTurn,
          until,
          throughTerminal,
          cancels,
          prompts,
          releaseSteer,
          promptCallbacks,
        } = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.29", holdsFirstPrompt: true },
          {
            profileDirectory: profile,
            skipInitialUsage: true,
            onSteerPrompt: ({ send: sendUpdate }) =>
              Effect.gen(function* () {
                yield* sendUpdate({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Queued check-in answered." },
                });
                writePlannerStep(databasePath, 1, { status: 3 });
                yield* sendUpdate({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                yield* Deferred.succeed(turn2UsageSent, undefined);
                return undefined;
              }),
          },
        );
        assert.isTrue(session.backgroundTasksEndWithProcess);
        yield* startTurn(1, false);
        const beforeDetach = yield* until(
          (e) => e.type === "turn_item.updated" && e.turnItem.type === "assistant_message",
        );
        const originalCommandItem = beforeDetach.findLast(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("5 seconds");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: "step 10/100" },
        });
        yield* TestClock.adjust("6 seconds");
        const turn1Events = [...beforeDetach, ...(yield* throughTerminal)];
        const turn1Last = turn1Events.at(-1);
        assert.equal(turn1Last?.type === "turn.terminal" && turn1Last.status, "completed");
        assert.equal(cancels(), 0);
        assert.isTrue(yield* Deferred.isDone(prompts[0]!.released!));
        assert.equal(
          turn1Events.findLast(
            (e): e is Extract<typeof e, { readonly type: "turn_item.updated" }> =>
              e.type === "turn_item.updated" &&
              e.turnItem.nativeItemRef?.nativeId === command.toolCallId,
          )?.turnItem.status,
          "running",
        );
        const expectedTasks = [
          {
            taskId: command.toolCallId,
            kind: "command" as const,
            description: command.title,
            awaited: true as const,
          },
        ];
        assert.deepEqual(
          turn1Events.findLast((e) => e.type === "provider_thread.updated")?.providerThread
            .pendingBackgroundTasks,
          expectedTasks,
        );

        yield* startTurn(2, false);
        yield* Deferred.await(turn2UsageSent);
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* throughTerminal;
        const turn2Last = turn2Events.at(-1);
        assert.equal(turn2Last?.type === "turn.terminal" && turn2Last.status, "completed");
        assert.equal(cancels(), 0);
        assert.deepEqual(
          turn2Events.findLast((e) => e.type === "provider_thread.updated")?.providerThread
            .pendingBackgroundTasks,
          expectedTasks,
        );

        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        const completedCommand = (yield* until(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
            e.turnItem.status === "completed",
        )).at(-1);
        assert.equal(
          completedCommand?.type === "turn_item.updated" && completedCommand.turnItem.id,
          originalCommandItem?.type === "turn_item.updated" && originalCommandItem.turnItem.id,
        );
        assert.lengthOf(offers, 1);
        yield* offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* startTurn(3, true);
        yield* TestClock.adjust("8 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background fetch succeeded." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn3Events = yield* throughTerminal;
        const turn3Last = turn3Events.at(-1);
        assert.equal(turn3Last?.type === "turn.terminal" && turn3Last.status, "completed");
        assert.deepEqual(
          turn3Events.findLast((e) => e.type === "provider_thread.updated")?.providerThread
            .pendingBackgroundTasks,
          [],
        );
        yield* releaseSteer;
        yield* Queue.take(promptCallbacks);
        yield* Queue.take(promptCallbacks);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an open prompt running when PLANNER_RESPONSE still has pending tool calls", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agy-toolcall-" });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const { events, send, usage, startTurn, until } = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        { agentVersion: "1.5.29", holdsFirstPrompt: true },
        { profileDirectory: profile, skipInitialUsage: true },
      );
      yield* startTurn(1, false);
      yield* until(
        (e) => e.type === "turn_item.updated" && e.turnItem.type === "assistant_message",
      );
      writePlannerStep(path.join(conversations, "mock-session-1.db"), 0, {
        status: 3,
        withToolCall: true,
      });
      yield* send(usage);
      yield* TestClock.adjust("2 minutes");
      assert.isFalse((yield* Queue.clear(events)).some((e) => e.type === "turn.terminal"));
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("recycles the Antigravity runtime after Stop on an unsettled prompt", () =>
    Effect.gen(function* () {
      let runtimeCount = 0;
      let firstRuntimePrompts = 0;
      const resumedSessions: Array<string> = [];
      const promptStarted = yield* Deferred.make<void>();
      const promptCancelled = yield* Deferred.make<void>();
      const opened = yield* openAgySession({
        name: "stop-recycle",
        mapRuntime: (runtime) => {
          const runtimeOrdinal = ++runtimeCount;
          return {
            ...runtime,
            resumeSession: (targetSessionId, opts) =>
              Effect.sync(() => void resumedSessions.push(targetSessionId)).pipe(
                Effect.andThen(runtime.resumeSession(targetSessionId, opts)),
              ),
            cancel:
              runtimeOrdinal === 1
                ? Deferred.succeed(promptCancelled, undefined).pipe(Effect.asVoid)
                : runtime.cancel,
            prompt: (payload, opts) =>
              runtimeOrdinal > 1 || ++firstRuntimePrompts > 1
                ? runtime.prompt(payload, opts)
                : Effect.gen(function* () {
                    if (opts?.dispatched) yield* Deferred.succeed(opts.dispatched, undefined);
                    yield* Deferred.succeed(promptStarted, undefined);
                    yield* Deferred.await(promptCancelled);
                    return { stopReason: "cancelled" as const };
                  }),
          };
        },
      });
      yield* opened.startTurn(1);
      yield* Deferred.await(promptStarted);
      const startedTurn = Option.getOrThrow(
        yield* Stream.fromQueue(opened.events).pipe(
          Stream.filter((e) => e.type === "provider_turn.updated"),
          Stream.runHead,
        ),
      );
      yield* opened.session.interruptTurn({
        providerThread: opened.providerThread,
        providerTurnId: startedTurn.providerTurn.id,
        requestRuntimeRestart: true,
      });
      assert.equal((yield* opened.nextTerminal())?.status, "interrupted");
      yield* opened.startTurn(2);
      assert.equal((yield* opened.nextTerminal())?.status, "completed");
      assert.equal(runtimeCount, 2);
      assert.deepEqual(resumedSessions, ["mock-session-1"]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    {
      label: "cancels before a restart continuation on a freshly resumed session",
      restartContinuation: true,
      withDetachedSubagent: false,
      expectedOps: ["cancel", "prompt", "prompt"],
    },
    {
      label: "skips cancel when detached subagents are still at work on disk",
      restartContinuation: true,
      withDetachedSubagent: true,
      expectedOps: ["prompt", "prompt"],
    },
  ] as const)("$label", ({ restartContinuation, withDetachedSubagent, expectedOps }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agy-resume-" });
      const subagentRecordPath = path.join(
        brainDir(path, profile, "mock-session-1", "subagents"),
        "child-1.json",
      );
      if (withDetachedSubagent) {
        yield* writeBrainJson(
          fileSystem,
          path,
          profile,
          "mock-session-1",
          "subagents",
          "child-1.json",
          {},
        );
        yield* writeBrainJson(fileSystem, path, profile, "child-1", "messages", "launch.json", {
          sender: "mock-session-1",
          sourceMetadata: { tool: { toolCall: { id: "call_child", name: "invoke_subagent" } } },
        });
      }
      const ops: Array<"cancel" | "prompt"> = [];
      const opened = yield* openAgySession({
        name: "resume-cancel",
        profileDirectory: profile,
        initialNativeThreadId: "mock-session-1",
        mapRuntime: (runtime) => ({
          ...runtime,
          cancel: Effect.sync(() => void ops.push("cancel")).pipe(Effect.andThen(runtime.cancel)),
          prompt: (payload, opts) =>
            Effect.gen(function* () {
              ops.push("prompt");
              if (withDetachedSubagent && ops.length === 1)
                yield* fileSystem.remove(subagentRecordPath).pipe(Effect.ignore);
              return yield* runtime.prompt(payload, opts);
            }),
        }),
      });
      const restartFlag = restartContinuation
        ? { restartContinuationOfRunId: RunId.make("run:cut-short") }
        : {};
      yield* opened.startTurn(1, {
        ...restartFlag,
        message: {
          createdBy: restartContinuation ? "agent" : "user",
          creationSource: restartContinuation ? "server" : "web",
          messageId: MessageId.make("msg-rc-1"),
          text: restartContinuation ? "Continue where you left off." : "Hello",
          attachments: [],
        },
      });
      assert.equal((yield* opened.nextTerminal())?.status, "completed");
      yield* opened.startTurn(2, restartFlag);
      assert.equal((yield* opened.nextTerminal())?.status, "completed");
      assert.deepEqual(ops, [...expectedOps]);
    }).pipe(Effect.provide(layerSession)),
  );
});
