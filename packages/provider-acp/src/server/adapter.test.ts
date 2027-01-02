import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  McpServerName,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { noCompatibilityPolicy } from "@cheche/provider-core/server/compatibility";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "./AcpSessionRuntime.ts";
import {
  AcpProviderCapabilitiesV2,
  acpMcpContext,
  acpUnnamedTextEndsInsideCode,
  makeAcpAdapterV2,
} from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/che", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/che",
      env: expect.arrayContaining([
        { name: "Che_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "Che_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    for (const text of [
      "Let me check `config.json`.",
      "Use \\`escaped\\` ticks.",
      "Here is the script:\n```bash\necho ok\n```\n",
      "I'll search **/*.ts for usages.",
    ]) {
      expect(acpUnnamedTextEndsInsideCode(text)).toBe(false);
    }
  });
});

type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
type SessionUpdateHandler = Parameters<RuntimeService["handleSessionUpdate"]>[0];
type EmitSessionUpdate = (
  update: EffectAcpSchema.SessionUpdate,
) => ReturnType<SessionUpdateHandler>;

const makeTurnRuntime = (
  sessionId: string,
  prompt: (emitUpdate: EmitSessionUpdate) => ReturnType<RuntimeService["prompt"]>,
): RuntimeService => {
  let sessionUpdateHandler: SessionUpdateHandler | undefined;
  const emitUpdate: EmitSessionUpdate = (update) =>
    Effect.suspend(() => {
      assert.isDefined(sessionUpdateHandler);
      return sessionUpdateHandler({ sessionId, update });
    });
  return {
    handleRequestPermission: () => Effect.void,
    handleElicitation: () => Effect.void,
    handleMcpConnect: () => Effect.void,
    handleMcpMessage: () => Effect.void,
    handleMcpDisconnect: () => Effect.void,
    handleMcpNotification: () => Effect.void,
    handleReadTextFile: () => Effect.void,
    handleWriteTextFile: () => Effect.void,
    handleCreateTerminal: () => Effect.void,
    handleTerminalOutput: () => Effect.void,
    handleTerminalWaitForExit: () => Effect.void,
    handleTerminalKill: () => Effect.void,
    handleTerminalRelease: () => Effect.void,
    handleSessionUpdate: (handler) =>
      Effect.sync(() => {
        sessionUpdateHandler = handler;
      }),
    handleElicitationComplete: () => Effect.void,
    handleUnknownExtRequest: () => Effect.void,
    handleUnknownExtNotification: () => Effect.void,
    handleExtRequest: () => Effect.void,
    handleExtNotification: () => Effect.void,
    initialize: () => Effect.succeed({ protocolVersion: 2 }),
    start: () =>
      Effect.succeed({
        sessionId,
        initializeResult: { protocolVersion: 2 },
        sessionSetupResult: { sessionId },
        modelConfigId: undefined,
      }),
    getEvents: () => Stream.empty,
    drainEvents: Effect.void,
    getModeState: Effect.undefined,
    getConfigOptions: Effect.succeed([]),
    configOptionChanges: Stream.empty,
    loadSession: () => Effect.die("unused"),
    resumeSession: () => Effect.die("unused"),
    forkSession: () => Effect.die("unused"),
    listSessions: () => Effect.succeed({ sessions: [] }),
    closeSession: () => Effect.succeed({}),
    deleteSession: () => Effect.succeed({}),
    listProviders: Effect.succeed({ providers: [] }),
    setProvider: () => Effect.succeed({}),
    disableProvider: () => Effect.succeed({}),
    logout: Effect.succeed({}),
    cancel: Effect.void,
    setMode: () => Effect.succeed({}),
    setSessionModel: () => Effect.succeed({}),
    setConfigOption: () => Effect.succeed({ configOptions: [] }),
    setModel: () => Effect.void,
    request: () => Effect.succeed({}),
    notify: () => Effect.void,
    prompt: () => prompt(emitUpdate),
  };
};

const runAdapterTurn = (options: {
  readonly slug: string;
  readonly promptText: string;
  readonly beforeStart?: (
    threadId: ThreadId,
  ) => Effect.Effect<void, never, McpProviderSessions.McpProviderSessions>;
  readonly prompt: (
    emitUpdate: EmitSessionUpdate,
    toolUpdates: Queue.Dequeue<OrchestrationV2TurnItem>,
  ) => ReturnType<RuntimeService["prompt"]>;
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const workspace = yield* fileSystem.makeTempDirectoryScoped({
      prefix: `che-acp-${options.slug}-`,
    });
    const instanceId = ProviderInstanceId.make(`acp-${options.slug}`);
    const threadId = ThreadId.make(`thread-acp-${options.slug}`);
    if (options.beforeStart !== undefined) {
      yield* options.beforeStart(threadId);
    }
    const modelSelection = { instanceId, model: "default" } as const;
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: workspace,
    });
    const toolUpdates = yield* Queue.unbounded<OrchestrationV2TurnItem>();
    const turnTerminal = yield* Deferred.make<void>();
    const fakeRuntime = makeTurnRuntime(`acp-${options.slug}-session`, (emitUpdate) =>
      options.prompt(emitUpdate, toolUpdates),
    );
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: { command: process.execPath, entrypoint: undefined },
      flavor: {
        driver: ProviderDriverKind.make("acp"),
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: () => Effect.succeed(fakeRuntime),
      },
    }).pipe(Effect.provide(makeTestProviderHost(workspace)));
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`session-acp-${options.slug}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    yield* runtime.events.pipe(
      Stream.runForEach((event) => {
        if (event.type === "turn_item.updated") {
          return Queue.offer(toolUpdates, event.turnItem).pipe(Effect.asVoid);
        }
        if (event.type === "turn.terminal") {
          return Deferred.succeed(turnTerminal, undefined).pipe(Effect.asVoid);
        }
        return Effect.void;
      }),
      Effect.forkScoped({ startImmediately: true }),
    );
    const now = yield* DateTime.now;
    yield* runtime.startTurn({
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make(`project-acp-${options.slug}`),
        title: `ACP ${options.slug}`,
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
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
      threadId,
      runId: RunId.make(`run-acp-${options.slug}`),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make(`attempt-acp-${options.slug}`),
      rootNodeId: NodeId.make(`node-acp-${options.slug}`),
      providerThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message-acp-${options.slug}`),
        text: options.promptText,
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });
    yield* Deferred.await(turnTerminal);
    return { toolUpdates };
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        IdAllocator.layer,
        McpProviderSessions.layer,
      ),
    ),
  );

const makeTestProviderHost = (cwd: string) =>
  Layer.effect(
    ProviderHost.ProviderHost,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "che-acp-adapter-host-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const providerStatusCacheDir = path.join(baseDir, "caches");
      const attachmentsDir = path.join(stateDir, "attachments");
      for (const directory of [stateDir, providerStatusCacheDir, attachmentsDir]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
      }
      return ProviderHost.ProviderHost.of({
        compatibility: noCompatibilityPolicy,
        paths: {
          cwd,
          baseDir,
          stateDir,
          providerStatusCacheDir,
          attachmentsDir,
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(true),
        resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
        credentials: (namespace, bindingId) =>
          Effect.succeed({
            binding: { owner: "che" as const, key: `${namespace}:${bindingId}` },
            get: Effect.succeedNone,
            set: () => Effect.void,
            remove: Effect.void,
          }),
      });
    }),
  );

describe("makeAcpAdapterV2 streaming tool coalescing", () => {
  it.effect(
    "emits <=4 initial updates immediately, coalesces rapid updates over 50ms, and flushes cleanly on turn terminal",
    () =>
      Effect.gen(function* () {
        const { toolUpdates } = yield* runAdapterTurn({
          slug: "tool-coalesce",
          promptText: "build",
          prompt: (emitUpdate, updates) =>
            Effect.gen(function* () {
              // 1) Initial tool_call + 4 visible-output updates emit immediately.
              yield* emitUpdate({
                sessionUpdate: "tool_call",
                toolCallId: "cmd-1",
                kind: "execute",
                title: "Run build",
                status: "in_progress",
                rawInput: { command: "pnpm build" },
              });
              for (let index = 1; index <= 4; index += 1) {
                yield* emitUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "cmd-1",
                  kind: "execute",
                  title: "Run build",
                  status: "in_progress",
                  rawOutput: { output: `line ${index}` },
                });
              }
              const immediate = yield* Effect.forEach(Array.from({ length: 5 }), () =>
                Queue.take(updates),
              );
              assert.deepEqual(
                immediate.map((item) => item.status),
                ["running", "running", "running", "running", "running"],
              );

              // 2) Subsequent rapid output updates coalesce into a single 50ms delayed flush.
              for (let index = 5; index <= 10; index += 1) {
                yield* emitUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "cmd-1",
                  kind: "execute",
                  title: "Run build",
                  status: "in_progress",
                  rawOutput: { output: `line ${index}` },
                });
              }
              // FIFO marker proves zero cmd-1 updates were emitted before the 50ms timer fires.
              yield* emitUpdate({
                sessionUpdate: "tool_call",
                toolCallId: "marker-1",
                kind: "other",
                title: "Marker",
                status: "completed",
              });
              const markerItem = yield* Queue.take(updates);
              assert.equal(markerItem.title, "Marker");

              yield* TestClock.adjust("50 millis");
              const coalesced = yield* Queue.take(updates);
              assert.equal(coalesced.status, "running");
              assert.equal(
                coalesced.type === "command_execution" ? coalesced.output : "",
                "line 10",
              );

              // 3) Queue more coalesced updates, then settle the turn before the 50ms timer fires.
              for (let index = 11; index <= 14; index += 1) {
                yield* emitUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "cmd-1",
                  kind: "execute",
                  title: "Run build",
                  status: "in_progress",
                  rawOutput: { output: `line ${index}` },
                });
              }
              return { stopReason: "end_turn" as const };
            }),
        });

        const terminalUpdates = yield* Queue.clear(toolUpdates);
        const cmdTerminalUpdates = terminalUpdates.filter(
          (item) => item.type === "command_execution",
        );
        assert.isAtLeast(cmdTerminalUpdates.length, 1);
        const finalCmd = cmdTerminalUpdates.at(-1);
        assert.equal(finalCmd?.status, "completed");
        assert.equal(finalCmd?.type === "command_execution" ? finalCmd.output : "", "line 14");

        // Advancing past the coalescing window after turn terminal emits no stale duplicate update.
        yield* TestClock.adjust("100 millis");
        assert.deepEqual(yield* Queue.clear(toolUpdates), []);
      }),
  );

  it.effect(
    "clears queued running flushes synchronously on terminal updates and preserves recovered htmlRender output",
    () =>
      Effect.gen(function* () {
        const htmlReference = {
          attachmentId: "att-html-race-1",
          title: "Chart",
          height: 240,
        };
        const { toolUpdates } = yield* runAdapterTurn({
          slug: "tool-flush-race",
          promptText: "render chart",
          beforeStart: (threadId) =>
            Effect.flatMap(McpProviderSessions.McpProviderSessions, (mcpSessions) =>
              mcpSessions.recordHtmlRender(
                threadId,
                { html: "<p>hello</p>", title: "Chart", height: 240 },
                htmlReference,
              ),
            ),
          prompt: (emitUpdate) =>
            Effect.gen(function* () {
              const rawInput = { html: "<p>hello</p>", title: "Chart", height: 240 };
              yield* emitUpdate({
                sessionUpdate: "tool_call",
                toolCallId: "mcp-html-1",
                kind: "other",
                title: "@che-code/html_render",
                status: "in_progress",
                rawInput,
              });
              // Exceed burst threshold so the 5th update schedules a 50ms delayed running flush.
              for (let index = 1; index <= 5; index += 1) {
                yield* emitUpdate({
                  sessionUpdate: "tool_call_update",
                  toolCallId: "mcp-html-1",
                  kind: "other",
                  title: "@che-code/html_render",
                  status: "in_progress",
                  rawInput,
                  rawOutput: { progress: `step ${index}` },
                });
              }
              // Emit terminal completion with summarized output before the 50ms timer fires.
              yield* emitUpdate({
                sessionUpdate: "tool_call_update",
                toolCallId: "mcp-html-1",
                kind: "other",
                title: "@che-code/html_render",
                status: "completed",
                rawInput,
                rawOutput: { summary: "Rendered Chart" },
              });
              // Fire the previously scheduled delayed flush timer while the turn is still active.
              yield* TestClock.adjust("50 millis");
              return { stopReason: "end_turn" as const };
            }),
        });

        const emitted = yield* Queue.clear(toolUpdates);
        const completed = emitted.filter(
          (item) => item.type === "dynamic_tool" && item.status === "completed",
        );
        assert.equal(completed.length, 1);
        assert.deepEqual(completed[0]?.type === "dynamic_tool" ? completed[0].output : undefined, {
          htmlRender: htmlReference,
        });

        yield* TestClock.adjust("100 millis");
        assert.deepEqual(yield* Queue.clear(toolUpdates), []);
      }),
  );
});

it.effect("classifies empty-catalog/transport vs invalid-model rejections", () => {
  const deps = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    IdAllocator.layer,
    McpProviderSessions.layer,
  );
  return Effect.gen(function* () {
    const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: "che-" });
    const id = ProviderInstanceId.make("acp-model");
    const base = makeTurnRuntime("s", () => Effect.succeed({ stopReason: "end_turn" as const }));
    const req = {
      threadId: ThreadId.make("t"),
      providerSessionId: ProviderSessionId.make("s"),
      modelSelection: { instanceId: id, model: "m" },
      runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd,
      }),
    };
    const m = {
      id: "model",
      name: "M",
      category: "model",
      type: "select",
      currentValue: "",
    } as const;
    const inv = EffectAcpErrors.AcpRequestError.invalidParams("Unknown model ID: x");
    const tr = new EffectAcpErrors.AcpTransportError({ detail: "Catalog failed.", cause: inv });
    for (const [flavor, opts, tag] of [
      [{}, [{ ...m, options: [] }], "AcpTransportError"],
      [{}, [{ ...m, options: [{ value: "a", name: "A" }] }], "AcpModelSelectionError"],
      [{ applyModelSelection: () => Effect.fail(tr) }, undefined, "AcpTransportError"],
      [{ applyModelSelection: () => Effect.fail(inv) }, undefined, "AcpModelSelectionError"],
    ] as const) {
      const adapter = yield* makeAcpAdapterV2({
        instanceId: id,
        selfInvocation: { command: process.execPath, entrypoint: undefined },
        flavor: {
          driver: ProviderDriverKind.make("acp"),
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: () =>
            Effect.succeed(opts ? { ...base, getConfigOptions: Effect.succeed(opts) } : base),
          ...flavor,
        },
      }).pipe(Effect.provide(makeTestProviderHost(cwd)));
      const err = yield* adapter.openSession(req).pipe(Effect.flip);
      expect(err._tag).toBe("ProviderAdapterOpenSessionError");
      expect((err.cause as { _tag?: string })?._tag).toBe(tag);
    }
  }).pipe(Effect.scoped, Effect.provide(deps));
});
