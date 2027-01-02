import { expect, it } from "@effect/vitest";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Socket from "effect/socket/Socket";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  LOCAL_DEVICE_HOST_ID,
} from "@cheche/contracts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as DeviceService from "./DeviceService.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";

const auth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "che-device-proxy-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const proxy = Effect.fn("proxy")(function* (
  origin: string,
  upstream?: DeviceHost.DeviceHostReady["upstream"],
) {
  const context = yield* Layer.build(auth);
  const sessions = Context.get(context, SessionStore.SessionStore);
  const issue = Effect.fnUntraced(function* (
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
  ) {
    const { sessionId } = yield* sessions.issue({ scopes: [scope] });
    const { token } = yield* sessions.issueWebSocketToken(sessionId, { audience: "media" });
    return { token, revoke: sessions.revoke(sessionId) };
  });
  const devices = Layer.effect(
    DeviceService.DeviceService,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient;
      const run = () => Effect.die("Proxy must not execute device commands");
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin, token: "hub-token" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin,
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        run,
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        ...(upstream ? { upstream } : {}),
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "Local",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Local",
          platforms: [],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        current: Effect.succeed(ready),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Unexpected agent startup"),
        stop: Effect.void,
        stopAgent: Effect.void,
      };
      return yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));
    }),
  ).pipe(
    Layer.provide(ServerSettings.layerTest({ enableDeviceSupport: true })),
    Layer.provide(NodeCrypto.layer),
  );
  const deps = Layer.mergeAll(
    Layer.succeedContext(Context.add(context, Clock.Clock, yield* Clock.Clock)),
    devices,
  );
  const layer = DeviceHubProxy.layer.pipe(Layer.provideMerge(deps));
  return { layer, deps, issue };
});

const httpProxy = Effect.fn("httpProxy")(function* (
  options: {
    upstream?: DeviceHost.DeviceHostReady["upstream"];
    stream?: ReadableStream<Uint8Array>;
  } = {},
) {
  const { layer, issue } = yield* proxy("http://hub.test", options.upstream);
  const requests: Array<{ url: string; authorization: string | undefined }> = [];
  let finalized = 0;
  const client = HttpClient.make((request, _url, signal) =>
    Effect.sync(() => {
      requests.push({ url: request.url, authorization: request.headers.authorization });
      signal.addEventListener("abort", () => {
        finalized++;
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(options.stream ?? "frame", {
          headers: {
            "set-cookie": "upstream=1",
            "clear-site-data": '"*"',
            "content-type": "text/html",
            "content-security-policy": "script-src *",
          },
        }),
      );
    }),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    layer.pipe(Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client))),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const send = (token: string, path: string, init?: RequestInit) =>
    Effect.promise(() => {
      const url = new URL(`http://che.test/api/device-hub${path}`);
      url.searchParams.set("wsTicket", token);
      return handler(new Request(url, init));
    });
  return { requests, issue, send, finalized: () => finalized };
});

it.effect("strips credentials and unsafe response headers and releases the upstream", () =>
  Effect.gen(function* () {
    const { issue, send, requests, finalized } = yield* httpProxy();
    const { token } = yield* issue(AuthOrchestrationReadScope);
    const response = yield* send(token, "/api/devices", {
      headers: { authorization: "Bearer environment-token" },
    });
    expect(yield* Effect.promise(() => response.text())).toBe("frame");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("clear-site-data")).toBeNull();
    expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(requests).toEqual([
      { url: "http://hub.test/api/devices", authorization: "Bearer hub-token" },
    ]);
    expect(finalized()).toBe(1);
  }),
);

it.effect("terminates an open HTTP stream when its session is revoked", () =>
  Effect.gen(function* () {
    const { issue, send, finalized } = yield* httpProxy({
      stream: new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(Uint8Array.of(1)),
      }),
    });
    const { token, revoke } = yield* issue(AuthOrchestrationReadScope);
    const response = yield* send(token, "/vendor/serve-sim/helper/device/stream.avcc");
    const reader = response.body!.getReader();
    const read = Effect.promise(() => reader.read());
    expect(yield* read).toEqual({ done: false, value: Uint8Array.of(1) });
    yield* revoke;
    expect((yield* read).done).toBe(true);
    expect(finalized()).toBe(1);
  }),
);

it.effect(
  "allows viewer signalling but restricts input and tuning and never exposes shell access",
  () =>
    Effect.gen(function* () {
      const { issue, send, requests } = yield* httpProxy();
      const viewer = yield* issue(AuthOrchestrationReadScope);
      const operator = yield* issue(AuthOrchestrationOperateScope);
      const post = { method: "POST" };
      const tuning = "/vendor/serve-emu/api/stream-settings";
      const offer = "/vendor/serve-emu/webrtc/offer";
      expect((yield* send("invalid", "/api/devices")).status).toBe(401);
      expect(
        (yield* send(viewer.token, "/vendor/serve-sim/helper/ws", {
          headers: { upgrade: "websocket" },
        })).status,
      ).toBe(403);
      expect((yield* send(viewer.token, tuning, post)).status).toBe(403);
      expect((yield* send(operator.token, "/vendor/serve-sim/exec", post)).status).toBe(404);
      expect((yield* send(viewer.token, offer)).status).toBe(405);
      expect((yield* send(viewer.token, "/vendor/serve-emu/api", post)).status).toBe(405);
      expect(requests).toEqual([]);
      for (const [token, path] of [
        [viewer.token, offer],
        [operator.token, tuning],
      ] as const) {
        const response = yield* send(token, path, post);
        expect(response.status).toBe(200);
        yield* Effect.promise(() => response.text());
      }
    }),
);

it.effect("uses only the routed session credential and refuses unmatched devices", () =>
  Effect.gen(function* () {
    const { issue, send, requests } = yield* httpProxy({
      upstream: (path, search) =>
        Effect.succeed(
          path === "/vendor/serve-sim/api"
            ? {
                url: `https://session.test/api?${search}`,
                headers: { authorization: "Bearer session-token" },
                protocols: [],
              }
            : null,
        ),
    });
    const { token } = yield* issue(AuthOrchestrationReadScope);
    const response = yield* send(
      token,
      `/vendor/serve-sim/api?device=udid-1&hostId=${LOCAL_DEVICE_HOST_ID}`,
      { headers: { authorization: "Bearer environment-token" } },
    );
    expect(yield* Effect.promise(() => response.text())).toBe("frame");
    expect((yield* send(token, "/vendor/serve-sim/helper/udid-2/stream.mjpeg")).status).toBe(404);
    expect(requests).toEqual([
      { url: "https://session.test/api?device=udid-1", authorization: "Bearer session-token" },
    ]);
  }),
);

it.live("preserves binary input and admission frames through the real socket proxy", () =>
  Effect.gen(function* () {
    const hub = yield* Effect.acquireRelease(
      Effect.sync(() => new NodeWS.WebSocketServer({ port: 0 })),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              for (const client of server.clients) client.terminate();
              server.close(() => resolve());
            }),
        ),
    );
    if (!hub.address())
      yield* Effect.promise(() => new Promise<void>((resolve) => hub.once("listening", resolve)));
    const address = hub.address();
    if (typeof address !== "object" || !address) throw new Error("Missing hub port");
    const upstreamClosed = Promise.withResolvers<void>();
    hub.on("connection", (socket) => {
      socket.once("close", upstreamClosed.resolve);
      socket.send(Uint8Array.of(0x83));
      socket.on("message", (data, binary) => socket.send(data, { binary }));
    });
    const { deps, issue } = yield* proxy(`http://127.0.0.1:${address.port}`);
    const { token, revoke } = yield* issue(AuthOrchestrationOperateScope);
    const services = yield* Layer.build(
      HttpRouter.serve(DeviceHubProxy.layer, { disableListenLog: true }).pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provide(deps.pipe(Layer.provide(FetchHttpClient.layer))),
      ),
    );
    const origin = HttpServer.formatAddress(
      Context.get(services, HttpServer.HttpServer).address,
    ).replace(/^http/, "ws");
    const client = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/api/device-hub/vendor/serve-sim/helper/ws?device=test&wsTicket=${token}`,
          ),
      ),
      (socket) => Effect.sync(() => socket.close()),
    );
    client.binaryType = "arraybuffer";
    const frames: number[][] = [];
    const received = Promise.withResolvers<void>();
    client.addEventListener("error", () => received.reject(new Error("Proxy failed")));
    client.addEventListener("message", ({ data }) => {
      frames.push(Array.from(new Uint8Array(data as ArrayBuffer)));
      if (frames.length === 1) {
        client.send(Uint8Array.of(0x03, 1));
        client.send(Uint8Array.of(0x03, 2));
      } else if (frames.length === 3) received.resolve();
    });
    yield* Effect.promise(() => received.promise);
    expect(frames).toEqual([[0x83], [0x03, 1], [0x03, 2]]);

    const closed = new Promise<void>((resolve) =>
      client.addEventListener("close", () => resolve(), { once: true }),
    );
    yield* revoke;
    yield* Effect.promise(() => Promise.all([closed, upstreamClosed.promise]));
  }),
);

it.live("closes an upstream socket that is still connecting without an unhandled error", () =>
  Effect.gen(function* () {
    const dialed = Promise.withResolvers<NodeNet.Socket>();
    // Accepts the connection and never answers the WebSocket handshake.
    const hub = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<NodeNet.Server>((resolve) => {
            const server = NodeNet.createServer((socket) => dialed.resolve(socket));
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) =>
        Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    const address = hub.address();
    if (typeof address !== "object" || !address) throw new Error("Missing hub port");
    // Handshake headers, as Simlock's routes send, select the `ws` package over the global WebSocket.
    const upstream = yield* Socket.makeWebSocket(`ws://127.0.0.1:${address.port}`, {
      headers: { authorization: "Bearer test" },
    }).pipe(Effect.provide(DeviceHubProxy.upstreamWebSocketConstructor));
    const reading = yield* Effect.forkChild(
      Effect.scoped(Effect.flatMap(upstream.reader, ({ pull }) => pull)),
    );
    const connection = yield* Effect.promise(() => dialed.promise);
    const abandoned = new Promise<void>((resolve) => connection.once("close", () => resolve()));
    connection.resume();
    yield* Fiber.interrupt(reading);
    yield* Effect.promise(() => abandoned);
  }),
);
