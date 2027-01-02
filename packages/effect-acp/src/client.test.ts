import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import antigravityInitialize from "../test/fixtures/antigravity-initialize.json" with { type: "json" };
import * as AcpSchemaV1 from "./_generated/schema-v1.gen.ts";
import * as AcpSchema from "./_generated/schema.gen.ts";
import {
  encodeJsonl,
  jsonRpcNotification,
  jsonRpcRequest,
  jsonRpcResponse,
} from "./_internal/shared.ts";
import { makeInMemoryStdio } from "./_internal/stdio.ts";
import * as AcpClient from "./client.ts";
import * as AcpError from "./errors.ts";
import type * as AcpProtocol from "./protocol.ts";

const InitReq = jsonRpcRequest("initialize", AcpSchema.InitializeRequest);
const InitRes = jsonRpcResponse(AcpSchema.InitializeResponse);
const InitReqV1 = jsonRpcRequest("initialize", AcpSchemaV1.InitializeRequest);
const InitResV1 = jsonRpcResponse(AcpSchemaV1.InitializeResponse);
const PromptReq = jsonRpcRequest("session/prompt", AcpSchema.PromptRequest);
const PromptRes = jsonRpcResponse(AcpSchema.PromptResponse);
const UpdateNote = jsonRpcNotification("session/update", Schema.Unknown);
const PermReq = jsonRpcRequest("session/request_permission", AcpSchema.RequestPermissionRequest);
const PermRes = jsonRpcResponse(AcpSchema.RequestPermissionResponse);
const ExtReq = jsonRpcRequest("x/test", Schema.Struct({ hello: Schema.String }));
const ExtRes = jsonRpcResponse(Schema.Struct({ ok: Schema.Boolean }));
const DieRes = Schema.Struct({
  id: Schema.String,
  error: Schema.Struct({ code: Schema.Literal(-32603), message: Schema.Literal("Internal error") }),
});
const decodePrompt = Schema.decodeEffect(Schema.fromJsonString(PromptReq));
const decodeInit = Schema.decodeEffect(Schema.fromJsonString(InitReq));
const decodeInitV1 = Schema.decodeEffect(Schema.fromJsonString(InitReqV1));
const decodeExt = Schema.decodeEffect(Schema.fromJsonString(ExtReq));
const decodeRpcRespUnknown = Schema.decodeEffect(
  Schema.fromJsonString(jsonRpcResponse(Schema.Unknown)),
);
const decodeDeleteSession = Schema.decodeEffect(
  Schema.fromJsonString(jsonRpcRequest("session/delete", AcpSchemaV1.DeleteSessionRequest)),
);
const decodeDieRes = Schema.decodeEffect(Schema.fromJsonString(DieRes));
const decodeErrRes = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, error: Schema.Unknown })),
);
const decodeExtRes = Schema.decodeEffect(Schema.fromJsonString(ExtRes));
const decodePermRes = Schema.decodeEffect(Schema.fromJsonString(PermRes));
const decodeUnknownJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const concat = (chunks: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
};
const notice = "Mock ACP startup notice";
const stripNotice = (stdout: ChildProcessSpawner.ChildProcessHandle["stdout"]) =>
  stdout.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.filter((l) => l !== notice),
    Stream.map((l) => `${l}\n`),
    Stream.encodeText,
  );

it.layer(NodeServices.layer)("effect-acp client", (it) => {
  const spawnMock = (env?: Record<string, string>) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      return yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          [path.join(import.meta.dirname, "../test/fixtures/acp-mock-peer.ts")],
          {
            cwd: path.join(import.meta.dirname, ".."),
            ...(env ? { env: { ...process.env, ...env } } : {}),
          },
        ),
      );
    });

  it.effect(
    "transforms fragmented UTF-8 stdout and preserves transform errors without logging rejected tokens",
    () =>
      Effect.gen(function* () {
        const h1 = yield* spawnMock({ ACP_MOCK_STDOUT_PREFIX: `${notice}\n` });
        yield* Effect.gen(function* () {
          const acp = yield* AcpClient.AcpClient;
          assert.equal((yield* acp.agent.initialize({ protocolVersion: 1 })).protocolVersion, 2);
          assert.deepEqual(yield* acp.raw.request("x/echo", { message: "café" }), {
            echoedMethod: "x/echo",
            echoedParams: { message: "café" },
          });
        }).pipe(
          Effect.provide(
            AcpClient.layerChildProcess(h1, {
              transformStdout: (s) =>
                stripNotice(
                  s.pipe(
                    Stream.flatMap((c) =>
                      Stream.fromIterable(Array.from(c, (b) => Uint8Array.of(b))),
                    ),
                  ),
                ),
            }),
          ),
        );

        const secret = "Mock sign-in URL: https://example.test/login?token=mock-private-token";
        const h2 = yield* spawnMock({ ACP_MOCK_STDOUT_PREFIX: `${secret}\n` });
        const logs = yield* Ref.make<Array<unknown>>([]);
        const expected = new AcpError.AcpTransportError({
          operation: "read-input-stream",
          detail: "Sign in.",
          cause: undefined,
        });
        const err = yield* Effect.gen(function* () {
          return yield* (yield* AcpClient.AcpClient).agent
            .initialize({ protocolVersion: 1 })
            .pipe(Effect.flip);
        }).pipe(
          Effect.provide(
            AcpClient.layerChildProcess(h2, {
              logIncoming: true,
              logger: (e) => Ref.update(logs, (a) => [...a, e]),
              transformStdout: (s) =>
                s.pipe(
                  Stream.decodeText,
                  Stream.splitLines,
                  Stream.mapEffect((l) =>
                    l === secret ? Effect.fail(expected) : Effect.succeed(`${l}\n`),
                  ),
                  Stream.encodeText,
                ),
            }),
          ),
        );
        assert.strictEqual(err, expected);
        assert.isEmpty(yield* Ref.get(logs));
      }),
  );

  it.effect(
    "retains transformed session updates, reports idle exit, and handles full mock peer flow + replay",
    () =>
      Effect.gen(function* () {
        const { stdio, input } = yield* makeInMemoryStdio();
        const delivered = yield* Deferred.make<import("./compat.ts").SessionNotification>();
        const normalized = {
          sessionId: "s1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "omitted" },
          },
        } satisfies import("./compat.ts").SessionNotification;
        const acpMem = yield* AcpClient.make(stdio, {
          transformSessionUpdate: (n) =>
            n.update.sessionUpdate === "agent_message_chunk" && n.update.content.type === "image"
              ? normalized
              : n,
        });
        yield* acpMem.handleSessionUpdate((n) =>
          Deferred.succeed(delivered, n).pipe(Effect.asVoid),
        );
        yield* Queue.offer(
          input,
          yield* encodeJsonl(UpdateNote, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "s1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "image", data: "A".repeat(1024), mimeType: "image/png" },
              },
            },
          }),
        );
        assert.strictEqual(yield* Deferred.await(delivered), normalized);
        assert.deepEqual(
          (yield* acpMem.raw.notifications.pipe(Stream.take(1), Stream.runCollect))[0],
          { _tag: "SessionUpdate", method: "session/update", params: normalized },
        );

        const dead = yield* spawnMock();
        const term = yield* Deferred.make<AcpError.AcpError>();
        yield* Effect.gen(function* () {
          const acp = yield* AcpClient.AcpClient;
          yield* acp.agent.initialize({ protocolVersion: 1 });
          yield* dead.kill();
          const err = yield* Deferred.await(term);
          assert.equal(err._tag, "AcpProcessExitedError");
          assert.strictEqual(
            yield* acp.raw.request("x/echo", {}).pipe(Effect.asVoid, Effect.flip),
            err,
          );
          assert.strictEqual(yield* acp.raw.notify("x/notify", {}).pipe(Effect.flip), err);
        }).pipe(
          Effect.provide(
            AcpClient.layerChildProcess(dead, {
              onTermination: (e) => Deferred.succeed(term, e).pipe(Effect.asVoid),
            }),
          ),
        );

        const h = yield* spawnMock();
        const scope = yield* Scope.make();
        const ctx = yield* Layer.buildWithScope(AcpClient.layerChildProcess(h), scope);
        const updates = yield* Ref.make<Array<unknown>>([]);
        const typedReqs = yield* Ref.make<Array<unknown>>([]);
        const contexts = yield* Ref.make<Array<AcpProtocol.AcpRequestContext>>([]);
        yield* Effect.gen(function* () {
          const acp = yield* AcpClient.AcpClient;
          yield* acp.handleRequestPermission((_r, c) =>
            Ref.update(contexts, (a) => [...a, c]).pipe(
              Effect.as({ outcome: { outcome: "selected", optionId: "allow" } }),
            ),
          );
          yield* acp.handleElicitation((_r, c) =>
            Ref.update(contexts, (a) => [...a, c]).pipe(
              Effect.as({ action: "accept", content: { approved: true } }),
            ),
          );
          yield* acp.handleExtRequest(
            "x/typed_request",
            Schema.Struct({ message: Schema.String }),
            (p, c) =>
              Ref.update(typedReqs, (a) => [...a, p]).pipe(
                Effect.andThen(Ref.update(contexts, (a) => [...a, c])),
                Effect.as({ ok: true, echoedMessage: p.message }),
              ),
          );
          yield* acp.handleExtNotification(
            "x/typed_notification",
            Schema.Struct({ count: Schema.Number }),
            () => Effect.void,
          );
          assert.equal(
            (yield* acp.agent.initialize({
              protocolVersion: 1,
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
                elicitation: { form: {} },
              },
              clientInfo: { name: "t", version: "0" },
            })).protocolVersion,
            2,
          );
          yield* acp.agent.authenticate({ methodId: "cursor_login" });
          const session = yield* acp.agent.createSession({ cwd: process.cwd(), mcpServers: [] });
          assert.equal(
            (yield* acp.agent
              .setSessionMode({ sessionId: session.sessionId, modeId: "code" })
              .pipe(Effect.flip))._tag === "AcpRequestError",
            true,
          );
          assert.equal(
            (yield* acp.agent.prompt({
              sessionId: session.sessionId,
              prompt: [{ type: "text", text: "hello" }],
            })).stopReason,
            "end_turn",
          );
          // Late handler receives buffered updates.
          yield* acp.handleSessionUpdate((n) => Ref.update(updates, (a) => [...a, n]));
          assert.equal((yield* Ref.get(updates)).length, 2);
          assert.deepEqual(yield* Ref.get(typedReqs), [{ message: "hello from typed request" }]);
          assert.deepEqual(
            (yield* Ref.get(contexts)).map((c) => c.method),
            ["session/request_permission", "elicitation/create", "x/typed_request"],
          );
        }).pipe(Effect.provide(ctx), Effect.ensuring(Scope.close(scope, Exit.void)));

        const envAuth = yield* spawnMock({ ACP_MOCK_ENV_VAR_AUTH: "1" });
        const envRes = yield* Effect.gen(function* () {
          return yield* (yield* AcpClient.AcpClient).agent.initialize({ protocolVersion: 2 });
        }).pipe(Effect.provide(AcpClient.layerChildProcess(envAuth)));
        assert.deepEqual(envRes.authMethods, [
          {
            id: "api_key",
            name: "API key",
            type: "env_var",
            vars: [{ name: "MOCK_API_KEY", label: "Mock API key" }],
            link: "https://example.test/keys",
          },
        ]);
      }),
  );

  it.effect(
    "keeps RPC ids within int32, supports legacy v1/v2 wire compat, and gates session/delete",
    () =>
      Effect.gen(function* () {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const acp = yield* AcpClient.make(stdio);
        const initF = yield* acp.agent
          .initialize({
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
            clientInfo: { name: "t", version: "0" },
          })
          .pipe(Effect.forkScoped);
        const extF = yield* acp.raw.request("x/test", { hello: "world" }).pipe(Effect.forkScoped);
        const [o1, o2] = [yield* Queue.take(output), yield* Queue.take(output)];
        const firstInit = yield* decodeInit(o1).pipe(Effect.isSuccess);
        const initReq = yield* decodeInit(firstInit ? o1 : o2);
        const extReq = yield* decodeExt(firstInit ? o2 : o1);
        assert.equal(initReq.id, 2 ** 30);
        assert.equal(extReq.id, 1);
        yield* Queue.offer(
          input,
          yield* encodeJsonl(InitRes, {
            jsonrpc: "2.0",
            id: initReq.id,
            result: { protocolVersion: 2, capabilities: {}, info: { name: "m", version: "0" } },
          }),
        );
        yield* Queue.offer(
          input,
          yield* encodeJsonl(ExtRes, { jsonrpc: "2.0", id: extReq.id, result: { ok: true } }),
        );
        yield* Fiber.join(initF);
        assert.deepEqual(yield* Fiber.join(extF), { ok: true });

        const leg = yield* makeInMemoryStdio();
        const legAcp = yield* AcpClient.make(leg.stdio);
        const lf = yield* legAcp.agent
          .initialize({
            protocolVersion: 2,
            clientInfo: { name: "t", version: "0" },
            clientCapabilities: { _meta: { "terminal-auth": true } },
          })
          .pipe(Effect.forkScoped);
        const lr = yield* Queue.take(leg.output).pipe(Effect.flatMap(decodeInitV1));
        yield* Queue.offer(
          leg.input,
          yield* encodeJsonl(InitResV1, {
            jsonrpc: "2.0",
            id: lr.id,
            result: { ...antigravityInitialize, protocolVersion: 2 },
          }),
        );
        assert.equal((yield* Fiber.join(lf)).agentInfo?.name, "antigravity-acp");
        yield* legAcp.handleElicitation(() =>
          Effect.succeed({ action: "accept", content: { branch: "main" } }),
        );
        for (const method of ["session/elicitation", "_session/elicitation"]) {
          yield* Queue.offer(
            leg.input,
            yield* encodeJsonl(jsonRpcRequest(method, Schema.Unknown), {
              jsonrpc: "2.0",
              id: method,
              headers: [],
              method,
              params: {
                sessionId: "s",
                mode: "form",
                message: "?",
                requestedSchema: { type: "object", properties: {} },
              },
            }),
          );
          assert.deepEqual(
            (yield* Queue.take(leg.output).pipe(Effect.flatMap(decodeRpcRespUnknown))).result,
            { action: { action: "accept", content: { branch: "main" } } },
          );
        }

        for (const hasCap of [true, false]) {
          const d = yield* makeInMemoryStdio();
          const da = yield* AcpClient.make(d.stdio);
          const df = yield* da.agent
            .initialize({
              protocolVersion: 1,
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
              },
              clientInfo: { name: "t", version: "0" },
            })
            .pipe(Effect.forkScoped);
          const dr = yield* Queue.take(d.output).pipe(Effect.flatMap(decodeInitV1));
          yield* Queue.offer(
            d.input,
            yield* encodeJsonl(InitRes, {
              jsonrpc: "2.0",
              id: dr.id,
              result: {
                protocolVersion: 2,
                info: { name: "v2", version: "0" },
                capabilities: { session: hasCap ? { delete: {} } : {} },
              },
            }),
          );
          yield* Fiber.join(df);
          const failed = yield* Deferred.make<AcpError.AcpError>();
          const delF = yield* da.agent.deleteSession({ sessionId: "s1" }).pipe(
            Effect.tapError((e) => Deferred.succeed(failed, e)),
            Effect.forkScoped,
          );
          const out = yield* Effect.raceFirst(
            Queue.take(d.output).pipe(Effect.map((line) => ({ line }))),
            Deferred.await(failed).pipe(Effect.map((error) => ({ error }))),
          );
          if (!hasCap) {
            assert.equal(
              "error" in out && out.error._tag === "AcpRequestError" && out.error.code === -32601,
              true,
            );
          } else {
            if (!("line" in out)) return assert.fail("expected deleteSession request line");
            const req = yield* decodeDeleteSession(out.line);
            yield* Queue.offer(
              d.input,
              yield* encodeJsonl(jsonRpcResponse(Schema.Unknown), {
                jsonrpc: "2.0",
                id: req.id,
                result: {},
              }),
            );
            assert.deepEqual(yield* Fiber.join(delF), {});
          }
        }
      }),
  );

  it.effect(
    "isolates handler defects, routes parallel ids and Grok/v2 idle-error batches, and handles MCP-over-ACP + notices",
    () =>
      Effect.gen(function* () {
        const errorLogs = yield* Queue.unbounded<string>();
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const acp = yield* AcpClient.make(stdio).pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Error") Queue.offerUnsafe(errorLogs, String([message].flat()[0]));
              }),
            ]),
          ),
        );
        const bug = () => Effect.die(new Error("boom"));
        yield* acp.handleRequestPermission(bug);
        yield* acp.handleExtRequest("x/dies", Schema.Unknown, bug);
        yield* acp.handleExtNotification("x/ndies", Schema.Unknown, bug);
        yield* acp.handleSessionUpdate(bug);
        const seen = yield* Queue.unbounded<string>();
        yield* acp.handleSessionUpdate((n) => Queue.offer(seen, n.sessionId).pipe(Effect.asVoid));
        yield* acp.handleExtRequest("x/test", Schema.Struct({ hello: Schema.String }), () =>
          Effect.succeed({ ok: true }),
        );
        const next = <A>(q: Queue.Dequeue<A>) =>
          TestClock.withLive(Queue.take(q).pipe(Effect.timeout("2 seconds")));
        yield* Queue.offer(
          input,
          yield* encodeJsonl(PermReq, {
            jsonrpc: "2.0",
            id: "p1",
            method: "session/request_permission",
            params: {
              sessionId: "s",
              title: "T",
              subject: { type: "tool_call", toolCall: { toolCallId: "t1", title: "T" } },
              options: [{ optionId: "a", name: "A", kind: "allow_once" }],
            },
            headers: [],
          }),
        );
        assert.equal((yield* next(output).pipe(Effect.flatMap(decodeDieRes))).id, "p1");
        yield* Queue.offer(
          input,
          yield* encodeJsonl(jsonRpcRequest("x/dies", Schema.Unknown), {
            jsonrpc: "2.0",
            id: "e1",
            method: "x/dies",
            params: {},
            headers: [],
          }),
        );
        assert.equal((yield* next(output).pipe(Effect.flatMap(decodeErrRes))).id, "e1");
        yield* Queue.offer(
          input,
          yield* encodeJsonl(jsonRpcNotification("x/ndies", Schema.Unknown), {
            jsonrpc: "2.0",
            method: "x/ndies",
            params: {},
          }),
        );
        yield* Queue.offer(
          input,
          yield* encodeJsonl(UpdateNote, {
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "s1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "hi" },
              },
            },
          }),
        );
        assert.equal(yield* next(seen), "s1");
        yield* Queue.offer(
          input,
          yield* encodeJsonl(ExtReq, {
            jsonrpc: "2.0",
            id: "e2",
            method: "x/test",
            params: { hello: "w" },
            headers: [],
          }),
        );
        assert.deepEqual((yield* next(output).pipe(Effect.flatMap(decodeExtRes))).result, {
          ok: true,
        });

        const p = yield* makeInMemoryStdio();
        const pa = yield* AcpClient.make(p.stdio);
        const ids: string[] = [];
        yield* pa.handleRequestPermission((_r, c) =>
          Effect.sync(() => void ids.push(String(c.requestId))).pipe(
            Effect.as({ outcome: { outcome: "selected", optionId: "allow" } } as const),
          ),
        );
        yield* Queue.offer(
          p.input,
          concat(
            yield* Effect.forEach(["pa", "pb"], (id) =>
              encodeJsonl(PermReq, {
                jsonrpc: "2.0",
                id,
                method: "session/request_permission",
                params: {
                  sessionId: "s",
                  title: "T",
                  subject: { type: "tool_call", toolCall: { toolCallId: "shared", title: "T" } },
                  options: [{ optionId: "allow", name: "A", kind: "allow_once" }],
                },
                headers: [],
              }),
            ),
          ),
        );
        assert.deepEqual(
          [
            (yield* Queue.take(p.output).pipe(Effect.flatMap(decodePermRes))).id,
            (yield* Queue.take(p.output).pipe(Effect.flatMap(decodePermRes))).id,
          ].toSorted(),
          ["pa", "pb"],
        );

        const g = yield* makeInMemoryStdio();
        const ga = yield* AcpClient.make(g.stdio);
        const pf = yield* ga.agent
          .prompt({ sessionId: "g1", prompt: [{ type: "text", text: "ls" }] })
          .pipe(Effect.forkScoped);
        const pr = yield* decodePrompt(yield* Queue.take(g.output));
        yield* Queue.offer(
          g.input,
          concat([
            yield* encodeJsonl(PromptRes, { jsonrpc: "2.0", id: pr.id, result: {} }),
            yield* encodeJsonl(UpdateNote, {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "g1",
                update: {
                  sessionUpdate: "state_update",
                  state: "idle",
                  stopReason: "end_turn",
                  _meta: { promptId: "p1" },
                },
              },
            }),
          ]),
        );
        assert.deepEqual(yield* Fiber.join(pf), {
          stopReason: "end_turn",
          _meta: { promptId: "p1" },
        });

        const ef = yield* ga.agent
          .prompt({ sessionId: "e1", prompt: [{ type: "text", text: "hi" }] })
          .pipe(Effect.forkScoped);
        const er = yield* decodePrompt(yield* Queue.take(g.output));
        yield* Queue.offer(
          g.input,
          concat([
            yield* encodeJsonl(jsonRpcResponse(Schema.Unknown), {
              jsonrpc: "2.0",
              id: er.id,
              result: { messageId: "u1" },
            }),
            yield* encodeJsonl(UpdateNote, {
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "e1",
                update: {
                  sessionUpdate: "state_update",
                  state: "idle",
                  stopReason: "error",
                  error: { code: -32000, message: "Missing auth" },
                },
              },
            }),
          ]),
        );
        assert.deepEqual(yield* Fiber.join(ef), {
          stopReason: "error",
          error: { code: -32000, message: "Missing auth" },
        });

        const m = yield* spawnMock({ ACP_MOCK_MCP_OVER_ACP: "1" });
        const calls: string[] = [];
        yield* Effect.gen(function* () {
          const ma = yield* AcpClient.AcpClient;
          yield* ma.handleRequestPermission(() =>
            Effect.succeed({ outcome: { outcome: "selected", optionId: "allow" } }),
          );
          yield* ma.handleElicitation(() => Effect.succeed({ action: "decline" }));
          yield* ma.handleExtRequest(
            "x/typed_request",
            Schema.Struct({ message: Schema.String }),
            () => Effect.succeed({ ok: true }),
          );
          yield* ma.handleExtNotification(
            "x/typed_notification",
            Schema.Struct({ count: Schema.Number }),
            () => Effect.void,
          );
          yield* ma.handleMcpConnect(() =>
            Effect.sync(() => void calls.push("connect")).pipe(Effect.as({ connectionId: "c1" })),
          );
          yield* ma.handleMcpMessage(() =>
            Effect.sync(() => void calls.push("message")).pipe(Effect.as({ tools: [] })),
          );
          yield* ma.handleMcpNotification(() => Effect.sync(() => void calls.push("notification")));
          yield* ma.handleMcpDisconnect(() =>
            Effect.sync(() => void calls.push("disconnect")).pipe(Effect.as({})),
          );
          yield* ma.agent.initialize({
            protocolVersion: 2,
            clientCapabilities: { elicitation: { form: {} } },
            clientInfo: { name: "t", version: "0" },
          });
          const s = yield* ma.agent.createSession({ cwd: process.cwd(), mcpServers: [] });
          yield* ma.agent.prompt({
            sessionId: s.sessionId,
            prompt: [{ type: "text", text: "mcp" }],
          });
        }).pipe(Effect.provide(AcpClient.layerChildProcess(m)));
        assert.deepEqual(calls, ["connect", "message", "notification", "disconnect"]);

        const n = yield* makeInMemoryStdio();
        const na = yield* AcpClient.make(n.stdio);
        const nf = yield* na.agent
          .initialize({ protocolVersion: 1, clientCapabilities: { session: { notices: {} } } })
          .pipe(Effect.forkScoped);
        const nr = yield* Queue.take(n.output).pipe(Effect.flatMap(decodeInitV1));
        yield* Queue.offer(
          n.input,
          yield* encodeJsonl(InitResV1, {
            jsonrpc: "2.0",
            id: nr.id,
            result: { protocolVersion: 1 },
          }),
        );
        yield* Fiber.join(nf);
        const validNotice = {
          sessionUpdate: "notice",
          severity: "warning",
          title: "MCP down",
          description: "Continuing.",
        } as const;
        const untitled = { sessionUpdate: "notice", severity: "info" } as const;
        for (const u of [
          validNotice,
          untitled,
          { sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed", name: null },
        ]) {
          yield* Queue.offer(
            n.input,
            yield* encodeJsonl(UpdateNote, {
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: "s1", update: u },
            }),
          );
        }
        const notes = yield* na.raw.notifications.pipe(Stream.take(3), Stream.runCollect);
        assert.deepEqual(
          Array.from(notes, (e) => (e._tag === "SessionUpdate" ? e.params.update : undefined)),
          [
            validNotice,
            { sessionUpdate: "_che_unknown", originalSessionUpdate: "notice", raw: untitled },
            { sessionUpdate: "tool_call_update", toolCallId: "c", status: "completed" },
          ],
        );
      }),
  );
});

it.effect.each(["accept", "decline"] as const)(
  "returns flat %s elicitation action and preserves legacy response",
  (action) =>
    Effect.gen(function* () {
      const form = {
        sessionId: "s1",
        mode: "form" as const,
        message: "Continue?",
        requestedSchema: {
          type: "object" as const,
          properties: { choice: { type: "string" as const } },
          required: ["choice"],
        },
      };
      for (const method of ["elicitation/create", "session/elicitation"]) {
        const { stdio, input, output } = yield* makeInMemoryStdio();
        const acp = yield* AcpClient.make(stdio);
        const answer = action === "accept" ? { action, content: { choice: "yes" } } : { action };
        yield* acp.handleElicitation(() => Effect.succeed({ ...answer, _meta: { trace: "f" } }));
        yield* Queue.offer(
          input,
          yield* encodeJsonl(jsonRpcRequest(method, AcpSchema.CreateElicitationRequest), {
            jsonrpc: "2.0",
            id: 71,
            headers: [],
            method,
            params: form,
          }),
        );
        const wire = yield* decodeUnknownJson(yield* Queue.take(output));
        assert.deepEqual(wire, {
          jsonrpc: "2.0",
          id: 71,
          result:
            method === "elicitation/create"
              ? { ...answer, _meta: { trace: "f" } }
              : { action: answer, _meta: { trace: "f" } },
        });
      }
    }),
);
