import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { AuthOrchestrationReadScope, AuthTerminalOperateScope } from "@cheche/contracts";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { layerEnvironmentAuth } from "../peer/PeerLinks.testkit.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

const listen = (onConnection: (socket: NodeNet.Socket) => void) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeNet.Server; sockets: Set<NodeNet.Socket> }>((resolve) => {
          const sockets = new Set<NodeNet.Socket>();
          const server = NodeNet.createServer((socket) => {
            sockets.add(socket);
            onConnection(socket);
          });
          server.listen(0, "127.0.0.1", () => resolve({ server, sockets }));
        }),
    ),
    ({ server, sockets }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => resolve());
          }),
      ),
  ).pipe(Effect.map(({ server }) => ({ port: (server.address() as NodeNet.AddressInfo).port })));

const serveTunnel = Effect.fnUntraced(function* (
  mode: "operator" | "reader" | "setting" | "policy" = "operator",
) {
  const services = yield* Layer.build(
    HttpRouter.serve(PreviewTunnel.routeLayer, { disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provide(PreviewTunnel.layer),
      Layer.provideMerge(
        ServerSettings.layer.pipe(
          Layer.provide(
            ManagedPolicy.layerTest(
              mode === "policy"
                ? { schemaVersion: 1, organization: "Example", limits: { previewTunnel: false } }
                : undefined,
            ),
          ),
          Layer.provide(Sqlite.layerMemory),
        ),
      ),
      Layer.provideMerge(layerEnvironmentAuth("che-preview-tunnel-")),
    ),
  );
  const settings = Context.get(services, ServerSettings.ServerSettingsService);
  yield* settings.updateSettings({ enablePreviewTunnel: mode !== "setting" });
  const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
  const session = yield* auth.issueSession({
    scopes:
      mode === "reader"
        ? [AuthOrchestrationReadScope]
        : [AuthOrchestrationReadScope, AuthTerminalOperateScope],
  });
  const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
  const origin = new URL(
    HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
  );
  return {
    port: Number(origin.port),
    revoke: auth.revokeSession(session.sessionId),
    disable: settings.updateSettings({ enablePreviewTunnel: false }),
    open: (port: number) =>
      openTunnel(
        `ws://${origin.host}/api/preview/tunnel?port=${port}&wsTicket=${encodeURIComponent(Redacted.value(ticket))}`,
      ),
  };
});

const openTunnel = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(url)),
    (socket) => Effect.sync(() => socket.terminate()),
  );

const refusal = (client: NodeWS.WebSocket) =>
  Effect.promise(
    () =>
      new Promise<{ status: number | undefined; portRefused: boolean; disabled: boolean }>(
        (resolve, reject) => {
          client.on("unexpected-response", (_request, response) =>
            resolve({
              status: response.statusCode,
              portRefused:
                response.headers[PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER] !== undefined,
              disabled:
                response.headers[PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER] !== undefined,
            }),
          );
          client.on("open", () => reject(new Error("tunnel opened")));
          client.on("error", reject);
        },
      ),
  );

it.effect("pipes bytes both ways between the WebSocket and the loopback port", () =>
  Effect.gen(function* () {
    const upstreamReceived: number[] = [];
    const upstream = yield* listen((socket) => {
      socket.write(Uint8Array.of(0x10, 0x11));
      socket.on("data", (chunk) => {
        upstreamReceived.push(...chunk);
        socket.write(Buffer.concat([Uint8Array.of(0xee), chunk]));
      });
    });
    const tunnel = yield* serveTunnel();
    const client = yield* tunnel.open(upstream.port);
    const clientReceived: number[] = [];
    const done = Promise.withResolvers<void>();
    client.on("error", done.reject);
    client.on("message", (data: Buffer) => {
      clientReceived.push(...data);
      if (clientReceived.length === 2) client.send(Uint8Array.of(0x01, 0x02, 0x03));
      if (clientReceived.length === 6) done.resolve();
    });
    yield* Effect.promise(() => done.promise);
    expect(upstreamReceived).toEqual([0x01, 0x02, 0x03]);
    expect(clientReceived).toEqual([0x10, 0x11, 0xee, 0x01, 0x02, 0x03]);
  }),
);

it.effect.each(["self", "reader", "setting", "policy"] as const)(
  "refuses %s before dialling",
  (mode) =>
    Effect.gen(function* () {
      let dialled = 0;
      const countDial = (socket: NodeNet.Socket) => {
        dialled++;
        socket.destroy();
      };
      const listed = yield* listen(countDial);
      const tunnel = yield* serveTunnel(mode === "self" ? "operator" : mode);
      const client = yield* tunnel.open(mode === "self" ? tunnel.port : listed.port);
      expect(yield* refusal(client)).toEqual({
        status: 403,
        portRefused: mode === "self",
        disabled: mode === "setting" || mode === "policy",
      });
      expect(dialled).toBe(0);
    }),
);

it.effect.each(["revoke", "disable"] as const)(
  "closes both ends of an open tunnel on %s",
  (action) =>
    Effect.gen(function* () {
      const upstreamClosed = Promise.withResolvers<void>();
      const upstream = yield* listen((socket) =>
        socket.on("close", () => upstreamClosed.resolve()),
      );
      const tunnel = yield* serveTunnel();
      const client = yield* tunnel.open(upstream.port);
      yield* Effect.promise(() => new Promise((resolve) => client.once("open", resolve)));
      const clientClosed = new Promise((resolve) => client.once("close", resolve));
      yield* tunnel[action];
      yield* Effect.promise(() => Promise.all([clientClosed, upstreamClosed.promise]));
    }),
);
