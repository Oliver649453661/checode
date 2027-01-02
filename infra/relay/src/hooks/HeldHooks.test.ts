import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as RelayConfiguration from "../Config.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as HeldHooks from "./HeldHooks.ts";
import * as HookInbox from "./HookInbox.ts";

const settings = {
  managedEndpointBaseDomain: "example.test",
  managedEndpointNamespace: "dev",
  cloudMintPrivateKey: Redacted.make("unused"),
} as RelayConfiguration.RelayConfiguration["Service"];

const environmentId = "env-hook";
const ownKey = "0123456789abcdef";
const otherKey = "fedcba9876543210";

const allocationFor = (
  userId: string,
  key: string,
  ready: boolean,
): ManagedEndpointAllocations.ManagedEndpointAllocation => ({
  userId,
  environmentId,
  hostname: `${key}.example.test`,
  tunnelId: `tunnel-${key}`,
  tunnelName: `checoderelay-managedendpoint-dev-${key}`,
  dnsRecordId: "dns-record-id",
  readyAt: ready ? "2026-05-25T00:00:00.000Z" : null,
  tunnelReleasedAt: null,
  origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
  updatedAt: "2026-05-25T00:00:00.000Z",
  generation: 1,
});

const linkFor = (userId: string, key: string, environmentPublicKey: string) => ({
  userId,
  environmentId: environmentId as never,
  label: "Hook env",
  endpoint: {
    httpBaseUrl: `https://${key}.example.test/`,
    wsBaseUrl: `wss://${key}.example.test/ws`,
    providerKind: "cloudflare_tunnel" as const,
  },
  environmentPublicKey,
  linkedAt: "2026-05-25T00:00:00.000Z",
  holdWebhooksWhileOffline: true,
});

const withService = <A, E>(
  options: { readonly ownReady?: boolean; readonly pendingKeys?: ReadonlyArray<string> },
  body: (input: {
    readonly heldHooks: HeldHooks.HeldHooks["Service"];
    readonly cleared: Array<string>;
    readonly woken: Array<string>;
  }) => Effect.Effect<A, E>,
) => {
  const cleared: Array<string> = [];
  const woken: Array<string> = [];
  const links: Array<
    EnvironmentLinks.RelayLinkedEnvironmentRecord & {
      readonly userId: string;
      holdWebhooksWhileOffline: boolean;
    }
  > = [linkFor("user_1", ownKey, "own-key"), linkFor("user_2", otherKey, "other-key")];
  const allocations = [
    allocationFor("user_1", ownKey, options.ownReady ?? true),
    allocationFor("user_2", otherKey, true),
  ];
  const held = new Map<string, Array<unknown>>();
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(RelayConfiguration.RelayConfiguration, settings),
    Layer.succeed(
      EnvironmentLinks.EnvironmentLinks,
      EnvironmentLinks.EnvironmentLinks.of({
        upsert: (input) =>
          Effect.sync(() => {
            links.push({
              userId: input.userId,
              environmentId: input.proof.environmentId as never,
              label: input.proof.descriptor.label,
              endpoint: input.endpoint,
              environmentPublicKey: input.proof.environmentPublicKey,
              linkedAt: "2026-05-25T00:00:00.000Z",
              holdWebhooksWhileOffline: false,
            });
          }),
        listDeliveryUsersForEnvironment: ({ environmentId: id, environmentPublicKey }) =>
          Effect.succeed(
            links
              .filter(
                (link) =>
                  link.environmentId === id && link.environmentPublicKey === environmentPublicKey,
              )
              .map((link) => ({
                userId: link.userId,
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
              })),
          ),
        listForUser: ({ userId }) => Effect.succeed(links.filter((link) => link.userId === userId)),
        getForUser: ({ userId, environmentId: id }) =>
          Effect.succeed(
            links.find((link) => link.userId === userId && link.environmentId === id) ?? null,
          ),
        findActiveManagedForEnvironment: (input) =>
          Effect.succeed(
            links.filter(
              (link) =>
                link.environmentId === input.environmentId &&
                (input.userId === undefined || link.userId === input.userId) &&
                (input.environmentPublicKey === undefined ||
                  link.environmentPublicKey === input.environmentPublicKey),
            ),
          ),
        setHoldWebhooksWhileOffline: (input) =>
          Effect.sync(() => {
            for (const link of links) {
              if (
                link.environmentId === input.environmentId &&
                link.environmentPublicKey === input.environmentPublicKey
              ) {
                link.holdWebhooksWhileOffline = input.holdWebhooksWhileOffline;
              }
            }
          }),
        updateLiveActivityPreference: (input) =>
          Effect.succeed(
            links.some(
              (link) =>
                link.userId === input.userId &&
                link.environmentId === input.environmentId &&
                link.environmentPublicKey === input.environmentPublicKey,
            ),
          ),
        revokeForUser: ({ userId, environmentId: id }) =>
          Effect.sync(() => {
            const index = links.findIndex(
              (link) => link.userId === userId && link.environmentId === id,
            );
            if (index === -1) return false;
            links.splice(index, 1);
            return true;
          }),
      }),
    ),
    Layer.succeed(
      ManagedEndpointAllocations.ManagedEndpointAllocations,
      ManagedEndpointAllocations.ManagedEndpointAllocations.of({
        get: (input) =>
          Effect.succeed(
            allocations.find(
              (allocation) =>
                allocation.userId === input.userId &&
                allocation.environmentId === input.environmentId,
            ) ?? null,
          ),
        getByTunnelName: (tunnelName) =>
          Effect.succeed(
            allocations.find((allocation) => allocation.tunnelName === tunnelName) ?? null,
          ),
        reserve: (input) =>
          Effect.sync(() => {
            const created: ManagedEndpointAllocations.ManagedEndpointAllocation = {
              ...input,
              tunnelId: null,
              dnsRecordId: null,
              readyAt: null,
              origin: null,
              updatedAt: "2026-05-25T00:00:00.000Z",
              generation: 0,
              tunnelReleasedAt: null,
            };
            allocations.push(created);
            return created;
          }),
        recordTunnel: () => Effect.succeed(null),
        recordDns: () => Effect.succeed(null),
        markReady: () => Effect.succeed(false),
        enableRecovery: () => Effect.succeed(false),
        listByTunnelNames: (tunnelNames) =>
          Effect.succeed(
            allocations
              .filter((allocation) => tunnelNames.includes(allocation.tunnelName))
              .map((allocation) => ({ ...allocation, recoveryEnabled: false })),
          ),
        claimRelease: () => Effect.succeed(null),
        withClaimedTunnel: () => Effect.succeedNone,
        claimDeprovision: () => Effect.succeed(null),
        removeClaimed: () => Effect.succeed(false),
      }),
    ),
    Layer.succeed(
      HookInbox.HookInbox,
      HookInbox.HookInbox.of({
        hold: ({ endpointKey, hook }) =>
          Effect.sync(() => {
            const entries = held.get(endpointKey) ?? [];
            entries.push(hook);
            held.set(endpointKey, entries);
            return true;
          }),
        clear: ({ endpointKey }) =>
          Effect.sync(() => {
            cleared.push(endpointKey);
            held.delete(endpointKey);
          }),
        wake: ({ endpointKey }) =>
          Effect.sync(() => {
            woken.push(endpointKey);
            return (
              (options.pendingKeys ?? []).includes(endpointKey) ||
              (held.get(endpointKey)?.length ?? 0) > 0
            );
          }),
      }),
    ),
  );
  return Effect.gen(function* () {
    const heldHooks = yield* HeldHooks.HeldHooks;
    return yield* body({ heldHooks, cleared, woken });
  }).pipe(Effect.provide(HeldHooks.layer.pipe(Layer.provide(layerDependencies))));
};

describe("HeldHooks", () => {
  it.effect("opting out clears only the caller's own endpoints", () =>
    withService({}, ({ heldHooks, cleared }) =>
      Effect.gen(function* () {
        yield* heldHooks.setHoldWhileOffline({
          environmentId,
          environmentPublicKey: "own-key",
          holdWebhooksWhileOffline: false,
        });
        expect(cleared).toEqual([ownKey]);
      }),
    ),
  );
});
