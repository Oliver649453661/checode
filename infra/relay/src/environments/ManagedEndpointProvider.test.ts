import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as RelayConfiguration from "../Config.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";
import * as ManagedTunnelLimits from "./ManagedTunnelLimits.ts";

const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("pk"),
    bundleId: "com.cheche.checode.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "che-code-relay",
  cloudMintPrivateKey: Redacted.make("cloud-pk"),
  cloudMintPublicKey: "cloud-pub",
  managedEndpointBaseDomain: "checode.test",
  managedEndpointNamespace: "dev_julius",
});
const HASHES: Record<string, string> = {
  "user_ABC:env_ABC": "d101ac68108a423e",
  "user_ABC:env_shared": "d7e6356aaf8863aa",
  "user_DEF:env_shared": "a2fc84ac1b8c1c35",
};
const hostOf = (env: string, user = "user_ABC") =>
  `dev-julius-${HASHES[`${user}:${env}`]}.checode.test`;
const tunnelOf = (env: string, user = "user_ABC") =>
  `checoderelay-managedendpoint-dev-julius-${HASHES[`${user}:${env}`]}`;
const keyOf = (i: { readonly userId: string; readonly environmentId: string }) =>
  `${i.userId}:${i.environmentId}`;
const activeErr = (tunnelId: string) =>
  new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
    operation: "delete",
    tunnelId,
    cause: { _tag: "BadRequest", code: 1022, message: "This tunnel has active connections." },
  });

function makeTunnels(
  calls: string[] = [],
  opts?: { readonly persistent?: boolean; readonly status?: "healthy" | "down" },
) {
  let tunnel: { readonly id: string; readonly name: string } | null = null;
  let cfg: {
    readonly ingress: ReadonlyArray<{
      readonly hostname?: string;
      readonly path?: string;
      readonly service: string;
    }>;
  } = { ingress: [] };
  return ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
    get: (id) =>
      Effect.suspend(() => {
        calls.push("get");
        return opts?.persistent && tunnel === null
          ? Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                operation: "get",
                tunnelId: id,
                cause: { _tag: "NotFound" },
              }),
            )
          : Effect.succeed({
              id,
              name: tunnel?.name ?? "managed-tunnel",
              status: opts?.status ?? "down",
              connsInactiveAt: opts?.status === "healthy" ? null : "2026-06-01T00:00:00.000Z",
            });
      }),
    list: () =>
      Effect.sync(() => {
        calls.push("list");
        return { result: opts?.persistent && tunnel ? [tunnel] : [] };
      }),
    create: (r) =>
      Effect.sync(() => {
        calls.push("create");
        tunnel = { id: "tunnel-id", name: r.name };
        return tunnel;
      }),
    putConfiguration: (_id, c) =>
      Effect.sync(() => {
        calls.push("putConfiguration");
        cfg = c;
      }),
    getConfiguration: () =>
      Effect.sync(() => {
        calls.push("getConfiguration");
        return cfg;
      }),
    getToken: () =>
      Effect.sync(() => {
        calls.push("getToken");
        return "connector-token";
      }),
    delete: () =>
      Effect.sync(() => {
        calls.push("delete");
        tunnel = null;
      }),
    disconnect: () =>
      Effect.sync(() => {
        calls.push("disconnect");
      }),
  });
}

function makeDns(calls: string[] = []) {
  let records: Array<{ readonly id: string }> = [];
  return ManagedEndpointProvider.ManagedEndpointDnsClient.of({
    listRecords: () =>
      Effect.sync(() => {
        calls.push("listRecords");
        return records;
      }),
    createRecord: () =>
      Effect.sync(() => {
        calls.push("createRecord");
        const r = { id: "rec-1" };
        records = [r];
        return r;
      }),
    updateRecord: (id, r) =>
      Effect.gen(function* () {
        calls.push("updateRecord");
        if (!records.some((x) => x.id === id))
          return yield* new ManagedEndpointProvider.ManagedEndpointDnsClientError({
            operation: "update-record",
            hostname: r.name,
            dnsRecordId: id,
            cause: { _tag: "NotFound", dnsRecordId: id },
          });
      }),
    deleteRecord: (id) =>
      Effect.sync(() => {
        calls.push("deleteRecord");
        records = records.filter((x) => x.id !== id);
      }),
  });
}

function makeAllocations(calls: string[] = []) {
  const map = new Map<string, ManagedEndpointAllocations.ManagedEndpointAllocation>();
  let seq = 0;
  const bump = (
    k: string,
    fn: (
      a: ManagedEndpointAllocations.ManagedEndpointAllocation,
    ) => ManagedEndpointAllocations.ManagedEndpointAllocation,
  ) => {
    const a = map.get(k);
    if (a) map.set(k, { ...fn(a), generation: a.generation + 1, updatedAt: `g-${++seq}` });
  };
  return ManagedEndpointAllocations.ManagedEndpointAllocations.of({
    getByTunnelName: () => Effect.die("unused"),
    get: (i) =>
      Effect.sync(() => {
        calls.push("get");
        return map.get(keyOf(i)) ?? null;
      }),
    reserve: (i) =>
      Effect.sync(() => {
        calls.push("reserve");
        const a = map.get(keyOf(i)) ?? {
          ...i,
          tunnelId: null,
          dnsRecordId: null,
          readyAt: null,
          origin: null,
          updatedAt: `g-${++seq}`,
          generation: 0,
          tunnelReleasedAt: null,
        };
        map.set(keyOf(i), a);
        return a;
      }),
    recordTunnel: (i) =>
      Effect.sync(() => {
        calls.push("recordTunnel");
        const c = map.get(keyOf(i));
        if (c?.generation !== i.generation) return null;
        bump(keyOf(i), (a) => ({
          ...a,
          tunnelId: i.tunnelId,
          tunnelReleasedAt: null,
          readyAt: a.tunnelId === i.tunnelId ? a.readyAt : null,
        }));
        return map.get(keyOf(i))!.generation;
      }),
    recordDns: (i) =>
      Effect.sync(() => {
        calls.push("recordDns");
        const c = map.get(keyOf(i));
        if (c?.generation !== i.generation || c.tunnelId !== i.tunnelId) return null;
        bump(keyOf(i), (a) => ({ ...a, dnsRecordId: i.dnsRecordId }));
        return map.get(keyOf(i))!.generation;
      }),
    markReady: (i) =>
      Effect.sync(() => {
        calls.push("markReady");
        const c = map.get(keyOf(i));
        if (c?.generation !== i.generation || c.tunnelId !== i.tunnelId) return false;
        bump(keyOf(i), (a) => ({ ...a, readyAt: "2026-06-02T00:00:00.000Z", origin: i.origin }));
        return true;
      }),
    enableRecovery: () => Effect.succeed(true),
    listByTunnelNames: () => Effect.succeed([]),
    claimRelease: (i) =>
      Effect.sync(() => {
        calls.push("claimRelease");
        const c = map.get(keyOf(i));
        if (!c || c.tunnelId !== i.tunnelId || c.generation !== i.generation) return null;
        bump(keyOf(i), (a) => ({
          ...a,
          ...(i.markReleased ? { tunnelReleasedAt: "2026-06-02T00:00:00.000Z" } : {}),
        }));
        return map.get(keyOf(i))!.generation;
      }),
    withClaimedTunnel: (i, e) =>
      Effect.suspend(() => {
        const c = map.get(keyOf(i));
        return c?.tunnelId === i.tunnelId && c.generation === i.generation
          ? e.pipe(
              Effect.asSome,
              Effect.onError(() => Effect.sync(() => void map.set(keyOf(i), c))),
            )
          : Effect.succeedNone;
      }),
    claimDeprovision: (i) =>
      Effect.sync(() => {
        calls.push("claimDeprovision");
        const c = map.get(keyOf(i));
        if (!c || c.generation !== i.generation) return null;
        bump(keyOf(i), (a) => a);
        return map.get(keyOf(i))!.generation;
      }),
    removeClaimed: (i) =>
      Effect.sync(() => {
        calls.push("removeClaimed");
        if (map.get(keyOf(i))?.generation !== i.generation) return false;
        return map.delete(keyOf(i));
      }),
  });
}

const layerProvider = (
  tunnels = makeTunnels(),
  dns = makeDns(),
  allocations = makeAllocations(),
  limitErr: ManagedTunnelLimits.ManagedTunnelLimitExceeded | null = null,
) =>
  ManagedEndpointProvider.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provide(RelayConfiguration.layer(config)),
    Layer.provide(ManagedEndpointProvider.layerTunnelClient(tunnels)),
    Layer.provide(ManagedEndpointProvider.layerDnsClient(dns)),
    Layer.provide(
      Layer.succeed(ManagedEndpointAllocations.ManagedEndpointAllocations, allocations),
    ),
    Layer.provide(
      Layer.succeed(ManagedTunnelLimits.ManagedTunnelLimits, {
        withCapacity: (_i, r) => (limitErr ? Effect.fail(limitErr) : r),
        getQuota: () => Effect.die("unused"),
      }),
    ),
  );

const KEY = { userId: "user_ABC", environmentId: "env_ABC" } as const;
const ORIGIN = { localHttpHost: "127.0.0.1", localHttpPort: 3773 } as const;

describe("ManagedEndpointProvider", () => {
  it.effect(
    "provisions, enforces limits and loopback origins, checkpoints retries, and scopes by user",
    () =>
      Effect.gen(function* () {
        const tc: string[] = [];
        const dc: string[] = [];
        const ac: string[] = [];
        yield* Effect.gen(function* () {
          const p = yield* ManagedEndpointProvider.ManagedEndpointProvider;
          const first = yield* p.provision({ ...KEY, origin: ORIGIN });
          expect(first.endpoint.httpBaseUrl).toBe(`https://${hostOf("env_ABC")}/`);
          expect(first.runtime.tunnelName).toBe(tunnelOf("env_ABC"));
          expect(tc).toEqual(["list", "create", "putConfiguration", "getToken"]);
          expect(dc).toEqual(["listRecords", "createRecord"]);
          expect(ac).toEqual(["reserve", "recordTunnel", "recordDns", "markReady"]);

          yield* p.provision({ ...KEY, origin: ORIGIN });
          expect(tc.slice(4)).toEqual(["list", "putConfiguration", "getToken"]);
          expect(dc.slice(2)).toEqual(["updateRecord"]);

          tc.length = 0;
          dc.length = 0;
          ac.length = 0;
          expect(yield* p.provision({ ...KEY, origin: ORIGIN, reuseReadyTunnel: true })).toEqual(
            first,
          );
          expect([tc, dc, ac]).toEqual([["get", "getToken"], [], ["reserve"]]);

          const nonLoopback = yield* Effect.flip(
            p.provision({ ...KEY, origin: { localHttpHost: "192.168.1.10", localHttpPort: 3773 } }),
          );
          expect(nonLoopback).toMatchObject({ _tag: "ManagedEndpointOriginNotAllowed" });
          expect(dc).toEqual([]);
        }).pipe(
          Effect.provide(
            layerProvider(makeTunnels(tc, { persistent: true }), makeDns(dc), makeAllocations(ac)),
          ),
        );

        const limCalls: string[] = [];
        const exceeded = new ManagedTunnelLimits.ManagedTunnelLimitExceeded({
          userId: "user_ABC",
          environmentId: "env_ABC",
          maxTunnels: 10,
          activeTunnels: 10,
        });
        expect(
          yield* Effect.flip(
            Effect.flatMap(ManagedEndpointProvider.ManagedEndpointProvider, (p) =>
              p.provision({ ...KEY, origin: ORIGIN }),
            ).pipe(
              Effect.provide(
                layerProvider(makeTunnels(limCalls), makeDns(), makeAllocations(), exceeded),
              ),
            ),
          ),
        ).toBe(exceeded);
        expect(limCalls).toEqual([]);

        const scoped: unknown[] = [];
        yield* Effect.gen(function* () {
          const p = yield* ManagedEndpointProvider.ManagedEndpointProvider;
          yield* p.provision({ userId: "user_ABC", environmentId: "env_shared", origin: ORIGIN });
          yield* p.provision({ userId: "user_DEF", environmentId: "env_shared", origin: ORIGIN });
        }).pipe(
          Effect.provide(
            layerProvider({
              ...makeTunnels(),
              list: (r) =>
                Effect.sync(() => {
                  scoped.push(r);
                  return { result: [] };
                }),
            }),
          ),
        );
        expect(scoped).toEqual([
          { name: tunnelOf("env_shared", "user_ABC"), isDeleted: false },
          { name: tunnelOf("env_shared", "user_DEF"), isDeleted: false },
        ]);
      }),
  );

  it.effect(
    "guards concurrent relink/release, updates ingress, handles active connectors, and treats NotFound as deleted",
    () =>
      Effect.gen(function* () {
        const tc: string[] = [];
        const dc: string[] = [];
        const allocations = makeAllocations();
        yield* Effect.gen(function* () {
          const p = yield* ManagedEndpointProvider.ManagedEndpointProvider;
          const provisioned = yield* p.provision({ ...KEY, origin: ORIGIN });
          const staleTarget = (yield* p.prepareDeprovision(KEY))!;
          yield* p.provision({ ...KEY, origin: ORIGIN });
          const [tn, dn] = [tc.length, dc.length];
          yield* p.deprovision({ ...KEY, target: staleTarget });
          expect([tc.length, dc.length]).toEqual([tn, dn]);

          tc.length = 0;
          expect(
            yield* p.reconcileOrigin({
              ...KEY,
              tunnelId: provisioned.runtime.tunnelId!,
              origin: { localHttpHost: "127.0.0.1", localHttpPort: 4884 },
              endpoint: provisioned.endpoint,
            }),
          ).toBe("ready");
          expect(tc).toEqual(["get", "putConfiguration"]);

          expect(yield* p.release({ ...KEY, markReleased: true })).toBe(true);
          expect((yield* allocations.get(KEY))?.tunnelReleasedAt).not.toBeNull();
          expect(
            yield* p.reconcileOrigin({
              ...KEY,
              tunnelId: provisioned.runtime.tunnelId!,
              origin: ORIGIN,
              endpoint: provisioned.endpoint,
            }),
          ).toBe("recovery_required");
        }).pipe(
          Effect.provide(
            layerProvider(makeTunnels(tc, { persistent: true }), makeDns(dc), allocations),
          ),
        );

        // Healthy tunnel and active connectors block unforced release/deprovision; forceDisconnect succeeds.
        const hCalls: string[] = [];
        expect(
          yield* Effect.gen(function* () {
            const p = yield* ManagedEndpointProvider.ManagedEndpointProvider;
            yield* p.provision({ ...KEY, origin: ORIGIN });
            return yield* p.release({
              ...KEY,
              expectedTunnelId: "tunnel-id",
              expectedStatus: "down",
              expectedInactiveBefore: "2026-06-01T00:05:00.000Z",
            });
          }).pipe(
            Effect.provide(
              layerProvider(makeTunnels(hCalls, { persistent: true, status: "healthy" })),
            ),
          ),
        ).toBe(false);
        expect(hCalls).not.toContain("delete");

        const fCalls: string[] = [];
        const fBase = makeTunnels(fCalls, { persistent: true });
        let connected = true;
        const fAllocs = makeAllocations();
        yield* Effect.gen(function* () {
          const p = yield* ManagedEndpointProvider.ManagedEndpointProvider;
          yield* p.provision({ ...KEY, origin: ORIGIN });
          expect(
            yield* p
              .release({ ...KEY, markReleased: true })
              .pipe(Effect.orElseSucceed(() => false)),
          ).toBe(false);
          expect((yield* Effect.flip(p.deprovision(KEY))).stage).toBe("delete-tunnel");
          expect(fCalls).not.toContain("disconnect");
          expect(yield* p.deprovision({ ...KEY, forceDisconnect: true })).toBe(true);
          expect(yield* fAllocs.get(KEY)).toBeNull();
        }).pipe(
          Effect.provide(
            layerProvider(
              {
                ...fBase,
                delete: (id) => (connected ? Effect.fail(activeErr(id)) : fBase.delete(id)),
                disconnect: (id) =>
                  fBase.disconnect(id).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        connected = false;
                      }),
                    ),
                  ),
              },
              makeDns(),
              fAllocs,
            ),
          ),
        );

        // NotFound during delete still removes allocation.
        const nfAllocs = makeAllocations();
        yield* Effect.gen(function* () {
          const p = yield* ManagedEndpointProvider.ManagedEndpointProvider;
          yield* p.provision({ ...KEY, origin: ORIGIN });
          yield* p.deprovision(KEY);
          expect(yield* nfAllocs.get(KEY)).toBeNull();
        }).pipe(
          Effect.provide(
            layerProvider(
              {
                ...makeTunnels(),
                delete: (id) =>
                  Effect.fail(
                    new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                      operation: "delete",
                      tunnelId: id,
                      cause: { _tag: "NotFound" },
                    }),
                  ),
              },
              {
                ...makeDns(),
                deleteRecord: (id) =>
                  Effect.fail(
                    new ManagedEndpointProvider.ManagedEndpointDnsClientError({
                      operation: "delete-record",
                      dnsRecordId: id,
                      cause: { _tag: "NotFound" },
                    }),
                  ),
              },
              nfAllocs,
            ),
          ),
        );
      }),
  );
});
