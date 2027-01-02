// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import { describe, expect } from "vite-plus/test";

import * as AcpSessionRuntime from "@cheche/provider-acp/server/AcpSessionRuntime";
import { AgentScope } from "@cheche/shared/AgentScope";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../../scripts/acp-mock-agent.ts");
const mockRuntimeOptions = {
  spawn: { command: process.execPath, args: [mockAgentPath] },
  cwd: process.cwd(),
  clientInfo: { name: "che-test", version: "0.0.0" },
  authMethodId: "test",
} satisfies AcpSessionRuntime.AcpSessionRuntimeOptions;

const setProcessEnv = (name: string, value: string) => {
  const previous = process.env[name];
  process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
};

describe("AcpSessionRuntime", () => {
  it.effect("buffers root metadata while session/new startup is still pending", () =>
    Effect.gen(function* () {
      const setupReplied = yield* Deferred.make<void>();
      const allowStartup = yield* Deferred.make<void>();
      const events: Array<AcpSessionRuntime.AcpSessionRuntimeEvent> = [];
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        requestLogger: (event) =>
          event.method === "session/new" && event.status === "succeeded"
            ? Deferred.succeed(setupReplied, undefined).pipe(
                Effect.andThen(Deferred.await(allowStartup)),
              )
            : Effect.void,
      });
      yield* runtime.getEvents().pipe(
        Stream.runForEach((event) => {
          if (event._tag === "EventStreamBarrier") {
            return Deferred.succeed(event.acknowledge, undefined);
          }
          events.push(event);
          return Effect.void;
        }),
        Effect.forkChild,
      );
      const startup = yield* runtime.start().pipe(Effect.forkChild);
      yield* Deferred.await(setupReplied);
      yield* runtime.request("_test/startup-metadata", {});
      yield* Deferred.succeed(allowStartup, undefined);
      yield* Fiber.join(startup);
      yield* runtime.drainEvents;

      expect(events.map((event) => event._tag)).toEqual([
        "AvailableCommandsUpdated",
        "ConfigOptionsUpdated",
      ]);
      expect(yield* runtime.getModeState).toMatchObject({ currentModeId: "code" });
      expect(
        (yield* runtime.getConfigOptions).find((option) => option.category === "model"),
      ).toMatchObject({ currentValue: "gpt-5.4" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes model changes from config requests and live notifications", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make(mockRuntimeOptions);
      yield* runtime.start();
      const updates = yield* Stream.toPull(
        runtime.getEvents().pipe(Stream.filter((event) => event._tag === "ConfigOptionsUpdated")),
      );
      const selected = yield* runtime.setConfigOption("model", "composer-2");
      expect((yield* updates)[0]?.configOptions).toEqual(selected.configOptions);
      yield* runtime.request("_test/startup-metadata", {});
      expect((yield* updates)[0]?.configOptions).toEqual(yield* runtime.getConfigOptions);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for native cancellation and drains final updates before another prompt", () =>
    Effect.gen(function* () {
      const toolStarted = yield* Deferred.make<void>();
      const cancelReceived = yield* Deferred.make<void>();
      const updates: Array<EffectAcpSchema.SessionUpdate> = [];
      let promptRequests = 0;
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: {
          ...mockRuntimeOptions.spawn,
          env: { Che_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1" },
        },
        cancelBehavior: "wait-for-prompt",
        requestLogger: (event) =>
          Effect.sync(() => {
            if (event.method === "session/prompt" && event.status === "started")
              promptRequests += 1;
          }),
      });
      yield* runtime.getEvents().pipe(
        Stream.runForEach((event) =>
          event._tag === "EventStreamBarrier"
            ? Deferred.succeed(event.acknowledge, undefined)
            : Effect.void,
        ),
        Effect.forkChild,
      );
      yield* runtime.handleSessionUpdate(({ update }) => {
        updates.push(update);
        if (update.sessionUpdate === "tool_call_update" && update.status === "in_progress") {
          return Deferred.succeed(toolStarted, undefined).pipe(Effect.asVoid);
        }
        if (update.sessionUpdate === "agent_thought_chunk") {
          return Deferred.succeed(cancelReceived, undefined).pipe(Effect.asVoid);
        }
        return Effect.void;
      });
      yield* runtime.start();
      const prompt = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "first" }] })
        .pipe(Effect.forkChild);
      yield* Deferred.await(toolStarted);
      const cancellation = yield* runtime.cancel.pipe(Effect.forkChild);
      yield* Deferred.await(cancelReceived);
      const replacement = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "second" }] })
        .pipe(Effect.forkChild({ startImmediately: true }));

      expect(prompt.pollUnsafe()).toBeUndefined();
      expect(cancellation.pollUnsafe()).toBeUndefined();
      expect(promptRequests).toBe(1);
      yield* runtime.request("_test/finish-cancel", {});
      yield* Fiber.join(cancellation);

      expect(yield* Fiber.join(prompt)).toEqual({
        stopReason: "cancelled",
        _meta: { nativeCancel: true },
      });
      expect(updates).toContainEqual(
        expect.objectContaining({ toolCallId: "native-cancel-tool", status: "failed" }),
      );
      expect(updates).toContainEqual(
        expect.objectContaining({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Request cancelled." },
        }),
      );
      expect(yield* Fiber.join(replacement)).toMatchObject({ stopReason: "end_turn" });
      expect(promptRequests).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports an idle child exit, stops its scope, and rejects later calls", () =>
    Effect.gen(function* () {
      const stopped = yield* Deferred.make<string>();
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const runtime = yield* AcpSessionRuntime.make(mockRuntimeOptions).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            spawner.spawn(command).pipe(
              Effect.map((child) =>
                ChildProcessSpawner.makeHandle({
                  ...child,
                  stdout: Stream.concat(
                    child.stdout,
                    Stream.fromEffect(Deferred.await(stopped)).pipe(Stream.drain),
                  ),
                }),
              ),
            ),
          ),
        ),
        Effect.provideService(AgentScope, {
          ...AgentScope.defaultValue(),
          wrap: ({ command, args }) =>
            Effect.succeed({ command, args, unit: "checode-acp-test.scope" }),
          stop: (unit) => Deferred.succeed(stopped, unit).pipe(Effect.asVoid),
        }),
      );
      yield* runtime.start();
      yield* runtime.notify("_test/exit", {});
      const [event] = yield* runtime.getEvents().pipe(Stream.take(1), Stream.runCollect);
      expect(yield* Deferred.await(stopped)).toBe("checode-acp-test.scope");
      expect(event).toMatchObject({ _tag: "ConnectionTerminated", error: { code: 19 } });
      if (event?._tag !== "ConnectionTerminated") return;
      expect(
        yield* runtime.prompt({ prompt: [{ type: "text", text: "no" }] }).pipe(Effect.flip),
      ).toBe(event.error);
      expect(yield* runtime.start().pipe(Effect.flip)).toBe(event.error);
      expect(yield* runtime.notify("_test/exit", {}).pipe(Effect.flip)).toBe(event.error);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("retires a native runtime when its prompt caller is interrupted", () =>
    Effect.gen(function* () {
      const dispatched = yield* Deferred.make<void>();
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: {
          ...mockRuntimeOptions.spawn,
          env: { Che_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1" },
        },
        cancelBehavior: "wait-for-prompt",
      });
      yield* runtime.start();
      const prompt = yield* runtime
        .prompt({ prompt: [{ type: "text", text: "first" }] }, { dispatched })
        .pipe(Effect.forkChild);
      yield* Deferred.await(dispatched);
      yield* Fiber.interrupt(prompt);
      const [terminated] = yield* runtime.getEvents().pipe(
        Stream.filter((event) => event._tag === "ConnectionTerminated"),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(terminated).toMatchObject({
        error: { _tag: "AcpTransportError", method: "session/prompt" },
      });
      expect(
        yield* runtime.prompt({ prompt: [{ type: "text", text: "no" }] }).pipe(Effect.flip),
      ).toBe(terminated?.error);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails pending requests when the stderr handler rejects the runtime", () =>
    Effect.gen(function* () {
      const failure = new EffectAcpErrors.AcpTransportError({
        detail: "Sign in before continuing.",
        cause: undefined,
      });
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_FLOOD_STDERR: "1" } },
        onStderr: () => Effect.fail(failure),
      });
      expect(yield* runtime.start().pipe(Effect.flip)).toBe(failure);
      const [terminated] = yield* runtime.getEvents().pipe(
        Stream.filter((event) => event._tag === "ConnectionTerminated"),
        Stream.take(1),
        Stream.runCollect,
      );
      expect(terminated?.error).toBe(failure);
      expect(yield* runtime.initialize().pipe(Effect.flip)).toBe(failure);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("retains exit code and sanitized stderr when ACP exits before initialize", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: {
          command: process.execPath,
          args: [
            "-e",
            'process.stderr.write("Invalid project config\\nAuthorization: Bearer secret-token-value\\n", () => { process.exit(1); });',
          ],
        },
      });
      const error = yield* runtime.start().pipe(Effect.flip);
      assert.instanceOf(error, EffectAcpErrors.AcpProcessExitedError);
      expect(error.code).toBe(1);
      expect(error.stderr).toBe("Invalid project config\nAuthorization: Bearer [redacted]");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drains large stderr output in bounded chunks", () =>
    Effect.gen(function* () {
      const lengths: Array<number> = [];
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_FLOOD_STDERR: "1" } },
        onStderr: (text: string) =>
          Effect.sync(() => {
            lengths.push(text.length);
          }),
      });
      expect(yield* runtime.initialize()).toMatchObject({ protocolVersion: 2 });
      expect(lengths.length).toBeGreaterThan(0);
      expect(Math.max(...lengths)).toBeGreaterThanOrEqual(16_384);
      expect(Math.max(...lengths)).toBeLessThanOrEqual(32_768);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not restore ambient variables to a sanitized child environment", () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => setProcessEnv("Che_ACP_RUNTIME_AMBIENT", "sentinel")),
        (restore) => Effect.sync(restore),
      );
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_RUNTIME_EXPLICIT: "kept" } },
      });
      yield* runtime.initialize();
      expect(yield* runtime.request("_test/environment", {})).toEqual({
        inherited: false,
        explicit: true,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("selects explicit or agent-managed authentication without choosing terminal auth", () => {
    const methods = [
      { id: "browser", name: "Browser", type: "terminal" as const },
      { id: "api-key", name: "API key", type: "agent" as const },
    ];
    expect(AcpSessionRuntime.selectAcpAgentAuthMethod(methods)?.id).toBe("api-key");
    expect(AcpSessionRuntime.selectAcpAgentAuthMethod(methods, "browser")?.id).toBe("browser");
    expect(AcpSessionRuntime.selectAcpAgentAuthMethod(methods, "missing")).toBeUndefined();
  });

  it.effect("prefers MCP-over-ACP only when advertised and omits unsupported extra roots", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_MCP_ACP: "1" } },
        mcpServers: [{ type: "stdio", name: "che-code", command: "/usr/bin/node", args: [] }],
        acpMcpServers: [{ type: "acp", name: "che-code", serverId: "che-code" }],
        extraRoots: ["/tmp/che-tracked"],
        requestLogger: (event) => Effect.sync(() => void requestEvents.push(event)),
      });
      yield* runtime.start();
      const created = requestEvents.find(
        (e) => e.method === "session/new" && e.status === "started",
      );
      expect(created?.payload).toMatchObject({
        mcpServers: [{ type: "acp", name: "che-code", serverId: "che-code" }],
      });
      expect(created?.payload).not.toHaveProperty("additionalDirectories");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  });

  it.effect.each([
    { verb: "keeps", acceptsUnadvertisedHttpMcp: true },
    { verb: "drops", acceptsUnadvertisedHttpMcp: undefined },
  ])(
    "$verb HTTP MCP servers for an agent that advertises no MCP transports",
    ({ acceptsUnadvertisedHttpMcp }) => {
      const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
      return Effect.gen(function* () {
        const runtime = yield* AcpSessionRuntime.make({
          ...mockRuntimeOptions,
          ...(acceptsUnadvertisedHttpMcp ? { acceptsUnadvertisedHttpMcp } : {}),
          mcpServers: [
            { name: "che-code", command: "/usr/bin/node", args: [], env: [] },
            {
              type: "http",
              name: "better-auth",
              url: "https://mcp.better-auth.com/mcp",
              headers: [],
            },
          ],
          httpMcpServers: [
            { type: "http", name: "che-code", url: "http://127.0.0.1:1/mcp", headers: [] },
            {
              type: "http",
              name: "better-auth",
              url: "https://mcp.better-auth.com/mcp",
              headers: [],
            },
          ],
          requestLogger: (event) => Effect.sync(() => void requestEvents.push(event)),
        });
        yield* runtime.start();
        const created = requestEvents.find(
          (e) => e.method === "session/new" && e.status === "started",
        );
        const names = (
          (created?.payload as { mcpServers?: ReadonlyArray<{ name: string }> } | undefined)
            ?.mcpServers ?? []
        ).map((server) => server.name);
        expect(names).toEqual(
          acceptsUnadvertisedHttpMcp ? ["che-code", "better-auth"] : ["che-code"],
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    },
  );

  it.effect("supports v2 session deletion and redacts headers in provider logs", () => {
    const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_V2_MANAGEMENT: "1" } },
        requestLogger: (event) => Effect.sync(() => void requestEvents.push(event)),
      });
      yield* runtime.start();
      yield* runtime.deleteSession("native-session-1");
      yield* runtime.setProvider({
        providerId: "mock-provider",
        apiType: "openai",
        baseUrl: "https://api.example.test/v1",
        headers: { Authorization: "Bearer top-secret" },
      });
      expect((yield* runtime.listProviders).providers[0]?.current).toEqual({
        apiType: "openai",
        baseUrl: "https://api.example.test/v1",
      });
      yield* runtime.disableProvider("mock-provider");
      expect((yield* runtime.listProviders).providers[0]?.current).toBeNull();
      expect(
        requestEvents.find((e) => e.method === "providers/set" && e.status === "started")?.payload,
      ).toMatchObject({ headers: { Authorization: "[redacted]" } });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
  });

  it.effect("authenticates and retries session creation unless disabled for discovery", () =>
    Effect.gen(function* () {
      const authEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
      const authed = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: {
          ...mockRuntimeOptions.spawn,
          env: { Che_ACP_AUTH_METHOD_ID: "test", Che_ACP_REQUIRE_AUTH: "1" },
        },
        requestLogger: (event) => Effect.sync(() => void authEvents.push(event)),
      });
      expect((yield* authed.start()).sessionId).toBe("mock-session-1");
      expect(authEvents.filter((e) => e.status === "started").map((e) => e.method)).toEqual([
        "initialize",
        "session/new",
        "authenticate",
        "session/new",
      ]);

      const discoveryEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
      let advertised: string | undefined;
      const discovery = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        authenticateOnAuthRequired: false,
        spawn: {
          ...mockRuntimeOptions.spawn,
          env: { Che_ACP_AUTH_METHOD_ID: "test", Che_ACP_REQUIRE_AUTH: "1" },
        },
        onInitialized: (init) => Effect.sync(() => (advertised = init.authMethods?.[0]?.name)),
        requestLogger: (event) => Effect.sync(() => void discoveryEvents.push(event)),
      });
      expect(Result.isFailure(yield* Effect.result(discovery.start()))).toBe(true);
      expect(advertised).toBe("Mock agent authentication");
      expect(discoveryEvents.filter((e) => e.status === "started").map((e) => e.method)).toEqual([
        "initialize",
        "session/new",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("drops updates for a child session and filters session/load replay", () =>
    Effect.gen(function* () {
      const foreign = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_EMIT_FOREIGN_SESSION_UPDATES: "1" } },
      });
      yield* foreign.start();
      yield* foreign.prompt({ prompt: [{ type: "text", text: "hi" }] });
      expect(yield* Stream.runCollect(Stream.take(foreign.getEvents(), 1))).toMatchObject([
        { _tag: "AvailableCommandsUpdated", availableCommands: [{ name: "root" }] },
      ]);

      const replay = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_EMIT_LOAD_REPLAY: "1" } },
        resumeSessionId: "mock-session-1",
      });
      yield* replay.start();
      yield* replay.prompt({ prompt: [{ type: "text", text: "hi" }] });
      expect(yield* Stream.runCollect(Stream.take(replay.getEvents(), 1))).toMatchObject([
        { _tag: "PlanUpdated", payload: { nativePlanId: "mock-plan" } },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "supports negotiated session lifecycle methods and resends extra roots and _meta",
    () => {
      const requestEvents: Array<AcpSessionRuntime.AcpSessionRequestLogEvent> = [];
      return Effect.gen(function* () {
        const runtime = yield* AcpSessionRuntime.make({
          ...mockRuntimeOptions,
          spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_SESSION_LIFECYCLE: "1" } },
          additionalDirectories: ["/tmp/che-attachments"],
          extraRoots: ["/tmp/che-tracked"],
          sessionMeta: (init) => ({ negotiated: init.agentInfo?.version ?? "none" }),
          requestLogger: (event) => Effect.sync(() => void requestEvents.push(event)),
        });
        const started = yield* runtime.start();
        expect((yield* runtime.listSessions()).sessions.map((s) => s.sessionId)).toEqual([
          "mock-session-1",
        ]);
        const forked = yield* runtime.forkSession(started.sessionId);
        yield* runtime.prompt({ prompt: [{ type: "text", text: "on fork" }] });
        yield* runtime.resumeSession(started.sessionId);
        yield* runtime.closeSession();
        yield* runtime.logout;

        expect(
          requestEvents.find((e) => e.method === "session/prompt" && e.status === "started")
            ?.payload,
        ).toMatchObject({ sessionId: forked.sessionId });
        for (const method of ["session/new", "session/fork", "session/resume"]) {
          expect(
            requestEvents.find((e) => e.method === method && e.status === "started")?.payload,
          ).toMatchObject({
            additionalDirectories: ["/tmp/che-attachments", "/tmp/che-tracked"],
            _meta: { negotiated: "0.0.0" },
          });
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));
    },
  );

  // regression: #3156
  it.effect("fails session startup when session/load returns an error", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_FAIL_LOAD_SESSION: "1" } },
        resumeSessionId: "stale-session-id",
      });
      expect((yield* runtime.start().pipe(Effect.flip))._tag).toBe("AcpRequestError");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // regression: #37106
  it.live("does not prompt before session/load replies after replay goes idle", () =>
    Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: {
          ...mockRuntimeOptions.spawn,
          env: {
            Che_ACP_EMIT_LOAD_REPLAY: "1",
            Che_ACP_LOAD_REPLY_DELAY_MS: "500",
            Che_ACP_REJECT_PROMPT_UNTIL_LOADED: "1",
          },
        },
        resumeSessionId: "mock-session-1",
      });
      yield* runtime.start();
      expect((yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] })).stopReason).toBe(
        "end_turn",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("sends configured custom models and rejects unconfigured ones", () => {
    const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "acp-runtime-"));
    const requestLogPath = NodePath.join(tempDir, "requests.ndjson");
    return Effect.gen(function* () {
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { ...mockRuntimeOptions.spawn, env: { Che_ACP_REQUEST_LOG_PATH: requestLogPath } },
        customModels: ["cline-free/custom-model"],
      });
      yield* runtime.start();
      yield* runtime.setModel("cline-free/custom-model");
      expect((yield* runtime.setModel("unconfigured/model").pipe(Effect.flip))._tag).toBe(
        "AcpRequestError",
      );
      const sentModels = NodeFS.readFileSync(requestLogPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method?: string; params?: { value?: unknown } })
        .filter((msg) => msg.method === "session/set_config_option")
        .map((msg) => msg.params?.value);
      expect(sentModels).toEqual(["cline-free/custom-model"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(NodeServices.layer),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(tempDir, { recursive: true, force: true }))),
    );
  });

  it.effect("fails startup when the agent never answers initialize", () =>
    Effect.gen(function* () {
      const initializeSent = yield* Deferred.make<void>();
      const runtime = yield* AcpSessionRuntime.make({
        ...mockRuntimeOptions,
        spawn: { command: "node", args: ["-e", "process.stdin.resume()"] },
        requestLogger: (event) =>
          event.method === "initialize" && event.status === "started"
            ? Deferred.succeed(initializeSent, undefined)
            : Effect.void,
      });
      const startup = yield* runtime.start().pipe(Effect.forkChild);
      yield* Deferred.await(initializeSent);
      yield* TestClock.adjust("30 minutes");
      expect(Exit.isFailure(yield* Fiber.await(startup))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
