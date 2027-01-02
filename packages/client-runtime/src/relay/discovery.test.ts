import { EnvironmentId } from "@cheche/contracts";
import {
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  type RelayClientEnvironmentRecord,
  type RelayEnvironmentStatusResponse,
} from "@cheche/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientResponse } from "effect/http";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as Connectivity from "../connection/connectivity.ts";
import { ConnectionBlockedError, type NetworkStatus } from "../connection/model.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { createRelayEnvironmentDiscoveryAtoms } from "../state/relayDiscovery.ts";
import * as RelayEnvironmentDiscovery from "./discovery.ts";
import * as ManagedRelay from "./managedRelay.ts";

const environments = [
  {
    environmentId: EnvironmentId.make("environment-1"),
    label: "Environment One",
    endpoint: {
      httpBaseUrl: "https://one.example.test",
      wsBaseUrl: "wss://one.example.test",
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-06-01T00:00:00.000Z",
  },
  {
    environmentId: EnvironmentId.make("environment-2"),
    label: "Environment Two",
    endpoint: {
      httpBaseUrl: "https://two.example.test",
      wsBaseUrl: "wss://two.example.test",
      providerKind: "cloudflare_tunnel",
    },
    linkedAt: "2026-06-01T00:00:00.000Z",
  },
] satisfies ReadonlyArray<RelayClientEnvironmentRecord>;

function status(
  environment: RelayClientEnvironmentRecord,
  value: "online" | "offline",
): RelayEnvironmentStatusResponse {
  return {
    environmentId: environment.environmentId,
    endpoint: environment.endpoint,
    status: value,
    checkedAt: "2026-06-01T00:00:00.000Z",
  };
}

function makeHarness() {
  return Effect.gen(function* () {
    const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
    const listCalls = yield* Ref.make(0);
    const listedEnvironments =
      yield* Ref.make<ReadonlyArray<RelayClientEnvironmentRecord>>(environments);
    const listFailure = yield* Ref.make<number | null>(null);
    const secondListCall = yield* Deferred.make<void>();
    const clerkToken = yield* Ref.make<string | null>("clerk-token");
    const sessionIdentity = { accountId: "account-1" };
    const wakeups = yield* SubscriptionRef.make<{
      readonly sequence: number;
      readonly reason: ConnectionWakeups.ConnectionWakeup;
    }>({
      sequence: 0,
      reason: "application-active",
    });
    const statusRequests = new Map<string, Deferred.Deferred<RelayEnvironmentStatusResponse>>();
    for (const environment of environments) {
      statusRequests.set(
        environment.environmentId,
        yield* Deferred.make<RelayEnvironmentStatusResponse>(),
      );
    }

    const httpClient = HttpClient.make((request) =>
      Effect.gen(function* () {
        const { pathname } = new URL(request.url);
        if (pathname === "/v1/client/dpop-token") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              access_token: "relay-dpop-token",
              issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
              token_type: "DPoP",
              expires_in: 1_800,
              scope: `${RelayEnvironmentStatusScope} ${RelayEnvironmentConnectScope}`,
            }),
          );
        }
        if (pathname === "/v1/environments") {
          const count = yield* Ref.updateAndGet(listCalls, (current) => current + 1);
          if (count >= 2) {
            yield* Deferred.succeed(secondListCall, undefined);
          }
          const failureStatus = yield* Ref.get(listFailure);
          if (failureStatus !== null) {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ message: "Relay request failed." }, { status: failureStatus }),
            );
          }
          return HttpClientResponse.fromWeb(
            request,
            Response.json({ environments: yield* Ref.get(listedEnvironments) }),
          );
        }
        const statusMatch = /^\/v1\/environments\/([^/]+)\/status$/u.exec(pathname);
        if (statusMatch) {
          const envId = decodeURIComponent(statusMatch[1]!);
          const response = yield* Deferred.await(statusRequests.get(envId)!);
          return HttpClientResponse.fromWeb(request, Response.json(response));
        }
        return HttpClientResponse.fromWeb(request, new Response("Not Found", { status: 404 }));
      }),
    );

    const relayLayer = ManagedRelay.layer({
      relayUrl: "https://relay.example.test",
      clientId: "che-mobile",
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(HttpClient.HttpClient, httpClient),
          Layer.succeed(
            ManagedRelay.ManagedRelayDpopSigner,
            ManagedRelay.ManagedRelayDpopSigner.of({
              thumbprint: Effect.succeed("client-thumbprint"),
              createProof: (input) => Effect.succeed(`proof:${input.url}`),
            }),
          ),
        ),
      ),
    );

    const layer = RelayEnvironmentDiscovery.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          relayLayer,
          Layer.succeed(
            ClientCapabilities.CloudSession,
            ClientCapabilities.CloudSession.of({
              identity: Ref.get(clerkToken).pipe(
                Effect.map((token) =>
                  token === null ? Option.none() : Option.some(sessionIdentity),
                ),
              ),
              clerkToken: Ref.get(clerkToken).pipe(
                Effect.filterOrFail(
                  (token) => token !== null,
                  () =>
                    new ConnectionBlockedError({
                      reason: "authentication",
                      detail: "Signed out.",
                    }),
                ),
              ),
            }),
          ),
          Layer.succeed(
            Connectivity.Connectivity,
            Connectivity.Connectivity.of({
              status: SubscriptionRef.get(networkStatus),
              changes: SubscriptionRef.changes(networkStatus),
            }),
          ),
          Layer.succeed(
            ConnectionWakeups.ConnectionWakeups,
            ConnectionWakeups.ConnectionWakeups.of({
              changes: SubscriptionRef.changes(wakeups).pipe(
                Stream.drop(1),
                Stream.map((event) => event.reason),
              ),
            }),
          ),
        ),
      ),
    );

    const resolveAllStatuses = Effect.forEach(environments, (environment) =>
      Deferred.succeed(
        statusRequests.get(environment.environmentId)!,
        status(environment, "online"),
      ),
    );

    return {
      layer,
      listCalls,
      listedEnvironments,
      listFailure,
      clerkToken,
      networkStatus,
      secondListCall,
      statusRequests,
      resolveAllStatuses,
      wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
        SubscriptionRef.update(wakeups, (event) => ({
          sequence: event.sequence + 1,
          reason,
        })),
    };
  });
}

describe("RelayEnvironmentDiscovery", () => {
  it.effect("fetches a fresh list after removal while an older refresh is checking statuses", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const atoms = createRelayEnvironmentDiscoveryAtoms(
          Atom.runtime(
            Layer.succeed(RelayEnvironmentDiscovery.RelayEnvironmentDiscovery, discovery),
          ),
        );
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));

        const refresh = yield* Effect.forkChild(
          Effect.exit(atoms.refresh.run(registry, undefined)),
          { startImmediately: true },
        );
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === environments.length),
          Stream.runHead,
        );
        const coalescedRefresh = yield* Effect.forkChild(
          Effect.exit(atoms.refresh.run(registry, undefined)),
          { startImmediately: true },
        );
        yield* Ref.set(harness.listedEnvironments, [environments[1]!]);
        const mutationRefresh = yield* Effect.forkChild(
          Effect.exit(atoms.refreshAfterMutation.run(registry, undefined)),
          { startImmediately: true },
        );

        yield* harness.resolveAllStatuses;
        const results = yield* Fiber.joinAll([refresh, coalescedRefresh, mutationRefresh]);
        for (const result of results) {
          expect(result._tag).toBe("Success");
        }
        expect(yield* Ref.get(harness.listCalls)).toBe(2);
        const complete = yield* SubscriptionRef.get(discovery.state);
        expect([...complete.environments.keys()]).toEqual([environments[1]!.environmentId]);
        expect(complete.refreshing).toBe(false);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("publishes each environment status as soon as that lookup completes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const refreshFiber = yield* Effect.forkChild(discovery.refresh);

        const checking = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === 2),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(
          [...checking.environments.values()].every((entry) => entry.availability === "checking"),
        ).toBe(true);

        yield* Deferred.succeed(
          harness.statusRequests.get(environments[1]!.environmentId)!,
          status(environments[1]!, "online"),
        );

        const partiallyResolved = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) =>
              state.environments.get(environments[1]!.environmentId)?.availability === "online",
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(
          partiallyResolved.environments.get(environments[0]!.environmentId)?.availability,
        ).toBe("checking");

        yield* Deferred.succeed(
          harness.statusRequests.get(environments[0]!.environmentId)!,
          status(environments[0]!, "offline"),
        );
        yield* Fiber.join(refreshFiber);

        const complete = yield* SubscriptionRef.get(discovery.state);
        expect(complete.environments.get(environments[0]!.environmentId)?.availability).toBe(
          "offline",
        );
        expect(complete.refreshing).toBe(false);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("reports an environment as unregistered only once the relay list has loaded", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const listed = environments[0]!.environmentId;
        const deregistered = "deregistered-environment";
        const before = yield* SubscriptionRef.get(discovery.state);
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(before, deregistered)).toBe(
          "unknown",
        );

        yield* harness.resolveAllStatuses;
        yield* discovery.refresh;

        const after = yield* SubscriptionRef.get(discovery.state);
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(after, listed)).toBe(
          "registered",
        );
        expect(RelayEnvironmentDiscovery.relayEnvironmentRegistration(after, deregistered)).toBe(
          "unregistered",
        );
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect(
    "preserves discovered rows while offline and refreshes after connectivity returns",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        yield* Effect.gen(function* () {
          const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
          yield* harness.resolveAllStatuses;
          yield* discovery.refresh;

          const offlineFiber = yield* SubscriptionRef.changes(discovery.state).pipe(
            Stream.filter((state) => state.offline),
            Stream.runHead,
            Effect.forkChild,
          );
          yield* SubscriptionRef.set(harness.networkStatus, "offline");
          yield* Fiber.join(offlineFiber);
          expect((yield* SubscriptionRef.get(discovery.state)).environments.size).toBe(2);

          yield* SubscriptionRef.set(harness.networkStatus, "online");
          yield* Deferred.await(harness.secondListCall);
          expect(yield* Ref.get(harness.listCalls)).toBe(2);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect("clears previously discovered rows when a refresh fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* harness.resolveAllStatuses;
        yield* discovery.refresh;
        expect((yield* SubscriptionRef.get(discovery.state)).environments.size).toBe(2);

        yield* Ref.set(harness.listFailure, 503);
        yield* discovery.refresh;

        const failed = yield* SubscriptionRef.get(discovery.state);
        expect(failed.environments.size).toBe(0);
        expect(Option.isSome(failed.error)).toBe(true);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            failed,
            environments[0]!.environmentId,
          ),
        ).toBe("unknown");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("refreshes proactively when credentials change before any manual refresh", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* harness.resolveAllStatuses;
        yield* Effect.yieldNow;

        yield* harness.wake("credentials-changed");
        const populated = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) => state.environments.size === environments.length && !state.refreshing,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(Option.isNone(populated.error)).toBe(true);
        expect(yield* Ref.get(harness.listCalls)).toBe(1);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("lists the account again when the app returns to the foreground", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Ref.set(harness.listedEnvironments, [environments[0]!]);
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* harness.resolveAllStatuses;
        yield* Effect.yieldNow;
        yield* harness.wake("credentials-changed");
        const signedIn = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.listed && !state.refreshing),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect([...signedIn.environments.keys()]).toEqual([environments[0]!.environmentId]);

        yield* Ref.set(harness.listedEnvironments, environments);
        yield* harness.wake("application-active");
        const relisted = yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter(
            (state) => state.environments.size === environments.length && !state.refreshing,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect([...relisted.environments.keys()]).toEqual(
          environments.map((environment) => environment.environmentId),
        );
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("keeps listed rows when the foreground check cannot list the account", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* harness.resolveAllStatuses;
        yield* Effect.yieldNow;
        yield* discovery.refresh;
        const settled = yield* SubscriptionRef.get(discovery.state);

        yield* Ref.set(harness.listFailure, 503);
        yield* harness.wake("application-active");
        yield* Deferred.await(harness.secondListCall);

        const after = yield* SubscriptionRef.get(discovery.state);
        expect(after).toBe(settled);
        expect(after.environments.size).toBe(environments.length);
        expect(Option.isNone(after.error)).toBe(true);
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );

  it.effect("settles to a clean empty state when refreshed while signed out", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        yield* Ref.set(harness.clerkToken, null);
        yield* discovery.refresh;

        const state = yield* SubscriptionRef.get(discovery.state);
        expect(state.environments.size).toBe(0);
        expect(state.refreshing).toBe(false);
        expect(Option.isNone(state.error)).toBe(true);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            state,
            environments[0]!.environmentId,
          ),
        ).toBe("unknown");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("does not republish stale rows after sign-out invalidates an in-flight refresh", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      yield* Effect.gen(function* () {
        const discovery = yield* RelayEnvironmentDiscovery.RelayEnvironmentDiscovery;
        const refreshFiber = yield* Effect.forkChild(discovery.refresh);
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === environments.length),
          Stream.runHead,
        );

        yield* Ref.set(harness.clerkToken, null);
        yield* harness.wake("credentials-changed");
        yield* SubscriptionRef.changes(discovery.state).pipe(
          Stream.filter((state) => state.environments.size === 0),
          Stream.runHead,
        );

        yield* harness.resolveAllStatuses;
        yield* Fiber.join(refreshFiber);
        yield* Effect.yieldNow;

        const signedOut = yield* SubscriptionRef.get(discovery.state);
        expect(signedOut.environments.size).toBe(0);
        expect(
          RelayEnvironmentDiscovery.relayEnvironmentRegistration(
            signedOut,
            environments[0]!.environmentId,
          ),
        ).toBe("unknown");
      }).pipe(Effect.provide(harness.layer), Effect.scoped);
    }),
  );
});
