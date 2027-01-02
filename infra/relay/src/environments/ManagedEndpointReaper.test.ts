import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as RelayConfiguration from "../Config.ts";
import * as ManagedEndpointAllocations from "./ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./ManagedEndpointReaper.ts";

const NOW = "2026-08-25T12:00:00.000Z";
const NOW_MILLIS = DateTime.makeUnsafe(NOW).epochMilliseconds;
const PREFIX = "checoderelay-managedendpoint-prod-";

function tunnel(input: {
  readonly id: string;
  readonly suffix: string;
  readonly status: "down" | "inactive" | "healthy" | "degraded";
  readonly timestamp?: string | null;
  readonly prefix?: string;
}): ManagedEndpointProvider.ManagedEndpointTunnel {
  return {
    id: input.id,
    name: `${input.prefix ?? PREFIX}${input.suffix}`,
    status: input.status,
    ...(input.timestamp === undefined
      ? {}
      : input.status === "inactive"
        ? { createdAt: input.timestamp }
        : { connsInactiveAt: input.timestamp }),
  };
}

function recoverableOwners(
  tunnels: ReadonlyArray<ManagedEndpointProvider.ManagedEndpointTunnel>,
): ReadonlyArray<ManagedEndpointAllocations.ManagedEndpointTunnelAllocation> {
  return tunnels.map((entry) => allocation({ tunnelId: entry.id!, recoveryEnabled: true }));
}

function allocation(input: {
  readonly tunnelId: string | null;
  readonly recoveryEnabled: boolean;
}): ManagedEndpointAllocations.ManagedEndpointTunnelAllocation {
  return {
    userId: "user-1",
    environmentId: `environment-${input.tunnelId ?? "pending"}`,
    hostname: `${input.tunnelId ?? "pending"}.example.test`,
    tunnelId: input.tunnelId,
    tunnelName: `${PREFIX}aaaaaaaaaaaaaaaa`,
    dnsRecordId: "dns-1",
    readyAt: "2026-08-25T11:00:00.000Z",
    origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
    updatedAt: "2026-08-25T11:00:00.000Z",
    generation: 1,
    tunnelReleasedAt: null,
    recoveryEnabled: input.recoveryEnabled,
  };
}

function harness(input?: {
  readonly tunnels?: ReadonlyArray<ManagedEndpointProvider.ManagedEndpointTunnel>;
  readonly allocations?: ReadonlyArray<ManagedEndpointAllocations.ManagedEndpointTunnelAllocation>;
  readonly namespace?: string;
  readonly rateLimitedTunnelId?: string;
  readonly cleanupMode?: RelayConfiguration.ManagedEndpointCleanupMode;
  readonly legacyCleanupMode?: RelayConfiguration.ManagedEndpointCleanupMode;
  readonly legacyTunnelGraceMinutes?: number;
}) {
  const listRequests: ManagedEndpointProvider.ManagedEndpointTunnelListRequest[] = [];
  const deleted: string[] = [];
  const disconnected: string[] = [];
  const releases: Array<
    Parameters<ManagedEndpointProvider.ManagedEndpointProvider["Service"]["release"]>[0]
  > = [];
  const remaining = [...(input?.tunnels ?? [])];
  const configs = new Map<
    string,
    { readonly ingress: ReadonlyArray<{ readonly service: string }> }
  >();
  const recorded = (input?.allocations ?? []).map((entry) => {
    const matching = remaining.find((candidate) => candidate.id === entry.tunnelId);
    return typeof matching?.name === "string" ? { ...entry, tunnelName: matching.name } : entry;
  });
  const findAllocation = (key: { readonly userId: string; readonly environmentId: string }) =>
    recorded.find(
      (entry) => entry.userId === key.userId && entry.environmentId === key.environmentId,
    );
  const tunnelClient = ManagedEndpointProvider.ManagedEndpointTunnelClient.of({
    get: (tunnelId) =>
      Effect.suspend(() => {
        const found = remaining.find((candidate) => candidate.id === tunnelId);
        return found === undefined
          ? Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                operation: "get",
                tunnelId,
                cause: { _tag: "NotFound" },
              }),
            )
          : Effect.succeed(found);
      }),
    list: (request) =>
      Effect.sync(() => {
        listRequests.push(request);
        const matching = remaining.filter((entry) => entry.status === request.status);
        const start = ((request.page ?? 1) - 1) * (request.perPage ?? 100);
        return {
          result: matching.slice(start, start + (request.perPage ?? 100)),
          resultInfo: {
            page: request.page ?? 1,
            perPage: request.perPage ?? 100,
            totalCount: matching.length,
          },
        };
      }),
    create: (request) =>
      Effect.sync(() => {
        const created = {
          id: `created-${remaining.length}`,
          name: request.name,
          status: "inactive",
        };
        remaining.push(created);
        return created;
      }),
    putConfiguration: (tunnelId, tunnelConfig) =>
      Effect.sync(() => void configs.set(tunnelId, tunnelConfig)),
    getConfiguration: (tunnelId) => Effect.sync(() => configs.get(tunnelId) ?? { ingress: [] }),
    getToken: (tunnelId) => Effect.succeed(`token-${tunnelId}`),
    delete: (tunnelId) =>
      tunnelId === input?.rateLimitedTunnelId
        ? Effect.fail(
            new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "delete",
              tunnelId,
              cause: {
                cause: {
                  _tag: "TooManyRequests",
                  message: "Cloudflare rate limit exceeded",
                  retryAfter: 60,
                },
              },
            }),
          )
        : Effect.sync(() => {
            deleted.push(tunnelId);
            const index = remaining.findIndex((candidate) => candidate.id === tunnelId);
            if (index !== -1) {
              remaining.splice(index, 1);
            }
          }),
    disconnect: (tunnelId) => Effect.sync(() => void disconnected.push(tunnelId)),
  });
  const allocationService = ManagedEndpointAllocations.ManagedEndpointAllocations.of({
    getByTunnelName: (tunnelName) =>
      Effect.succeed(recorded.find((entry) => entry.tunnelName === tunnelName) ?? null),
    get: (key) => Effect.succeed(findAllocation(key) ?? null),
    reserve: (key) =>
      Effect.sync(() => {
        const existing = findAllocation(key);
        if (existing !== undefined) return existing;
        const created: ManagedEndpointAllocations.ManagedEndpointTunnelAllocation = {
          ...key,
          tunnelId: null,
          dnsRecordId: null,
          readyAt: null,
          origin: null,
          updatedAt: NOW,
          generation: 0,
          tunnelReleasedAt: null,
          recoveryEnabled: false,
        };
        recorded.push(created);
        return created;
      }),
    recordTunnel: (entry) =>
      Effect.sync(() => {
        const index = recorded.findIndex(
          (candidate) =>
            candidate.userId === entry.userId &&
            candidate.environmentId === entry.environmentId &&
            candidate.generation === entry.generation,
        );
        if (index === -1) return null;
        const next = {
          ...recorded[index]!,
          tunnelId: entry.tunnelId,
          generation: entry.generation + 1,
        };
        recorded[index] = next;
        return next.generation;
      }),
    recordDns: (entry) =>
      Effect.sync(() => {
        const index = recorded.findIndex(
          (candidate) =>
            candidate.userId === entry.userId &&
            candidate.environmentId === entry.environmentId &&
            candidate.generation === entry.generation,
        );
        if (index === -1) return null;
        const next = {
          ...recorded[index]!,
          dnsRecordId: entry.dnsRecordId,
          generation: entry.generation + 1,
        };
        recorded[index] = next;
        return next.generation;
      }),
    markReady: (entry) =>
      Effect.sync(() => {
        const index = recorded.findIndex(
          (candidate) =>
            candidate.userId === entry.userId &&
            candidate.environmentId === entry.environmentId &&
            candidate.generation === entry.generation,
        );
        if (index === -1) return false;
        recorded[index] = {
          ...recorded[index]!,
          readyAt: NOW,
          origin: entry.origin,
          generation: entry.generation + 1,
        };
        return true;
      }),
    enableRecovery: (entry) =>
      Effect.sync(() => {
        const index = recorded.findIndex(
          (candidate) =>
            candidate.userId === entry.userId && candidate.environmentId === entry.environmentId,
        );
        if (index === -1) return false;
        recorded[index] = { ...recorded[index]!, recoveryEnabled: true };
        return true;
      }),
    listByTunnelNames: (tunnelNames) =>
      Effect.succeed(recorded.filter((entry) => tunnelNames.includes(entry.tunnelName))),
    claimRelease: (entry) =>
      Effect.sync(() => {
        const index = recorded.findIndex(
          (candidate) =>
            candidate.userId === entry.userId &&
            candidate.environmentId === entry.environmentId &&
            candidate.generation === entry.generation,
        );
        if (index === -1) return null;
        const next = {
          ...recorded[index]!,
          generation: entry.generation + 1,
          ...(entry.markReleased === true ? { tunnelReleasedAt: NOW } : {}),
        };
        recorded[index] = next;
        return next.generation;
      }),
    withClaimedTunnel: (entry, effect) =>
      Effect.suspend(() =>
        recorded.some(
          (candidate) =>
            candidate.userId === entry.userId &&
            candidate.environmentId === entry.environmentId &&
            candidate.tunnelId === entry.tunnelId &&
            candidate.generation === entry.generation,
        )
          ? Effect.asSome(effect)
          : Effect.succeedNone,
      ),
    claimDeprovision: (entry) =>
      Effect.sync(() => {
        const index = recorded.findIndex(
          (candidate) =>
            candidate.userId === entry.userId &&
            candidate.environmentId === entry.environmentId &&
            candidate.generation === entry.generation,
        );
        if (index === -1) return null;
        const next = { ...recorded[index]!, generation: entry.generation + 1 };
        recorded[index] = next;
        return next.generation;
      }),
    removeClaimed: (entry) =>
      Effect.sync(() => {
        const index = recorded.findIndex(
          (candidate) =>
            candidate.userId === entry.userId &&
            candidate.environmentId === entry.environmentId &&
            candidate.generation === entry.generation,
        );
        if (index === -1) return false;
        recorded.splice(index, 1);
        return true;
      }),
  });
  const provider = ManagedEndpointProvider.ManagedEndpointProvider.of({
    provision: ({ environmentId }) =>
      Effect.succeed({
        endpoint: {
          httpBaseUrl: `https://${environmentId}.example.test/`,
          wsBaseUrl: `wss://${environmentId}.example.test/ws`,
          providerKind: "cloudflare_tunnel",
        },
        runtime: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
      }),
    reconcileOrigin: () => Effect.succeed("ready"),
    prepareDeprovision: (key) => Effect.succeed(findAllocation(key) ?? null),
    deprovision: (request) =>
      Effect.sync(() => {
        const index = recorded.findIndex(
          (entry) =>
            entry.userId === request.userId && entry.environmentId === request.environmentId,
        );
        if (index !== -1) recorded.splice(index, 1);
        return true;
      }),
    release: (request) =>
      Effect.gen(function* () {
        releases.push(request);
        if (request.expectedTunnelId !== undefined) {
          yield* tunnelClient.delete(request.expectedTunnelId).pipe(
            Effect.mapError(
              (cause) =>
                new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
                  stage: "delete-tunnel",
                  userId: request.userId,
                  environmentId: request.environmentId,
                  tunnelId: request.expectedTunnelId!,
                  cause,
                }),
            ),
          );
        }
        return true;
      }),
  });
  const config = RelayConfiguration.RelayConfiguration.of({
    relayIssuer: "https://relay.example.test",
    apns: {
      environment: "sandbox",
      teamId: "team-id",
      keyId: "key-id",
      privateKey: Redacted.make("private-key"),
      bundleId: "com.cheche.checode.dev",
    },
    apnsDeliveryJobSigningSecret: Redacted.make("job-secret"),
    clerkSecretKey: Redacted.make("clerk-secret"),
    clerkPublishableKey: "pk_test_test",
    clerkJwtAudience: "che-code-relay",
    cloudMintPrivateKey: Redacted.make("cloud-private-key"),
    cloudMintPublicKey: "cloud-public-key",
    managedEndpointBaseDomain: "example.test",
    managedEndpointNamespace: input?.namespace ?? "prod",
    managedEndpointCleanupMode: input?.cleanupMode ?? "enabled",
    legacyManagedEndpointCleanupMode: input?.legacyCleanupMode ?? "off",
    ...(input?.legacyTunnelGraceMinutes === undefined
      ? {}
      : { legacyTunnelGraceMinutes: input.legacyTunnelGraceMinutes }),
  });

  return {
    listRequests,
    deleted,
    disconnected,
    releases,
    layer: ManagedEndpointReaper.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          RelayConfiguration.layer(config),
          ManagedEndpointProvider.layerTunnelClient(tunnelClient),
          Layer.succeed(ManagedEndpointProvider.ManagedEndpointProvider, provider),
          Layer.succeed(ManagedEndpointAllocations.ManagedEndpointAllocations, allocationService),
        ),
      ),
    ),
  };
}

describe("ManagedEndpointReaper", () => {
  it.effect("removes expired down and inactive tunnels from recoverable environments", () => {
    const state = harness({
      tunnels: [
        tunnel({
          id: "down-1",
          suffix: "aaaaaaaaaaaaaaaa",
          status: "down",
          timestamp: "2026-08-25T11:55:00.000Z",
        }),
        tunnel({
          id: "inactive-1",
          suffix: "bbbbbbbbbbbbbbbb",
          status: "inactive",
          timestamp: "2026-08-25T10:59:00.000Z",
        }),
      ],
      allocations: [
        allocation({ tunnelId: "down-1", recoveryEnabled: true }),
        allocation({ tunnelId: "inactive-1", recoveryEnabled: true }),
      ],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MILLIS);
      const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
      expect(yield* reaper.sweep).toMatchObject({
        scanned: 2,
        deleted: 2,
        skippedLegacy: 0,
        failed: 0,
      });
      expect(state.deleted).toEqual(["down-1", "inactive-1"]);
      expect(state.disconnected).toEqual([]);
      expect(state.releases.some((release) => release.markReleased === true)).toBe(false);
      expect(state.releases.map((request) => request.expectedTunnelId)).toEqual([
        "down-1",
        "inactive-1",
      ]);
      expect(state.listRequests).toEqual([
        {
          isDeleted: false,
          includePrefix: PREFIX,
          status: "down",
          existedAt: "2026-08-25T11:55:00.000Z",
          wasInactiveAt: "2026-08-25T11:55:00.000Z",
          page: 1,
          perPage: 100,
        },
        {
          isDeleted: false,
          includePrefix: PREFIX,
          status: "inactive",
          existedAt: "2026-08-25T11:00:00.000Z",
          page: 1,
          perPage: 100,
        },
      ]);
    }).pipe(Effect.provide(state.layer));
  });

  it.effect("keeps recent tunnels, other stages, and tunnels without valid timestamps", () => {
    const state = harness({
      tunnels: [
        tunnel({
          id: "recent",
          suffix: "aaaaaaaaaaaaaaaa",
          status: "down",
          timestamp: "2026-08-25T11:55:01.000Z",
        }),
        tunnel({
          id: "other-stage",
          prefix: `${PREFIX}julius-`,
          suffix: "bbbbbbbbbbbbbbbb",
          status: "down",
          timestamp: "2026-08-25T11:00:00.000Z",
        }),
        tunnel({
          id: "missing-time",
          suffix: "cccccccccccccccc",
          status: "inactive",
          timestamp: null,
        }),
      ],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MILLIS);
      const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
      expect(yield* reaper.sweep).toMatchObject({
        scanned: 0,
        deleted: 0,
        skippedLegacy: 0,
        failed: 0,
      });
      expect(state.deleted).toEqual([]);
    }).pipe(Effect.provide(state.layer));
  });

  it.effect("keeps tunnels owned by environments that cannot recover yet", () => {
    const state = harness({
      tunnels: [
        tunnel({
          id: "legacy",
          suffix: "aaaaaaaaaaaaaaaa",
          status: "down",
          timestamp: "2026-08-25T11:00:00.000Z",
        }),
      ],
      allocations: [allocation({ tunnelId: "legacy", recoveryEnabled: false })],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MILLIS);
      const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
      expect(yield* reaper.sweep).toMatchObject({
        scanned: 1,
        deleted: 0,
        skippedLegacy: 1,
        failed: 0,
      });
      expect(state.deleted).toEqual([]);
    }).pipe(Effect.provide(state.layer));
  });

  describe("legacy cleanup", () => {
    const legacyTunnels = [
      tunnel({
        id: "legacy-recent",
        suffix: "1111111111111111",
        status: "down",
        timestamp: "2026-08-20T12:00:00.000Z",
      }),
      tunnel({
        id: "legacy-old",
        suffix: "2222222222222222",
        status: "down",
        timestamp: "2026-07-16T12:00:00.000Z",
      }),
      tunnel({
        id: "legacy-never",
        suffix: "3333333333333333",
        status: "inactive",
        timestamp: "2026-07-16T12:00:00.000Z",
      }),
    ];
    const legacyOwners = legacyTunnels.map((entry) =>
      allocation({ tunnelId: entry.id!, recoveryEnabled: false }),
    );

    it.effect("deletes only legacy tunnels past the grace period", () => {
      const state = harness({
        tunnels: legacyTunnels,
        allocations: legacyOwners,
        legacyCleanupMode: "enabled",
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MILLIS);
        const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
        expect(yield* reaper.sweep).toMatchObject({
          wouldDeleteLegacy: 2,
          deletedLegacy: 2,
          deleted: 2,
        });
        expect([...state.deleted].sort()).toEqual(["legacy-never", "legacy-old"]);
        expect(state.releases.every((release) => release.markReleased === true)).toBe(true);
        for (const release of state.releases) {
          expect(release.expectedInactiveBefore).toBe("2026-08-18T12:00:00.000Z");
        }
      }).pipe(Effect.provide(state.layer));
    });

    it.effect("applies the grace-period override only off prod (prod)", () => {
      const state = harness({
        namespace: "prod",
        tunnels: legacyTunnels,
        allocations: legacyOwners,
        legacyCleanupMode: "dry-run",
        legacyTunnelGraceMinutes: 10,
      });
      return Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MILLIS);
        const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
        expect((yield* reaper.sweep).wouldDeleteLegacy).toBe(2);
      }).pipe(Effect.provide(state.layer));
    });
  });

  it.effect("stops the sweep after a structured Cloudflare rate limit error", () => {
    const state = harness({
      tunnels: [
        tunnel({
          id: "limited",
          suffix: "aaaaaaaaaaaaaaaa",
          status: "down",
          timestamp: "2026-08-25T11:00:00.000Z",
        }),
        tunnel({
          id: "next",
          suffix: "bbbbbbbbbbbbbbbb",
          status: "down",
          timestamp: "2026-08-25T11:00:00.000Z",
        }),
      ],
      allocations: [
        allocation({ tunnelId: "limited", recoveryEnabled: true }),
        allocation({ tunnelId: "next", recoveryEnabled: true }),
      ],
      rateLimitedTunnelId: "limited",
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MILLIS);
      const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
      expect(yield* reaper.sweep).toMatchObject({
        attempted: 1,
        deleted: 0,
        failed: 1,
        truncated: true,
      });
      expect(state.deleted).toEqual([]);
    }).pipe(Effect.provide(state.layer));
  });

  it.effect("collects every page before deletions shift Cloudflare pagination", () => {
    const entries = Array.from({ length: 120 }, (_, index) =>
      tunnel({
        id: `tunnel-${index}`,
        suffix: index.toString(16).padStart(16, "0"),
        status: "down",
        timestamp: "2026-08-25T11:00:00.000Z",
      }),
    );
    const state = harness({
      tunnels: entries,
      allocations: entries.map((entry, index) =>
        allocation({ tunnelId: entry.id!, recoveryEnabled: index < 50 || index >= 100 }),
      ),
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MILLIS);
      const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
      expect(yield* reaper.sweep).toMatchObject({
        scanned: 120,
        deleted: 70,
        skippedLegacy: 50,
        failed: 0,
      });
      expect(state.deleted).toContain("tunnel-119");
    }).pipe(Effect.provide(state.layer));
  });

  it.effect("reports candidates without mutating them in dry-run mode", () => {
    const state = harness({
      cleanupMode: "dry-run",
      tunnels: [
        tunnel({
          id: "expired",
          suffix: "aaaaaaaaaaaaaaaa",
          status: "down",
          timestamp: "2026-08-25T11:00:00.000Z",
        }),
      ],
      allocations: [allocation({ tunnelId: "expired", recoveryEnabled: true })],
    });

    return Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MILLIS);
      const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
      expect(yield* reaper.sweep).toMatchObject({
        mode: "dry-run",
        scanned: 1,
        attempted: 0,
        deleted: 0,
        wouldDelete: 1,
      });
      expect(state.deleted).toEqual([]);
      expect(state.releases).toEqual([]);
    }).pipe(Effect.provide(state.layer));
  });

  it.effect("rotates the attempt budget across both statuses over consecutive sweeps", () => {
    const limit = ManagedEndpointReaper.MANAGED_ENDPOINT_SWEEP_ATTEMPT_LIMIT;
    const entries = (["down", "inactive"] as const).flatMap((status) =>
      Array.from({ length: limit }, (_, index) =>
        tunnel({
          id: `${status}-${index}`,
          suffix: `${status === "down" ? "a" : "b"}${index.toString(16).padStart(15, "0")}`,
          status,
          timestamp: "2026-08-25T10:00:00.000Z",
        }),
      ),
    );
    const state = harness({ tunnels: entries, allocations: recoverableOwners(entries) });

    return Effect.gen(function* () {
      const reaper = yield* ManagedEndpointReaper.ManagedEndpointReaper;
      yield* TestClock.setTime(NOW_MILLIS);
      yield* reaper.sweep;
      const firstStatus = state.deleted[0]!.split("-")[0];
      expect(state.deleted).toHaveLength(limit);
      expect(state.deleted.every((id) => id.startsWith(`${firstStatus}-`))).toBe(true);

      state.deleted.length = 0;
      yield* TestClock.setTime(NOW_MILLIS + 5 * 60 * 1_000);
      yield* reaper.sweep;
      expect(state.deleted).toHaveLength(limit);
      expect(state.deleted.every((id) => !id.startsWith(`${firstStatus}-`))).toBe(true);
    }).pipe(Effect.provide(state.layer));
  });
});
