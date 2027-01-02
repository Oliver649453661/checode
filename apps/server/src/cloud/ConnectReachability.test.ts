import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as RelayClient from "@cheche/shared/relayClient";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as RelayClientLedger from "./RelayClientLedger.ts";
import { CLOUD_ENDPOINT_RUNTIME_CONFIG } from "./config.ts";
import { describe, expect, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import { classifyReachability, type ReachabilityFacts } from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";

const checkedAt = "2026-10-19T00:00:00.000Z";
const connected = {
  pid: 1,
  readyConnections: 4,
  hostname: "env.example.test",
  origin: null,
  protocol: "quic",
};
const facts = (overrides: Partial<ReachabilityFacts>): ReachabilityFacts => ({
  managedTunnelConfigured: true,
  connector: connected,
  endpoint: null,
  edgeReachable: null,
  exitNode: null,
  ...overrides,
});

describe("classifyReachability", () => {
  it.each([
    [{ kind: "status", status: 502 }, "origin_unreachable"],
    [{ kind: "network_error" }, "timeout"],
  ] as const)("maps endpoint result %o to %s", (endpoint, cause) => {
    expect(classifyReachability(facts({ endpoint, edgeReachable: true }), checkedAt)).toMatchObject(
      { status: "unreachable", cause },
    );
  });
});

const reachabilityLayer = (
  http: Layer.Layer<HttpClient.HttpClient>,
  restartConnector: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]["restartConnector"],
) =>
  ConnectReachability.layer.pipe(
    Layer.provide(
      Layer.effect(
        ManagedEndpointRuntime.CloudManagedEndpointRuntime,
        Effect.gen(function* () {
          const { baseDir } = yield* ServerConfig.ServerConfig;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          yield* secrets.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, new TextEncoder().encode("configured"));
          const runtime = yield* ManagedEndpointRuntime.make.pipe(
            Effect.provide(RelayClient.layerCloudflared({ baseDir })),
          );
          return { ...runtime, inspectConnector: Effect.succeed(connected), restartConnector };
        }),
      ),
    ),
    Layer.provide([
      http,
      ManagedPolicy.layerTest(),
      RelayClientLedger.layerTest,
      ServerSecretStore.layer,
    ]),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "che-reachability-" })),
    Layer.provide([NodeServices.layer, NodeCrypto.layer]),
  );

describe("ConnectReachability stale connector recovery", () => {
  it.effect("restarts cloudflared when Cloudflare has no connector but it reports ready", () =>
    Effect.gen(function* () {
      const restarts = yield* Queue.unbounded<number>();
      // Cloudflare answers 530 while cloudflared still reports four ready connections.
      let status = 530;
      let errorCode = 1033;
      const layer = reachabilityLayer(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const response =
                request.headers.accept === "application/json"
                  ? Response.json({ status, error_code: errorCode }, { status })
                  : new Response("<h1>Tunnel error</h1>", { status });
              return HttpClientResponse.fromWeb(request, response);
            }),
          ),
        ),
        (pid, stillDead) =>
          stillDead.pipe(Effect.tap((dead) => (dead ? Queue.offer(restarts, pid) : Effect.void))),
      );
      // The scheduled checks run in the layer's scope, so the assertions run inside it.
      yield* Effect.gen(function* () {
        const reachability = yield* ConnectReachability.ConnectReachability;

        // The first sighting schedules its own confirming check two minutes later.
        expect(yield* reachability.check).toMatchObject({ cause: "no_connector" });
        yield* TestClock.adjust(Duration.minutes(1));
        expect(yield* Queue.size(restarts)).toBe(0);
        yield* TestClock.adjust(Duration.minutes(1));
        expect(yield* Queue.take(restarts)).toBe(connected.pid);

        // A restart that did not help doubles the wait.
        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Queue.size(restarts)).toBe(0);
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Queue.take(restarts)).toBe(connected.pid);

        // Reaching the endpoint resets the wait, and a 530 for a broken DNS record is left alone.
        status = 200;
        expect(yield* reachability.check).toMatchObject({ status: "reachable" });
        status = 530;
        errorCode = 1016;
        expect(yield* reachability.check).toMatchObject({ cause: "dns_failed" });
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Queue.size(restarts)).toBe(0);

        errorCode = 1033;
        yield* reachability.check;
        yield* TestClock.adjust(Duration.minutes(2));
        expect(yield* Queue.take(restarts)).toBe(connected.pid);
      }).pipe(Effect.provide(layer));
    }),
  );
});

describe("ConnectReachability endpoint probe", () => {
  it.effect("reports a redirect as the endpoint's answer without following it", () =>
    Effect.gen(function* () {
      // Following the redirect would reach a host that answers 200.
      const fetch: typeof globalThis.fetch = async (_url, init) => {
        return init?.redirect === "manual"
          ? new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } })
          : new Response("{}", { status: 200 });
      };
      const result = yield* ConnectReachability.ConnectReachability.use(
        (reachability) => reachability.check,
      ).pipe(
        Effect.provide(reachabilityLayer(FetchHttpClient.layer, () => Effect.succeed(false))),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      expect(result.status).not.toBe("reachable");
    }),
  );
});
