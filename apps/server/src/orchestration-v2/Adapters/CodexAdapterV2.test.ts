import { historyResponseItems } from "@cheche/provider-core/server/handoffBudget";
import {
  makeProviderTextDeltaCoalescer,
  type ProviderTextDeltaUpdate,
} from "./ProviderTextDeltaCoalescer.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CheckpointId,
  CodexSettings,
  CommandId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  ProjectId,
  type ProviderApprovalDecision,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type ServerProviderModel,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexError from "effect-codex-app-server/errors";
import * as CodexReplay from "effect-codex-app-server/replay";
import type * as CodexSchema from "effect-codex-app-server/schema";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@cheche/shared/mcpApp";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import packageJson from "../../../package.json" with { type: "json" };
import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import { resolveProviderCompatibility } from "../../provider/providerCompatibility.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as Orchestrator from "../Orchestrator.ts";
import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";
import * as CodexAdapterV2Testkit from "./CodexAdapterV2.testkit.ts";
import { withCodexReplayChildMetadata } from "./CodexAdapterV2.testkit.ts";

const replayJson = Schema.fromJsonString(CodexReplay.CodexAppServerReplayTranscript);
const encodeReplayJson = Schema.encodeEffect(replayJson);
const decodeReplayJson = Schema.decodeUnknownEffect(replayJson);
const encodeStrJson = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isStreamError = Schema.is(ProviderAdapter.ProviderAdapterEventStreamError);
const isOpenSessionError = Schema.is(ProviderAdapter.ProviderAdapterOpenSessionError);
const isProviderSetupError = Schema.is(ProviderSetupError);
const DEFAULT_SETTINGS = Schema.decodeSync(CodexSettings)({});
const SHARING_LIMIT_MSG =
  "stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
const MODEL: ModelSelection = {
  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
};
const POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const TITLE = "Codex continuation test";
const THREAD_ENV_KEY = "shell_environment_policy.set.CHECODE_THREAD_ID";
const TEST_LAYERS = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  NodeServices.layer,
  NodeCrypto.layer,
);
type TestEnv = Layer.Success<typeof TEST_LAYERS>;
const CATALOG_MODELS = Effect.succeed<ReadonlyArray<ServerProviderModel>>([
  {
    slug: MODEL.model,
    name: MODEL.model,
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
          currentValue: "medium",
        },
      ],
    },
  },
]);

const runTest = <A, E>(effect: Effect.Effect<A, E, TestEnv | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(TEST_LAYERS));
const itCodex = <E>(name: string, fn: () => Effect.Effect<void, E, TestEnv | Scope.Scope>) =>
  it.effect(name, () => runTest(fn()));
const assistantMsgs = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
  events.filter(
    (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "message.updated" }> =>
      e.type === "message.updated" && e.message.role === "assistant",
  );
const firstTurnId = (
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  threadId?: ThreadId,
) =>
  events.find(
    (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "provider_turn.updated" }> =>
      e.type === "provider_turn.updated" && (threadId === undefined || e.threadId === threadId),
  )?.providerTurn.id;
const itemsOf = <T extends OrchestrationV2TurnItem["type"]>(
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  type: T,
) =>
  events.flatMap((e) =>
    e.type === "turn_item.updated" && e.turnItem.type === type
      ? [e.turnItem as Extract<OrchestrationV2TurnItem, { readonly type: T }>]
      : [],
  );
const latestItemsOf = <T extends OrchestrationV2TurnItem["type"]>(
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  type: T,
) => [...new Map(itemsOf(events, type).map((i) => [i.id, i] as const)).values()];
const deriveTurnId = (nativeTurnId: string) =>
  Effect.map(IdAllocator.IdAllocatorV2, (a) =>
    a.derive.providerTurn({ driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeTurnId }),
  );

const makeAppThread = (
  threadId: ThreadId,
  pt: OrchestrationV2ProviderThread,
  now: DateTime.Utc,
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId: ProjectId.make(`project-${threadId}`),
  title: TITLE,
  providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  modelSelection: MODEL,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: pt.id,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  deletedAt: null,
});
const makeTurnInput = (
  threadId: ThreadId,
  pt: OrchestrationV2ProviderThread,
  now: DateTime.Utc,
  attemptId: string,
  text: string,
): ProviderAdapter.ProviderAdapterV2TurnInput => ({
  appThread: makeAppThread(threadId, pt, now),
  threadId,
  runId: RunId.make(`run-${attemptId}`),
  runOrdinal: 1,
  providerTurnOrdinal: 1,
  attemptId: RunAttemptId.make(attemptId),
  rootNodeId: NodeId.make(`node-${attemptId}`),
  providerThread: pt,
  message: {
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make(`message-${attemptId}`),
    text,
    attachments: [],
  },
  modelSelection: MODEL,
  runtimePolicy: POLICY,
});
const makeTurn = (id: string, status: "inProgress" | "completed" | "interrupted" | "failed") => ({
  id,
  items: [],
  itemsView: "notLoaded",
  status,
  error: null,
  startedAt: 1782622440,
  completedAt: status === "inProgress" ? null : 1782622450,
  durationMs: null,
});
const threadResult = (id: string, forkedFromId: string | null = null) => ({
  thread: {
    id,
    sessionId: id,
    projectId: null,
    forkedFromId,
    preview: "",
    ephemeral: false,
    modelProvider: "openai",
    createdAt: 1782622440,
    updatedAt: 1782622440,
    status: { type: "idle" },
    path: `/tmp/${id}.jsonl`,
    cwd: "/workspace",
    cliVersion: "0.144.0",
    source: "vscode",
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: null,
    turns: [],
  },
  model: "gpt-5.4",
  modelProvider: "openai",
  serviceTier: null,
  cwd: "/workspace",
  instructionSources: [],
  approvalPolicy: "on-request",
  approvalsReviewer: "user",
  sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
  reasoningEffort: "medium",
});
const sourceTurn = (
  id: string,
  ordinal: number,
  nativeId: string | null,
  providerThreadId: ProviderThreadId,
  now: DateTime.Utc,
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId,
  nodeId: NodeId.make(`node-${id}`),
  runAttemptId: RunAttemptId.make(`run-attempt-${id}`),
  nativeTurnRef:
    nativeId === null
      ? { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId: null, strength: "none" }
      : { driver: CodexAdapterV2.CODEX_DRIVER_KIND, nativeId, strength: "strong" },
  ordinal,
  status: "completed",
  startedAt: now,
  completedAt: now,
});
const cmdPayload = (
  id: string,
  command: string,
  status: "inProgress" | "completed" | "declined",
  extra?: Record<string, unknown>,
): Record<string, unknown> => ({
  type: "commandExecution",
  id,
  command,
  cwd: "/workspace",
  processId: "42",
  source: "unifiedExecStartup",
  status,
  commandActions: [{ type: "unknown", command }],
  aggregatedOutput: null,
  exitCode: status === "completed" ? 0 : null,
  durationMs: null,
  ...extra,
});

type ReplayEntry = CodexReplay.CodexAppServerReplayEntry;
const inbound = (
  method: string,
  params: unknown,
  label = method,
  afterMs?: number,
): Extract<ReplayEntry, { readonly type: "emit_inbound" }> => ({
  type: "emit_inbound",
  label,
  ...(afterMs === undefined ? {} : { afterMs }),
  frame: { method, params },
});
const rpc = (
  id: number,
  method: string,
  params: unknown,
  reply: { readonly result: unknown } | { readonly error: unknown },
  label = method,
): Array<ReplayEntry> => [
  { type: "expect_outbound", label, frame: { id, method, params } },
  { type: "emit_inbound", label, frame: { id, ...reply } },
];
const srvReq = (
  id: number,
  method: string,
  params: unknown,
  result: unknown,
  label = method,
): Array<ReplayEntry> => [
  { type: "emit_inbound", label, frame: { id, method, params } },
  { type: "expect_outbound", label, frame: { id, result } },
];
const turnStarted = (
  threadId: string,
  turnId: string,
  opts?: { label?: string; afterMs?: number; startedAt?: number },
) =>
  inbound(
    "turn/started",
    {
      threadId,
      turn: {
        ...makeTurn(turnId, "inProgress"),
        ...(opts?.startedAt === undefined ? {} : { startedAt: opts.startedAt }),
      },
    },
    opts?.label ?? `turn/started/${turnId}`,
    opts?.afterMs,
  );
const turnCompleted = (
  threadId: string,
  turnId: string,
  status: "completed" | "interrupted" | "failed",
  opts?: { error?: unknown; label?: string; afterMs?: number },
) =>
  inbound(
    "turn/completed",
    {
      threadId,
      turn: {
        ...makeTurn(turnId, status),
        ...(opts?.error === undefined ? {} : { error: opts.error }),
      },
    },
    opts?.label ?? "turn/completed",
    opts?.afterMs,
  );

const preamble = (i: {
  nativeThreadId: string;
  nativeTurnId: string;
  prompt: string;
  sentPrompt?: string;
  effort?: string;
  interactionMode?: "plan" | "default";
  turnPolicy?: Pick<typeof CodexClient.V2TurnStartParams.Type, "approvalPolicy" | "sandboxPolicy">;
}): Array<ReplayEntry> => [
  ...rpc(
    1,
    "initialize",
    {
      clientInfo: { name: "CheCode", title: "CheCode", version: packageJson.version },
      capabilities: {
        experimentalApi: true,
        optOutNotificationMethods: ["turn/diff/updated"],
        extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
      },
    },
    {
      result: {
        userAgent: "CheCode/0.156.1",
        codexHome: "/tmp/codex-home",
        platformFamily: "unix",
        platformOs: "macos",
      },
    },
  ),
  { type: "expect_outbound", label: "initialized", frame: { method: "initialized" } },
  ...rpc(
    2,
    "thread/start",
    { config: CodexAdapterV2.CODEX_THREAD_CONFIG },
    { result: threadResult(i.nativeThreadId) },
  ),
  ...rpc(
    3,
    "turn/start",
    {
      threadId: i.nativeThreadId,
      input: [{ type: "text", text: i.sentPrompt ?? i.prompt }],
      cwd: "/workspace",
      model: "gpt-5.4",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandboxPolicy: { type: "dangerFullAccess" },
      ...i.turnPolicy,
      summary: "auto",
      ...(i.effort === undefined ? {} : { effort: i.effort }),
      collaborationMode: {
        mode: i.interactionMode ?? "default",
        settings: {
          model: "gpt-5.4",
          ...(i.effort === undefined ? {} : { reasoning_effort: i.effort }),
        },
      },
    },
    { result: { turn: makeTurn(i.nativeTurnId, "inProgress") } },
  ),
  turnStarted(i.nativeThreadId, i.nativeTurnId, { label: "turn/started" }),
];
const sessionPre = (nativeThreadId: string) =>
  preamble({ nativeThreadId, nativeTurnId: "unused", prompt: "unused" }).slice(0, 5);
const withId = (e: ReplayEntry, id: number): ReplayEntry =>
  e.type !== "runtime_exit" && Predicate.isObject(e.frame)
    ? { ...e, frame: { ...e.frame, id } }
    : e;
const withIds = (es: ReadonlyArray<ReplayEntry>, id: number) =>
  es.map((e) =>
    "frame" in e && Predicate.isObject(e.frame) && "id" in e.frame
      ? { ...e, frame: { ...e.frame, id } }
      : e,
  );

function withConfigReadBeforeTurnStart(
  entries: ReadonlyArray<ReplayEntry>,
  threadName = TITLE,
): Array<ReplayEntry> {
  const result: Array<ReplayEntry> = [];
  let offset = 0;
  let clientIds = new Map<number, number>();
  let named = new Set<unknown>();
  let txReads = 0;
  let prev: { method: string; id: number } | undefined;
  let failed: string | undefined;
  for (const e of entries) {
    const f = e.type === "runtime_exit" ? undefined : e.frame;
    if (!Predicate.isObject(f) || typeof f.id !== "number") {
      result.push(e);
      continue;
    }
    if (e.type === "expect_outbound" && typeof f.method === "string") {
      const p = Predicate.isObject(f.params) ? f.params : {};
      if (f.method === "initialize") {
        offset = 0;
        clientIds = new Map();
        named = new Set();
      }
      if (f.method === "thread/name/set") named.add(p.threadId);
      const ex: Array<readonly [string, unknown, unknown]> = [];
      const isTh =
        f.method === "thread/start" || f.method === "thread/resume" || f.method === "thread/fork";
      if (f.method === "config/read") txReads++;
      else if (isTh && txReads > 0) txReads--;
      else if (
        isTh &&
        failed !== f.method &&
        !(f.method === "thread/fork" && failed === "thread/resume" && p.modelProvider) &&
        prev?.method !== "thread/unarchive"
      ) {
        ex.push([
          "config/read",
          { ...(p.cwd === undefined ? {} : { cwd: p.cwd }), includeLayers: false },
          { config: {}, origins: {} },
        ]);
      }
      if (f.method === "turn/start") {
        if (!named.has(p.threadId)) {
          named.add(p.threadId);
          ex.push(["thread/name/set", { threadId: p.threadId, name: threadName }, {}]);
        }
        ex.push(["config/read", { cwd: p.cwd, includeLayers: false }, { config: {}, origins: {} }]);
      }
      for (const [m, rp, res] of ex) {
        result.push(...rpc(f.id + offset, m, rp, { result: res }));
        offset++;
      }
      prev = { method: f.method, id: f.id };
      failed = undefined;
      clientIds.set(f.id, f.id + offset);
      result.push(withId(e, f.id + offset));
      continue;
    }
    if (e.type === "emit_inbound" && f.id === prev?.id && "error" in f) failed = prev.method;
    const mapped = clientIds.get(f.id);
    result.push(
      e.type === "emit_inbound" && f.method === undefined && mapped !== undefined
        ? withId(e, mapped)
        : e,
    );
  }
  return result;
}
const withConfigReads = (t: CodexReplay.CodexAppServerReplayTranscript, name?: string) => ({
  ...t,
  entries: withConfigReadBeforeTurnStart(t.entries, name),
});
const makeTx = (
  scenario: string,
  entries: ReadonlyArray<ReplayEntry>,
): CodexReplay.CodexAppServerReplayTranscript => ({
  provider: "codex",
  protocol: "codex.app-server",
  version: "0.144.0",
  scenario,
  entries,
});

const makeStdioClient = (
  onFrame: (
    f: { readonly id?: number; readonly method: string; readonly params?: Record<string, unknown> },
    emit: (p: unknown) => Effect.Effect<boolean>,
  ) => Effect.Effect<unknown>,
  opts?: {
    onEnd?: Effect.Effect<void>;
    terminationError?: Effect.Effect<
      CodexError.CodexAppServerProcessExitedError | CodexError.CodexAppServerTransportError
    >;
  },
) =>
  Effect.gen(function* () {
    const input = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const emit = (p: unknown) => Queue.offer(input, enc.encode(JSON.stringify(p) + "\n"));
    const stdout = Sink.forEach((c: string | Uint8Array) =>
      onFrame(JSON.parse(typeof c === "string" ? c : dec.decode(c)), emit),
    );
    const client = yield* CodexClient.make(
      Stdio.make({
        args: Effect.succeed([]),
        stdin: Stream.fromQueue(input),
        stdout: () => (opts?.onEnd ? stdout.pipe(Sink.ensuring(opts.onEnd)) : stdout),
        stderr: () => Sink.drain,
      }),
      {},
      opts?.terminationError ?? Effect.never,
    );
    return { client, input, emit };
  });

const makeDirectAdapter = (client: CodexClient.CodexAppServerClient["Service"], scenario: string) =>
  Effect.gen(function* () {
    return yield* CodexAdapterV2.makeCodexAdapterV2({
      instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_SETTINGS,
      environment: {},
      clientFactory: { open: () => Effect.succeed(client) },
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(scenario).pipe(
        Effect.orDie,
      ),
    });
  });

const seedMcp = (
  threadId: ThreadId,
  overrides?: Partial<Parameters<McpProviderSessions.McpProviderSessions["Service"]["set"]>[0]>,
) =>
  Effect.flatMap(McpProviderSessions.McpProviderSessions, (s) =>
    s.set({
      environmentId: EnvironmentId.make("test"),
      threadId,
      providerSessionId: `session-${threadId}`,
      providerInstanceId: ProviderInstanceId.make("codex"),
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer secret-codex-token",
      browserToolsAvailable: true,
      ...overrides,
    }),
  );
const makeSig = Effect.gen(function* () {
  const ch = yield* PubSub.unbounded<void>();
  return {
    notify: PubSub.publish(ch, undefined),
    until: (pred: () => boolean) =>
      Effect.scoped(
        Effect.gen(function* () {
          const s = yield* PubSub.subscribe(ch);
          while (!pred()) yield* PubSub.take(s);
        }),
      ),
  };
});

interface HarnessOpts {
  readonly onEvent?: (e: ProviderAdapter.ProviderAdapterV2Event) => Effect.Effect<unknown>;
  readonly onRequest?: (m: string, p: unknown) => Effect.Effect<void>;
  readonly beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"];
  readonly onNotification?: (m: string) => Effect.Effect<void>;
  readonly models?: CodexAdapterV2.CodexAdapterV2Options["models"];
  readonly windowsShellThreads?: Effect.Effect<ReadonlyArray<string>>;
}
const makeHarness = (tx: CodexReplay.CodexAppServerReplayTranscript, opts: HarnessOpts = {}) =>
  Effect.gen(function* () {
    const serverConfig = yield* ProviderReplayHarness.makeReplayServerConfig(tx.scenario).pipe(
      Effect.orDie,
    );
    const sig = yield* makeSig;
    const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
      [];
    const commandStopWatchers: Array<PortScanner.AgentCommandStopWatcher> = [];
    const driver = yield* CodexReplay.makeReplayDriver(
      withConfigReads(tx),
      opts.beforeEmitInbound ? { beforeEmitInbound: opts.beforeEmitInbound } : {},
    );
    const clientFactory: CodexAdapterV2.CodexAppServerClientFactoryShape = {
      open: (oi) =>
        Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapter.ProviderAdapterOpenSessionError({
                driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                providerSessionId: oi.providerSessionId,
                cause,
              }),
          ),
          Effect.flatMap((ctx) =>
            Effect.service(CodexClient.CodexAppServerClient).pipe(
              Effect.map((c) => withCodexReplayChildMetadata(c, tx)),
              Effect.map((c) => {
                const w: CodexClient.CodexAppServerClient["Service"] = {
                  ...c,
                  request: (m, p) =>
                    (opts.onRequest?.(m, p) ?? Effect.void).pipe(Effect.andThen(c.request(m, p))),
                  handleServerNotification: (m, h) =>
                    c.handleServerNotification(m, (pay) =>
                      (opts.onNotification?.(m) ?? Effect.void).pipe(Effect.andThen(h(pay))),
                    ),
                  raw: {
                    ...c.raw,
                    request: (m, p) =>
                      (opts.onRequest?.(m, p) ?? Effect.void).pipe(
                        Effect.andThen(c.raw.request(m, p)),
                      ),
                  },
                };
                return opts.windowsShellThreads
                  ? { ...w, windowsShellThreads: opts.windowsShellThreads }
                  : w;
              }),
              Effect.provide(ctx),
            ),
          ),
        ),
    };
    const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
      instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
      settings: DEFAULT_SETTINGS,
      environment: {},
      clientFactory,
      ...(opts.models ? { models: opts.models } : {}),
      digest: yield* Digest.Digest,
      fileSystem: yield* FileSystem.FileSystem,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
      serverConfig,
      continuationRequests: {
        offer: (r) =>
          Effect.sync(() => void continuationRequests.push(r)).pipe(Effect.andThen(sig.notify)),
      },
      watchCommandStops: (w) => Effect.sync(() => void commandStopWatchers.push(w)),
    });
    const threadId = ThreadId.make(`thread-${tx.scenario}`);
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${tx.scenario}`),
      modelSelection: MODEL,
      runtimePolicy: POLICY,
      promptSuggestions: Effect.succeed(false),
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: MODEL,
      runtimePolicy: POLICY,
    });
    const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
    const firstTerm = yield* Deferred.make<void>();
    yield* runtime.events.pipe(
      Stream.runForEach((e) =>
        Effect.sync(() => void events.push(e)).pipe(
          Effect.andThen(
            e.type === "turn.terminal" ? Deferred.succeed(firstTerm, undefined) : Effect.void,
          ),
          Effect.andThen(sig.notify),
          Effect.andThen(opts.onEvent?.(e) ?? Effect.void),
        ),
      ),
      Effect.forkScoped,
    );
    const terminalEvents = () =>
      events.filter(
        (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }> =>
          e.type === "turn.terminal",
      );
    const subagentUpdates = () =>
      events.filter(
        (e): e is Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "subagent.updated" }> =>
          e.type === "subagent.updated",
      );
    return {
      runtime,
      providerThread,
      threadId,
      serverConfig,
      events,
      continuationRequests,
      commandStopWatchers,
      terminalEvents,
      subagentUpdates,
      hasPendingBackgroundWork: runtime.hasPendingBackgroundWork!,
      firstTerminal: Deferred.await(firstTerm),
      until: sig.until,
      awaitTerminal: (n: number) => sig.until(() => terminalEvents().length >= n),
      startTurn: (
        attemptId: string,
        text: string,
        o?: Partial<ProviderAdapter.ProviderAdapterV2TurnInput>,
      ) =>
        Effect.flatMap(DateTime.now, (now) =>
          runtime.startTurn({
            ...makeTurnInput(threadId, providerThread, now, attemptId, text),
            ...o,
          }),
        ),
      resume: (o?: Partial<Parameters<typeof runtime.resumeThread>[0]>) =>
        runtime.resumeThread({
          providerThread,
          modelSelection: MODEL,
          runtimePolicy: POLICY,
          ...o,
        }),
    };
  });

const runBgScenario = <E>(
  name: string,
  title: string,
  tx: CodexReplay.CodexAppServerReplayTranscript,
  prompt: string,
  afterSettle: (ctx: {
    orchestrator: Orchestrator.OrchestratorV2["Service"];
    worker: EffectWorker.OrchestrationEffectWorkerV2["Service"];
    threadId: ThreadId;
  }) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: `che-${name}-` });
    const localTx = yield* decodeReplayJson(
      (yield* encodeReplayJson(tx)).replaceAll(
        yield* encodeStrJson("/workspace"),
        yield* encodeStrJson(cwd),
      ),
    );
    const driver = yield* CodexReplay.makeReplayDriver(withConfigReads(localTx, title));
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    for (const args of [
      ["init", "--quiet"],
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "--quiet",
        "-m",
        "init",
      ],
    ]) {
      assert.equal(Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }))), 0);
    }
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make(`thread:${name}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create-${name}`),
        threadId,
        projectId: ProjectId.make(`project:${name}`),
        title,
        modelSelection: MODEL,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const completed = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter((e) => e.type === "run.updated" && e.payload.status === "completed"),
        Stream.runHead,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`start-${name}`),
        threadId,
        messageId: MessageId.make(`message:${name}`),
        text: prompt,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      yield* worker.drain();
      assert.isNull((yield* Ref.get(driver.state)).failure);
      yield* Fiber.join(completed);
      yield* worker.drain();
      yield* afterSettle({ orchestrator, worker, threadId });
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name, runtimePolicyOverride: { cwd } },
          CodexAdapterV2Testkit.layer({ transcript: localTx, driver }),
          { runEffectWorker: false },
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

describe("CodexAdapterV2 unit helpers", () => {
  it("uses current context rather than cumulative tokens", () => {
    assert.deepEqual(
      CodexAdapterV2.codexProviderTurnTokenUsage(
        {
          total: {
            totalTokens: 180_000,
            inputTokens: 160_000,
            cachedInputTokens: 20_000,
            outputTokens: 20_000,
            reasoningOutputTokens: 5_000,
          },
          last: {
            totalTokens: 50_000,
            inputTokens: 45_000,
            cachedInputTokens: 10_000,
            outputTokens: 5_000,
            reasoningOutputTokens: 1_000,
          },
          modelContextWindow: 200_000,
        },
        "2026-08-29T00:00:00.000Z",
      ),
      {
        usedTokens: 50_000,
        maxTokens: 200_000,
        inputTokens: 45_000,
        cachedInputTokens: 10_000,
        outputTokens: 5_000,
        reasoningOutputTokens: 1_000,
        updatedAt: "2026-08-29T00:00:00.000Z",
      },
    );
  });

  it.effect("flushes coalesced assistant text synchronously before completion", () =>
    Effect.gen(function* () {
      const updates = yield* Ref.make<ReadonlyArray<ProviderTextDeltaUpdate>>([]);
      const c = yield* makeProviderTextDeltaCoalescer({
        flushIntervalMs: 50,
        emit: (u) => Ref.update(updates, (a) => [...a, u]),
      });
      yield* c.append({ turnId: "t1", itemId: "m1", delta: "item" });
      assert.equal(yield* c.complete({ turnId: "t1", itemId: "m1" }), "item");
      yield* c.append({ turnId: "t1", itemId: "m2", delta: "turn" });
      yield* c.flushTurn("t1");
      assert.deepEqual(yield* Ref.get(updates), [
        { turnId: "t1", itemId: "m1", text: "item", completed: true },
        { turnId: "t1", itemId: "m2", text: "turn", completed: true },
      ]);
      yield* TestClock.adjust("50 millis");
      assert.lengthOf(yield* Ref.get(updates), 2);
    }),
  );

  it.effect(
    "derives runtime policies, collaboration modes, extra folders, and untrusted MCP context",
    () =>
      Effect.gen(function* () {
        const build = (
          runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access",
          extra?: Partial<Parameters<typeof CodexAdapterV2.buildCodexTurnStartParams>[0]>,
        ) =>
          CodexAdapterV2.buildCodexTurnStartParams({
            nativeThreadId: `n-${runtimeMode}`,
            codexInput: [{ type: "text", text: "t" }],
            runtimePolicy: { runtimeMode, interactionMode: "default", cwd: "/work/app" },
            modelSelection: MODEL,
            ...extra,
          });
        const [ar, aae, auto, fa] = yield* Effect.all([
          build("approval-required"),
          build("auto-accept-edits", {
            runtimePolicy: {
              runtimeMode: "auto-accept-edits",
              interactionMode: "default",
              cwd: "/work/app",
              workspace: {
                folders: [{ name: "api", path: "/work/api", isGitRepository: true }],
                extraRoots: ["/work/api"],
              },
            },
          }),
          build("auto"),
          build("full-access", {
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "plan", cwd: null },
            modelSelection: { ...MODEL, options: [{ id: "reasoningEffort", value: "high" }] },
            hasCheMcp: true,
            appContext: [{ key: "mcp_app_x", text: "Filtered" }],
          }),
        ]);
        assert.deepEqual(
          [ar.approvalPolicy, ar.approvalsReviewer, ar.sandboxPolicy?.type],
          ["untrusted", "user", "readOnly"],
        );
        assert.deepEqual(aae.sandboxPolicy, {
          type: "workspaceWrite",
          writableRoots: ["/work/api"],
        });
        assert.deepEqual(
          [auto.approvalPolicy, auto.approvalsReviewer, auto.sandboxPolicy?.type],
          ["on-request", "auto_review", "workspaceWrite"],
        );
        assert.equal(fa.sandboxPolicy?.type, "dangerFullAccess");
        assert.deepEqual(fa.collaborationMode, {
          mode: "plan",
          settings: { model: "gpt-5.4", reasoning_effort: "high" },
        });
        assert.deepEqual(fa.additionalContext?.["mcp_app_x"], {
          kind: "untrusted",
          value: "Filtered",
        });
        assert.isDefined(fa.additionalContext?.["che_code_runtime"]);
      }),
  );

  it.effect("logs decoded app-server frames once with credentials redacted", () =>
    Effect.gen(function* () {
      const writes: Array<{ event: unknown; threadId: ThreadId | null }> = [];
      const log = CodexAdapterV2.makeCodexAppServerProtocolLogger({
        nativeEventLogger: {
          filePath: "/tmp/e.log",
          write: (event, threadId) => Effect.sync(() => void writes.push({ event, threadId })),
          close: () => Effect.void,
        },
        providerSessionId: ProviderSessionId.make("ps-1"),
      })!;
      yield* log({
        direction: "outgoing",
        stage: "decoded",
        payload: { id: 1, method: "thread/start", params: { config: { [THREAD_ENV_KEY]: "t1" } } },
      });
      yield* log({
        direction: "incoming",
        stage: "decoded",
        payload: { id: 1, result: { thread: { id: "n1" } } },
      });
      yield* log({
        direction: "incoming",
        stage: "decoded",
        payload: {
          method: "thread/event",
          params: {
            threadId: "n1",
            http_headers: { Authorization: "Bearer secret" },
            env: { AWS_ACCESS_KEY_ID: "secret" },
            "shell_environment_policy.set.GH_TOKEN": "secret",
          },
        },
      });
      yield* log({ direction: "incoming", stage: "raw", payload: '{"method":"thread/event"}\n' });
      assert.deepEqual(
        writes.map((w) => w.threadId),
        [ThreadId.make("t1"), ThreadId.make("t1"), ThreadId.make("t1")],
      );
      assert.notInclude(JSON.stringify(writes), "secret");
    }),
  );
});

describe("CodexAdapterV2 rollback and fork boundaries", () => {
  const ptId = ProviderThreadId.make("pt-boundary");
  const makePt = (now: DateTime.Utc): OrchestrationV2ProviderThread => ({
    id: ptId,
    driver: CodexAdapterV2.CODEX_DRIVER_KIND,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: ProviderSessionId.make("ps-boundary"),
    appThreadId: ThreadId.make("t-boundary"),
    ownerNodeId: null,
    nativeThreadRef: {
      driver: CodexAdapterV2.CODEX_DRIVER_KIND,
      nativeId: "n-boundary",
      strength: "strong",
    },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  });
  it.effect("derives rollback count and fork boundaries from durable provider turns", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const t = (
        id: string,
        ord: number,
        status: OrchestrationV2ProviderTurn["status"],
        nativeId: string | null = `n-${id}`,
      ): OrchestrationV2ProviderTurn => ({
        ...sourceTurn(id, ord, nativeId, ptId, now),
        status,
        completedAt: status === "running" || status === "pending" ? null : now,
      });
      const first = t("first", 1, "completed");
      assert.equal(
        yield* CodexAdapterV2.resolveCodexRollbackTurnCount({
          providerThread: makePt(now),
          target: {
            type: "provider_turn",
            checkpointId: CheckpointId.make("cp"),
            appRunOrdinal: 1,
            providerTurn: first,
          },
          providerThreadTurns: [
            t("failed", 6, "failed"),
            { ...t("goal", 5, "completed"), nativeTurnRef: null },
            t("int", 4, "interrupted"),
            t("run", 3, "running"),
            t("second", 2, "completed"),
            first,
          ],
        }),
        3,
      );
      assert.deepEqual(
        yield* CodexAdapterV2.resolveCodexForkBoundary({
          sourceProviderThread: makePt(now),
          sourceProviderTurns: [first, t("second", 2, "completed")],
          providerTurnId: first.id,
          targetThreadId: ThreadId.make("dst"),
        }),
        { lastTurnId: "n-first", rollbackTurnCount: 0 },
      );
      assert.deepEqual(
        yield* CodexAdapterV2.resolveCodexForkBoundary({
          sourceProviderThread: makePt(now),
          sourceProviderTurns: [t("f2", 1, "completed", null), t("second", 2, "completed")],
          providerTurnId: ProviderTurnId.make("f2"),
          targetThreadId: ThreadId.make("dst"),
        }),
        { lastTurnId: undefined, rollbackTurnCount: 1 },
      );
    }),
  );
});

describe("CodexAdapterV2 process exit & session initialize", () => {
  it.effect.each([
    { exit: "numeric", active: false },
    { exit: "SIGKILL", active: true },
  ] as const)("retires shared session after $exit (active=$active)", ({ exit, active }) =>
    runTest(
      Effect.gen(function* () {
        const sc = `exit-${exit}-${active}`;
        const nt = `n-${sc}`;
        const tid = `turn-${sc}`;
        const ended = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const completed = yield* Deferred.make<void>();
        const frames = withConfigReadBeforeTurnStart(
          preamble({ nativeThreadId: nt, nativeTurnId: tid, prompt: "work" }),
        );
        const termErr =
          exit === "numeric"
            ? new CodexError.CodexAppServerProcessExitedError({ code: 17, pid: 52 })
            : new CodexError.CodexAppServerTransportError({
                operation: "read-process-exit-status",
                pid: 52,
                cause: PlatformError.systemError({
                  _tag: "Unknown",
                  module: "ChildProcess",
                  method: "exitCode",
                  cause: new Error("SIGKILL"),
                }),
              });
        const { client, input, emit } = yield* makeStdioClient(
          (f, send) => {
            const resp = frames.find(
              (e) =>
                e.type === "emit_inbound" &&
                e.label === f.method &&
                Predicate.isObject(e.frame) &&
                "id" in e.frame,
            );
            return resp?.type === "emit_inbound" && Predicate.isObject(resp.frame)
              ? send({ ...resp.frame, id: f.id })
              : Effect.void;
          },
          { onEnd: Deferred.succeed(ended, undefined), terminationError: Effect.succeed(termErr) },
        );
        const runtime = yield* (yield* makeDirectAdapter(client, sc)).openSession({
          threadId: ThreadId.make(`t-${sc}`),
          providerSessionId: ProviderSessionId.make(`ps-${sc}`),
          modelSelection: MODEL,
          runtimePolicy: POLICY,
        });
        const reader = yield* runtime.events.pipe(
          Stream.runForEach((e) =>
            e.type === "provider_turn.updated" && e.providerTurn.status === "running"
              ? Deferred.succeed(started, undefined)
              : e.type === "turn.terminal"
                ? Deferred.succeed(completed, undefined)
                : Effect.void,
          ),
          Effect.forkScoped,
        );
        const pt = yield* runtime.ensureThread({
          threadId: ThreadId.make(`t-${sc}`),
          modelSelection: MODEL,
          runtimePolicy: POLICY,
        });
        yield* runtime.startTurn(
          makeTurnInput(ThreadId.make(`t-${sc}`), pt, yield* DateTime.now, `a-${sc}`, "work"),
        );
        yield* emit(turnStarted(nt, tid).frame);
        yield* Deferred.await(started);
        if (!active) {
          yield* emit(turnCompleted(nt, tid, "completed").frame);
          yield* Deferred.await(completed);
        }
        yield* Queue.end(input);
        yield* Deferred.await(ended);
        assert.strictEqual(yield* client.request("thread/list", {}).pipe(Effect.flip), termErr);
        const rExit = yield* Fiber.await(reader);
        assert.isTrue(Exit.isFailure(rExit) && isStreamError(Cause.squash(rExit.cause)));
      }),
    ),
  );

  const openInit = (
    tx: CodexReplay.CodexAppServerReplayTranscript,
    opts?: {
      beforeEmitInbound?: CodexReplay.CodexAppServerReplayDriver["beforeEmitInbound"];
      compatibility?: CodexAdapterV2.CodexAdapterV2Options["compatibility"];
    },
  ) =>
    Effect.gen(function* () {
      const driver = yield* CodexReplay.makeReplayDriver(
        withConfigReads(tx),
        opts?.beforeEmitInbound ? { beforeEmitInbound: opts.beforeEmitInbound } : {},
      );
      let inits = 0;
      const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
        instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
        settings: DEFAULT_SETTINGS,
        environment: {},
        ...(opts?.compatibility ? { compatibility: opts.compatibility } : {}),
        clientFactory: {
          open: (oi) =>
            Layer.build(CodexReplay.layerReplayWithDriver(driver)).pipe(
              Effect.flatMap((ctx) =>
                Effect.service(CodexClient.CodexAppServerClient).pipe(Effect.provide(ctx)),
              ),
              Effect.map(
                (c) =>
                  ({
                    ...c,
                    request: (m, p) =>
                      Effect.sync(() => {
                        if (m === "initialize") inits++;
                      }).pipe(Effect.andThen(c.request(m, p))),
                  }) satisfies CodexClient.CodexAppServerClient["Service"],
              ),
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterOpenSessionError({
                    driver: CodexAdapterV2.CODEX_DRIVER_KIND,
                    providerSessionId: oi.providerSessionId,
                    cause,
                  }),
              ),
            ),
        },
        digest: yield* Digest.Digest,
        fileSystem: yield* FileSystem.FileSystem,
        idAllocator: yield* IdAllocator.IdAllocatorV2,
        serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig(tx.scenario).pipe(
          Effect.orDie,
        ),
      });
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make(`t-${tx.scenario}`),
        providerSessionId: ProviderSessionId.make(`ps-${tx.scenario}`),
        modelSelection: MODEL,
        runtimePolicy: POLICY,
      });
      return {
        runtime,
        ensure: (id: string) =>
          runtime.ensureThread({
            threadId: ThreadId.make(id),
            modelSelection: MODEL,
            runtimePolicy: POLICY,
          }),
        inits: () => inits,
      };
    });
  const written = inbound("che/test/requestWritten", {}, "request-written");
  const isUnresponsive = (exit: Exit.Exit<unknown, unknown>): boolean => {
    if (!Exit.isFailure(exit)) return false;
    let err: unknown = Cause.squash(exit.cause);
    while (Predicate.hasProperty(err, "cause")) {
      if (Predicate.isTagged(err, "CodexAppServerUnresponsiveError")) return true;
      err = err.cause;
    }
    return Predicate.isTagged(err, "CodexAppServerUnresponsiveError");
  };

  itCodex(
    "applies compaction capability, redacts checkout secrets, single-flights initialize, and refuses broken versions",
    () =>
      Effect.gen(function* () {
        const [init, , initialized, , created] = sessionPre("checkout-scope");
        const s1 = yield* openInit(
          makeTx("checkout-scope", [
            init!,
            {
              type: "emit_inbound",
              label: "initialize",
              frame: {
                id: 1,
                result: {
                  userAgent: "CheCode/0.163.0",
                  codexHome: "/tmp/h",
                  platformFamily: "unix",
                  platformOs: "macos",
                },
              },
            },
            initialized!,
            {
              type: "expect_outbound",
              label: "thread/start",
              frame: {
                id: 2,
                method: "thread/start",
                params: {
                  cwd: "/workspace",
                  config: {
                    ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                    "features.async_compaction": {
                      enabled: true,
                      model_async_compact_threshold_percent: 85,
                    },
                    suppress_unstable_features_warning: true,
                    "shell_environment_policy.set.GH_TOKEN": "checkout-test-token",
                  },
                },
              },
            },
            created!,
          ]),
        );
        yield* s1.runtime.ensureThread({
          threadId: ThreadId.make("t-checkout-scope"),
          modelSelection: MODEL,
          runtimePolicy: {
            ...POLICY,
            backgroundCompactionEnabled: true,
            environment: { GH_TOKEN: Redacted.make("checkout-test-token") },
          },
        });
        assert.isTrue(s1.runtime.managesBackgroundCompaction?.());
        assert.notInclude(JSON.stringify(s1.runtime.providerSession), "checkout-test-token");

        const waiting = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const s2 = yield* openInit(
          makeTx("concurrent-init", [
            ...sessionPre("cf").slice(0, 3),
            ...[2, 3].flatMap((id) =>
              rpc(
                id,
                "config/read",
                { includeLayers: false },
                { result: { config: {}, origins: {} } },
              ),
            ),
            ...withIds(sessionPre("cf").slice(3, 5), 4),
            ...withIds(sessionPre("cs").slice(3, 5), 5),
          ]),
          {
            beforeEmitInbound: (e) =>
              e.label === "initialize"
                ? Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Deferred.await(release)))
                : Effect.void,
          },
        );
        const f1 = yield* s2.ensure("t-cf").pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(waiting);
        const f2 = yield* s2.ensure("t-cs").pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(f1);
        yield* Fiber.join(f2);
        assert.equal(s2.inits(), 1);

        const err = yield* openInit(
          makeTx("broken-ver", [
            sessionPre("bv")[0]!,
            {
              type: "emit_inbound",
              label: "initialize",
              frame: {
                id: 1,
                result: {
                  userAgent: "CheCode/0.144.3",
                  codexHome: "/tmp/h",
                  platformFamily: "unix",
                  platformOs: "macos",
                },
              },
            },
          ]),
          {
            compatibility: (v) =>
              Effect.succeed(
                resolveProviderCompatibility(
                  ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
                  CodexAdapterV2.CODEX_DRIVER_KIND,
                  v,
                ),
              ),
          },
        ).pipe(Effect.flip);
        assert.isTrue(
          isOpenSessionError(err) &&
            isProviderSetupError(err.cause) &&
            err.cause.message.includes("0.144.3"),
        );
      }),
  );

  itCodex("fails and retires hung initialize, thread/start, and turn/start requests", () =>
    Effect.gen(function* () {
      const w1 = yield* Deferred.make<void>();
      const hungInit = yield* openInit(makeTx("hung-init", sessionPre("hi").slice(0, 2)), {
        beforeEmitInbound: (e) =>
          e.label === "initialize"
            ? Deferred.succeed(w1, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
        compatibility: () => Effect.die(new Error("never")),
      }).pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(w1);
      yield* TestClock.adjust("30 seconds");
      assert.instanceOf(
        yield* Fiber.join(hungInit),
        ProviderAdapter.ProviderAdapterOpenSessionError,
      );

      const w2 = yield* Deferred.make<void>();
      const s2 = yield* openInit(makeTx("hung-ts", [...sessionPre("ht").slice(0, 4), written]), {
        beforeEmitInbound: (e) =>
          e.label === "request-written" ? Deferred.succeed(w2, undefined) : Effect.void,
      });
      const ev = yield* s2.runtime.events.pipe(
        Stream.runDrain,
        Effect.exit,
        Effect.timeoutOption("5 minutes"),
        Effect.forkChild({ startImmediately: true }),
      );
      const ens = yield* s2
        .ensure("t-ht")
        .pipe(
          Effect.exit,
          Effect.timeoutOption("5 minutes"),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(w2);
      yield* TestClock.adjust("5 minutes");
      const settled = yield* Fiber.join(ens);
      assert.isTrue(Option.isSome(settled) && isUnresponsive(settled.value));
      assert.isTrue(Option.isSome(yield* Fiber.join(ev)));
      const refused = yield* Effect.exit(s2.ensure("t-ht-2"));
      assert.isTrue(
        Exit.isFailure(refused) &&
          Predicate.hasProperty(Cause.squash(refused.cause), "cause") &&
          Predicate.isTagged(
            (Cause.squash(refused.cause) as { cause: unknown }).cause,
            "CodexAppServerRetiredError",
          ),
      );

      const w3 = yield* Deferred.make<void>();
      const s3 = yield* openInit(
        makeTx("hung-turn", [
          ...preamble({ nativeThreadId: "tu", nativeTurnId: "tut", prompt: "Hi" }).slice(0, 6),
          written,
        ]),
        {
          beforeEmitInbound: (e) =>
            e.label === "request-written" ? Deferred.succeed(w3, undefined) : Effect.void,
        },
      );
      const pt = yield* s3.ensure("t-hung-turn");
      const out = yield* s3.runtime
        .startTurn(
          makeTurnInput(ThreadId.make("t-hung-turn"), pt, yield* DateTime.now, "a-tu", "Hi"),
        )
        .pipe(
          Effect.exit,
          Effect.timeoutOption("5 minutes"),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* Deferred.await(w3);
      yield* TestClock.adjust("5 minutes");
      const ts = yield* Fiber.join(out);
      assert.isTrue(Option.isSome(ts) && isUnresponsive(ts.value));
    }),
  );
});

describe("CodexAdapterV2 post-settle continuation", () => {
  const elicitation = (
    t: string,
    turnId: string | null,
    serverName: string,
    message: string,
    requestedSchema: unknown,
    reply: unknown,
  ) =>
    srvReq(
      0,
      "mcpServer/elicitation/request",
      { threadId: t, turnId, serverName, mode: "form", message, requestedSchema },
      reply,
    );

  itCodex("keeps shared Windows job alive only while a thread's shell worker remains", () =>
    Effect.gen(function* () {
      const workers = yield* Ref.make<ReadonlyArray<string>>([]);
      const h = yield* makeHarness(
        makeTx("win-job", [
          ...preamble({ nativeThreadId: "win-t", nativeTurnId: "win-turn", prompt: "w" }),
          turnCompleted("win-t", "win-turn", "completed"),
        ]),
        { windowsShellThreads: Ref.get(workers) },
      );
      yield* h.startTurn("win-a", "w");
      yield* h.firstTerminal;
      yield* Ref.set(workers, ["other"]);
      assert.isFalse(yield* h.hasPendingBackgroundWork);
      yield* Ref.set(workers, ["win-t"]);
      assert.isTrue(yield* h.hasPendingBackgroundWork);
    }),
  );

  it.effect.each([
    { serverName: "che-code", asked: true, own: true },
    { serverName: "deploys", asked: true, own: false },
    { serverName: "che-code", asked: false, own: false },
  ] as const)(
    "shows approval from $serverName (asked=$asked) as CheCode own=$own",
    ({ serverName, asked, own }) =>
      runTest(
        Effect.gen(function* () {
          const message = "Push tools and run .husky/pre-push?";
          const pushHooks = { branch: "tools", files: [".husky/pre-push"], commands: [] };
          const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
          const h = yield* makeHarness(
            makeTx(`own-${serverName}-${asked}`, [
              ...preamble({
                nativeThreadId: "own-t",
                nativeTurnId: "own-turn",
                prompt: "PR",
                ...(own
                  ? {}
                  : {
                      turnPolicy: {
                        approvalPolicy: "on-request",
                        sandboxPolicy: { type: "workspaceWrite" },
                      },
                    }),
              }),
              ...elicitation(
                "own-t",
                "own-turn",
                serverName,
                message,
                { type: "object", properties: {} },
                { action: own ? "accept" : "decline", ...(own ? { content: {} } : {}) },
              ),
              turnCompleted("own-t", "own-turn", "completed"),
            ]),
            {
              onEvent: (e) =>
                e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending"
                  ? Queue.offer(pending, e.runtimeRequest)
                  : Effect.void,
            },
          );
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          const ownAsked = asked
            ? yield* sessions.recordApprovalRequest(h.threadId, { message, pushHooks })
            : undefined;
          yield* h.startTurn(
            "own-a",
            "PR",
            own ? undefined : { runtimePolicy: { ...POLICY, runtimeMode: "auto-accept-edits" } },
          );
          const req = yield* Effect.raceFirst(
            Queue.take(pending),
            h.firstTerminal.pipe(Effect.andThen(Effect.die(new Error("bypassed")))),
          );
          const item = itemsOf(h.events, "approval_request").at(-1);
          if (own) {
            assert.deepInclude(item, { prompt: message, pushHooks });
            assert.notProperty(item, "appName");
          } else {
            assert.deepInclude(item, { prompt: message, appName: serverName });
            assert.notProperty(item, "pushHooks");
          }
          yield* h.runtime.respondToRuntimeRequest({
            requestId: req.id,
            decision: own ? "accept" : "decline",
          });
          yield* h.firstTerminal;
          if (ownAsked !== undefined) {
            const kept = yield* sessions.takeApprovalRequest(h.threadId, ownAsked);
            if (own) assert.deepInclude(kept, { approved: true });
            else assert.notProperty(kept, "approved");
          }
        }),
      ),
  );

  it.effect.each([
    { runtimeMode: "full-access", turnIdKind: "present" },
    { runtimeMode: "auto-accept-edits", turnIdKind: "null" },
  ] as const)(
    "handles MCP access approval in $runtimeMode (turnId=$turnIdKind)",
    ({ runtimeMode, turnIdKind }) =>
      runTest(
        Effect.gen(function* () {
          const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
          const h = yield* makeHarness(
            makeTx(`mcp-a-${turnIdKind}`, [
              ...preamble({
                nativeThreadId: "ma-t",
                nativeTurnId: "ma-turn",
                prompt: "Chrome",
                ...(runtimeMode === "full-access"
                  ? {}
                  : {
                      turnPolicy: {
                        approvalPolicy: "on-request",
                        sandboxPolicy: { type: "workspaceWrite" },
                      },
                    }),
              }),
              ...elicitation(
                "ma-t",
                turnIdKind === "null" ? null : "ma-turn",
                "browser",
                "Allow Chrome?",
                {
                  type: "object",
                  properties: { approval: { type: "string", enum: ["once", "always"] } },
                  required: ["approval"],
                },
                { action: "accept", content: { approval: "once" } },
              ),
              turnCompleted("ma-t", "ma-turn", "completed"),
            ]),
            {
              onEvent: (e) =>
                e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending"
                  ? Queue.offer(pending, e.runtimeRequest)
                  : Effect.void,
            },
          );
          yield* h.startTurn(`ma-${turnIdKind}`, "Chrome", {
            runtimePolicy: { ...POLICY, runtimeMode },
          });
          if (runtimeMode === "full-access") {
            assert.isUndefined(
              yield* Effect.raceFirst(
                h.firstTerminal.pipe(Effect.as(undefined)),
                Queue.take(pending),
              ),
            );
            return;
          }
          const req = yield* Effect.raceFirst(
            Queue.take(pending),
            h.firstTerminal.pipe(Effect.andThen(Effect.die(new Error("skipped")))),
          );
          assert.equal(req.kind, "mcp-elicitation");
          yield* h.runtime.respondToRuntimeRequest({ requestId: req.id, decision: "accept" });
          yield* h.firstTerminal;
          assert.equal(h.terminalEvents()[0]?.status, "completed");
        }),
      ),
  );

  it.effect.each([
    { name: "dangerous command", asks: false },
    {
      name: "managed-network command",
      networkApprovalContext: { host: "example.com", protocol: "https" },
      asks: true,
    },
  ] as const)("full access asks about $name=$asks", (s) =>
    runTest(
      Effect.gen(function* () {
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const h = yield* makeHarness(
          makeTx("fa-cmd", [
            ...preamble({ nativeThreadId: "fc-t", nativeTurnId: "fc-turn", prompt: "rm" }),
            {
              type: "emit_inbound",
              frame: {
                id: 0,
                method: "item/commandExecution/requestApproval",
                params: {
                  threadId: "fc-t",
                  turnId: "fc-turn",
                  itemId: "exec-rm",
                  command: "rm -rf ./node_modules",
                  startedAtMs: 0,
                  ...("networkApprovalContext" in s
                    ? { networkApprovalContext: s.networkApprovalContext }
                    : {}),
                },
              },
            },
            ...(s.asks
              ? []
              : [
                  {
                    type: "expect_outbound" as const,
                    frame: { id: 0, result: { decision: "accept" } },
                  },
                  turnCompleted("fc-t", "fc-turn", "completed"),
                ]),
          ]),
          {
            onEvent: (e) =>
              e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending"
                ? Queue.offer(pending, e.runtimeRequest)
                : Effect.void,
          },
        );
        yield* h.startTurn("fc-a", "rm");
        assert.equal(
          (yield* Effect.raceFirst(h.firstTerminal.pipe(Effect.as(undefined)), Queue.take(pending)))
            ?.kind,
          s.asks ? "command" : undefined,
        );
      }),
    ),
  );

  itCodex("resumes without a prompt and interrupts partial proposed plans", () =>
    Effect.gen(function* () {
      const pre = preamble({
        nativeThreadId: "rn-t",
        nativeTurnId: "rn-turn",
        prompt: "Hello",
      }).map((e) =>
        e.type === "expect_outbound" &&
        Predicate.isObject(e.frame) &&
        Predicate.isObject(e.frame.params) &&
        e.frame.method === "turn/start"
          ? { ...e, frame: { ...e.frame, params: { ...e.frame.params, input: [] } } }
          : e,
      );
      const h = yield* makeHarness(
        makeTx("manual-resume", [...pre, turnCompleted("rn-t", "rn-turn", "completed")]),
      );
      const { message, ...ri } = {
        ...makeTurnInput(h.threadId, h.providerThread, yield* DateTime.now, "rn-a", "Hello"),
        nativeThreadHasTurns: true,
      };
      yield* h.runtime.resumeTurn!({ ...ri, messageId: message.messageId });
      yield* h.firstTerminal;
      assert.equal(h.terminalEvents()[0]?.status, "completed");

      const hP = yield* makeHarness(
        makeTx("partial-plan", [
          ...preamble({
            nativeThreadId: "pp-t",
            nativeTurnId: "pp-turn",
            prompt: "Plan.",
            interactionMode: "plan",
          }),
          inbound("item/started", {
            threadId: "pp-t",
            turnId: "pp-turn",
            item: { type: "plan", id: "p1", text: "" },
          }),
          inbound("item/plan/delta", {
            threadId: "pp-t",
            turnId: "pp-turn",
            itemId: "p1",
            delta: "Partial plan",
          }),
          turnCompleted("pp-t", "pp-turn", "interrupted"),
        ]),
      );
      yield* hP.startTurn("pp-a", "Plan.", {
        runtimePolicy: { ...POLICY, interactionMode: "plan" },
      });
      yield* hP.firstTerminal;
      assert.deepInclude(itemsOf(hP.events, "proposed_plan").at(-1), {
        markdown: "Partial plan",
        status: "interrupted",
        streaming: false,
      });
    }),
  );

  it.effect.each([
    { codex: "records it", recorded: true, rejected: false, end: "completed" },
    { codex: "drops it on Stop", recorded: false, rejected: false, end: "interrupted" },
    { codex: "rejects it", recorded: false, rejected: true, end: "completed" },
  ] as const)("keeps steer pending until Codex $codex", (s) =>
    runTest(
      Effect.gen(function* () {
        const nt = `st-${s.end}-${s.recorded}`;
        const tid = `stt-${s.end}-${s.recorded}`;
        const mid = MessageId.make("m-steer");
        const item = {
          type: "userMessage",
          id: "si",
          clientId: mid,
          content: [{ type: "text", text: "Small.", text_elements: [] }],
        };
        const h = yield* makeHarness(
          makeTx(`steer-${s.end}-${s.recorded}`, [
            ...preamble({ nativeThreadId: nt, nativeTurnId: tid, prompt: "Work." }),
            {
              type: "expect_outbound",
              label: "turn/steer",
              frame: {
                id: 4,
                method: "turn/steer",
                params: {
                  threadId: nt,
                  clientUserMessageId: mid,
                  expectedTurnId: tid,
                  input: [{ type: "text", text: "Small." }],
                },
              },
            },
            ...(s.recorded
              ? (["item/started", "item/completed"] as const).map((m) =>
                  inbound(m, { threadId: nt, turnId: tid, item }),
                )
              : []),
            {
              type: "emit_inbound",
              frame: s.rejected
                ? { id: 4, error: { code: -32600, message: "no active turn" } }
                : { id: 4, result: { turnId: tid } },
            },
            turnCompleted(nt, tid, s.end),
          ]),
        );
        const input = makeTurnInput(
          h.threadId,
          h.providerThread,
          yield* DateTime.now,
          `st-${s.end}`,
          "Work.",
        );
        yield* h.runtime.startTurn(input);
        yield* h.until(() => firstTurnId(h.events) !== undefined);
        assert.equal(
          Exit.isFailure(
            yield* h.runtime
              .steerTurn({
                ...input,
                providerTurnId: firstTurnId(h.events)!,
                message: { ...input.message, messageId: mid, text: "Small." },
              })
              .pipe(Effect.exit),
          ),
          s.rejected,
        );
        yield* h.firstTerminal;
        assert.deepEqual(
          h.events.flatMap((e) => (e.type === "steer.updated" ? [e.status] : [])),
          ["pending", ...(s.rejected || s.recorded ? ["completed"] : [])],
        );
      }),
    ),
  );

  it.effect.each(["before", "after"] as const)(
    "rejects previous run's native turn completing %s new start",
    (order) =>
      runTest(
        Effect.gen(function* () {
          const pre = preamble({ nativeThreadId: "rt-t", nativeTurnId: "rt-1", prompt: "work" });
          const retry = preamble({ nativeThreadId: "rt-t", nativeTurnId: "rt-2", prompt: "work" });
          const comp = turnCompleted("rt-t", "rt-1", "completed", { label: "orig-comp" });
          const h = yield* makeHarness(
            makeTx(`reused-${order}`, [
              ...pre,
              withId(pre[5]!, 4),
              ...(order === "before" ? [comp] : []),
              withId(pre[6]!, 4),
              ...(order === "after" ? [comp] : []),
              ...withIds(retry.slice(5, 7), 5),
              turnCompleted("rt-t", "rt-2", "completed"),
            ]),
          );
          yield* h.startTurn("orig", "work");
          const res = yield* h
            .startTurn("repl", "work", {
              runId: RunId.make("repl"),
              rootNodeId: NodeId.make("repl"),
              runOrdinal: 2,
              providerTurnOrdinal: 2,
            })
            .pipe(Effect.result);
          assert.isTrue(
            res._tag === "Failure" && res.failure._tag === "ProviderAdapterTurnStartError",
          );
          yield* h.firstTerminal;
          yield* h.startTurn("retry", "work", {
            runId: RunId.make("retry"),
            rootNodeId: NodeId.make("retry"),
            runOrdinal: 3,
            providerTurnOrdinal: 3,
          });
          yield* h.awaitTerminal(2);
          assert.deepEqual(
            h.terminalEvents().map((e) => [e.runOrdinal, e.status]),
            [
              [1, "completed"],
              [3, "completed"],
            ],
          );
        }),
      ),
  );

  it.effect.each(["supported", "invalid"] as const)(
    "delivers native history with %s protocol",
    (response) =>
      runTest(
        Effect.gen(function* () {
          const nt = `inj-${response}`;
          const history: ProviderAdapter.ProviderAdapterV2HistoricalContext = {
            context: "Historical",
            messages: (["user", "assistant"] as const).map((role) => ({
              role,
              text: role === "user" ? "Req\n" + "界".repeat(50) : "Partial",
              threadId: ThreadId.make("src"),
              runId: RunId.make("sr"),
              itemId: TurnItemId.make(`s-${role}`),
              providerThreadId: null,
              kind: `${role}_message`,
              status: "interrupted",
            })),
          };
          const pre = preamble({ nativeThreadId: nt, nativeTurnId: "cur", prompt: "Now" });
          const reqs: string[] = [];
          const h = yield* makeHarness(
            makeTx(nt, [
              ...pre.slice(0, -3),
              ...rpc(
                3,
                "thread/inject_items",
                { threadId: nt, items: historyResponseItems(history.messages, history.context) },
                response === "supported"
                  ? { result: {} }
                  : { error: { code: -32602, message: "Rejected" } },
              ),
              ...(response === "invalid" ? [] : withIds(pre.slice(-3), 4)),
            ]),
            { onRequest: (m) => Effect.sync(() => void reqs.push(m)) },
          );
          const inj = yield* h.runtime.injectHistory!({
            providerThread: h.providerThread,
            ...history,
          }).pipe(Effect.result);
          if (response === "invalid") {
            assert.isTrue(
              inj._tag === "Failure" && inj.failure._tag === "ProviderAdapterProtocolError",
            );
            assert.notInclude(reqs, "turn/start");
            return;
          }
          assert.isTrue(inj._tag === "Success" && inj.success === true);
          yield* h.startTurn("inj-a", "Now");
          assert.isBelow(reqs.indexOf("thread/inject_items"), reqs.indexOf("turn/start"));
        }),
      ),
  );

  itCodex(
    "configures session MCP servers, user servers, skill switches, and tolerates removed stdio MCP",
    () =>
      Effect.gen(function* () {
        const sc = "launch-mcp";
        const tid = ThreadId.make(`thread-${sc}`);
        yield* seedMcp(tid, {
          environmentId: EnvironmentId.make("env-mcp"),
          providerSessionId: `ps-${sc}`,
          tools: {
            servers: [
              {
                name: "linear",
                transport: {
                  type: "http",
                  url: "https://mcp.linear.app/mcp",
                  headers: [{ name: "Authorization", value: "Bearer lin", sensitive: true }],
                },
              },
            ],
            disabledSkills: ["grill-me"],
            fingerprint: "a",
          },
        });
        const reqs: Array<Record<string, unknown>> = [];
        const pre = sessionPre("lm-t");
        const threadStartWithMcp = {
          type: "expect_outbound" as const,
          label: "thread/start",
          frame: {
            id: 3,
            method: "thread/start",
            params: {
              config: {
                ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                [THREAD_ENV_KEY]: tid,
                "mcp_servers.envprobe.env.CHECODE_THREAD_ID": tid,
                "mcp_servers.linear": {
                  url: "https://mcp.linear.app/mcp",
                  http_headers: { Authorization: "Bearer lin" },
                },
                "mcp_servers.che-code": {
                  url: "http://127.0.0.1:43123/mcp",
                  tool_timeout_sec: 3900,
                  http_headers: { Authorization: "Bearer secret-codex-token" },
                  disabled_tools: ["che_thread_wait", "delegate_task"],
                },
                "mcp_servers.che-code-direct": {
                  url: "http://127.0.0.1:43123/mcp",
                  tool_timeout_sec: 3900,
                  http_headers: {
                    Authorization: "Bearer secret-codex-token",
                    "che-direct-tools": "1",
                  },
                  enabled_tools: ["che_thread_wait", "delegate_task"],
                  omit_tools_from: ["code_mode", "deferred"],
                },
                skills: { config: [{ name: "grill-me", enabled: false }] },
              },
              cwd: "/workspace",
              model: "gpt-5.4",
              threadSource: "user",
            },
          },
        };
        yield* makeHarness(
          makeTx(sc, [
            ...pre.slice(0, 3),
            ...rpc(
              2,
              "config/read",
              { includeLayers: false },
              {
                result: {
                  config: { mcp_servers: { envprobe: { command: "python3" } } },
                  origins: {},
                },
              },
            ),
            threadStartWithMcp,
            ...withIds(pre.slice(4, 5), 3),
          ]),
          {
            onRequest: (m, p) =>
              Effect.sync(() => {
                if (m === "thread/start" && Predicate.isObject(p) && Predicate.isObject(p.config))
                  reqs.push(p.config);
              }),
          },
        );
        assert.equal(reqs[0]?.["mcp_servers.envprobe.env.CHECODE_THREAD_ID"], tid);
        assert.deepEqual(reqs[0]?.["mcp_servers.linear"], {
          url: "https://mcp.linear.app/mcp",
          http_headers: { Authorization: "Bearer lin" },
        });
        assert.deepEqual(reqs[0]?.skills, { config: [{ name: "grill-me", enabled: false }] });
        assert.isDefined(reqs[0]?.["mcp_servers.che-code"]);
        assert.isDefined(reqs[0]?.["mcp_servers.che-code-direct"]);

        let mcpServers: Record<string, unknown> = {
          alpha: { command: "python3" },
          beta: { command: "node" },
        };
        let loaded = false;
        let loadedCfg: Record<string, unknown> = {};
        let seq = 0;
        const { client } = yield* makeStdioClient((f, emit) => {
          if (f.id === undefined) return Effect.void;
          if (f.method === "initialize")
            return emit({
              id: f.id,
              result: {
                userAgent: "CheCode/0.172.0",
                codexHome: "/tmp/h",
                platformFamily: "unix",
                platformOs: "linux",
              },
            });
          if (f.method === "config/read")
            return emit({ id: f.id, result: { config: { mcp_servers: mcpServers }, origins: {} } });
          if (f.method === "thread/start") {
            loaded = true;
            loadedCfg = Predicate.isObject(f.params?.config) ? { ...f.params.config } : {};
            return emit({ id: f.id, result: threadResult("rm-t") });
          }
          if (f.method === "thread/unsubscribe") {
            loaded = false;
            loadedCfg = {};
            return emit({ id: f.id, result: { status: "unsubscribed" } });
          }
          if (f.method === "thread/resume") {
            if (!loaded)
              loadedCfg = Predicate.isObject(f.params?.config) ? { ...f.params.config } : {};
            return emit({ id: f.id, result: { thread: { id: "rm-t", updatedAt: 1782622441 } } });
          }
          if (f.method === "turn/start") {
            const orphan = Object.keys(loadedCfg).some((k) => {
              const n = /^mcp_servers\.([^.]+)\.env\./.exec(k)?.[1];
              return n !== undefined && !(n in mcpServers);
            });
            if (orphan) return emit({ id: f.id, error: { code: -32603, message: "invalid data" } });
            seq++;
            return emit({ id: f.id, result: { turn: makeTurn(`turn-${seq}`, "inProgress") } }).pipe(
              Effect.andThen(emit(turnCompleted("rm-t", `turn-${seq}`, "completed").frame)),
            );
          }
          return emit({ id: f.id, result: {} });
        });
        const rt = yield* (yield* makeDirectAdapter(client, "rm-mcp")).openSession({
          threadId: ThreadId.make("t-rm-mcp"),
          providerSessionId: ProviderSessionId.make("ps-rm"),
          modelSelection: MODEL,
          runtimePolicy: POLICY,
        });
        const pt = yield* rt.ensureThread({
          threadId: ThreadId.make("t-rm-mcp"),
          modelSelection: MODEL,
          runtimePolicy: POLICY,
        });
        yield* rt.startTurn({
          ...makeTurnInput(ThreadId.make("t-rm-mcp"), pt, DateTime.makeUnsafe(0), "a1", "a1"),
          modelSelection: { ...MODEL, options: [{ id: "reasoningEffort", value: "high" }] },
        });
        mcpServers = { alpha: { command: "python3" } };
        yield* rt.startTurn({
          ...makeTurnInput(ThreadId.make("t-rm-mcp"), pt, DateTime.makeUnsafe(0), "a2", "a2"),
          modelSelection: { ...MODEL, options: [{ id: "reasoningEffort", value: "high" }] },
        });
        assert.equal(seq, 2);
        assert.equal(loadedCfg["model_reasoning_effort"], "high");
      }),
  );

  itCodex("waits for native start before Stop and keeps cancelled accepted start stoppable", () =>
    Effect.gen(function* () {
      const pre = preamble({ nativeThreadId: "es-t", nativeTurnId: "es-turn", prompt: "Run." });
      let sent = false;
      const h = yield* makeHarness(
        makeTx("early-stop", [
          ...pre.slice(0, -2),
          {
            type: "emit_inbound",
            label: "q",
            frame: {
              id: 3,
              result: { turn: { ...makeTurn("es-turn", "inProgress"), startedAt: null } },
            },
          },
          turnStarted("es-t", "es-turn", { afterMs: 1000 }),
          ...rpc(4, "turn/interrupt", { threadId: "es-t", turnId: "es-turn" }, { result: {} }),
          turnCompleted("es-t", "es-turn", "interrupted"),
        ]),
        {
          onRequest: (m) =>
            Effect.sync(() => {
              if (m === "turn/interrupt") sent = true;
            }),
        },
      );
      yield* h.startTurn("es-a", "Run.");
      const f = yield* h.runtime
        .interruptTurn({
          providerThread: h.providerThread,
          providerTurnId: yield* deriveTurnId("es-turn"),
        })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("500 millis");
      assert.isFalse(sent);
      yield* TestClock.adjust("500 millis");
      yield* Fiber.join(f);
      yield* h.firstTerminal;
      assert.equal(h.terminalEvents()[0]?.status, "interrupted");
    }),
  );

  itCodex("handles async questions, MCP sign-in, and session approvals", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness(
        makeTx("async-q", [
          ...preamble({ nativeThreadId: "aq-t", nativeTurnId: "aq-turn", prompt: "Go." }),
          inbound("item/completed", {
            threadId: "aq-t",
            turnId: "aq-turn",
            item: {
              type: "agentMessage",
              id: "q1",
              text: "Branch?",
              delivery: "async",
              questions: [{ title: "Branch?", options: ["main", "dev"] }],
            },
          }),
          inbound("mcpServer/startupStatus/updated", {
            threadId: "aq-t",
            name: "login_mcp",
            status: "failed",
            error: "Run `codex mcp login login_mcp`.",
            failureReason: null,
          }),
          turnCompleted("aq-t", "aq-turn", "completed"),
        ]),
      );
      yield* h.startTurn("aq-a", "Go.");
      yield* h.firstTerminal;
      assert.equal(
        h.events.find((e) => e.type === "runtime_request.updated")?.runtimeRequest.status,
        "pending",
      );
      assert.equal(itemsOf(h.events, "system_notice")[0]?.mcpSignIn?.server, "login_mcp");
      assert.isEmpty(assistantMsgs(h.events));

      const status = (id: number, runtimeStatus: string) =>
        rpc(
          id,
          "mcpServerStatus/list",
          { serverName: "linear", threadId: "si-t", detail: "toolsAndAuthOnly" },
          {
            result: {
              data: [
                {
                  name: "linear",
                  runtimeStatus,
                  authStatus: "oAuth",
                  tools: {},
                  resources: [],
                  resourceTemplates: [],
                },
              ],
            },
          },
        );
      const url =
        "https://linear.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A50123%2Fcallback%2Fabc&state=s1";
      const hS = yield* makeHarness(
        makeTx("mcp-si", [
          ...sessionPre("si-t"),
          ...status(3, "connected"),
          ...status(4, "authenticationRequired"),
          ...rpc(
            5,
            "mcpServer/oauth/login",
            { name: "linear", threadId: "si-t" },
            { result: { authorizationUrl: url } },
          ),
          inbound("mcpServer/oauthLogin/completed", {
            name: "linear",
            threadId: "si-t",
            success: true,
          }),
        ]),
      );
      const input = { providerThread: hS.providerThread, server: "linear" };
      assert.deepEqual(yield* hS.runtime.mcpSignIn!.start(input), { authorizationUrl: null });
      assert.deepEqual(yield* hS.runtime.mcpSignIn!.start(input), { authorizationUrl: url });
      yield* hS.runtime.mcpSignIn!.complete({
        ...input,
        callbackUrl: "127.0.0.1:50123/callback/abc?code=c1&state=s1",
      });

      const t = "sa-t";
      const appReq = (id: number, tid: string, itemId: string, decision: string) =>
        srvReq(
          id,
          "item/commandExecution/requestApproval",
          { threadId: t, turnId: tid, itemId, startedAtMs: 1, command: `cat ${itemId}` },
          { decision },
          itemId,
        );
      const tStart = (
        id: number,
        tid: string,
        i: number,
        approvalPolicy: string,
        sandboxPolicy: object,
      ) => [
        ...rpc(
          id,
          "turn/start",
          {
            threadId: t,
            input: [{ type: "text", text: `R${i}` }],
            cwd: "/workspace",
            model: "gpt-5.4",
            approvalPolicy,
            approvalsReviewer: "user",
            sandboxPolicy,
            summary: "auto",
            collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
          },
          { result: { turn: makeTurn(tid, "inProgress") } },
        ),
        turnStarted(t, tid),
      ];
      const hA = yield* makeHarness(
        makeTx("sa", [
          ...sessionPre(t),
          ...tStart(3, "sa-1", 1, "untrusted", { type: "readOnly" }),
          ...appReq(100, "sa-1", "c1", "acceptForSession"),
          ...appReq(101, "sa-1", "c2", "acceptForSession"),
          turnCompleted(t, "sa-1", "completed"),
          ...tStart(4, "sa-2", 2, "never", { type: "dangerFullAccess" }),
          turnCompleted(t, "sa-2", "completed"),
          ...tStart(5, "sa-3", 3, "untrusted", { type: "readOnly" }),
          ...appReq(102, "sa-3", "c3", "accept"),
          turnCompleted(t, "sa-3", "completed"),
        ]),
      );
      const reqs = () => [
        ...new Map(
          hA.events.flatMap((e) =>
            e.type === "runtime_request.updated"
              ? [[e.runtimeRequest.id, e.runtimeRequest] as const]
              : [],
          ),
        ).values(),
      ];
      const ans = (n: number, d: ProviderApprovalDecision) =>
        hA
          .until(() => reqs().length === n)
          .pipe(
            Effect.andThen(
              Effect.suspend(() =>
                hA.runtime.respondToRuntimeRequest({ requestId: reqs()[n - 1]!.id, decision: d }),
              ),
            ),
          );
      yield* hA.startTurn("sa-1", "R1", {
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        runtimePolicy: { ...POLICY, runtimeMode: "approval-required" },
      });
      yield* ans(1, "acceptForSession");
      yield* hA.awaitTerminal(1);
      yield* hA.startTurn("sa-2", "R2", {
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        runtimePolicy: { ...POLICY, runtimeMode: "full-access" },
      });
      yield* hA.awaitTerminal(2);
      yield* hA.startTurn("sa-3", "R3", {
        runOrdinal: 3,
        providerTurnOrdinal: 3,
        runtimePolicy: { ...POLICY, runtimeMode: "approval-required" },
      });
      yield* ans(2, "accept");
      yield* hA.awaitTerminal(3);
      assert.lengthOf(reqs(), 2);
    }),
  );

  it.effect.each([
    { version: "0.156.1", restores: true },
    { version: "0.171.0", restores: false },
  ])("restores Che context after compaction on Codex $version=$restores", ({ version, restores }) =>
    runTest(
      Effect.gen(function* () {
        const modelSelection = restores
          ? { ...MODEL, options: [{ id: "cyberAccessProgram", value: "standard" }] }
          : MODEL;
        const params = yield* CodexAdapterV2.buildCodexTurnStartParams({
          nativeThreadId: "ct",
          codexInput: [{ type: "text", text: "w" }],
          runtimePolicy: POLICY,
          modelSelection,
          hasCheMcp: true,
          cyberAccess: { defaultProgram: "daybreakBlue" },
        });
        const pre = preamble({ nativeThreadId: "ct", nativeTurnId: "ct-t", prompt: "w" }).map((e) =>
          e.type === "emit_inbound" && e.label === "initialize"
            ? {
                ...e,
                frame: {
                  id: 1,
                  result: {
                    userAgent: `CheCode/${version}`,
                    codexHome: "/tmp/h",
                    platformFamily: "unix",
                    platformOs: "macos",
                  },
                },
              }
            : version === "0.171.0" && e.type === "expect_outbound" && e.label === "thread/start"
              ? {
                  ...e,
                  frame: {
                    id: 2,
                    method: "thread/start",
                    params: {
                      config: {
                        ...CodexAdapterV2.CODEX_THREAD_CONFIG,
                        "features.mcp_tool_list_changed": true,
                        suppress_unstable_features_warning: true,
                      },
                    },
                  },
                }
              : e,
        );
        const reqs: string[] = [];
        const restored = yield* Deferred.make<void>();
        const h = yield* makeHarness(
          makeTx(`cc-${version}`, [
            ...pre.slice(0, 5),
            {
              type: "expect_outbound",
              label: "turn",
              frame: { id: 3, method: "turn/start", params },
            },
            ...pre.slice(6),
            inbound("item/completed", {
              threadId: "ct",
              turnId: "ct-t",
              item: { type: "contextCompaction", id: "c1" },
            }),
            turnCompleted("ct", "ct-t", "completed"),
            ...(restores
              ? rpc(
                  4,
                  "thread/inject_items",
                  {
                    threadId: "ct",
                    items: Object.entries(params.additionalContext ?? {}).map(([k, v]) => ({
                      type: "message",
                      role: "developer",
                      content: [{ type: "input_text", text: `<${k}>${v.value}</${k}>` }],
                    })),
                  },
                  { result: {} },
                )
              : []),
          ]),
          {
            onRequest: (m) =>
              Effect.sync(() => void reqs.push(m)).pipe(
                Effect.andThen(
                  m === "thread/inject_items" ? Deferred.succeed(restored, undefined) : Effect.void,
                ),
              ),
            models: Effect.succeed<ReadonlyArray<ServerProviderModel>>([
              {
                slug: MODEL.model,
                name: MODEL.model,
                isCustom: false,
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "cyberAccessProgram",
                      label: "Cyber",
                      type: "select",
                      options: [
                        { id: "standard", label: "S" },
                        { id: "daybreakBlue", label: "D", isDefault: true },
                      ],
                      currentValue: "daybreakBlue",
                    },
                  ],
                },
              },
            ]),
          },
        );
        yield* seedMcp(h.threadId);
        yield* h.startTurn("cc-a", "w", { modelSelection });
        yield* h.firstTerminal;
        if (restores) yield* Deferred.await(restored);
        else assert.notInclude(reqs, "thread/inject_items");
      }),
    ),
  );

  it.effect.each([
    { itemType: "contextCompaction", outcome: "failed" },
    { itemType: "webSearch", outcome: "Stop" },
  ] as const)("settles unfinished $itemType on $outcome", ({ itemType, outcome }) =>
    runTest(
      Effect.gen(function* () {
        const started = yield* Deferred.make<ProviderTurnId>();
        const h = yield* makeHarness(
          makeTx(`uf-${itemType}`, [
            ...preamble({ nativeThreadId: "uf-t", nativeTurnId: "uf-turn", prompt: "C." }),
            inbound("item/started", {
              threadId: "uf-t",
              turnId: "uf-turn",
              item: {
                type: itemType,
                id: "uf-1",
                ...(itemType === "webSearch" ? { query: "Che", action: null } : {}),
              },
              startedAtMs: 1,
            }),
            ...(outcome === "Stop"
              ? rpc(
                  4,
                  "turn/interrupt",
                  { threadId: "uf-t", turnId: "uf-turn" },
                  { error: { code: -32_000, message: "fail" } },
                )
              : [
                  turnCompleted("uf-t", "uf-turn", "failed", {
                    error: { message: "disc", codexErrorInfo: "other", additionalDetails: null },
                  }),
                ]),
          ]),
          {
            onEvent: (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.nativeItemRef?.nativeId === "uf-1" &&
              e.turnItem.providerTurnId !== null
                ? Deferred.succeed(started, e.turnItem.providerTurnId)
                : Effect.void,
          },
        );
        yield* h.startTurn(`uf-${outcome}`, "C.");
        if (outcome === "Stop")
          yield* h.runtime
            .interruptTurn({
              providerThread: h.providerThread,
              providerTurnId: yield* Deferred.await(started),
            })
            .pipe(Effect.exit);
        yield* h.firstTerminal;
        assert.deepEqual(
          itemsOf(h.events, itemType === "webSearch" ? "web_search" : "compaction").map(
            (i) => i.status,
          ),
          ["running", outcome === "Stop" ? "interrupted" : "failed"],
        );
      }),
    ),
  );

  itCodex(
    "compacts natively, resumes metadata without history, forks on account switch, and unarchives on resume/rollback/fork",
    () =>
      Effect.gen(function* () {
        const item = { type: "contextCompaction", id: "ci" };
        const hC = yield* makeHarness(
          makeTx("nat-cmp", [
            ...sessionPre("cm-t"),
            ...rpc(3, "thread/compact/start", { threadId: "cm-t" }, { result: {} }),
            turnStarted("cm-t", "cm-turn"),
            inbound("item/started", { threadId: "cm-t", turnId: "cm-turn", item }),
            inbound("item/completed", { threadId: "cm-t", turnId: "cm-turn", item }),
            turnCompleted("cm-t", "cm-turn", "completed"),
          ]),
        );
        yield* hC.runtime.compactThread!(
          makeTurnInput(hC.threadId, hC.providerThread, yield* DateTime.now, "cm-a", "/compact"),
        );
        yield* hC.firstTerminal;
        assert.deepEqual(
          itemsOf(hC.events, "compaction").map((i) => i.status),
          ["running", "completed"],
        );

        const params = {
          threadId: "ac-s",
          modelProvider: "openai_token_sharing",
          excludeTurns: true,
          cwd: POLICY.cwd,
          model: MODEL.model,
          config: CodexAdapterV2.CODEX_THREAD_CONFIG,
        };
        const hAcc = yield* makeHarness(
          makeTx("acc-sw", [
            ...sessionPre("ac-s"),
            ...rpc(
              3,
              "config/read",
              { cwd: POLICY.cwd, includeLayers: false },
              { result: { config: { model_provider: "openai_token_sharing" }, origins: {} } },
            ),
            ...rpc(4, "thread/resume", params, {
              error: {
                code: -32600,
                message:
                  "Cannot change this thread's model provider from openai to openai_token_sharing on resume.",
              },
            }),
            ...rpc(5, "thread/fork", params, {
              result: { thread: { id: "ac-f", updatedAt: 1782622450 } },
            }),
          ]),
        );
        assert.equal((yield* hAcc.resume()).nativeThreadRef?.nativeId, "ac-f");

        const rp = {
          threadId: "ar-t",
          excludeTurns: true,
          cwd: POLICY.cwd,
          model: MODEL.model,
          config: CodexAdapterV2.CODEX_THREAD_CONFIG,
        };
        const hArch = yield* makeHarness(
          makeTx("arch-r", [
            ...sessionPre("ar-t"),
            ...rpc(3, "thread/resume", rp, {
              error: { code: -32600, message: "session ar-t is archived" },
            }),
            ...rpc(
              4,
              "thread/unarchive",
              { threadId: "ar-t" },
              { result: { thread: { turns: [] } } },
            ),
            ...rpc(5, "thread/resume", rp, {
              result: { thread: { id: "ar-t", updatedAt: 1782622450, turns: [] } },
            }),
          ]),
        );
        assert.equal((yield* hArch.resume()).nativeThreadRef?.nativeId, "ar-t");

        const hUse = yield* makeHarness(
          makeTx("in-use", [
            ...sessionPre("iu-t"),
            ...rpc(
              3,
              "thread/resume",
              {
                threadId: "iu-t",
                excludeTurns: true,
                cwd: POLICY.cwd,
                model: MODEL.model,
                config: CodexAdapterV2.CODEX_THREAD_CONFIG,
              },
              { error: { code: -32600, message: "thread iu-t already has an active writer" } },
            ),
          ]),
        );
        assert.equal((yield* Effect.flip(hUse.resume()))._tag, "ProviderAdapterThreadInUseError");

        const hCls = yield* makeHarness(
          makeTx("closing", [
            ...sessionPre("cl-t"),
            ...rpc(
              3,
              "thread/unsubscribe",
              { threadId: "cl-t" },
              { result: { status: "unsubscribed" } },
            ),
            ...rpc(
              4,
              "thread/resume",
              {
                threadId: "cl-t",
                excludeTurns: true,
                cwd: POLICY.cwd,
                model: MODEL.model,
                config: CodexAdapterV2.CODEX_THREAD_CONFIG,
              },
              { error: { code: -32600, message: "thread cl-t is closing; retry" } },
            ),
            inbound("thread/closed", { threadId: "cl-t" }),
            ...rpc(
              5,
              "thread/resume",
              {
                threadId: "cl-t",
                excludeTurns: true,
                cwd: POLICY.cwd,
                model: MODEL.model,
                config: CodexAdapterV2.CODEX_THREAD_CONFIG,
              },
              { result: { thread: { id: "cl-t", updatedAt: 1782622450, turns: [] } } },
            ),
          ]),
        );
        yield* hCls.runtime.unloadThread!({ providerThread: hCls.providerThread });
        assert.equal((yield* hCls.resume()).nativeThreadRef?.nativeId, "cl-t");
      }),
  );

  // regression: #45895 unselected effort uses catalog default on start/resume/fork
  itCodex("preserves catalog default effort and isolates native-terminal forks from Che MCP", () =>
    Effect.gen(function* () {
      const defCfg = { ...CodexAdapterV2.CODEX_THREAD_CONFIG, model_reasoning_effort: "medium" };
      const pre = preamble({
        nativeThreadId: "ef-t",
        nativeTurnId: "ef-turn",
        prompt: "w",
        effort: "medium",
      }).map((e) =>
        e.type === "expect_outbound" && e.label === "thread/start"
          ? { ...e, frame: { id: 2, method: "thread/start", params: { config: defCfg } } }
          : e,
      );
      const reqs = new Map<string, unknown>();
      const h = yield* makeHarness(
        makeTx("effort-def", [...pre.slice(0, 5), ...withIds(pre.slice(5), 3)]),
        { models: CATALOG_MODELS, onRequest: (m, p) => Effect.sync(() => void reqs.set(m, p)) },
      );
      yield* h.startTurn("ef-a", "w");
      assert.equal((reqs.get("turn/start") as { effort?: string }).effort, "medium");

      let forkCfg: Record<string, unknown> | undefined;
      const { client } = yield* makeStdioClient((f, emit) => {
        if (f.id === undefined) return Effect.void;
        if (f.method === "initialize")
          return emit({
            id: f.id,
            result: {
              userAgent: "CheCode/0.172.0",
              codexHome: "/tmp/h",
              platformFamily: "unix",
              platformOs: "linux",
            },
          });
        if (f.method === "config/read")
          return emit({ id: f.id, result: { config: {}, origins: {} } });
        if (f.method === "thread/start") return emit({ id: f.id, result: threadResult("ntf-s") });
        if (f.method === "thread/fork") {
          forkCfg = (f.params?.config ?? {}) as Record<string, unknown>;
          return emit({ id: f.id, result: threadResult("ntf-f", "ntf-s") });
        }
        return emit({ id: f.id, result: {} });
      });
      const rt = yield* (yield* makeDirectAdapter(client, "ntf")).openSession({
        threadId: ThreadId.make("t-ntf"),
        providerSessionId: ProviderSessionId.make("ps-ntf"),
        modelSelection: MODEL,
        runtimePolicy: POLICY,
      });
      const pt = yield* rt.ensureThread({
        threadId: ThreadId.make("t-ntf"),
        modelSelection: MODEL,
        runtimePolicy: POLICY,
      });
      const ft = sourceTurn("pt1", 1, "nt1", pt.id, yield* DateTime.now);
      yield* rt.forkThread({
        destination: "native-terminal",
        sourceProviderThread: pt,
        sourceProviderTurns: [ft],
        providerTurnId: ft.id,
        targetThreadId: ThreadId.make("ntf-dst"),
        modelSelection: { ...MODEL, options: [{ id: "reasoningEffort", value: "high" }] },
        runtimePolicy: POLICY,
      });
      assert.equal(forkCfg?.["model_reasoning_effort"], "high");
      assert.isUndefined(forkCfg?.[THREAD_ENV_KEY]);
      assert.isUndefined(forkCfg?.["mcp_servers.che-code"]);
    }),
  );

  it.effect.each(["recover", "exhaust", "stop"] as const)(
    "handles capacity retry when outcome=%s",
    (outcome) =>
      runTest(
        Effect.gen(function* () {
          const sc = `cap-${outcome}`;
          const t = `n-${sc}`;
          const tid = (a: number) => `${t}-${a}`;
          const err = { message: "At capacity.", codexErrorInfo: "serverOverloaded" };
          const fail = (a: number): Array<ReplayEntry> => [
            inbound("error", { threadId: t, turnId: tid(a), willRetry: false, error: err }),
            turnCompleted(t, tid(a), "failed", { error: err }),
          ];
          const entries: Array<ReplayEntry> = [
            ...preamble({ nativeThreadId: t, nativeTurnId: tid(0), prompt: "C." }),
            ...fail(0),
          ];
          const retries = outcome === "exhaust" ? 5 : outcome === "stop" ? 0 : 1;
          for (let a = 1; a <= retries; a++) {
            entries.push(
              {
                type: "expect_outbound",
                label: "turn/start",
                frame: {
                  id: 3 + a,
                  method: "turn/start",
                  params: {
                    threadId: t,
                    input: [],
                    cwd: "/workspace",
                    model: "gpt-5.4",
                    approvalPolicy: "never",
                    approvalsReviewer: "user",
                    sandboxPolicy: { type: "dangerFullAccess" },
                    summary: "auto",
                    collaborationMode: { mode: "default", settings: { model: "gpt-5.4" } },
                  },
                },
              },
              {
                type: "emit_inbound",
                label: "turn/start",
                frame: { id: 3 + a, result: { turn: makeTurn(tid(a), "inProgress") } },
              },
              turnStarted(t, tid(a), { label: "turn/started" }),
              ...(outcome === "exhaust" ? fail(a) : [turnCompleted(t, tid(a), "completed")]),
            );
          }
          const ms = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          const h = yield* makeHarness(makeTx(sc, entries), {
            onEvent: (e) =>
              e.type === "turn.terminal" ||
              (e.type === "turn_item.updated" &&
                e.turnItem.type === "error" &&
                e.turnItem.status === "running")
                ? Queue.offer(ms, e)
                : Effect.void,
          });
          yield* h.startTurn(sc, "C.");
          for (let a = 1; a <= Math.max(retries, 1); a++) {
            const m = yield* Queue.take(ms);
            if (
              m.type !== "turn_item.updated" ||
              m.turnItem.type !== "error" ||
              m.turnItem.providerTurnId === null
            )
              return assert.fail("expected retry");
            const delay = Math.min(2_000 * 2 ** (a - 1), 30_000);
            if (outcome === "stop")
              yield* h.runtime.interruptTurn({
                providerThread: h.providerThread,
                providerTurnId: m.turnItem.providerTurnId,
              });
            yield* TestClock.adjust(delay);
          }
          yield* h.awaitTerminal(1);
          assert.equal(
            h.terminalEvents()[0]?.status,
            outcome === "recover" ? "completed" : outcome === "stop" ? "interrupted" : "failed",
          );
        }),
      ),
  );

  itCodex(
    "handles retry recovery, auto-review denial, stalled 429, reasoning, and image redaction",
    () =>
      Effect.gen(function* () {
        const h1 = yield* makeHarness(
          makeTx("auto-rev", [
            ...preamble({ nativeThreadId: "ar-t", nativeTurnId: "ar-turn", prompt: "Del." }),
            inbound("error", {
              threadId: "ar-t",
              turnId: "ar-turn",
              willRetry: true,
              error: {
                message: "Reconnecting 2/5",
                codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 529 } },
              },
            }),
            inbound("item/started", {
              threadId: "ar-t",
              turnId: "ar-turn",
              startedAtMs: 1,
              item: cmdPayload("cd", "rm -rf /x", "inProgress", { processId: null }),
            }),
            inbound("item/autoApprovalReview/completed", {
              threadId: "ar-t",
              turnId: "ar-turn",
              reviewId: "r1",
              targetItemId: "cd",
              startedAtMs: 2,
              completedAtMs: 3,
              decisionSource: "agent",
              action: {
                type: "command",
                source: "unifiedExec",
                command: "rm -rf /x",
                cwd: "/workspace",
              },
              review: {
                status: "denied",
                riskLevel: "high",
                userAuthorization: "low",
                rationale: "Unsafe.",
              },
            }),
            inbound("item/completed", {
              threadId: "ar-t",
              turnId: "ar-turn",
              completedAtMs: 4,
              item: cmdPayload("cd", "rm -rf /x", "declined", { processId: null }),
            }),
            inbound("item/reasoning/summaryTextDelta", {
              threadId: "ar-t",
              turnId: "ar-turn",
              itemId: "th",
              summaryIndex: 0,
              delta: "Think",
            }),
            inbound("item/completed", {
              threadId: "ar-t",
              turnId: "ar-turn",
              item: {
                type: "imageGeneration",
                id: "img-1",
                status: "completed",
                savedPath: "/tmp/a.png",
                result: "SECRET_IMAGE_BYTES",
              },
            }),
            inbound("item/completed", {
              threadId: "ar-t",
              turnId: "ar-turn",
              item: {
                type: "agentMessage",
                id: "m1",
                text: "Done.",
                phase: "final_answer",
                memoryCitation: null,
              },
            }),
            turnCompleted("ar-t", "ar-turn", "completed"),
          ]),
        );
        yield* h1.startTurn("ar-a", "Del.");
        yield* h1.firstTerminal;
        assert.deepInclude(itemsOf(h1.events, "command_execution").at(-1), {
          status: "cancelled",
          toolNonExecutionKind: "declined",
          output: "Auto-review denied this command: Unsafe.",
        });
        assert.equal(itemsOf(h1.events, "error").at(-1)?.status, "completed");
        assert.equal(latestItemsOf(h1.events, "reasoning")[0]?.text, "Think");
        assert.notInclude(encodeUnknownJson(h1.events), "SECRET_IMAGE_BYTES");
        assert.equal(assistantMsgs(h1.events).at(-1)?.message.text, "Done.\n\n![](</tmp/a.png>)");

        const shown = yield* Deferred.make<void>();
        const interrupted = yield* Deferred.make<void>();
        const h2 = yield* makeHarness(
          makeTx("stall-429", [
            ...preamble({ nativeThreadId: "s4-t", nativeTurnId: "s4-turn", prompt: "C." }),
            inbound("error", {
              threadId: "s4-t",
              turnId: "s4-turn",
              willRetry: true,
              error: {
                message: "Reconnecting 1/5",
                additionalDetails: "429",
                codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
              },
            }),
            inbound(
              "error",
              {
                threadId: "s4-t",
                turnId: "s4-turn",
                willRetry: true,
                error: {
                  message: "Reconnecting 2/5",
                  additionalDetails: "429",
                  codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
                },
              },
              "r2",
              5 * 60 * 1000,
            ),
            ...rpc(4, "turn/interrupt", { threadId: "s4-t", turnId: "s4-turn" }, { result: {} }),
            turnCompleted("s4-t", "s4-turn", "interrupted"),
          ]),
          {
            onEvent: (e) =>
              e.type === "turn_item.updated" && e.turnItem.type === "error"
                ? Deferred.succeed(shown, undefined)
                : Effect.void,
            onRequest: (m) =>
              m === "turn/interrupt" ? Deferred.succeed(interrupted, undefined) : Effect.void,
          },
        );
        yield* h2.startTurn("s4-a", "C.");
        yield* Deferred.await(shown);
        yield* TestClock.adjust("10 minutes");
        yield* h2.firstTerminal;
        yield* Deferred.await(interrupted);
        const t2 = h2.terminalEvents()[0];
        assert.isTrue(
          t2?.status === "failed" &&
            t2.failure.class === "usage_limit" &&
            t2.threadDisposition === "reusable",
        );
      }),
  );

  const BG_T = "bg-t";
  const BG_TURN = "bg-turn";
  const BG_ITEM = "call-bg";
  const BG_PROMPT = "Start bg.";
  const bgItem = (status: "inProgress" | "completed") =>
    cmdPayload(BG_ITEM, "sleep 20 && echo BG_DONE", status, {
      processId: "4242",
      aggregatedOutput: status === "completed" ? "BG_DONE\n" : null,
    });
  const bgTx = makeTx("bg-wake", [
    ...preamble({ nativeThreadId: BG_T, nativeTurnId: BG_TURN, prompt: BG_PROMPT }),
    inbound("item/started", {
      item: bgItem("inProgress"),
      threadId: BG_T,
      turnId: BG_TURN,
      startedAtMs: 1,
    }),
    inbound("item/completed", {
      item: {
        type: "agentMessage",
        id: "r",
        text: "STARTED",
        phase: "final_answer",
        memoryCitation: null,
      },
      threadId: BG_T,
      turnId: BG_TURN,
      completedAtMs: 2,
    }),
    turnCompleted(BG_T, BG_TURN, "completed"),
    inbound(
      "item/completed",
      { item: bgItem("completed"), threadId: BG_T, turnId: BG_TURN, completedAtMs: 3 },
      "late",
    ),
  ]);
  const bgLive = (id: number) =>
    rpc(
      id,
      "thread/backgroundTerminals/list",
      { threadId: BG_T },
      { result: { data: [{ processId: "4242" }], nextCursor: null } },
    );

  itCodex(
    "wakes on finished bg command, respects user Stop, and clears commands on thread close",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness(bgTx);
        yield* h.startTurn("bg-1", BG_PROMPT);
        yield* h.until(
          () =>
            h.continuationRequests.length === 1 &&
            itemsOf(h.events, "command_execution").length === 2,
        );
        assert.deepEqual(
          itemsOf(h.events, "command_execution").map((i) => [i.status, i.completionWake]),
          [
            ["running", "always"],
            ["completed", "always"],
          ],
        );

        const hCl = yield* makeHarness(
          makeTx("bg-cls", [
            ...bgTx.entries.slice(0, -1),
            ...bgLive(4),
            {
              type: "expect_outbound",
              label: "u5",
              frame: { id: 5, method: "thread/unsubscribe", params: { threadId: BG_T } },
            },
            inbound("thread/closed", { threadId: BG_T }),
            {
              type: "emit_inbound",
              label: "u5r",
              frame: { id: 5, result: { status: "notSubscribed" } },
            },
          ]),
        );
        yield* hCl.startTurn("bg-c", BG_PROMPT);
        yield* hCl.firstTerminal;
        assert.isTrue(yield* hCl.hasPendingBackgroundWork);
        yield* hCl.runtime.unloadThread!({ providerThread: hCl.providerThread });
        assert.isFalse(yield* hCl.hasPendingBackgroundWork);
      }),
  );

  it.effect.each([true, "still_running"] as const)(
    "stops bg command after root completion (%s)",
    (terminated) =>
      runTest(
        Effect.gen(function* () {
          const still = terminated === "still_running";
          const stopped = yield* Deferred.make<void>();
          const tx = makeTx(`bg-stop-${terminated}`, [
            ...bgTx.entries.slice(0, -1),
            ...bgLive(4),
            ...rpc(
              5,
              "thread/backgroundTerminals/terminate",
              { threadId: BG_T, processId: "4242" },
              { result: { terminated: !still } },
            ),
            ...(still
              ? [
                  ...rpc(
                    6,
                    "thread/backgroundTerminals/list",
                    { threadId: BG_T },
                    { result: { data: [{ processId: "4242" }], nextCursor: null } },
                  ),
                  ...rpc(
                    7,
                    "thread/backgroundTerminals/terminate",
                    { threadId: BG_T, processId: "4242" },
                    { result: { terminated: false } },
                  ),
                  ...rpc(
                    8,
                    "thread/backgroundTerminals/list",
                    { threadId: BG_T },
                    { result: { data: [{ processId: "4242" }], nextCursor: null } },
                  ),
                  ...rpc(
                    9,
                    "thread/backgroundTerminals/terminate",
                    { threadId: BG_T, processId: "4242" },
                    { result: { terminated: true } },
                  ),
                ]
              : []),
            bgTx.entries.at(-1)!,
          ]);
          const h = yield* makeHarness(tx, {
            onEvent: (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "command_execution" &&
              e.turnItem.status === "interrupted"
                ? Deferred.succeed(stopped, undefined)
                : Effect.void,
          });
          yield* h.startTurn("bgs-a", BG_PROMPT);
          yield* h.firstTerminal;
          const term = h.terminalEvents()[0]!;
          if (still)
            assert.equal(
              (yield* h.runtime
                .interruptTurn({
                  providerThread: h.providerThread,
                  providerTurnId: term.providerTurnId,
                  requestRuntimeRestart: true,
                })
                .pipe(Effect.exit))._tag,
              "Failure",
            );
          yield* h.runtime.interruptTurn({
            providerThread: h.providerThread,
            providerTurnId: still ? ProviderTurnId.make("later") : term.providerTurnId,
            requestRuntimeRestart: true,
          });
          yield* Deferred.await(stopped);
          assert.isFalse(yield* h.hasPendingBackgroundWork);
        }),
      ),
  );

  it.effect("stops completed run's bg command and ends command when Codex process exits", () =>
    Effect.gen(function* () {
      const stopTx = makeTx("orch-bg-stop", [
        ...bgTx.entries.slice(0, -1),
        ...bgLive(4),
        ...rpc(
          5,
          "thread/backgroundTerminals/terminate",
          { threadId: BG_T, processId: "4242" },
          { result: { terminated: true } },
        ),
        bgTx.entries.at(-1)!,
      ]);
      yield* runBgScenario(
        "codex-bg-stop",
        "BG stop",
        stopTx,
        BG_PROMPT,
        ({ orchestrator, worker, threadId }) =>
          Effect.gen(function* () {
            assert.equal(
              (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks?.length,
              1,
            );
            const stopped = yield* orchestrator.streamDomainEvents.pipe(
              Stream.filter(
                (e) =>
                  e.type === "turn-item.updated" &&
                  e.payload.type === "command_execution" &&
                  e.payload.status === "interrupted",
              ),
              Stream.runHead,
              Effect.forkChild({ startImmediately: true }),
            );
            yield* orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("stop-bg"),
              threadId,
            });
            yield* worker.drain();
            yield* Fiber.join(stopped);
            assert.deepEqual(
              (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
              [],
            );
          }),
      );
      yield* runBgScenario(
        "codex-bg-exit",
        "BG exit",
        makeTx("orch-bg-exit", [
          ...bgTx.entries.slice(0, -1),
          { type: "runtime_exit", status: "success" },
        ]),
        BG_PROMPT,
        ({ orchestrator, threadId }) =>
          Effect.gen(function* () {
            const p = yield* orchestrator.getThreadProjection(threadId);
            assert.deepEqual(
              p.turnItems.flatMap((i) => (i.type === "command_execution" ? [i.status] : [])),
              ["interrupted"],
            );
            assert.deepEqual(
              (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
              [],
            );
          }),
      );
    }),
  );

  itCodex("contains descendant commands on Stop and interrupts running subagents on rollback", () =>
    Effect.gen(function* () {
      const entries: Array<ReplayEntry> = [
        ...preamble({ nativeThreadId: "it-t", nativeTurnId: "it-turn", prompt: "Run." }),
        inbound("item/completed", {
          item: {
            type: "subAgentActivity",
            id: "sp-1",
            kind: "started",
            agentThreadId: "ic-t",
            agentPath: "/root/s",
          },
          threadId: "it-t",
          turnId: "it-turn",
          completedAtMs: 1,
        }),
        turnStarted("ic-t", "ic-turn"),
        inbound("item/started", {
          item: cmdPayload("ic-cmd", "sleep 30", "inProgress", { processId: "57682" }),
          threadId: "ic-t",
          turnId: "ic-turn",
          startedAtMs: 2,
        }),
        ...rpc(4, "turn/interrupt", { threadId: "it-t", turnId: "it-turn" }, { result: {} }),
        ...rpc(5, "turn/interrupt", { threadId: "ic-t", turnId: "ic-turn" }, { result: {} }),
        ...rpc(
          6,
          "thread/backgroundTerminals/terminate",
          { threadId: "ic-t", processId: "57682" },
          { result: { terminated: true } },
        ),
        turnCompleted("it-t", "it-turn", "interrupted"),
        turnCompleted("ic-t", "ic-turn", "completed"),
        { type: "runtime_exit", status: "success" },
      ];
      const h = yield* makeHarness(makeTx("int-sub", entries));
      yield* h.startTurn("is-a", "Run.");
      yield* h.until(() =>
        itemsOf(h.events, "command_execution").some((i) => i.status === "running"),
      );
      yield* h.runtime.interruptTurn({
        providerThread: h.providerThread,
        providerTurnId: firstTurnId(h.events, h.threadId)!,
      });
      yield* h.awaitTerminal(1);
      assert.equal(itemsOf(h.events, "command_execution").at(-1)?.status, "interrupted");
      assert.equal(h.subagentUpdates().at(-1)?.subagent.status, "interrupted");
      assert.isFalse(yield* h.hasPendingBackgroundWork);

      const hF = yield* makeHarness(
        makeTx("fail-cmd", [
          ...preamble({ nativeThreadId: "fm-t", nativeTurnId: "fm-turn", prompt: "r" }),
          inbound("item/started", {
            item: cmdPayload("fc", "sleep 30", "inProgress", { processId: "99" }),
            threadId: "fm-t",
            turnId: "fm-turn",
            startedAtMs: 1,
          }),
          turnCompleted("fm-t", "fm-turn", "failed", { error: { message: "boom" } }),
        ]),
      );
      yield* hF.startTurn("fm-a", "r");
      yield* hF.awaitTerminal(1);
      assert.equal(itemsOf(hF.events, "command_execution").at(-1)?.status, "failed");
    }),
  );

  itCodex(
    "recovers unloaded thread for MCP app capture with CSP and handles orphaned dynamic tools",
    () =>
      Effect.gen(function* () {
        const uri = "ui://weather/dashboard";
        const res = {
          contents: [
            {
              uri,
              mimeType: "text/html;profile=mcp-app",
              text: "<!doctype html><html><body><script>1</script></body></html>",
              _meta: { ui: { csp: { connectDomains: ["https://api.weather.test"] } } },
            },
          ],
        };
        const tool = (status: "inProgress" | "completed") => ({
          type: "mcpToolCall",
          id: "wc",
          server: "weather",
          tool: "get_weather",
          status,
          arguments: {},
          mcpAppResourceUri: uri,
          ...(status === "completed"
            ? { result: { content: [{ type: "text", text: "Sunny" }] } }
            : {}),
        });
        const captured = yield* Deferred.make<OrchestrationV2TurnItem>();
        const h = yield* makeHarness(
          makeTx("mcp-cap", [
            ...preamble({ nativeThreadId: "mc-t", nativeTurnId: "mc-turn", prompt: "W?" }),
            inbound("item/started", {
              item: tool("inProgress"),
              threadId: "mc-t",
              turnId: "mc-turn",
              startedAtMs: 1,
            }),
            inbound("item/completed", {
              item: tool("completed"),
              threadId: "mc-t",
              turnId: "mc-turn",
              completedAtMs: 2,
            }),
            turnCompleted("mc-t", "mc-turn", "completed"),
            ...rpc(
              4,
              "mcpServer/resource/read",
              { threadId: "mc-t", server: "weather", uri },
              { result: res },
            ),
          ]),
          {
            onEvent: (e) =>
              e.type === "turn_item.updated" &&
              e.turnItem.type === "dynamic_tool" &&
              e.turnItem.status === "completed"
                ? Deferred.succeed(captured, e.turnItem)
                : Effect.void,
          },
        );
        yield* h.startTurn("mc-a", "W?");
        const item = yield* Deferred.await(captured);
        const ref = readMcpAppReference(
          ((item.type === "dynamic_tool" ? item.output : {}) as Record<string, unknown>)[
            MCP_APP_OUTPUT_KEY
          ],
        );
        const html = yield* (yield* FileSystem.FileSystem).readFileString(
          resolveAttachmentPathById({
            attachmentsDir: h.serverConfig.attachmentsDir,
            attachmentId: ref!.attachmentId,
          })!,
        );
        assert.include(html, "connect-src https://api.weather.test");
        assert.isBelow(html.indexOf("Content-Security-Policy"), html.indexOf("<script>"));

        const hO = yield* makeHarness(
          makeTx("orphan-dt", [
            ...preamble({ nativeThreadId: "od-t", nativeTurnId: "od-turn", prompt: "W." }),
            inbound("item/started", {
              threadId: "od-t",
              turnId: "od-turn",
              item: {
                type: "mcpToolCall",
                id: "ow",
                server: "che-code",
                tool: "che_thread_wait",
                status: "inProgress",
                arguments: {},
              },
            }),
            inbound("item/started", {
              threadId: "od-t",
              turnId: "od-turn",
              item: {
                type: "dynamicToolCall",
                id: "mon",
                namespace: "grok",
                tool: "monitor",
                status: "inProgress",
                arguments: { persistent: true },
              },
            }),
            turnCompleted("od-t", "od-turn", "completed"),
          ]),
        );
        yield* hO.startTurn("od-a", "W.");
        yield* hO.firstTerminal;
        assert.equal(
          itemsOf(hO.events, "dynamic_tool").findLast((i) => i.nativeItemRef?.nativeId === "ow")
            ?.status,
          "cancelled",
        );
        assert.isTrue(yield* hO.hasPendingBackgroundWork);
      }),
  );

  itCodex(
    "handles late native children, child effort isolation, failure classification, and secret header redaction",
    () =>
      Effect.gen(function* () {
        const created = yield* Deferred.make<OrchestrationV2AppThread>();
        const h = yield* makeHarness(
          makeTx("late-child", [
            ...preamble({
              nativeThreadId: "lc-t",
              nativeTurnId: "lc-turn",
              prompt: "Spawn.",
              effort: "low",
            }),
            inbound("item/completed", {
              item: {
                type: "subAgentActivity",
                id: "sp-1",
                kind: "started",
                agentThreadId: "lc-c",
                agentPath: "/root/r",
              },
              threadId: "lc-t",
              turnId: "lc-turn",
              completedAtMs: 1,
            }),
            turnStarted("lc-c", "lc-c1"),
            inbound("item/completed", {
              item: {
                type: "agentMessage",
                id: "ra",
                text: "WAIT",
                phase: "final_answer",
                memoryCitation: null,
              },
              threadId: "lc-t",
              turnId: "lc-turn",
              completedAtMs: 2,
            }),
            turnCompleted("lc-t", "lc-turn", "completed"),
            inbound(
              "item/completed",
              {
                item: {
                  type: "agentMessage",
                  id: "cl",
                  text: "CHILD_DONE",
                  phase: "final_answer",
                  memoryCitation: null,
                },
                threadId: "lc-c",
                turnId: "lc-c1",
                completedAtMs: 3,
              },
              "cl",
              60_000,
            ),
            turnCompleted("lc-c", "lc-c1", "completed"),
          ]),
          {
            onEvent: (e) =>
              e.type === "app_thread.created"
                ? Deferred.succeed(created, e.appThread)
                : Effect.void,
          },
        );
        yield* h.startTurn("lc-a", "Spawn.", {
          modelSelection: { ...MODEL, options: [{ id: "reasoningEffort", value: "low" }] },
        });
        assert.isUndefined(
          (yield* Deferred.await(created)).modelSelection.options?.find(
            (o) => o.id === "reasoningEffort",
          )?.value,
        );
        yield* h.awaitTerminal(1);
        yield* TestClock.adjust("60 seconds");
        yield* h.until(() => h.subagentUpdates().at(-1)?.subagent.result === "CHILD_DONE");
        assert.include(h.continuationRequests[0]?.detail, "CHILD_DONE");

        const hLim = yield* makeHarness(
          makeTx("lim-sh", [
            ...preamble({ nativeThreadId: "ls-t", nativeTurnId: "ls-turn", prompt: "C." }),
            inbound("error", {
              threadId: "ls-t",
              turnId: "ls-turn",
              willRetry: true,
              error: {
                message: SHARING_LIMIT_MSG,
                codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
                additionalDetails: null,
              },
            }),
            turnCompleted("ls-t", "ls-turn", "failed", {
              error: {
                message: SHARING_LIMIT_MSG,
                codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } },
                additionalDetails: null,
              },
            }),
          ]),
        );
        yield* hLim.startTurn("ls-a", "C.");
        yield* hLim.firstTerminal;
        const lf = hLim.terminalEvents()[0];
        assert.isTrue(
          lf?.status === "failed" &&
            lf.failure.class === "usage_limit" &&
            lf.failure.code === "subscription_sharing_usage_limit_exceeded",
        );

        const encErr = {
          message: JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "invalid_encrypted_content",
              message: "Enc.",
            },
            headers: { "x-codex-turn-state": "dummy-sensitive" },
            status: 400,
          }),
          codexErrorInfo: "other",
          additionalDetails: null,
        };
        const hEnc = yield* makeHarness(
          makeTx("lim-enc", [
            ...preamble({ nativeThreadId: "le-t", nativeTurnId: "le-turn", prompt: "C." }),
            inbound("error", {
              threadId: "le-t",
              turnId: "le-turn",
              willRetry: false,
              error: encErr,
            }),
            turnCompleted("le-t", "le-turn", "failed", { error: encErr }),
          ]),
        );
        yield* hEnc.startTurn("le-a", "C.");
        yield* hEnc.firstTerminal;
        const ef = hEnc.terminalEvents()[0];
        assert.isTrue(
          ef?.status === "failed" &&
            ef.failure.class === "provider_error" &&
            !ef.failure.message.includes("dummy-sensitive"),
        );
      }),
  );

  it.effect.each([
    {
      name: "thread start",
      nativeTurns: ["imported", "first"],
      target: "thread_start",
      turns: [{ id: "first", ordinal: 1, nativeId: "first" }],
      expected: ["imported"],
    },
    {
      name: "control turn",
      nativeTurns: ["kept", "later", "latest"],
      target: "goal-control",
      turns: [
        { id: "latest", ordinal: 4, nativeId: "latest" },
        { id: "kept", ordinal: 1, nativeId: "kept" },
        { id: "goal-control", ordinal: 2, nativeId: null },
        { id: "later", ordinal: 3, nativeId: "later" },
      ],
      expected: ["kept"],
    },
  ])("rewinds Codex idempotently to $name", ({ nativeTurns: init, target, turns, expected }) =>
    runTest(
      Effect.gen(function* () {
        const nativeTurns = [...init];
        const pre = preamble({
          nativeThreadId: "rw-t",
          nativeTurnId: init.at(-1) ?? "u",
          prompt: "u",
        });
        const { client } = yield* makeStdioClient((f, emit) => {
          if (f.id === undefined) return Effect.void;
          if (f.method === "thread/turns/list")
            return emit({
              id: f.id,
              result: {
                data: nativeTurns
                  .toReversed()
                  .map((id) => ({ id, items: [], status: "completed", error: null })),
                nextCursor: null,
              },
            });
          if (f.method === "thread/revert") {
            const i = nativeTurns.indexOf(String(f.params?.beforeTurnId ?? ""));
            assert.isAtLeast(i, 0);
            nativeTurns.splice(i);
          }
          if (f.method === "thread/read" || f.method === "thread/revert")
            return emit({
              id: f.id,
              result: { thread: { ...threadResult("rw-t").thread, historyMode: "paginated" } },
            });
          const r = pre.find((e) => e.type === "emit_inbound" && e.label === f.method);
          return r?.type === "emit_inbound" && Predicate.isObject(r.frame)
            ? emit({ id: f.id, result: r.frame.result })
            : emit({ id: f.id, error: { code: -32601, message: f.method } });
        });
        const rt = yield* (yield* makeDirectAdapter(client, "rw")).openSession({
          threadId: ThreadId.make("rw"),
          providerSessionId: ProviderSessionId.make("rw"),
          modelSelection: MODEL,
          runtimePolicy: POLICY,
        });
        const pt = yield* rt.ensureThread({
          threadId: ThreadId.make("rw"),
          modelSelection: MODEL,
          runtimePolicy: POLICY,
        });
        const now = yield* DateTime.now;
        const pTurns = turns.map((t) => sourceTurn(t.id, t.ordinal, t.nativeId, pt.id, now));
        const tt = pTurns.find((t) => t.id === target);
        const rb = rt
          .rollbackThread({
            providerThread: pt,
            target: tt
              ? {
                  type: "provider_turn",
                  checkpointId: CheckpointId.make("rb"),
                  appRunOrdinal: tt.ordinal,
                  providerTurn: { ...tt, ordinal: 4 },
                }
              : { type: "thread_start", checkpointId: CheckpointId.make("rb"), appRunOrdinal: 0 },
            providerThreadTurns: pTurns,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isSuccess(yield* rb));
        assert.deepEqual(nativeTurns, expected);
        assert.isTrue(Exit.isSuccess(yield* rb));
        assert.deepEqual(nativeTurns, expected);
      }),
    ),
  );

  it.effect.each(["unload", "deadline"] as const)(
    "keeps turn open after unconfirmed Stop until %s",
    (ending) =>
      runTest(
        Effect.gen(function* () {
          const usage = {
            totalTokens: 15,
            inputTokens: 10,
            cachedInputTokens: 2,
            outputTokens: 5,
            reasoningOutputTokens: 1,
          };
          const past = ending === "deadline";
          const h = yield* makeHarness(
            makeTx(`us-${ending}`, [
              ...preamble({ nativeThreadId: "us-t", nativeTurnId: "us-turn", prompt: "w" }),
              {
                type: "expect_outbound",
                label: "turn/interrupt",
                frame: {
                  id: 4,
                  method: "turn/interrupt",
                  params: { threadId: "us-t", turnId: "us-turn" },
                },
              },
              inbound("thread/tokenUsage/updated", {
                threadId: "us-t",
                turnId: "us-turn",
                tokenUsage: { total: usage, last: usage, modelContextWindow: 200_000 },
              }),
              {
                type: "emit_inbound",
                label: "turn/interrupt",
                ...(past ? { afterMs: 6_000 } : {}),
                frame: { id: 4, result: {} },
              },
              ...(ending === "unload"
                ? rpc(
                    5,
                    "thread/unsubscribe",
                    { threadId: "us-t" },
                    { result: { status: "unsubscribed" } },
                  )
                : [turnCompleted("us-t", "us-turn", "completed", { afterMs: 20_000 })]),
            ]),
          );
          yield* h.startTurn("us-a", "w");
          const stopping = yield* h.runtime
            .interruptTurn({
              providerThread: h.providerThread,
              providerTurnId: yield* deriveTurnId("us-turn"),
            })
            .pipe(
              Effect.timeoutOrElse({
                duration: "15 seconds",
                orElse: () => Effect.fail({ _tag: "SessionStopDeadline" } as const),
              }),
              Effect.result,
              Effect.forkScoped,
            );
          yield* h.until(() =>
            h.events.some(
              (e) =>
                e.type === "provider_turn.updated" && e.providerTurn.tokenUsage?.usedTokens === 15,
            ),
          );
          yield* TestClock.adjust(past ? "15 seconds" : "10 seconds");
          const stopped = yield* Fiber.join(stopping);
          assert.equal(
            stopped._tag === "Failure" ? stopped.failure._tag : "confirmed",
            past ? "SessionStopDeadline" : "ProviderAdapterInterruptTimeoutError",
          );
          assert.deepEqual(h.terminalEvents(), []);
          if (ending === "unload")
            yield* h.runtime.unloadThread!({ providerThread: h.providerThread });
          else yield* TestClock.adjust("20 seconds");
          yield* h.awaitTerminal(1);
          assert.equal(h.terminalEvents()[0]?.status, "interrupted");
        }),
      ),
  );

  describe("native goals", () => {
    const t = "goal-t";
    const obj = "Ship it";
    const g = (status: string, tokensUsed: number) => ({
      threadId: t,
      objective: obj,
      status,
      tokenBudget: null,
      tokensUsed,
      timeUsedSeconds: 3,
      createdAt: 1782622440,
      updatedAt: 1782622450,
    });
    const goalsOf = (es: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      es.flatMap((e) =>
        e.type === "provider_thread.updated" ? [e.providerThread.goal?.status ?? null] : [],
      );

    itCodex(
      "tracks /goal continuation across turns and pauses active/orphan goals on Stop or resume",
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness(
            makeTx("goal-cont", [
              ...sessionPre(t),
              ...rpc(3, "thread/goal/get", { threadId: t }, { result: { goal: null } }),
              ...rpc(
                4,
                "thread/goal/set",
                { threadId: t, objective: obj, status: "paused" },
                { result: { goal: g("paused", 0) } },
              ),
              ...withIds(
                preamble({
                  nativeThreadId: t,
                  nativeTurnId: "g1",
                  prompt: obj,
                  sentPrompt: `This thread's goal is already set. Do not call create_goal. Start working on it now: ${obj}`,
                }).slice(5),
                5,
              ),
              ...rpc(
                6,
                "thread/goal/set",
                { threadId: t, status: "active" },
                { result: { goal: g("active", 0) } },
              ),
              inbound("thread/goal/updated", { threadId: t, turnId: "g1", goal: g("active", 0) }),
              turnCompleted(t, "g1", "completed"),
              turnStarted(t, "g2"),
              inbound("thread/goal/updated", {
                threadId: t,
                turnId: "g2",
                goal: g("complete", 1200),
              }),
              turnCompleted(t, "g2", "completed"),
            ]),
          );
          yield* h.startTurn("g-a", `/goal ${obj}`);
          yield* h.firstTerminal;
          assert.equal(goalsOf(h.events).at(-1), "complete");
          assert.notInclude(goalsOf(h.events), "paused");

          const reqs: Array<[string, unknown]> = [];
          const interrupted = yield* Deferred.make<void>();
          const hO = yield* makeHarness(
            makeTx("goal-orphan", [
              ...sessionPre(t),
              ...rpc(
                3,
                "thread/resume",
                { threadId: t, excludeTurns: true, config: CodexAdapterV2.CODEX_THREAD_CONFIG },
                { result: { thread: { id: t, updatedAt: 1782622450 } } },
              ),
              inbound("thread/goal/updated", { threadId: t, turnId: null, goal: g("active", 10) }),
              turnStarted(t, "orphan"),
              ...rpc(
                4,
                "thread/goal/set",
                { threadId: t, status: "paused" },
                { result: { goal: g("paused", 10) } },
              ),
              ...rpc(5, "turn/interrupt", { threadId: t, turnId: "orphan" }, { result: {} }),
              turnCompleted(t, "orphan", "interrupted"),
            ]),
            {
              onRequest: (m, p) =>
                Effect.sync(() => void reqs.push([m, p])).pipe(
                  Effect.andThen(
                    m === "turn/interrupt" ? Deferred.succeed(interrupted, undefined) : Effect.void,
                  ),
                ),
            },
          );
          yield* hO.resume();
          yield* Deferred.await(interrupted);
          assert.deepEqual(reqs.slice(-2), [
            ["thread/goal/set", { threadId: t, status: "paused" }],
            ["turn/interrupt", { threadId: t, turnId: "orphan" }],
          ]);
        }),
    );
  });

  describe("Codex file-change approval paths", () => {
    const t = "fa-t";
    const tid = "fa-turn";
    type Change = CodexSchema.V2ItemStartedNotification__FileUpdateChange;
    const addA: Change = { path: "/w/a.ts", kind: { type: "add" }, diff: "export {};" };
    const updB: Change = { path: "/w/b.ts", kind: { type: "update", move_path: null }, diff: "@@" };
    const fileEv = (
      phase: "started" | "completed",
      itemId: string,
      changes: ReadonlyArray<Change>,
    ) =>
      inbound(`item/${phase}`, {
        threadId: t,
        turnId: tid,
        ...(phase === "started" ? { startedAtMs: 1 } : { completedAtMs: 3 }),
        item: {
          type: "fileChange",
          id: itemId,
          status: phase === "started" ? "inProgress" : "completed",
          changes,
        },
      });
    const fileApp = (id: number, itemId: string) =>
      srvReq(
        id,
        "item/fileChange/requestApproval",
        { threadId: t, turnId: tid, itemId, startedAtMs: 2, reason: null, grantRoot: null },
        { decision: "accept" },
        itemId,
      );
    const startApp = (sc: string, entries: ReadonlyArray<ReplayEntry>) =>
      Effect.gen(function* () {
        const pending = yield* Queue.unbounded<OrchestrationV2RuntimeRequest>();
        const h = yield* makeHarness(
          makeTx(sc, [
            ...preamble({ nativeThreadId: t, nativeTurnId: tid, prompt: "Edit." }),
            ...entries,
          ]),
          {
            onEvent: (e) =>
              e.type === "runtime_request.updated" && e.runtimeRequest.status === "pending"
                ? Queue.offer(pending, e.runtimeRequest)
                : Effect.void,
          },
        );
        yield* h.startTurn(`${sc}-a`, "Edit.");
        return {
          h,
          answerNext: Queue.take(pending).pipe(
            Effect.tap((r) =>
              h.runtime.respondToRuntimeRequest({ requestId: r.id, decision: "accept" }),
            ),
          ),
        };
      });
    const itemFor = (
      es: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
      req: OrchestrationV2RuntimeRequest,
    ) => itemsOf(es, "approval_request").find((i) => i.requestId === req.id);

    itCodex(
      "matches file paths without borrowing, separates grant scope from reason, and classifies sandbox entries",
      () =>
        Effect.gen(function* () {
          const { h, answerNext } = yield* startApp("fa-conc", [
            fileEv("started", "p-a", [addA]),
            fileEv("started", "p-b", [updB]),
            ...fileApp(0, "p-b"),
            fileEv("completed", "p-b", [updB]),
            ...fileApp(1, "p-a"),
            fileEv("completed", "p-a", [addA]),
            ...srvReq(
              2,
              "item/permissions/requestApproval",
              {
                threadId: t,
                turnId: tid,
                itemId: "perm-r",
                cwd: "/w",
                startedAtMs: 2,
                reason: "Needed.",
                permissions: {
                  fileSystem: {
                    entries: [
                      { access: "read", path: { type: "glob_pattern", pattern: "/w/docs/**" } },
                    ],
                  },
                },
              },
              {
                permissions: {
                  fileSystem: {
                    entries: [
                      { access: "read", path: { type: "glob_pattern", pattern: "/w/docs/**" } },
                    ],
                  },
                },
                scope: "turn",
              },
              "perm-r",
            ),
            turnCompleted(t, tid, "completed"),
          ]);
          const [r1, r2, r3] = [yield* answerNext, yield* answerNext, yield* answerNext];
          yield* h.firstTerminal;
          assert.deepEqual(
            [r1, r2].map((r) => itemFor(h.events, r)?.prompt),
            ["update /w/b.ts", "add /w/a.ts"],
          );
          assert.deepEqual([r3.kind, itemFor(h.events, r3)?.reason], ["file-read", "Needed."]);
        }),
    );
  });
});
