import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  ChatImageAttachment,
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type RuntimeRequestId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type ProviderReplayEntry,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import { buildRuntimeInstructions } from "@cheche/provider-core/server/runtimeInstructions";
import {
  OPENCODE_2_STILL_STOPPING,
  OPENCODE_PROVIDER,
  cheMcpServerName,
} from "@cheche/provider-opencode/testing";
import {
  makeProviderReplayGate,
  type ProviderReplayGate,
} from "@cheche/provider-testing/replayGate";
import { Che_MCP_TOOL_NAMES } from "@cheche/shared/cheMcpToolPresentation";
import {
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@cheche/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { openCode2ReplayRuntime } from "./OpenCode2AdapterV2.testkit.ts";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
const CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
const WORK = "/work/opencode2";
const TITLE = "Prime check";
const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";
const ASSISTANT = "msg_0eb735d5b001oAFVeY5jz3WD4Z";
const instanceId = ProviderInstanceId.make("opencode");
const threadId = ThreadId.make("thread:opencode2-adapter");

const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const replyData = (operation: string, data: unknown) => reply(operation, { data });
const event = (
  type: string,
  data: Record<string, unknown>,
  label?: string,
  version = 1,
): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: {
      id: `evt_${type.replaceAll(".", "")}0000`,
      created: 1,
      type,
      ...(type.startsWith("rpc.") ? { location: { directory: WORK } } : {}),
      data,
      durable: { aggregateID: SESSION, seq: 1, version },
    },
  },
  ...(label === undefined ? {} : { label }),
});

const externalMcpRules = [
  { action: "che-code-*", resource: "*", effect: "deny" },
  { action: "che-code-c26f2f1fb6fbbcc2_*", resource: "*", effect: "allow" },
  { action: "t3u-*", resource: "*", effect: "deny" },
];
const mcpRules = [...externalMcpRules, { action: "browser", resource: "*", effect: "deny" }];
const externalCheRules = [{ action: "*", resource: "*", effect: "allow" }, ...externalMcpRules];
const cheRules = [{ action: "*", resource: "*", effect: "allow" }, ...mcpRules];
const sessionInfo = (overrides: Record<string, unknown> = {}) => ({
  id: SESSION,
  title: TITLE,
  permissions: cheRules,
  projectID: "global",
  model: { id: "big-pickle", providerID: "opencode", variant: "default" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1790656601394, updated: 1790656601394 },
  location: { directory: WORK },
  ...overrides,
});
const modelCatalog = {
  location: { directory: WORK },
  data: [
    {
      id: "big-pickle",
      modelID: "big-pickle",
      providerID: "opencode",
      family: "big-pickle",
      name: "Big Pickle",
      compatibility: { reasoningField: "reasoning_content" },
      package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 1760659200000 },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      status: "active",
      enabled: true,
      limit: { context: 200000, input: 160000, output: 32000 },
    },
  ],
};
const promptAccepted = replyData("session.prompt", {
  id: PROMPT_ID,
  sessionID: SESSION,
  time: { created: 1790656601410 },
  type: "user",
  payload: { text: "hi" },
  delivery: "steer",
});
const promptRun = (text = "<any>"): ReadonlyArray<ProviderReplayEntry> => [
  out("session.prompt", { sessionID: SESSION, text }),
  promptAccepted,
];
const completedTurn = (text = "<any>"): ReadonlyArray<ProviderReplayEntry> => [
  ...promptRun(text),
  event("session.execution.succeeded", { sessionID: SESSION }),
];
const execOk = (sessionID = SESSION) => event("session.execution.succeeded", { sessionID });
const execStart = (sessionID = SESSION) => event("session.execution.started", { sessionID });
const interruptOk = (sessionID = SESSION): ReadonlyArray<ProviderReplayEntry> => [
  out("session.interrupt", { sessionID }),
  reply("session.interrupt", { interrupted: true }),
];
const messageGet = (
  messageID: string,
  found: Record<string, unknown> | "missing" = { text: "prompt", type: "user" },
): ReadonlyArray<ProviderReplayEntry> => [
  out("session.message.get", { sessionID: SESSION, messageID }),
  found === "missing"
    ? reply("session.message.get", {
        status: 404,
        body: {
          _tag: "MessageNotFoundError",
          sessionID: SESSION,
          messageID,
          message: `Message not found: ${messageID}`,
        },
      })
    : replyData("session.message.get", { id: messageID, time: { created: 1 }, ...found }),
];
const newestUserMessage = (messageID: string | null): ReadonlyArray<ProviderReplayEntry> => [
  out("message.list", { sessionID: SESSION, type: "user", order: "desc", limit: "1" }),
  reply("message.list", {
    data:
      messageID === null
        ? []
        : [{ id: messageID, time: { created: 1 }, text: "kept", type: "user" }],
    cursor: {},
  }),
];
const emptyShellInventory: ReadonlyArray<ProviderReplayEntry> = [
  out("shell.list", "<any>"),
  reply("shell.list", { location: { directory: WORK }, data: [] }),
];
const openRequests = (
  permissions: ReadonlyArray<unknown>,
  forms: ReadonlyArray<unknown> = [],
): ReadonlyArray<ProviderReplayEntry> => [
  out("permission.list", { sessionID: SESSION }),
  replyData("permission.list", permissions),
  out("session.form.list", { sessionID: SESSION }),
  replyData("session.form.list", forms),
];
const activeSeq = (
  active: Record<string, { readonly type: "running" }> = {},
): ReadonlyArray<ProviderReplayEntry> => [
  out("session.active"),
  replyData("session.active", active),
];
const listMcp = (
  name: string,
  status: string,
  directory = WORK,
): ReadonlyArray<ProviderReplayEntry> => [
  out("mcp.list", { "location[directory]": directory }),
  reply("mcp.list", {
    location: { directory },
    data: [{ name, status: { status, ...(status === "failed" ? { error: "timed out" } : {}) } }],
  }),
];
const noOpenRequests = openRequests([]);
const otherSessionOpen = (otherId: string): ReadonlyArray<ProviderReplayEntry> => [
  out("session.get", { sessionID: otherId }),
  replyData("session.get", sessionInfo({ id: otherId })),
  out("permission.list", { sessionID: otherId }),
  replyData("permission.list", []),
  out("session.form.list", { sessionID: otherId }),
  replyData("session.form.list", []),
  ...activeSeq(),
];
const putInstructions = (
  sessionID = SESSION,
  value: unknown = "<any>",
): ReadonlyArray<ProviderReplayEntry> => [
  out("session.instructions.entry.put", { sessionID, key: "che-code", value }),
  reply("session.instructions.entry.put", null),
];
const withInstructions = (
  entries: ReadonlyArray<ProviderReplayEntry>,
): ReadonlyArray<ProviderReplayEntry> => {
  const first = entries.findIndex(
    (e) =>
      e.type === "expect_outbound" &&
      typeof e.frame === "object" &&
      e.frame !== null &&
      "type" in e.frame &&
      [
        "session.prompt",
        "session.command",
        "session.compact",
        "command.list",
        "skill.list",
        "rpc.call",
      ].includes(String(e.frame.type)),
  );
  const after = entries.findLastIndex(
    (e, i) =>
      i < first &&
      e.type === "emit_inbound" &&
      typeof e.frame === "object" &&
      e.frame !== null &&
      "operation" in e.frame &&
      String(e.frame.operation).startsWith("mcp."),
  );
  const at = after < 0 ? first : after + 1;
  return first < 0
    ? entries
    : [...entries.slice(0, at), ...putInstructions(), ...entries.slice(at)];
};
const openCode2ReplayRuntimeWithInstructions = (entries: ReadonlyArray<ProviderReplayEntry>) =>
  openCode2ReplayRuntime(withInstructions(entries));
const opening: ReadonlyArray<ProviderReplayEntry> = [
  out("event.subscribe"),
  out("model.list", "<any>"),
  reply("model.list", modelCatalog),
];
const directoryModels = (directory: string): ReadonlyArray<ProviderReplayEntry> => [
  out("model.list", { "location[directory]": directory }),
  reply("model.list", { ...modelCatalog, location: { directory } }),
];
const shellInfo = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  command: "sleep 600",
  status: "running",
  cwd: WORK,
  shell: "/bin/sh",
  file: "/remote/output",
  metadata: { sessionID: SESSION },
  time: { started: 1 },
  ...overrides,
});
const dirResp = (data: unknown) => ({ location: { directory: WORK }, data });

const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const policy = (runtimeMode: "full-access" | "approval-required" = "full-access") => ({
  runtimeMode,
  interactionMode: "default" as const,
  cwd: WORK,
});
const providerThread = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make("provider-thread:opencode2-adapter"),
  driver: OPENCODE_PROVIDER,
  providerInstanceId: instanceId,
  providerSessionId: ProviderSessionId.make("provider-session:opencode2-adapter"),
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});
const turnInput = (
  thread: OrchestrationV2ProviderThread,
  modelSelection: ModelSelection = bigPickle,
  runtimeMode: "full-access" | "approval-required" = "full-access",
) => ({
  appThread: {
    id: threadId,
    title: TITLE,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  } as OrchestrationV2AppThread,
  threadId,
  runId: RunId.make("run:opencode2-adapter"),
  runOrdinal: 1,
  providerTurnOrdinal: 1,
  attemptId: RunAttemptId.make("attempt:opencode2-adapter"),
  rootNodeId: NodeId.make("node:opencode2-adapter"),
  providerThread: thread,
  message: {
    messageId: MessageId.make("message:opencode2-adapter"),
    text: "hi",
    attachments: [],
    createdBy: "user" as const,
    creationSource: "web" as const,
    scheduledTaskId: undefined,
    senderThreadId: undefined,
  },
  modelSelection,
  runtimePolicy: policy(runtimeMode),
});
const secondTurn = (thread: OrchestrationV2ProviderThread) => ({
  ...turnInput(thread),
  runId: RunId.make("run:opencode2-adapter:2"),
  runOrdinal: 2,
  providerTurnOrdinal: 2,
  attemptId: RunAttemptId.make("attempt:opencode2-adapter:2"),
});
const rollbackTurn = (
  thread: OrchestrationV2ProviderThread,
  key: string,
  ordinal: number,
  nativeId: string,
  now: DateTime.Utc,
) => ({
  id: ProviderTurnId.make(`provider-turn:${key}`),
  providerThreadId: thread.id,
  nodeId: NodeId.make(`node:${key}`),
  runAttemptId: RunAttemptId.make(`attempt:${key}`),
  nativeTurnRef: { driver: OPENCODE_PROVIDER, nativeId, strength: "weak" as const },
  ordinal,
  status: "completed" as const,
  startedAt: now,
  completedAt: now,
});
const buildPaths = [
  {
    action: "external_directory",
    resource: "/home/.local/share/opencode/tool-output/*",
    effect: "allow",
  },
];
const agentList = {
  location: { directory: WORK },
  data: [
    {
      id: "build",
      name: "Build",
      request: { settings: {}, headers: {}, body: {} },
      description: "The default agent.",
      mode: "primary",
      hidden: false,
      permissions: [{ action: "*", resource: "*", effect: "allow" }, ...buildPaths],
    },
  ],
};
const supervisedRules = [
  { action: "shell", resource: "*", effect: "ask" },
  { action: "edit", resource: "*", effect: "ask" },
  { action: "external_directory", resource: "*", effect: "ask" },
  ...buildPaths,
  ...mcpRules,
];
const shellAsk = {
  data: {
    id: "per_0eb7c4d7e001Pyt8o50Vi4KrOO",
    sessionID: SESSION,
    action: "shell",
    resources: ["echo FIRST"],
    save: ["echo *"],
    source: { type: "tool", messageID: "msg_0eb7c4330001dYFQKuTpfD780v", id: "call_1" },
  },
};
const colorForm = {
  id: "frm_0eb79ab35001fkvFECSh3wYNVD",
  sessionID: SESSION,
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      title: "Color preference",
      description: "Which color do you prefer?",
      type: "string",
      options: [{ value: "Red", label: "Red" }],
      custom: true,
    },
  ],
};
const nativeGoal = (status: "active" | "paused" | "complete") => ({
  id: "goal-1",
  objective: "Write proof.txt",
  status,
  rounds: 2,
  maxRounds: 100,
  boot: "boot-1",
  updatedAt: 1,
  reason: "Checked proof.txt",
});

const resumed = (
  entries: ReadonlyArray<ProviderReplayEntry>,
  options?: {
    readonly version?: "2.2.1" | "2.2.5" | "2.2.6";
    readonly shellRecovery?: ReadonlyArray<ProviderReplayEntry>;
    readonly pendingBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
    readonly goal?: OrchestrationV2ProviderThread["goal"];
    readonly external?: boolean;
    readonly supervised?: boolean;
    readonly beforeResponse?: (path: string) => Effect.Effect<void>;
    readonly replayGate?: ProviderReplayGate;
    readonly attachmentsDir?: string;
    readonly resolveExtractedTextPath?: (path: string) => Effect.Effect<string | undefined>;
    readonly fileSystem?: FileSystem.FileSystem;
    readonly onPrompt?: (input: unknown) => void;
  },
) =>
  Effect.gen(function* () {
    const runtime = yield* openCode2ReplayRuntime(
      [
        ...opening,
        out("session.get", { sessionID: SESSION }),
        replyData(
          "session.get",
          sessionInfo(options?.external ? { permissions: externalCheRules } : {}),
        ),
        ...noOpenRequests,
        ...(options?.external ? [] : activeSeq()),
        ...(options?.version === "2.2.5" || options?.version === "2.2.6"
          ? [out("rpc.call", "<any>"), reply("rpc.call", { output: null })]
          : []),
        ...(options?.shellRecovery ??
          (options?.version === undefined
            ? []
            : options.version === "2.2.6"
              ? [out("job.list", { kind: "shell" }), reply("job.list", { data: [] })]
              : emptyShellInventory)),
        ...withInstructions([
          ...(options?.supervised === true
            ? [
                out("agent.list", "<any>"),
                reply("agent.list", agentList),
                out("session.update", { sessionID: SESSION, permissions: supervisedRules }),
                reply("session.update", null),
              ]
            : []),
          ...entries,
        ]),
      ],
      {
        ...(options?.version === undefined ? {} : { version: options.version }),
        ...(options?.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
        ...(options?.onPrompt === undefined ? {} : { onPrompt: options.onPrompt }),
        ...(options?.external === undefined ? {} : { external: options.external }),
        ...(options?.beforeResponse === undefined
          ? {}
          : { beforeResponse: options.beforeResponse }),
        ...(options?.replayGate === undefined ? {} : { replayGate: options.replayGate }),
        ...(options?.attachmentsDir === undefined
          ? {}
          : { attachmentsDir: options.attachmentsDir }),
        ...(options?.resolveExtractedTextPath === undefined
          ? {}
          : { resolveExtractedTextPath: options.resolveExtractedTextPath }),
      },
    );
    const thread = yield* runtime.resumeThread({
      providerThread: {
        ...providerThread(yield* DateTime.now),
        ...(options?.goal === undefined ? {} : { goal: options.goal }),
        ...(options?.pendingBackgroundTasks === undefined
          ? {}
          : { pendingBackgroundTasks: options.pendingBackgroundTasks }),
      },
      threadId,
      modelSelection: bigPickle,
      runtimePolicy: policy(options?.supervised === true ? "approval-required" : "full-access"),
    });
    return { runtime, thread };
  });

const requestOf = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
  runtime.events.pipe(
    Stream.filter(
      (
        e,
      ): e is Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { type: "runtime_request.updated" }
      > => e.type === "runtime_request.updated",
    ),
    Stream.map((e) => e.runtimeRequest),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
  );
const terminalOf = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
  runtime.events.pipe(
    Stream.filter(
      (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
        e.type === "turn.terminal",
    ),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
  );
const terminals = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime, count: number) =>
  runtime.events.pipe(
    Stream.filter(
      (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
        e.type === "turn.terminal",
    ),
    Stream.take(count),
    Stream.runCollect,
    Effect.forkScoped,
  );
const collectTurn = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
  runtime.events.pipe(
    Stream.takeUntil((e) => e.type === "turn.terminal"),
    Stream.runCollect,
    Effect.map((c) => Array.from(c)),
    Effect.forkScoped,
  );
const turnItems = (collected: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
  collected.flatMap((e) =>
    e.type === "turn_item.updated" ? [`${e.turnItem.type}:${e.turnItem.status}`] : [],
  );
const errorRows = (collected: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
  collected.flatMap((e) =>
    e.type === "turn_item.updated" && e.turnItem.type === "error" ? [e.turnItem] : [],
  );
const providerTurnId = Effect.gen(function* () {
  const ids = yield* IdAllocator.IdAllocatorV2;
  return ids.derive.providerTurn({
    driver: OPENCODE_PROVIDER,
    nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter`,
  });
}).pipe(Effect.provide(IdAllocator.layer));
const childCreated = (child: string) => ({
  sessionID: child,
  slug: "proud-canyon",
  version: "2.0.18",
  projectID: "global",
  parentID: SESSION,
  location: { directory: WORK },
  subpath: "",
  title: "Sleep",
  agent: "general",
  model: { id: "big-pickle", providerID: "opencode", variant: "default" },
});
const backgroundLaunch = (child: string): ReadonlyArray<ProviderReplayEntry> => {
  const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-background" };
  return [
    ...promptRun(),
    execStart(),
    event("session.tool.input.started", { ...tool, name: "subagent" }),
    event("session.tool.called", {
      ...tool,
      name: "subagent",
      input: { description: "Sleep", prompt: "sleep", background: true },
      executed: false,
    }),
    event("session.created", childCreated(child)),
    event("session.tool.progress", { ...tool, metadata: { sessionID: child, status: "running" } }),
  ];
};
const returnedRunning = (id: string): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: {
      id: `evt_toolsuccess_${id}`,
      created: 1,
      type: "session.tool.success",
      data: {
        sessionID: SESSION,
        assistantMessageID: "msg_assistant",
        id,
        content: [{ type: "text", text: "The subagent is working in the background." }],
        metadata: { sessionID: CHILD, status: "running" },
        executed: true,
      },
      durable: { aggregateID: SESSION, seq: 1, version: 2 },
    },
  },
});
const launchedAndRunning = [
  ...backgroundLaunch(CHILD),
  returnedRunning("call-background"),
  execStart(CHILD),
];
const childReport = (inboxID: string, text: string, child = CHILD, description = "Sleep") =>
  event("session.inbox.enqueued", {
    inboxID,
    sessionID: SESSION,
    item: {
      type: "synthetic",
      payload: {
        text: `<subagent sessionID="${child}" state="completed" description="${description}">\n${text}\n</subagent>`,
        description,
        metadata: { source: "subagent", childID: child, agent: "General", state: "completed" },
      },
      delivery: "steer",
    },
  });
const continuationTurn = (
  thread: OrchestrationV2ProviderThread,
  offer: ProviderContinuationRequests.ProviderContinuationRequest,
  suffix = "wake",
) => ({
  ...turnInput(thread),
  runId: RunId.make(`run:opencode2-adapter:${suffix}`),
  runOrdinal: 2,
  providerTurnOrdinal: 2,
  attemptId: RunAttemptId.make(`attempt:opencode2-adapter:${suffix}`),
  message: {
    ...turnInput(thread).message,
    messageId: offer.messageId!,
    text: offer.detail ?? "",
    createdBy: "agent" as const,
    creationSource: "provider" as const,
  },
});
const reconnected = (
  active: Record<string, unknown>,
  ended?: "succeeded",
  assistant: Record<string, unknown> = {},
  deliveredSteer?: string,
  promptId: string = PROMPT_ID,
): ReadonlyArray<ProviderReplayEntry> => [
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
  out("session.active"),
  replyData("session.active", active),
  out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
  reply("message.list", {
    data: [
      ...(ended === undefined
        ? []
        : [{ id: "msg_idle_gap", time: { created: 3 }, type: "idle", outcome: ended }]),
      {
        id: "msg_assistant_gap",
        time: { created: 2 },
        type: "assistant",
        agent: "build",
        model: { id: "big-pickle", providerID: "opencode", variant: "default" },
        content: [
          { type: "text", text: "Sent while the stream was down." },
          {
            type: "tool",
            id: "call_gap",
            name: "shell",
            executed: true,
            state: {
              status: "completed",
              input: { command: "echo GAP" },
              content: [{ type: "text", text: "GAP" }],
              metadata: {},
            },
            time: { created: 2, ran: 2, completed: 2 },
          },
        ],
        finish: "stop",
        ...assistant,
      },
      ...(deliveredSteer === undefined
        ? []
        : [{ id: deliveredSteer, time: { created: 2 }, text: "steered", type: "user" }]),
      { id: promptId, time: { created: 1 }, text: "hi", type: "user" },
    ],
    cursor: {},
  }),
];
const goalCommandStart = (text: string): ReadonlyArray<ProviderReplayEntry> => [
  out("command.list", "<any>"),
  reply("command.list", dirResp([{ name: "goal" }])),
  out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
  reply("message.list", { data: [], cursor: {} }),
  out("session.command", { sessionID: SESSION, name: "goal", text }),
];
const watchBackgroundTurn = (runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime) =>
  Effect.gen(function* () {
    const attached = yield* Deferred.make<void>();
    const terminal = yield* runtime.events.pipe(
      Stream.tap((e) =>
        e.type === "subagent.updated" && e.subagent.childThreadId !== null
          ? Deferred.succeed(attached, undefined)
          : Effect.void,
      ),
      Stream.filter(
        (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
          e.type === "turn.terminal",
      ),
      Stream.runHead,
      Effect.map(Option.getOrUndefined),
      Effect.forkScoped,
    );
    return { attached: Deferred.await(attached), terminal: Fiber.join(terminal) };
  });
const callAgain = (
  input: Record<string, unknown>,
  id = "call-again",
): ReadonlyArray<ProviderReplayEntry> => {
  const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id };
  return [
    event("session.tool.input.started", { ...tool, name: "subagent" }),
    event("session.tool.called", {
      ...tool,
      name: "subagent",
      input: { description: "Again", prompt: "also this", sessionID: CHILD, ...input },
      executed: false,
    }),
    event("session.tool.progress", { ...tool, metadata: { sessionID: CHILD, status: "running" } }),
    out("session.update", { sessionID: CHILD, permissions: "<any>" }),
    reply("session.update", null),
    returnedRunning(tool.id),
  ];
};
const watchCalls = (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  thread: OrchestrationV2ProviderThread,
) =>
  Effect.gen(function* () {
    const calls = new Map<string, { status: string; result: string | null }>();
    const childTurns = new Map<string, string>();
    const callsAtChildTurnStart = new Map<
      string,
      Record<string, { status: string; result: string | null }>
    >();
    const state: { roster: ReadonlyArray<unknown> | undefined } = { roster: undefined };
    let wake = yield* Deferred.make<void>();
    yield* runtime.events.pipe(
      Stream.tap((e) =>
        Effect.gen(function* () {
          if (e.type === "subagent.updated" && e.subagent.title !== null)
            calls.set(e.subagent.title, { status: e.subagent.status, result: e.subagent.result });
          if (e.type === "provider_thread.updated" && e.providerThread.id === thread.id)
            state.roster = e.providerThread.pendingBackgroundTasks;
          const id =
            e.type === "provider_turn.updated" ? e.providerTurn.nativeTurnRef?.nativeId : undefined;
          if (e.type === "provider_turn.updated" && id?.startsWith(`${CHILD}:turn:`) === true) {
            if (!childTurns.has(id)) callsAtChildTurnStart.set(id, Object.fromEntries(calls));
            childTurns.set(id, e.providerTurn.status);
          }
          yield* Deferred.succeed(wake, undefined);
        }),
      ),
      Stream.runDrain,
      Effect.forkScoped,
    );
    const until = (check: () => boolean): Effect.Effect<void> =>
      Effect.suspend(() =>
        check()
          ? Effect.void
          : Effect.gen(function* () {
              wake = yield* Deferred.make<void>();
              if (!check()) {
                yield* Deferred.await(wake);
                yield* until(check);
              }
            }),
      );
    return { calls, callsAtChildTurnStart, childTurns, state, until };
  });
const revertStageCommit = (
  messageID: string,
  commitReply: unknown = null,
): ReadonlyArray<ProviderReplayEntry> => [
  ...messageGet(messageID),
  out("session.revert.stage", { sessionID: SESSION, messageID, files: false }),
  replyData("session.revert.stage", { messageID, files: [] }),
  out("session.revert.commit", { sessionID: SESSION }),
  reply("session.revert.commit", commitReply),
];
const rollbackTarget = (
  thread: OrchestrationV2ProviderThread,
  key: string,
  turn: ReturnType<typeof rollbackTurn>,
  turns: ReadonlyArray<ReturnType<typeof rollbackTurn>>,
) => ({
  providerThread: thread,
  target: {
    type: "provider_turn" as const,
    checkpointId: CheckpointId.make(`checkpoint:${key}`),
    appRunOrdinal: 1,
    providerTurn: turn,
  },
  providerThreadTurns: turns,
});

it.layer(McpProviderSessions.layer)("OpenCode2 adapter", (it) => {
  it.effect("replays local checkout credential writes and clears around a prompt", () =>
    Effect.gen(function* () {
      const clear = out("session.environment", { sessionID: SESSION, variables: {} });
      const applied = reply("session.environment", null);
      const runtime = yield* openCode2ReplayRuntime([
        ...opening,
        out("session.get", { sessionID: SESSION }),
        replyData("session.get", sessionInfo()),
        clear,
        applied,
        ...noOpenRequests,
        ...activeSeq(),
        ...putInstructions(),
        out("session.environment", { sessionID: SESSION, variables: { GH_TOKEN: "fixture" } }),
        applied,
        ...completedTurn("hi"),
        clear,
        applied,
      ]);
      const thread = yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...turnInput(thread),
        runtimePolicy: { ...policy(), environment: { GH_TOKEN: Redacted.make("fixture") } },
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      yield* runtime.unloadThread!({ providerThread: thread });
    }),
  );

  it.effect("switches the session's model and variant before a turn that changed them", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.switchModel", {
          sessionID: SESSION,
          model: { providerID: "openrouter", id: "deepseek/deepseek-v4-flash", variant: "high" },
        }),
        reply("session.switchModel", null),
        ...completedTurn(),
      ]);
      assert.deepEqual(thread.nativeMetadata?.modelSelection, {
        ...bigPickle,
        options: [{ id: "variant", value: "default" }],
      });
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(
        turnInput(thread, {
          instanceId,
          model: "openrouter/deepseek/deepseek-v4-flash",
          options: [{ id: "variant", value: "high" }],
        }),
      );
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }),
  );

  it.effect("resumes through OpenCode with an empty native prompt", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(completedTurn(""));
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const { message, ...input } = turnInput(thread);
      yield* runtime.resumeTurn!({ ...input, messageId: message.messageId });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      failureClass: "provider_error",
      error: { type: "provider.quota", message: "Insufficient account funds", status: 402 },
    },
    {
      failureClass: "usage_limit",
      error: { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 },
    },
  ] as const)(
    "classifies $error.type ($error.status) as $failureClass",
    ({ error, failureClass }) =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          ...promptRun(),
          event("session.retry.scheduled", {
            sessionID: SESSION,
            assistantMessageID: ASSISTANT,
            attempt: 2,
            at: 2_001,
            error,
          }),
          event("session.execution.failed", { sessionID: SESSION, error }),
        ]);
        const collected = yield* collectTurn(runtime);
        yield* runtime.startTurn(turnInput(thread));
        const seen = yield* Fiber.join(collected);
        assert.deepInclude(errorRows(seen)[0], {
          status: "running",
          failure: {
            class: failureClass,
            code: error.type,
            message: error.message,
            retryable: true,
          },
        });
        assert.deepInclude(
          seen.find((e) => e.type === "turn.terminal"),
          {
            status: "failed",
            failure: {
              class: failureClass,
              code: error.type,
              message: error.message,
              retryable: null,
            },
          },
        );
      }),
  );

  it.effect(
    "classifies a Claude weekly limit as a usage limit that resets at its reported time",
    () =>
      Effect.gen(function* () {
        const message =
          "You've hit your weekly limit · resets 9pm (Europe/Paris) Resets at 2026-11-02T20:00:00.000Z.";
        const { runtime, thread } = yield* resumed([
          ...promptRun(),
          event("session.execution.failed", {
            sessionID: SESSION,
            error: { type: "provider.unknown", message },
          }),
        ]);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        yield* runtime.startTurn(turnInput(thread));
        assert.deepEqual((yield* Fiber.join(terminal))?.failure, {
          class: "usage_limit",
          code: "provider.unknown",
          message,
          retryable: null,
          resetAt: "2026-11-02T20:00:00.000Z",
        });
      }),
  );

  it.effect("stops running turns on an external server when the session closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { runtime, thread } = yield* resumed([...promptRun(), ...interruptOk()], {
        external: true,
      }).pipe(Scope.provide(scope));
      yield* runtime.startTurn(turnInput(thread));
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect.each(["failed", "thread"] as const)(
    "tracks native background shells through launch, retained output, stop=%s",
    (stop) =>
      Effect.gen(function* () {
        const stopped = stop === "thread";
        const shellID = "sh_background";
        const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-shell" };
        const gate = makeProviderReplayGate(["shell-exit"]);
        const outReply = (output: string, cursor = 9) => [
          out("shell.output", "<any>"),
          reply("shell.output", dirResp({ output, cursor, size: 9, truncated: false })),
        ];
        const { runtime, thread } = yield* resumed(
          [
            ...promptRun(),
            execStart(),
            event("session.tool.input.started", { ...tool, name: "shell" }),
            event("session.tool.called", {
              ...tool,
              name: "shell",
              input: { command: "echo retained", background: true },
              executed: false,
            }),
            event(
              "session.tool.success",
              {
                ...tool,
                content: [{ type: "text", text: "Launched" }],
                metadata: { shellID },
                executed: false,
              },
              undefined,
              2,
            ),
            ...outReply("retained\n"),
            execOk(),
            ...(stopped
              ? []
              : [event("shell.exited", { id: shellID, exit: 7, status: "exited" }, "shell-exit")]),
            ...outReply(""),
            ...(stopped
              ? [
                  out("shell.remove", { id: shellID, "location[directory]": WORK }),
                  event("shell.exited", { id: shellID, exit: 143, status: "exited" }),
                  reply("shell.remove", null),
                ]
              : []),
          ],
          { replayGate: gate },
        );
        const items: Array<OrchestrationV2TurnItem> = [];
        const terminal = yield* runtime.events.pipe(
          Stream.tap((e) =>
            Effect.sync(() => void (e.type === "turn_item.updated" && items.push(e.turnItem))),
          ),
          Stream.filter((e) => e.type === "turn.terminal"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        yield* Fiber.join(terminal);
        assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
        assert.deepEqual(
          yield* runtime.awaitBackgroundTasks!({
            providerThread: thread,
            taskIds: [shellID, shellID, "sh_unknown"],
            awaited: true,
          }),
          { matched: [shellID] },
        );
        const settled = yield* runtime.events.pipe(
          Stream.tap((e) =>
            Effect.sync(() => void (e.type === "turn_item.updated" && items.push(e.turnItem))),
          ),
          Stream.filter(
            (e) =>
              e.type === "provider_thread.updated" &&
              e.providerThread.pendingBackgroundTasks?.length === 0,
          ),
          Stream.runHead,
          Effect.forkScoped,
        );
        if (stopped)
          yield* runtime.interruptTurn({
            providerThread: thread,
            providerTurnId: yield* providerTurnId,
            requestRuntimeRestart: true,
          });
        else gate.release("shell-exit");
        yield* Fiber.join(settled);
        assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
        assert.deepInclude(items.filter((i) => i.type === "command_execution").at(-1), {
          type: "command_execution",
          status: stopped ? "interrupted" : "failed",
          ...(stopped ? {} : { exitCode: 7 }),
          output: "retained\n",
        });
      }),
  );

  it.effect.each(["fallback", "settled", "awaited"] as const)(
    "recovers only owned native shells using %s inventory",
    (discovery) =>
      Effect.gen(function* () {
        const awaited = discovery === "awaited";
        const id = "sh_recovered";
        const info = shellInfo(id, discovery === "settled" ? { status: "exited", exit: 0 } : {});
        const inventory: Array<ProviderReplayEntry> = [
          out("job.list", { sessionID: SESSION, kind: "shell", descendants: "true" }),
          reply(
            "job.list",
            discovery === "fallback"
              ? { status: 404, body: {} }
              : {
                  data: [
                    {
                      kind: "shell",
                      shellID: id,
                      sessionID: SESSION,
                      command: info.command,
                      status: discovery === "settled" ? "completed" : "running",
                    },
                  ],
                },
          ),
          ...(discovery === "fallback"
            ? [
                out("shell.list", "<any>"),
                reply(
                  "shell.list",
                  dirResp([info, shellInfo("sh_other", { metadata: { sessionID: "ses_other" } })]),
                ),
              ]
            : []),
          out("shell.get", { id }),
          reply("shell.get", dirResp(info)),
          out("shell.output", { id, cursor: "0" }),
          reply(
            "shell.output",
            dirResp({ output: "retained", cursor: 8, size: 8, truncated: false }),
          ),
        ];
        const { runtime, thread } = yield* resumed(
          discovery === "settled"
            ? []
            : [
                out("shell.output", { id, cursor: "8" }),
                reply(
                  "shell.output",
                  dirResp({ output: "", cursor: 8, size: 8, truncated: false }),
                ),
                out("shell.remove", { id }),
                reply("shell.remove", null),
              ],
          {
            version: "2.2.6",
            shellRecovery: inventory,
            external: true,
            ...(awaited
              ? {
                  pendingBackgroundTasks: [
                    {
                      taskId: id,
                      kind: "command" as const,
                      description: info.command,
                      awaited: true,
                    },
                  ],
                }
              : {}),
          },
        );
        const rosterEnded = yield* Deferred.make<void>();
        const items: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        yield* runtime.events.pipe(
          Stream.runForEach((e) =>
            Effect.gen(function* () {
              if (
                e.type === "provider_thread.updated" &&
                e.sessionScoped === true &&
                e.providerThread.pendingBackgroundTasks?.length === 0
              )
                yield* Deferred.succeed(rosterEnded, undefined);
              if (e.type === "turn_item.updated" && e.turnItem.type === "command_execution")
                items.push(e);
            }),
          ),
          Effect.forkScoped,
        );
        assert.deepEqual(
          thread.pendingBackgroundTasks ?? [],
          discovery === "settled"
            ? []
            : [
                {
                  taskId: id,
                  kind: "command",
                  description: info.command,
                  ...(awaited ? { awaited: true } : {}),
                },
              ],
        );
        assert.equal(
          yield* runtime.hasPendingBackgroundWorkForThread!(thread),
          discovery !== "settled",
        );
        yield* runtime.stopTask!({ providerThread: thread, taskId: "sh_other" });
        assert.deepEqual(
          yield* runtime.awaitBackgroundTasks!({
            providerThread: thread,
            taskIds: [id, "sh_other"],
            awaited: true,
          }),
          { matched: discovery === "settled" ? [] : [id] },
        );
        yield* runtime.stopTask!({ providerThread: thread, taskId: id });
        yield* Deferred.await(rosterEnded);
        assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
        const lastItem = items.at(-1);
        assert.equal(
          lastItem?.type === "turn_item.updated" && lastItem.turnItem.status,
          discovery === "settled" ? "completed" : "interrupted",
        );
      }),
  );

  it.effect("continues recovering and stopping native work when shell remove fails", () =>
    Effect.gen(function* () {
      const ids = ["sh_unreachable", "sh_stoppable"];
      const output = (id: string) => [
        out("shell.output", { id }),
        reply("shell.output", dirResp({ output: "", cursor: 0, size: 0, truncated: false })),
      ];
      const { runtime, thread } = yield* resumed(
        [
          ...backgroundLaunch(CHILD),
          ...output(ids[0]!),
          out("shell.remove", { id: ids[0] }),
          reply("shell.remove", { status: 500, body: {} }),
          ...output(ids[1]!),
          out("shell.remove", { id: ids[1] }),
          reply("shell.remove", null),
          ...interruptOk(CHILD),
          ...interruptOk(SESSION),
          event("session.execution.interrupted", { sessionID: SESSION }),
          ...output(ids[0]!),
          out("shell.remove", { id: ids[0] }),
          reply("shell.remove", null),
        ],
        {
          version: "2.2.1",
          shellRecovery: [
            out("shell.list", "<any>"),
            reply("shell.list", dirResp(ids.map((id) => shellInfo(id)))),
            ...ids.flatMap((id) => [
              out("shell.get", { id }),
              reply("shell.get", dirResp(shellInfo(id))),
              ...output(id),
            ]),
          ],
        },
      );
      const watch = yield* watchBackgroundTurn(runtime);
      yield* runtime.startTurn(turnInput(thread));
      yield* watch.attached;
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      assert.equal((yield* watch.terminal)?.status, "interrupted");
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      yield* runtime.stopTask!({ providerThread: thread, taskId: ids[0]! });
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }),
  );

  it.effect("keeps background subagents running when a turn is interrupted to restart it", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        ...interruptOk(),
        event("session.execution.interrupted", { sessionID: SESSION }),
      ]);
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      const watch = yield* watchBackgroundTurn(runtime);
      yield* runtime.startTurn(turnInput(thread));
      yield* watch.attached;
      const childResult = { message: "Child note" };
      yield* mcpSessions.recordToolResult(threadId, "send_to_user", childResult, {
        sentMessage: childResult.message,
      });
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
      });
      assert.equal((yield* watch.terminal)?.status, "interrupted");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
      assert.deepEqual(yield* mcpSessions.takeToolResult(threadId, "send_to_user", childResult), {
        sentMessage: childResult.message,
      });
    }).pipe(Effect.scoped),
  );

  it.effect("stops background subagents on a user Stop", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        ...interruptOk(CHILD),
        ...interruptOk(SESSION),
        event("session.execution.interrupted", { sessionID: SESSION }),
      ]);
      const watch = yield* watchBackgroundTurn(runtime);
      yield* runtime.startTurn(turnInput(thread));
      yield* watch.attached;
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      assert.equal((yield* watch.terminal)?.status, "interrupted");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }),
  );

  it.effect("gives a background subagent the rules of a mode changed while it runs", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        execOk(),
        out("agent.list", "<any>"),
        reply("agent.list", agentList),
        out("session.update", { sessionID: SESSION, permissions: supervisedRules }),
        reply("session.update", null),
        out("session.update", {
          sessionID: CHILD,
          permissions: [...supervisedRules.slice(0, 3), ...mcpRules],
        }),
        reply("session.update", null),
        ...completedTurn(),
      ]);
      const firstEnded = yield* Deferred.make<void>();
      const ended = yield* runtime.events.pipe(
        Stream.filter(
          (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            e.type === "turn.terminal",
        ),
        Stream.tap(() => Deferred.succeed(firstEnded, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(firstEnded);
      yield* runtime.startTurn({
        ...secondTurn(thread),
        runtimePolicy: policy("approval-required"),
      });
      assert.deepEqual(
        [...(yield* Fiber.join(ended))].map((t) => t.status),
        ["completed", "completed"],
      );
    }),
  );

  it.effect("settles a failed background subagent", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        execOk(),
        event("session.execution.failed", {
          sessionID: CHILD,
          error: { type: "provider.quota", message: "Rate limit exceeded." },
        }),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(turnInput(thread));
      yield* watch.until(
        () => watch.calls.get("Sleep")?.status === "failed" && watch.state.roster?.length === 0,
      );
      assert.deepEqual(watch.state.roster, []);
      assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
    }),
  );

  it.effect("settles every call that joined a running subagent with its one report", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        ...callAgain({ background: true }),
        execOk(),
        execOk(CHILD),
        childReport("msg_report", "CHILD_OK"),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(turnInput(thread));
      yield* watch.until(
        () =>
          watch.calls.get("Again")?.status === "completed" &&
          watch.calls.get("Sleep")?.status === "completed" &&
          watch.state.roster?.length === 0,
      );
      assert.deepEqual(Object.fromEntries(watch.calls), {
        Sleep: { status: "completed", result: "CHILD_OK" },
        Again: { status: "completed", result: "CHILD_OK" },
      });
    }),
  );

  it.effect("keeps a call to a finished subagent for its own run's report", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        execOk(CHILD),
        ...callAgain({ background: true }),
        childReport("msg_report_1", "FIRST_OK"),
        execStart(CHILD),
        execOk(CHILD),
        execOk(),
        childReport("msg_report_2", "SECOND_OK"),
      ]);
      const watch = yield* watchCalls(runtime, thread);
      yield* runtime.startTurn(turnInput(thread));
      yield* watch.until(() => watch.childTurns.has(`${CHILD}:turn:2`));
      assert.deepEqual(watch.callsAtChildTurnStart.get(`${CHILD}:turn:2`), {
        Sleep: { status: "completed", result: "FIRST_OK" },
        Again: { status: "running", result: null },
      });
      yield* watch.until(() => watch.calls.get("Again")?.status === "completed");
      assert.deepEqual(watch.calls.get("Again"), { status: "completed", result: "SECOND_OK" });
    }),
  );

  it.effect("stops a foreground subagent's background subagent after the turn ended", () =>
    Effect.gen(function* () {
      const MIDDLE = "ses_middle0000000000000000000";
      const DEEP = "ses_grandchild00000000000000";
      const toolOf = (session: string, id: string) => ({
        sessionID: session,
        assistantMessageID: `msg_assistant_${id}`,
        id,
      });
      const offered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        ...promptRun(),
        execStart(),
        event("session.tool.input.started", {
          ...toolOf(SESSION, "call-middle"),
          name: "subagent",
        }),
        event("session.tool.called", {
          ...toolOf(SESSION, "call-middle"),
          name: "subagent",
          input: { description: "Middle", prompt: "delegate" },
          executed: false,
        }),
        event("session.created", { ...childCreated(MIDDLE), title: "Middle" }),
        event("session.tool.progress", {
          ...toolOf(SESSION, "call-middle"),
          metadata: { sessionID: MIDDLE, status: "running" },
        }),
        execStart(MIDDLE),
        event("session.tool.input.started", { ...toolOf(MIDDLE, "call-deep"), name: "subagent" }),
        event("session.tool.called", {
          ...toolOf(MIDDLE, "call-deep"),
          name: "subagent",
          input: { description: "Deep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", { ...childCreated(DEEP), parentID: MIDDLE, title: "Deep" }),
        event("session.tool.progress", {
          ...toolOf(MIDDLE, "call-deep"),
          metadata: { sessionID: DEEP, status: "running" },
        }),
        event("session.tool.success", {
          ...toolOf(MIDDLE, "call-deep"),
          content: [{ type: "text", text: "The subagent is working in the background." }],
          metadata: { sessionID: DEEP, status: "running", truncated: false },
          executed: false,
        }),
        execStart(DEEP),
        execOk(MIDDLE),
        event("session.tool.success", {
          ...toolOf(SESSION, "call-middle"),
          content: [{ type: "text", text: `<subagent sessionID="${MIDDLE}" state="completed">` }],
          metadata: { sessionID: MIDDLE, status: "completed", truncated: false },
          executed: false,
        }),
        execOk(),
        ...interruptOk(DEEP),
        event("session.execution.interrupted", { sessionID: DEEP }),
        event("session.inbox.enqueued", {
          inboxID: "msg_deep_report",
          sessionID: MIDDLE,
          item: {
            type: "synthetic",
            payload: {
              text: `<subagent sessionID="${DEEP}" state="cancelled" description="Deep">\nDEEP_OK\n</subagent>`,
              description: "Deep",
              metadata: { source: "subagent", childID: DEEP, agent: "General", state: "cancelled" },
            },
            delivery: "steer",
          },
        }),
        execStart(MIDDLE),
        ...interruptOk(MIDDLE),
        event("session.execution.interrupted", { sessionID: MIDDLE }),
        execStart(),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Deferred.succeed(offered, undefined).pipe(Effect.asVoid),
          take: Effect.never,
        }),
      );
      const deep: Array<string> = [];
      const middleTurns = new Set<string>();
      const ended = yield* runtime.events.pipe(
        Stream.tap((e) =>
          Effect.sync(() => {
            if (e.type === "subagent.updated" && e.subagent.title === "Deep")
              deep.push(e.subagent.status);
            const id =
              e.type === "provider_turn.updated"
                ? e.providerTurn.nativeTurnRef?.nativeId
                : undefined;
            if (id?.startsWith(`${MIDDLE}:turn:`) === true) middleTurns.add(id);
          }),
        ),
        Stream.filter((e) => e.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      assert.equal(Option.getOrUndefined(yield* Fiber.join(ended))?.status, "completed");
      assert.equal(deep.at(-1), "running");
      assert.isTrue(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      const interrupted = yield* runtime.events.pipe(
        Stream.filter(
          (e) =>
            e.type === "subagent.updated" &&
            e.subagent.title === "Deep" &&
            e.subagent.status === "interrupted",
        ),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* Deferred.await(offered);
      yield* Fiber.join(interrupted);
      assert.deepEqual([...middleTurns], [`${MIDDLE}:turn:1`]);
    }),
  );

  it.effect("never lets a timed-out Stop's late end finish the next turn", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["late-end"]);
      const { runtime, thread } = yield* resumed(
        [
          ...promptRun(),
          out("session.interrupt", { sessionID: SESSION }),
          reply("session.interrupt", "<hang>"),
          event("session.execution.succeeded", { sessionID: SESSION }, "late-end"),
          ...promptRun(),
          execStart(),
          event("session.execution.failed", {
            sessionID: SESSION,
            error: { type: "provider", message: "second turn failed" },
          }),
        ],
        { replayGate: gate },
      );
      const lateEnd = yield* Deferred.make<void>();
      const ended = yield* runtime.events.pipe(
        Stream.filter(
          (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
            e.type === "turn.terminal",
        ),
        Stream.tap(() => Deferred.succeed(lateEnd, undefined)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const interrupt = yield* runtime
        .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(interrupt).pipe(Effect.flip);
      gate.release("late-end");
      yield* Deferred.await(lateEnd);
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.equal(first?.status, "interrupted");
      assert.equal(second?.status, "failed");
      assert.equal(second?.failure?.message, "second turn failed");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("checks the server before prompting again after a prompt request failed", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        reply("session.prompt", {
          status: 502,
          body: { _tag: "UnknownError", message: "bad gateway" },
        }),
        out("session.active"),
        reply("session.active", { data: { [SESSION]: { type: "running" } } }),
        ...interruptOk(),
      ]);
      const ended = yield* terminals(runtime, 2);
      yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.equal(first?.status, "failed");
      assert.equal(second?.failure?.message, OPENCODE_2_STILL_STOPPING);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("moves the session when the thread's worktree changed", () =>
    Effect.gen(function* () {
      const runtime = yield* openCode2ReplayRuntimeWithInstructions([
        ...opening,
        ...directoryModels("/work/opencode2-feature"),
        out("session.get", { sessionID: SESSION }),
        replyData("session.get", sessionInfo()),
        ...noOpenRequests,
        ...activeSeq(),
        out("session.move", { sessionID: SESSION, directory: "/work/opencode2-feature" }),
        reply("session.move", null),
      ]);
      yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: { ...policy(), cwd: "/work/opencode2-feature" },
      });
    }),
  );

  it.effect("breaks the thread and forgets it when the session was deleted outside Che", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, text: "<any>" }),
        reply("session.prompt", {
          status: 404,
          body: {
            _tag: "SessionNotFoundError",
            sessionID: SESSION,
            message: `Session not found: ${SESSION}`,
          },
        }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread)).pipe(Effect.ignore);
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.equal(ended?.threadDisposition, "broken");
      assert.include(
        (yield* runtime.startTurn(turnInput(thread)).pipe(Effect.flip)).message,
        "not registered",
      );
    }),
  );

  it.effect.each([
    {
      name: "approval",
      request: event("permission.asked", shellAsk.data),
      method: "permission.reply",
      body: { sessionID: SESSION, requestID: shellAsk.data.id, decision: "once" },
      response: { decision: "accept" },
      outcome: "Success",
    },
    {
      name: "form",
      request: event("form.created", { form: colorForm }),
      method: "session.form.reply",
      body: { sessionID: SESSION, formID: colorForm.id, answer: { q0: "Red" } },
      response: { answers: { q0: "Red" } },
      outcome: "Failure",
    },
  ] as const)("ends the turn when the $name response cannot be delivered", (sample) =>
    Effect.gen(function* () {
      const failedReply = reply(sample.method, {
        status: 500,
        body: { _tag: "UnknownError", message: "reply failed" },
      });
      const { runtime, thread } = yield* resumed(
        [
          ...promptRun(),
          sample.request,
          out(sample.method, sample.body),
          failedReply,
          out(sample.method, sample.body),
          failedReply,
          ...interruptOk(),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      const response = yield* runtime
        .respondToRuntimeRequest({
          requestId: (yield* Fiber.join(requested))!.id,
          ...sample.response,
        })
        .pipe(Effect.result);
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.equal(
        ended?.status === "failed" ? ended.failure.message : undefined,
        "OpenCode is waiting on a request CheCode couldn't answer.",
      );
      assert.equal(response._tag, sample.outcome);
    }),
  );

  it.effect("declines a form Che cannot show with the reason, instead of leaving it open", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...promptRun(),
        event("form.created", {
          form: {
            id: colorForm.id,
            sessionID: SESSION,
            title: "MCP authorization",
            metadata: { kind: "mcp" },
            fields: [
              {
                key: "authorization",
                type: "external",
                url: "https://example.com/authorize",
                title: "Authorize",
              },
            ],
          },
        }),
        out("session.form.cancel", { sessionID: SESSION, formID: colorForm.id }),
        reply("session.form.cancel", null),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      const ended = yield* Fiber.join(terminal);
      assert.equal(ended?.status, "failed");
      assert.include(
        ended?.status === "failed" ? ended.failure.message : "",
        "asked for a link to open",
      );
    }),
  );

  it.effect("asks a subagent's permission request on the parent thread's turn", () =>
    Effect.gen(function* () {
      const child = "ses_f0e5aa64cffelFnoQRL0DAA9BH";
      const { runtime, thread } = yield* resumed(
        [
          ...promptRun(),
          event("session.created", { ...childCreated(child), permissions: supervisedRules }),
          event("permission.asked", { ...shellAsk.data, sessionID: child }),
          out("permission.reply", {
            sessionID: child,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", null),
          event("permission.replied", {
            sessionID: child,
            requestID: shellAsk.data.id,
            reply: "once",
          }),
          execOk(),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      const request = yield* Fiber.join(requested);
      assert.equal(request?.nativeRequestRef?.nativeId, shellAsk.data.id);
      yield* runtime.respondToRuntimeRequest({ requestId: request!.id, decision: "accept" });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }),
  );

  it.effect("keeps 'allow this session' in the session's rules, not OpenCode's saved grants", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          ...promptRun(),
          event("permission.asked", shellAsk.data),
          out("session.update", {
            sessionID: SESSION,
            permissions: [
              ...supervisedRules.slice(0, 3),
              { action: "shell", resource: "echo *", effect: "allow" },
              ...supervisedRules.slice(3),
            ],
          }),
          reply("session.update", null),
          out("permission.reply", {
            sessionID: SESSION,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", null),
          execOk(),
        ],
        { supervised: true },
      );
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      yield* runtime.respondToRuntimeRequest({
        requestId: (yield* Fiber.join(requested))!.id,
        decision: "acceptForSession",
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }),
  );

  it.effect("allows a thread's other folders, except ones whose path would match siblings", () =>
    Effect.gen(function* () {
      const permissions = [
        ...supervisedRules.slice(0, 3),
        { action: "external_directory", resource: "/repos/api/*", effect: "allow" },
        ...supervisedRules.slice(3),
      ];
      const runtime = yield* openCode2ReplayRuntime([
        ...opening,
        out("agent.list", "<any>"),
        reply("agent.list", agentList),
        out("session.create", {
          location: { directory: WORK },
          model: { providerID: "opencode", id: "big-pickle" },
          permissions,
        }),
        replyData("session.create", sessionInfo({ permissions })),
      ]);
      const created = yield* runtime.ensureThread({
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: {
          ...policy("approval-required"),
          workspace: { folders: [], extraRoots: ["/repos/api/", "/repos/api?", "/repos/a*"] },
        },
      });
      assert.equal(created.nativeThreadRef?.nativeId, SESSION);
    }),
  );

  it.effect("reconciles a pending steer after reconnect without losing its execution", () =>
    Effect.gen(function* () {
      const steerId = `msg_che_steer_${SESSION}:message:opencode2-adapter:steer`;
      const reconnect = reconnected({}, "succeeded");
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          event("rpc.opencode.goal.changed", { sessionID: SESSION, goal: nativeGoal("active") }),
          out("session.prompt", "<any>"),
          replyData("session.prompt", {
            id: steerId,
            sessionID: SESSION,
            time: { created: 2 },
            type: "user",
            payload: { text: "steered" },
            delivery: "steer",
          }),
          ...reconnect.slice(0, 2),
          out("rpc.call", "<any>"),
          reply("rpc.call", { output: { unreadable: true } }),
          ...emptyShellInventory,
          ...reconnect.slice(2),
          execStart(),
          event("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
          event("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_delayed_steer",
            ordinal: 0,
            text: "Steer processed",
          }),
          execOk(),
        ],
        { version: "2.2.5" },
      );
      const events = yield* collectTurn(runtime);
      yield* runtime.startTurn(turnInput(thread));
      yield* runtime.steerTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
        threadId,
        runId: turnInput(thread).runId,
        message: {
          ...turnInput(thread).message,
          messageId: MessageId.make("message:opencode2-adapter:steer"),
          text: "steered",
        },
      });
      const collected = yield* Fiber.join(events);
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
      assert.isTrue(
        collected.some(
          (e) =>
            e.type === "turn_item.updated" &&
            e.turnItem.type === "assistant_message" &&
            e.turnItem.text === "Steer processed",
        ),
      );
    }),
  );

  it.effect("ends a turn that finished while the stream was down with the server's outcome", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
        promptAccepted,
        event("session.step.started", {
          sessionID: SESSION,
          assistantMessageID: "msg_before_gap",
          agent: "build",
          model: { id: "big-pickle", providerID: "opencode", variant: "default" },
          started: 1,
        }),
        event("session.step.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_before_gap",
          finish: "tool-calls",
          cost: 0,
          tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        }),
        ...reconnected({}, "succeeded"),
      ]);
      const events = yield* collectTurn(runtime);
      yield* runtime.startTurn(turnInput(thread));
      const collected = yield* Fiber.join(events);
      assert.includeMembers(turnItems(collected), [
        "assistant_message:completed",
        "command_execution:completed",
      ]);
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
      const settled = collected.findLast(
        (e) => e.type === "provider_turn.updated" && e.providerTurn.completedAt !== null,
      );
      const usage =
        settled?.type === "provider_turn.updated" ? settled.providerTurn.turnTokenUsage : undefined;
      assert.deepInclude(usage, { usageStatus: "partial", inputTokens: 100, outputTokens: 10 });
      assert.notProperty(usage, "models");
    }),
  );

  it.effect("finishes a workspace command with no execution after an HTTP 503 status check", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        out("command.list", "<any>"),
        reply("command.list", dirResp([{ name: "noop" }])),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "1" }),
        reply("message.list", {
          data: [
            { id: "msg_idle_before", time: { created: 1 }, type: "idle", outcome: "succeeded" },
          ],
          cursor: {},
        }),
        out("session.command", { sessionID: SESSION, name: "noop", text: "" }),
        reply("session.command", null),
        out("session.active"),
        reply("session.active", { status: 503, body: { message: "Temporarily unavailable" } }),
      ]);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn({
        ...turnInput(thread),
        message: { ...turnInput(thread).message, text: "/noop" },
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "failed");
    }).pipe(Effect.scoped),
  );

  it.effect("recovers an owned server after more than five HTTP 503 reconciliation replies", () =>
    Effect.gen(function* () {
      const allowRecovery = yield* Deferred.make<void>();
      const attempts = yield* Queue.unbounded<void>();
      let attempt = 0;
      const { runtime, thread } = yield* resumed(
        [
          ...promptRun(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...Array.from({ length: 6 }, () => [
            out("session.active"),
            reply("session.active", { status: 503, body: { message: "Recovering" } }),
          ]).flat(),
          ...reconnected({ [SESSION]: { type: "running" } }).slice(2),
          ...noOpenRequests,
          execOk(),
        ],
        {
          beforeResponse: (path) =>
            path === "/api/session/active"
              ? Effect.gen(function* () {
                  attempt += 1;
                  yield* Queue.offer(attempts, undefined);
                  if (attempt === 8) yield* Deferred.await(allowRecovery);
                })
              : Effect.void,
        },
      );
      yield* Queue.take(attempts);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      for (let retry = 0; retry < 6; retry += 1) {
        yield* Queue.take(attempts);
        yield* TestClock.adjust("30 seconds");
      }
      yield* Queue.take(attempts);
      yield* Deferred.succeed(allowRecovery, undefined);
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }),
  );

  it.effect.each([
    { external: true, status: 503, tries: 5 },
    { external: false, status: 401, tries: 1 },
  ])("bounds recovery (external=$external, status=$status)", ({ external, status, tries }) =>
    Effect.gen(function* () {
      const attempts = yield* Queue.unbounded<void>();
      const { runtime, thread } = yield* resumed(
        [
          ...promptRun(),
          { type: "runtime_exit", status: "success" },
          ...Array.from({ length: tries }, () => [
            out("event.subscribe"),
            out("session.active"),
            reply("session.active", { status, body: { message: "Unavailable" } }),
          ]).flat(),
        ],
        {
          external,
          beforeResponse: (path) =>
            path === "/api/session/active"
              ? Queue.offer(attempts, undefined).pipe(Effect.asVoid)
              : Effect.void,
        },
      );
      if (!external) yield* Queue.take(attempts);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      for (let attempt = 1; attempt < tries; attempt += 1) {
        yield* Queue.take(attempts);
        yield* TestClock.adjust("2 seconds");
      }
      yield* Queue.take(attempts);
      assert.equal((yield* Fiber.join(terminal))?.status, "failed");
    }),
  );

  it.effect("restores approvals and questions from lists after slow recovery", () =>
    Effect.gen(function* () {
      let holdReads = false;
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const requests = yield* Queue.unbounded<RuntimeRequestId>();
      const { runtime, thread } = yield* resumed(
        [
          out("session.prompt", { sessionID: SESSION, id: PROMPT_ID, text: "<any>" }),
          promptAccepted,
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...openRequests([shellAsk.data], [colorForm]),
          out("permission.reply", {
            sessionID: SESSION,
            requestID: shellAsk.data.id,
            decision: "once",
          }),
          reply("permission.reply", null),
          out("session.form.reply", {
            sessionID: SESSION,
            formID: colorForm.id,
            answer: { q0: "Red" },
          }),
          reply("session.form.reply", null),
          execOk(),
        ],
        {
          supervised: true,
          beforeResponse: (path) =>
            holdReads && path.endsWith("/message")
              ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
        },
      );
      const ended = yield* Deferred.make<string>();
      yield* runtime.events.pipe(
        Stream.runForEach((e) =>
          Effect.gen(function* () {
            if (e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending")
              yield* Queue.offer(requests, e.runtimeRequest.id);
            if (e.type === "turn.terminal") yield* Deferred.succeed(ended, e.status);
          }),
        ),
        Effect.forkScoped,
      );
      holdReads = true;
      yield* runtime.startTurn(turnInput(thread, bigPickle, "approval-required"));
      yield* Deferred.await(reading);
      yield* TestClock.adjust("2 minutes");
      assert.equal(yield* Queue.size(requests), 0);
      yield* Deferred.succeed(resume, undefined);
      yield* runtime.respondToRuntimeRequest({
        requestId: yield* Queue.take(requests),
        decision: "accept",
      });
      yield* runtime.respondToRuntimeRequest({
        requestId: yield* Queue.take(requests),
        answers: { q0: "Red" },
      });
      assert.equal(yield* Deferred.await(ended), "completed");
    }),
  );

  it.effect("honors a confirmed Stop during recovery and ignores its late backfill", () =>
    Effect.gen(function* () {
      const recovered = yield* Deferred.make<void>();
      const reading = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed(
        [
          ...promptRun(),
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...interruptOk(),
          ...noOpenRequests,
          event("session.execution.interrupted", { sessionID: SESSION }),
          event("session.model.selected", {
            sessionID: SESSION,
            model: { providerID: "opencode", id: "recovered" },
          }),
        ],
        {
          beforeResponse: (path) =>
            path.endsWith("/message")
              ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
        },
      );
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const stopped = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.runForEach((e) =>
          Effect.gen(function* () {
            collected.push(e);
            if (
              e.type === "provider_thread.updated" &&
              e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/recovered"
            )
              yield* Deferred.succeed(recovered, undefined);
            if (e.type === "turn.terminal") yield* Deferred.succeed(stopped, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(reading);
      const stopping = yield* runtime
        .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(stopping);
      yield* Deferred.await(stopped);
      yield* Deferred.succeed(resume, undefined);
      yield* Deferred.await(recovered);
      assert.deepEqual(
        collected.filter((e) => e.type === "turn.terminal").map((e) => e.status),
        ["interrupted"],
      );
      assert.isFalse(
        collected.some(
          (e) => e.type === "turn_item.updated" && e.turnItem.type === "assistant_message",
        ),
      );
    }),
  );

  it.effect("keeps a background child's question open past its parent's turn end", () =>
    Effect.gen(function* () {
      const form = { ...colorForm, sessionID: CHILD };
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        event("form.created", { form }),
        execOk(),
      ]);
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      const ended = yield* runtime.events.pipe(
        Stream.filter(
          (e) =>
            e.type === "turn.terminal" ||
            (e.type === "provider_turn.updated" && e.providerTurn.status === "completed"),
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      const request = yield* Fiber.join(requested);
      assert.equal(request?.nativeRequestRef?.nativeId, form.id);
      for (const terminal of yield* Fiber.join(ended)) {
        assert.deepEqual(
          "retainedRuntimeRequestIds" in terminal ? terminal.retainedRuntimeRequestIds : undefined,
          [request!.id],
        );
      }
    }),
  );

  it.effect("lets a background child carry on when its question is dismissed with cancel", () =>
    Effect.gen(function* () {
      const form = { ...colorForm, sessionID: CHILD };
      const { runtime, thread } = yield* resumed([
        ...launchedAndRunning,
        event("form.created", { form }),
        execOk(),
        out("session.form.cancel", { sessionID: CHILD, formID: form.id, message: "<string>" }),
        reply("session.form.cancel", null),
      ]);
      const requested = yield* requestOf(runtime).pipe(Effect.forkScoped);
      yield* runtime.startTurn(turnInput(thread));
      yield* runtime.respondToRuntimeRequest({
        requestId: (yield* Fiber.join(requested))!.id,
        decision: "cancel",
      });
    }),
  );

  it.effect("shows only this thread's Code Mode html_render pages and send_to_user messages", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      const server = "che-code-c26f2f1fb6fbbcc2";
      const page = { html: "<p>orbits</p>", title: "Orbits", height: 480 };
      const ref = {
        attachmentId: "thread_opencode2-adapter-00000000-0000-4000-8000-000000000000-html",
        title: page.title,
        height: page.height,
      };
      const otherPage = { html: "<p>other</p>", title: "Other", height: 240 };
      yield* mcpSessions.recordHtmlRender(threadId, page, ref);
      yield* mcpSessions.recordToolResult(
        threadId,
        "send_to_user",
        { message: "Note 1" },
        { sentMessage: "Note 1" },
      );
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-execute" };
      const { runtime, thread } = yield* resumed([
        ...promptRun(),
        event("session.tool.input.started", { ...tool, name: "execute" }),
        event("session.tool.called", { ...tool, input: { code: "<script>" }, executed: true }),
        event(
          "session.tool.success",
          {
            ...tool,
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  content: [{ type: "text", text: JSON.stringify({ note: "keep" }) }],
                }),
              },
              { type: "file", uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
            ],
            metadata: {
              toolCalls: [
                { tool: `${server}.html_render`, status: "completed", input: page },
                {
                  tool: "che-code-thread_other.html_render",
                  status: "completed",
                  input: otherPage,
                },
                {
                  tool: `${server}.send_to_user`,
                  status: "completed",
                  input: { message: "Note 1" },
                },
              ],
              truncated: false,
            },
            executed: true,
          },
          undefined,
          2,
        ),
        execOk(),
      ]);
      const events = yield* collectTurn(runtime);
      yield* runtime.startTurn(turnInput(thread));
      const dynamicTools = (yield* Fiber.join(events)).flatMap((e) =>
        e.type === "turn_item.updated" && e.turnItem.type === "dynamic_tool" ? [e.turnItem] : [],
      );
      assert.deepEqual(
        dynamicTools.map(htmlRenderFromToolItem).filter((v) => v !== undefined),
        [ref],
      );
      assert.deepEqual(
        dynamicTools.map(sentMessageFromToolItem).filter((v) => v !== undefined),
        ["Note 1"],
      );
      const execItem = dynamicTools.findLast((i) => i.toolName === "execute");
      assert.deepEqual(toolOutputImages(execItem?.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]);
      assert.include(JSON.stringify(execItem?.output), "keep");
    }).pipe(Effect.scoped),
  );

  it.effect("stores a shell command that exits non-zero as failed", () =>
    Effect.gen(function* () {
      const tool = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-exit" };
      const { runtime, thread } = yield* resumed([
        ...promptRun(),
        event("session.tool.input.started", { ...tool, name: "shell" }),
        event("session.tool.called", { ...tool, input: { command: "vp test" }, executed: false }),
        event(
          "session.tool.success",
          {
            ...tool,
            content: [{ type: "text", text: "1 failed\n" }],
            metadata: { status: "completed", truncated: false, exit: 1 },
            executed: false,
          },
          undefined,
          2,
        ),
        execOk(),
      ]);
      const events = yield* collectTurn(runtime);
      yield* runtime.startTurn(turnInput(thread));
      const collected = yield* Fiber.join(events);
      const item = collected
        .flatMap((e) => (e.type === "turn_item.updated" ? [e.turnItem] : []))
        .findLast((i) => i.nativeItemRef?.nativeId?.endsWith(tool.id));
      assert.equal(item?.type, "command_execution");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "command_execution" ? item.exitCode : null, 1);
      assert.equal(
        collected
          .flatMap((e) => (e.type === "node.updated" ? [e.node] : []))
          .findLast((n) => n.id === item?.nodeId)?.status,
        "failed",
      );
    }),
  );

  it.effect("re-registers Che MCP each turn and drops its instructions when adding fails", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("environment:opencode2-adapter"),
        threadId,
        providerSessionId: "mcp:opencode2-adapter",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer thread-credential",
        browserToolsAvailable: false,
      });
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      const server = "che-code-c26f2f1fb6fbbcc2";
      const add = out("mcp.add", {
        server,
        "location[directory]": WORK,
        config: {
          type: "remote",
          url: "http://127.0.0.1:3773/mcp",
          headers: { Authorization: "Bearer thread-credential" },
          oauth: false,
        },
      });
      const prompts: Array<unknown> = [];
      const { runtime, thread } = yield* resumed(
        [
          add,
          reply("mcp.add", null),
          ...listMcp(server, "connected"),
          ...completedTurn(),
          add,
          reply("mcp.add", { status: 500, body: { message: "MCP unavailable" } }),
          ...putInstructions(
            SESSION,
            buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
          ),
          ...completedTurn(),
          out("mcp.remove", { server, "location[directory]": WORK }),
          reply("mcp.remove", null),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      for (let index = 0; index < 2; index++) {
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        if (index === 0) {
          yield* TestClock.adjust("249 millis");
          assert.lengthOf(prompts, 0);
          yield* TestClock.adjust("1 millis");
        }
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }
    }),
  );

  it.effect("keeps a thread's own MCP servers and skill switches in step with settings", () =>
    Effect.gen(function* () {
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
      const userMcpName = (server: string) => `t3u-c26f2f1f-${server}`;
      const setUserTools = (
        servers: ReadonlyArray<string>,
        disabledSkills: ReadonlyArray<string>,
      ) =>
        mcpSessions.set({
          environmentId: EnvironmentId.make("environment:opencode2-adapter"),
          threadId,
          providerSessionId: "mcp:opencode2-adapter",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:3773/mcp",
          authorizationHeader: "Bearer thread-credential",
          browserToolsAvailable: false,
          tools: {
            servers: servers.map((name) => ({
              name,
              transport: { type: "http" as const, url: `https://${name}.example/mcp`, headers: [] },
            })),
            disabledSkills,
            fingerprint: [...servers, ...disabledSkills].join(","),
          },
        });
      const userToolRules = (
        servers: ReadonlyArray<string>,
        disabledSkills: ReadonlyArray<string>,
        stale: ReadonlyArray<string> = [],
      ) =>
        out("session.update", {
          sessionID: SESSION,
          permissions: [
            ...externalCheRules,
            ...[
              ...servers.map((n) => ({
                action: `${userMcpName(n)}_*`,
                resource: "*",
                effect: "allow",
              })),
              ...stale.map((n) => ({
                action: `${userMcpName(n)}_*`,
                resource: "*",
                effect: "deny",
              })),
            ].toSorted((a, b) => a.action.length - b.action.length),
            ...disabledSkills.map((n) => ({ action: "skill", resource: n, effect: "deny" })),
          ],
        });
      const addUserMcp = (server: string) => [
        out("mcp.add", {
          server: userMcpName(server),
          "location[directory]": WORK,
          config: { type: "remote", url: `https://${server}.example/mcp` },
        }),
        reply("mcp.add", null),
      ];
      const removeUserMcp = (server: string) =>
        out("mcp.remove", { server: userMcpName(server), "location[directory]": WORK });
      yield* setUserTools(["docs", "docs_wiki"], ["grill-me"]);
      const promptAt = (ms: number) => [
        out("session.prompt", {
          sessionID: SESSION,
          id: `msg_che_turn_${SESSION}:attempt:opencode2-adapter:${ms}`,
          text: "<any>",
        }),
        promptAccepted,
      ];
      const runtime = yield* openCode2ReplayRuntime(
        [
          ...opening,
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo({ permissions: externalCheRules })),
          ...noOpenRequests,
          userToolRules(["docs", "docs_wiki"], ["grill-me"]),
          reply("session.update", null),
          ...addUserMcp("docs"),
          ...addUserMcp("docs_wiki"),
          ...putInstructions(),
          ...promptAt(250),
          execOk(),
          userToolRules(["docs"], ["grill-me"], ["docs_wiki"]),
          reply("session.update", null),
          removeUserMcp("docs_wiki"),
          reply("mcp.remove", { status: 500, body: { message: "busy" } }),
          ...addUserMcp("docs"),
          ...promptAt(500),
          ...reconnected(
            {},
            "succeeded",
            {},
            undefined,
            `msg_che_turn_${SESSION}:attempt:opencode2-adapter:500`,
          ),
          out("session.get", { sessionID: SESSION }),
          replyData("session.get", sessionInfo({ permissions: externalCheRules })),
          removeUserMcp("docs_wiki"),
          reply("mcp.remove", null),
          ...addUserMcp("docs"),
          ...promptAt(750),
          execOk(),
          removeUserMcp("docs"),
          reply("mcp.remove", { status: 500, body: { message: "busy" } }),
          removeUserMcp("docs"),
          reply("mcp.remove", null),
        ],
        { external: true },
      );
      const thread = yield* runtime.resumeThread({
        providerThread: providerThread(yield* DateTime.now),
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      for (const servers of [["docs", "docs_wiki"], ["docs"], ["docs"]]) {
        yield* setUserTools(servers, ["grill-me"]);
        const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
        const started = yield* runtime.startTurn(turnInput(thread)).pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        yield* Fiber.join(started);
        assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      }
      yield* runtime.unloadThread!({ providerThread: thread });
    }),
  );

  it.effect("names each thread's MCP server within OpenCode's limits, one name per thread", () =>
    Effect.gen(function* () {
      const project = "thread:project:ce04e4e2-6c29-4ff0-a1d7-b089dd63e258";
      const ids = [
        `${project}:d3b2d715-c4a1-4b63-bb65-1634c3a3a8c4`,
        `${project}:d3b2d715-c4a1-4b63-bb65-1634c3a3a8c5`,
        "d4ecfe87-382d-47a5-80cc-e86859fc985e",
      ];
      const names = yield* Effect.forEach(ids, cheMcpServerName);
      for (const name of names) {
        assert.match(name, /^che-code-[0-9a-f]{16}$/);
        for (const tool of Che_MCP_TOOL_NAMES) assert.isAtMost(`${name}_${tool}`.length, 64);
      }
      assert.equal(new Set(names).size, ids.length);
      assert.equal(yield* cheMcpServerName(threadId), "che-code-c26f2f1fb6fbbcc2");
    }).pipe(Effect.provide(NodeCrypto.layer)),
  );

  it.effect.each([false, true])("sends supported local images as files (external=%s)", (external) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "che oc2 #images-",
      });
      const screenshot = ChatImageAttachment.make({
        type: "image",
        id: ChatAttachmentId.make("thread-opencode2-adapter-12345678-1234-1234-1234-123456789abc"),
        name: "screen shot.png",
        mimeType: "image/png",
        sizeBytes: 4,
      });
      const document = ChatFileAttachment.make({
        type: "file",
        id: ChatAttachmentId.make("thread-opencode2-adapter-45678901-1234-1234-1234-123456789abc"),
        name: "requirements.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4,
      });
      for (const attachment of [screenshot, document])
        yield* fileSystem.writeFileString(
          resolveAttachmentPath({ attachmentsDir, attachment })!,
          "data",
        );
      const prompts: Array<unknown> = [];
      const { runtime, thread } = yield* resumed(completedTurn(), {
        attachmentsDir,
        external,
        onPrompt: (input) => prompts.push(input),
      });
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const input = turnInput(thread);
      yield* runtime.startTurn({
        ...input,
        message: {
          ...input.message,
          text: "What is in this image?",
          attachments: [screenshot, document],
        },
      });
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
      const filePath = resolveAttachmentPath({ attachmentsDir, attachment: screenshot })!;
      const docPath = resolveAttachmentPath({ attachmentsDir, attachment: document })!;
      assert.deepInclude(prompts[0], {
        text: [
          "What is in this image?",
          `[Attached image "screen shot.png" is saved at: ${filePath}]`,
          `[Attached file "requirements.pdf" is saved at: ${docPath}]`,
        ].join("\n\n"),
      });
      if (external) assert.notProperty(prompts[0], "files");
      else
        assert.deepInclude(prompts[0], {
          files: [{ uri: NodeURL.pathToFileURL(filePath).href, name: screenshot.name }],
        });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    [false, "image"],
    [true, "text"],
  ] as const)(
    "rejects a steer stopped during attachment resolution (held=%s, lookup=%s)",
    ([heldEnd, lookup]) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "che-oc2-stopped-image-",
        });
        const image = ChatImageAttachment.make({
          type: "image",
          id: ChatAttachmentId.make(
            "thread-opencode2-adapter-12345678-1234-1234-1234-123456789abc",
          ),
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 4,
        });
        const filePath = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
        yield* fileSystem.writeFileString(filePath, "data");
        const resolving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const gate = makeProviderReplayGate(["execution-end", "interrupt-reply"]);
        const executionEnded = yield* Deferred.make<void>();
        const prompts: Array<unknown> = [];
        const { runtime, thread } = yield* resumed(
          [
            ...promptRun(),
            execStart(),
            ...(heldEnd
              ? [
                  event("session.execution.succeeded", { sessionID: SESSION }, "execution-end"),
                  event("session.text.ended", {
                    sessionID: SESSION,
                    assistantMessageID: "msg_finished_before_stop",
                    ordinal: 0,
                    text: "Finished before Stop.",
                  }),
                ]
              : []),
            out("session.interrupt", { sessionID: SESSION }),
            ...(heldEnd
              ? [event("session.usage.updated", { sessionID: SESSION }, "interrupt-reply")]
              : []),
            reply("session.interrupt", { interrupted: !heldEnd }),
            ...(heldEnd ? [] : [event("session.execution.interrupted", { sessionID: SESSION })]),
            ...promptRun(),
            execStart(),
            execOk(),
          ],
          {
            attachmentsDir,
            replayGate: gate,
            onPrompt: (input) => prompts.push(input),
            ...(lookup === "text"
              ? {
                  resolveExtractedTextPath: () =>
                    Deferred.succeed(resolving, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.as(undefined),
                    ),
                }
              : {}),
            fileSystem: {
              ...fileSystem,
              exists: (file) =>
                lookup === "image" && file === filePath
                  ? Deferred.succeed(resolving, undefined).pipe(
                      Effect.andThen(Deferred.await(release)),
                      Effect.andThen(fileSystem.exists(file)),
                    )
                  : fileSystem.exists(file),
            },
          },
        );
        const stopped = yield* Deferred.make<void>();
        const completed = yield* Deferred.make<void>();
        const seenTerminals: Array<string> = [];
        yield* runtime.events.pipe(
          Stream.tap((e) => {
            if (
              e.type === "turn_item.updated" &&
              e.turnItem.type === "assistant_message" &&
              e.turnItem.text === "Finished before Stop."
            )
              return Deferred.succeed(executionEnded, undefined);
            if (e.type !== "turn.terminal") return Effect.void;
            seenTerminals.push(e.status);
            return Deferred.succeed(seenTerminals.length === 1 ? stopped : completed, undefined);
          }),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* runtime.startTurn(turnInput(thread));
        const steer = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make("run:opencode2-adapter"),
            providerThread: thread,
            providerTurnId: yield* providerTurnId,
            message: {
              ...turnInput(thread).message,
              messageId: MessageId.make("message:opencode2-adapter:steer"),
              text: "Do not send",
              attachments: [image],
            },
          })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(resolving);
        if (heldEnd) {
          gate.release("execution-end");
          yield* Deferred.await(executionEnded);
        }
        const interrupt = yield* runtime
          .interruptTurn({ providerThread: thread, providerTurnId: yield* providerTurnId })
          .pipe(Effect.forkScoped);
        if (heldEnd)
          assert.isTrue(yield* Effect.promise(() => gate.waitForReached("interrupt-reply")));
        else yield* Deferred.await(stopped);
        yield* Deferred.succeed(release, undefined);
        assert.lengthOf(prompts, 1);
        const result = yield* Fiber.join(steer);
        assert.isTrue(Exit.isFailure(result));
        if (Exit.isFailure(result))
          assert.deepInclude(Cause.squash(result.cause), { _tag: "ProviderAdapterProtocolError" });
        yield* Deferred.await(stopped);
        gate.release("interrupt-reply");
        yield* Fiber.join(interrupt);
        yield* runtime.startTurn(secondTurn(thread));
        yield* Deferred.await(completed);
        assert.deepEqual(seenTerminals, ["interrupted", "completed"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces a provider retry with the error that failed the turn", () =>
    Effect.gen(function* () {
      const rateLimited = {
        type: "provider.rate-limit",
        message: "Rate limit exceeded: free-models-per-min.",
        status: 429,
      };
      const retryScheduled = (attempt: number, delayMs: number) =>
        event("session.retry.scheduled", {
          sessionID: SESSION,
          assistantMessageID: ASSISTANT,
          attempt,
          at: 1 + delayMs,
          error: rateLimited,
        });
      const retrying = {
        class: "usage_limit",
        message: rateLimited.message,
        code: rateLimited.type,
        retryable: true,
      } satisfies OrchestrationV2ProviderFailure;
      const step = {
        sessionID: SESSION,
        assistantMessageID: ASSISTANT,
        agent: "build",
        model: { providerID: "opencode", id: "big-pickle", variant: "default" },
        started: 1,
      };
      const gate = makeProviderReplayGate(["second retry"]);
      const { runtime, thread } = yield* resumed(
        [
          ...promptRun(),
          execStart(),
          event("session.step.started", step),
          retryScheduled(2, 2_000),
          event("session.step.started", step, "second retry"),
          retryScheduled(3, 4_000),
          event("session.step.started", step),
          event("session.step.failed", {
            sessionID: SESSION,
            assistantMessageID: ASSISTANT,
            error: rateLimited,
          }),
          event("session.execution.failed", { sessionID: SESSION, error: rateLimited }),
        ],
        { replayGate: gate },
      );
      const retryShown = yield* Deferred.make<void>();
      const collected = yield* runtime.events.pipe(
        Stream.tap((e) =>
          e.type === "turn_item.updated" && e.turnItem.type === "error"
            ? Deferred.succeed(retryShown, undefined)
            : Effect.void,
        ),
        Stream.takeUntil((e) => e.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(retryShown);
      yield* TestClock.adjust("5 seconds");
      gate.releaseAll();
      const seen = yield* Fiber.join(collected);
      const failed = { ...retrying, retryable: null };
      const rows = errorRows(seen);
      assert.deepEqual(
        rows.map(({ status, title, failure }) => ({ status, title, failure })),
        [
          { status: "running", title: "Provider retry", failure: retrying },
          { status: "running", title: "Provider retry", failure: retrying },
          { status: "failed", title: "Usage limit reached", failure: failed },
        ],
      );
      assert.isAtLeast(
        DateTime.toEpochMillis(rows[2]!.updatedAt) - DateTime.toEpochMillis(rows[0]!.startedAt!),
        5_000,
      );
      assert.deepInclude(seen.at(-1) as Record<string, unknown>, {
        type: "turn.terminal",
        status: "failed",
        failure: failed,
        failureItemOrdinal: rows[0]!.ordinal,
        retry: { attempt: 2, maxAttempts: null, retryDelayMs: 4_000 },
        retryStartedAt: rows[0]!.startedAt,
      });
    }),
  );

  it.effect("rolls back by reading only the cut prompt and the new head, not the history", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed([
        ...revertStageCommit("msg_dropped"),
        ...newestUserMessage("msg_kept"),
      ]);
      const now = yield* DateTime.now;
      const turns = [
        rollbackTurn(thread, "rollback-history:0", 1, "msg_kept", now),
        rollbackTurn(thread, "rollback-history:1", 2, "msg_dropped", now),
      ];
      const snapshot = yield* runtime.rollbackThread(
        rollbackTarget(thread, "rollback-history", turns[0]!, turns),
      );
      assert.equal(snapshot.providerThread.nativeConversationHeadRef?.nativeId, "msg_kept");
      assert.deepEqual(snapshot.messages, []);
    }),
  );

  it.effect.each(["head", "lookup"] as const)(
    "handles a stalled rollback %s read, then starts the next turn",
    (stalled) =>
      Effect.gen(function* () {
        const { runtime, thread } = yield* resumed([
          ...(stalled === "lookup"
            ? [
                out("session.message.get", { sessionID: SESSION, messageID: "msg_dropped" }),
                reply("session.message.get", "<hang>"),
              ]
            : [
                ...revertStageCommit("msg_dropped"),
                out("message.list", {
                  sessionID: SESSION,
                  type: "user",
                  order: "desc",
                  limit: "1",
                }),
                reply("message.list", "<hang>"),
              ]),
          ...promptRun(),
          execStart(),
          execOk(),
        ]);
        const now = yield* DateTime.now;
        const turns = [
          rollbackTurn(thread, "rollback-stall:0", 1, "msg_kept", now),
          rollbackTurn(thread, "rollback-stall:1", 2, "msg_dropped", now),
        ];
        const rollback = yield* runtime
          .rollbackThread(rollbackTarget(thread, "rollback-stall", turns[0]!, turns))
          .pipe(Effect.exit, Effect.forkScoped);
        yield* TestClock.adjust("11 seconds");
        const exit = yield* Fiber.join(rollback);
        if (stalled === "head")
          assert.isNull(
            Exit.isSuccess(exit) ? exit.value.providerThread.nativeConversationHeadRef : 0,
          );
        else
          assert.equal(
            (
              (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined) as
                | { _tag?: string }
                | undefined
            )?._tag,
            "ProviderAdapterRollbackThreadError",
          );
        yield* runtime.startTurn(turnInput(thread));
        assert.equal((yield* terminalOf(runtime))?.status, "completed");
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "clears a staged revert whose commit failed, offers no follow-up, and retries before the next prompt",
    () =>
      Effect.gen(function* () {
        const dropped = "msg_che_turn_run-attempt:dropped:1";
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const { runtime, thread } = yield* resumed([
          ...revertStageCommit(dropped, {
            status: 500,
            body: { _tag: "UnknownError", message: "disk I/O error" },
          }),
          out("session.revert.clear", { sessionID: SESSION }),
          reply("session.revert.clear", {
            status: 500,
            body: { _tag: "UnknownError", message: "busy" },
          }),
          out("session.revert.clear", { sessionID: SESSION }),
          reply("session.revert.clear", null),
          event("session.revert.cleared", { sessionID: SESSION }),
          execStart(),
          execOk(),
          out("session.prompt", { sessionID: SESSION, id: "<any>", text: "<any>" }),
          promptAccepted,
          execStart(),
          execOk(),
        ]).pipe(
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (r) => Effect.sync(() => void offers.push(r)),
            take: Effect.never,
          }),
        );
        const now = yield* DateTime.now;
        const kept = rollbackTurn(thread, "kept", 1, "msg_che_turn_run-attempt:kept:1", now);
        assert.isTrue(
          Exit.isFailure(
            yield* runtime
              .rollbackThread(
                rollbackTarget(thread, "kept", kept, [
                  kept,
                  rollbackTurn(thread, "dropped", 2, dropped, now),
                ]),
              )
              .pipe(Effect.exit),
          ),
        );
        yield* runtime.startTurn(turnInput(thread));
        assert.equal((yield* terminalOf(runtime))?.status, "completed");
        assert.lengthOf(offers, 0);
        assert.isFalse(yield* runtime.hasPendingBackgroundWorkForThread!(thread));
      }),
  );

  it.effect("prompts under ids no other session on the server can hold", () =>
    Effect.gen(function* () {
      const OTHER = "ses_f148ca2deffeOtherSession000";
      const promptAndSteer = (
        session: string,
        turnId: string,
        steerId: string,
      ): ReadonlyArray<ProviderReplayEntry> => [
        out("session.prompt", { sessionID: session, id: turnId, text: "<any>" }),
        replyData("session.prompt", {
          id: turnId,
          sessionID: session,
          time: { created: 1790656601410 },
          type: "user",
          payload: { text: "hi" },
          delivery: "steer",
        }),
        execStart(session),
        out("session.prompt", {
          sessionID: session,
          id: steerId,
          text: "<any>",
          delivery: "steer",
        }),
        replyData("session.prompt", {
          id: steerId,
          sessionID: session,
          time: { created: 1790656601500 },
          type: "user",
          payload: { text: "Also say STEERED." },
          delivery: "steer",
        }),
        event("session.inbox.delivered", { sessionID: session, inboxID: steerId }),
        execOk(session),
      ];
      const { runtime, thread } = yield* resumed([
        ...otherSessionOpen(OTHER),
        ...promptAndSteer(SESSION, "msg_recorded_turn_a", "msg_recorded_steer_a"),
        ...putInstructions(OTHER),
        ...promptAndSteer(OTHER, "msg_recorded_turn_b", "msg_recorded_steer_b"),
      ]);
      const other = {
        ...thread,
        id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
        nativeThreadRef: {
          driver: OPENCODE_PROVIDER,
          nativeId: OTHER,
          strength: "strong" as const,
        },
      };
      yield* runtime.resumeThread({
        providerThread: other,
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      const ids = yield* IdAllocator.IdAllocatorV2;
      const ended = yield* terminals(runtime, 2);
      for (const [session, pt] of [
        [SESSION, thread],
        [OTHER, other],
      ] as const) {
        yield* runtime.startTurn(turnInput(pt));
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make("run:opencode2-adapter"),
          providerThread: pt,
          providerTurnId: ids.derive.providerTurn({
            driver: OPENCODE_PROVIDER,
            nativeTurnId: `${session}:attempt:attempt:opencode2-adapter`,
          }),
          message: {
            ...turnInput(pt).message,
            messageId: MessageId.make("message:opencode2-adapter:steer"),
            text: "Also say STEERED.",
          },
        });
      }
      assert.deepEqual(
        [...(yield* Fiber.join(ended))].map((t) => t.status),
        ["completed", "completed"],
      );
    }).pipe(Effect.scoped, Effect.provide(IdAllocator.layer)),
  );

  it.effect("starts a turn sent during a rollback only once the cut is made", () =>
    Effect.gen(function* () {
      const prompted = `msg_che_turn_${SESSION}:attempt:earlier`;
      const { runtime, thread } = yield* resumed([
        ...revertStageCommit(prompted),
        ...newestUserMessage(null),
        ...promptRun(),
        execStart(),
        execOk(),
      ]);
      const earlier = rollbackTurn(thread, "earlier", 1, prompted, yield* DateTime.now);
      const terminal = yield* terminalOf(runtime).pipe(Effect.forkScoped);
      const rollback = yield* runtime
        .rollbackThread({
          providerThread: thread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint:start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: [earlier],
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* runtime.startTurn({ ...turnInput(thread), providerTurnOrdinal: 1 });
      yield* Fiber.join(rollback);
      assert.equal((yield* Fiber.join(terminal))?.status, "completed");
    }),
  );

  it.effect("forks a stopped session whose interrupted event never arrived", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const { runtime, thread } = yield* resumed([
        ...promptRun(),
        execStart(),
        ...interruptOk(),
        ...activeSeq(),
        out("session.fork", { sessionID: SESSION }),
        replyData("session.fork", sessionInfo({ id: FORK })),
        out("session.update", { sessionID: FORK, permissions: "<any>" }),
        reply("session.update", null),
        ...activeSeq(),
        ...promptRun(),
        event("session.execution.interrupted", { sessionID: SESSION }),
        execStart(),
        event("session.execution.failed", {
          sessionID: SESSION,
          error: { type: "provider", message: "second turn failed" },
        }),
      ]);
      const ended = yield* terminals(runtime, 2);
      yield* runtime.startTurn(turnInput(thread));
      yield* runtime.interruptTurn({
        providerThread: thread,
        providerTurnId: yield* providerTurnId,
      });
      assert.equal(
        (yield* runtime.forkThread({
          sourceProviderThread: thread,
          targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
        })).nativeThreadRef?.nativeId,
        FORK,
      );
      yield* runtime.startTurn(secondTurn(thread));
      const [first, second] = yield* Fiber.join(ended);
      assert.equal(first?.status, "interrupted");
      assert.equal(second?.failure?.message, "second turn failed");
    }),
  );

  it.effect("replays only its own background reply into a continuation turn", () =>
    Effect.gen(function* () {
      const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
      const toolB = { sessionID: SESSION, assistantMessageID: "msg_assistant", id: "call-b" };
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const bothOffered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        event("session.tool.input.started", { ...toolB, name: "subagent" }),
        event("session.tool.called", {
          ...toolB,
          name: "subagent",
          input: { description: "Sleep", prompt: "sleep", background: true },
          executed: false,
        }),
        event("session.created", { ...childCreated(CHILD_B), sessionID: CHILD_B }),
        event("session.tool.progress", {
          ...toolB,
          metadata: { sessionID: CHILD_B, status: "running" },
        }),
        execOk(),
        execOk(CHILD),
        childReport("msg_report_a", "A_OK", CHILD),
        execStart(),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report_a" }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_reply_a",
          ordinal: 0,
          text: "REPLY_A",
        }),
        execOk(),
        execOk(CHILD_B),
        childReport("msg_report_b", "B_OK", CHILD_B),
        execStart(),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report_b" }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_reply_b",
          ordinal: 0,
          text: "REPLY_B",
        }),
        execOk(),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (r) =>
            Effect.suspend(() =>
              offers.push(r) === 2
                ? Deferred.succeed(bothOffered, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          take: Effect.never,
        }),
      );
      const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const ended = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((e) =>
          Effect.gen(function* () {
            collected.push(e);
            if (collected.filter((x) => x.type === "turn.terminal").length === 2)
              yield* Deferred.succeed(ended, undefined);
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(bothOffered);
      yield* runtime.startTurn(continuationTurn(thread, offers[1]!, "wake-b"));
      yield* Deferred.await(ended);
      const continuationId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: OPENCODE_PROVIDER,
        nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter:wake-b`,
      });
      assert.deepEqual(
        collected.flatMap((e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.type === "assistant_message" &&
          e.turnItem.providerTurnId === continuationId
            ? [e.turnItem.text]
            : [],
        ),
        ["REPLY_B"],
      );
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
    }).pipe(Effect.scoped, Effect.provide(IdAllocator.layer)),
  );

  it.effect("ends a follow-up turn a steer joined exactly once", () =>
    Effect.gen(function* () {
      const steerId = `msg_che_steer_${SESSION}:message:opencode2-adapter:steer`;
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const offered = yield* Deferred.make<void>();
      const { runtime, thread } = yield* resumed([
        ...backgroundLaunch(CHILD),
        execOk(),
        execOk(CHILD),
        childReport("msg_report", "CHILD_OK"),
        execStart(),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_report" }),
        out("session.prompt", {
          sessionID: SESSION,
          id: steerId,
          text: "<any>",
          delivery: "steer",
        }),
        replyData("session.prompt", {
          id: steerId,
          sessionID: SESSION,
          time: { created: 1790656601500 },
          type: "user",
          payload: { text: "Also say STEERED." },
          delivery: "steer",
        }),
        event("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
        event("session.text.ended", {
          sessionID: SESSION,
          assistantMessageID: "msg_followup",
          ordinal: 0,
          text: "CHILD_OK STEERED",
        }),
        execOk(),
      ]).pipe(
        Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: (r) =>
            Effect.sync(() => void offers.push(r)).pipe(
              Effect.andThen(Deferred.succeed(offered, undefined)),
              Effect.asVoid,
            ),
          take: Effect.never,
        }),
      );
      const seenTerminals: Array<string> = [];
      const followUpEnded = yield* Deferred.make<void>();
      yield* runtime.events.pipe(
        Stream.tap((e) =>
          Effect.gen(function* () {
            if (e.type !== "turn.terminal") return;
            seenTerminals.push(e.status);
            if (seenTerminals.length === 2) yield* Deferred.succeed(followUpEnded, undefined);
          }),
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      yield* runtime.startTurn(turnInput(thread));
      yield* Deferred.await(offered);
      const followUp = continuationTurn(thread, offers[0]!);
      yield* runtime.startTurn(followUp);
      const followUpTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: OPENCODE_PROVIDER,
        nativeTurnId: `${SESSION}:attempt:attempt:opencode2-adapter:wake`,
      });
      yield* runtime.steerTurn({
        threadId,
        runId: followUp.runId,
        providerThread: thread,
        providerTurnId: followUpTurnId,
        message: {
          ...turnInput(thread).message,
          messageId: MessageId.make("message:opencode2-adapter:steer"),
          text: "Also say STEERED.",
        },
      });
      yield* Deferred.await(followUpEnded);
      yield* Effect.yieldNow;
      assert.deepEqual(seenTerminals, ["completed", "completed"]);
      assert.lengthOf(offers, 1);
    }).pipe(Effect.scoped, Effect.provide(IdAllocator.layer)),
  );

  it.effect("keeps an OpenCode goal turn open until complete", () =>
    Effect.gen(function* () {
      const { runtime, thread } = yield* resumed(
        [
          ...goalCommandStart("Write proof.txt"),
          reply("session.command", null),
          out("session.active"),
          replyData("session.active", { [SESSION]: { type: "running" } }),
          event("rpc.opencode.goal.changed", { sessionID: SESSION, goal: nativeGoal("active") }),
          execOk(),
          out("rpc.call", "<any>"),
          reply("rpc.call", { output: nativeGoal("active") }),
          execStart(),
          event("rpc.opencode.goal.changed", { sessionID: SESSION, goal: nativeGoal("complete") }),
          event("session.text.ended", {
            sessionID: SESSION,
            assistantMessageID: "msg_goal_final",
            ordinal: 0,
            text: "Final goal output",
          }),
          execOk(),
        ],
        { version: "2.2.5" },
      );
      const events = yield* collectTurn(runtime);
      yield* runtime.startTurn({
        ...turnInput(thread),
        message: { ...turnInput(thread).message, text: "/goal Write proof.txt" },
      });
      const collected = yield* Fiber.join(events);
      assert.includeDeepMembers(
        collected.flatMap((e) =>
          e.type === "provider_thread.updated" && e.providerThread.goal
            ? [e.providerThread.goal]
            : [],
        ),
        [
          {
            objective: "Write proof.txt",
            status: "active",
            checks: 2,
            lastCheck: "Checked proof.txt",
          },
          {
            objective: "Write proof.txt",
            status: "complete",
            checks: 2,
            lastCheck: "Checked proof.txt",
          },
        ],
      );
      assert.deepInclude(collected.at(-1), { type: "turn.terminal", status: "completed" });
    }),
  );
});
