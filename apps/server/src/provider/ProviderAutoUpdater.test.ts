import { describe, it, assert } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstallState,
  type ServerProvider,
  type ServerSettings,
} from "@cheche/contracts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@cheche/provider-core/server/maintenanceResolver";
import type { ProviderInstance } from "@cheche/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSettingsModule from "../serverSettings.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderAutoUpdater from "./ProviderAutoUpdater.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { buildManagedVersionAdvisory, isNewerManagedVersion } from "./managedProviderUpdate.ts";

const GROK_DRIVER = ProviderDriverKind.make("grok");
const MUSE_DRIVER = ProviderDriverKind.make("muse");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const GROK_ID = ProviderInstanceId.make("grok");
const MUSE_ID = ProviderInstanceId.make("muse");
const CODEX_ID = ProviderInstanceId.make("codex");

function makeInstance(
  driverKind: ProviderDriverKind,
  instanceId: ProviderInstanceId,
  enabled = true,
): ProviderInstance {
  return {
    driverKind,
    instanceId,
    enabled,
  } as ProviderInstance;
}

function makeManagedInstallState(input: {
  readonly driver: ProviderDriverKind;
  readonly installedVersion: string;
  readonly version: string | null;
}): ProviderInstallState {
  return {
    driver: input.driver,
    operationId: null,
    phase: "succeeded",
    downloadedBytes: 0,
    totalBytes: null,
    version: input.version,
    installedVersion: input.installedVersion,
    source: "managed",
    canRemove: true,
    message: null,
  };
}

function makeProviderSnapshot(input: {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly version?: string;
  readonly latestVersion?: string | null;
  readonly canUpdate?: boolean;
  readonly updateState?: ServerProvider["updateState"];
}): ServerProvider {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    enabled: true,
    installed: true,
    version: input.version ?? "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-03T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: input.latestVersion ? "behind_latest" : "current",
      currentVersion: input.version ?? "1.0.0",
      latestVersion: input.latestVersion ?? null,
      updateCommand: input.latestVersion ? "npm install -g cli@latest" : null,
      canUpdate: input.canUpdate ?? Boolean(input.latestVersion),
      checkedAt: "2026-12-03T00:00:00.000Z",
      message: null,
    },
    ...(input.updateState ? { updateState: input.updateState } : {}),
  };
}

function makeHarness(config: {
  readonly settings?: Partial<ServerSettings>;
  readonly instances?: ReadonlyArray<ProviderInstance>;
  readonly snapshots?: ReadonlyArray<ServerProvider>;
  readonly managedStates?: Readonly<Record<string, ProviderInstallState | undefined>>;
  readonly checkedStates?: Readonly<Record<string, ProviderInstallState | undefined>>;
  readonly isIdle?: boolean;
  readonly hasActiveSessions?: boolean;
  readonly manifest?: ModelManifest.ModelManifestData;
  readonly updateOutcome?: "succeeded" | "failed";
}) {
  const calls: Array<{
    readonly provider: ProviderDriverKind;
    readonly instanceId?: ProviderInstanceId;
  }> = [];
  const instances = config.instances ?? [];
  const snapshots = config.snapshots ?? [];
  const managedStates = config.managedStates ?? {};
  const checkedStates = config.checkedStates ?? managedStates;
  const manifest = config.manifest ?? ModelManifest.BUNDLED_MODEL_MANIFEST;

  const settingsLayer = ServerSettingsModule.layerTest(config.settings ?? {});

  const instanceLayer = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (id) => Effect.succeed(instances.find((item) => item.instanceId === id)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: PubSub.unbounded<void>().pipe(Effect.flatMap(PubSub.subscribe)),
  });

  const registryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed(snapshots),
    refresh: () => Effect.succeed(snapshots),
    refreshInstance: () => Effect.succeed(snapshots),
    reloadSecretsAndRefresh: () => Effect.succeed(snapshots),
    rebuildMissingAndRefresh: Effect.succeed(snapshots),
    applySecretAndRefresh: () => Effect.succeed(snapshots),
    refreshAfterUpdate: () => Effect.succeed(snapshots),
    refreshWorkspaceSnapshot: () => Effect.succeed(snapshots),
    runtimeModeLimits: () => Effect.succeed([]),
    invalidateModelCaches: () => Effect.void,
    refreshModelCatalog: Effect.void,
    refreshUsageLimits: () => Effect.void,
    getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
      ),
    setProviderMaintenanceActionState: () => Effect.succeed(snapshots),
    streamChanges: Stream.empty,
  });

  const installationLayer = Layer.succeed(ProviderInstallation.ProviderInstallation, {
    start: () => Effect.die("unused"),
    cancel: () => Effect.die("unused"),
    subscribe: () => Stream.empty,
    remove: () => Effect.die("unused"),
    getManagedState: (instanceId) => Effect.succeed(managedStates[instanceId]),
    checkManagedUpdate: (instanceId) => Effect.succeed(checkedStates[instanceId]),
  });

  const gateLayer = Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, {
    execute: (_instanceId, effect) => effect,
    update: (_instanceIds, effect) => effect,
    isIdle: () => Effect.succeed(config.isIdle ?? true),
  });

  const manifestLayer = Layer.succeed(ModelManifest.ModelManifest, {
    current: Effect.succeed(manifest),
    refresh: Effect.succeed(manifest),
    forceRefresh: Effect.succeed(manifest),
    refreshOnDemand: Effect.succeed(manifest),
    refreshInBackground: Effect.void,
  });

  const outcome = config.updateOutcome ?? "succeeded";
  const maintenanceLayer = Layer.succeed(ProviderMaintenanceRunner.ProviderMaintenanceRunner, {
    updateProvider: (input) =>
      Effect.sync(() => {
        const provider = typeof input === "string" ? input : input.provider;
        const targetInstanceId = typeof input === "string" ? undefined : input.instanceId;
        calls.push({
          provider,
          ...(targetInstanceId ? { instanceId: targetInstanceId } : {}),
        });
        return {
          providers: [
            makeProviderSnapshot({
              driver: provider,
              instanceId: targetInstanceId ?? ProviderInstanceId.make(String(provider)),
              updateState: {
                status: outcome,
                startedAt: "2026-12-03T00:00:00.000Z",
                finishedAt: "2026-12-03T00:00:01.000Z",
                message: outcome === "succeeded" ? "Provider updated." : "Download failed.",
                output: null,
              },
            }),
          ],
        };
      }),
  });

  const sessionLayer =
    config.hasActiveSessions === undefined
      ? Layer.empty
      : Layer.succeed(ProviderSessionManagerV2, {
          hasActiveSessions: () => Effect.succeed(config.hasActiveSessions ?? false),
        } as unknown as ProviderSessionManagerV2["Service"]);

  const updaterLayer = Layer.effect(
    ProviderAutoUpdater.ProviderAutoUpdater,
    ProviderAutoUpdater.make({ startBackgroundLoop: false }),
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        settingsLayer,
        instanceLayer,
        registryLayer,
        installationLayer,
        gateLayer,
        manifestLayer,
        maintenanceLayer,
        sessionLayer,
      ),
    ),
  );

  return { updaterLayer, calls };
}

describe("managedProviderUpdate", () => {
  it("compares standard semver and Muse revision tags accurately", () => {
    assert.strictEqual(isNewerManagedVersion(GROK_DRIVER, "1.0.99", "1.0.100"), true);
    assert.strictEqual(isNewerManagedVersion(GROK_DRIVER, "1.0.100", "1.0.100"), false);
    assert.strictEqual(isNewerManagedVersion(GROK_DRIVER, "1.0.101", "1.0.100"), false);
    assert.strictEqual(
      isNewerManagedVersion(MUSE_DRIVER, "1.4.25-R9361.1", "1.4.25-R9362.0"),
      true,
    );
    assert.strictEqual(
      isNewerManagedVersion(MUSE_DRIVER, "1.4.25-R9362.0", "1.4.25-R9361.1"),
      false,
    );
  });

  it("projects managed install state into a behind_latest version advisory", () => {
    const advisory = buildManagedVersionAdvisory({
      driver: GROK_DRIVER,
      checkedAt: "2026-12-03T00:00:00.000Z",
      state: makeManagedInstallState({
        driver: GROK_DRIVER,
        installedVersion: "1.0.99",
        version: "1.0.100",
      }),
    });
    assert.deepStrictEqual(advisory, {
      status: "behind_latest",
      currentVersion: "1.0.99",
      latestVersion: "1.0.100",
      updateCommand: null,
      canUpdate: true,
      checkedAt: "2026-12-03T00:00:00.000Z",
      message: "Managed runtime update available: v1.0.100.",
    });

    const unknownAdvisory = buildManagedVersionAdvisory({
      driver: GROK_DRIVER,
      checkedAt: "2026-12-03T00:00:00.000Z",
      state: makeManagedInstallState({
        driver: GROK_DRIVER,
        installedVersion: "custom-dev",
        version: "1.0.100",
      }),
    });
    assert.strictEqual(unknownAdvisory?.status, "unknown");
  });
});

describe("ProviderAutoUpdater", () => {
  it.effect("does nothing when autoUpdateProviders is disabled", () => {
    const { updaterLayer, calls } = makeHarness({
      settings: { autoUpdateProviders: false },
      instances: [makeInstance(GROK_DRIVER, GROK_ID)],
      managedStates: {
        [GROK_ID]: makeManagedInstallState({
          driver: GROK_DRIVER,
          installedVersion: "1.0.99",
          version: "1.0.100",
        }),
      },
    });

    return Effect.gen(function* () {
      const updater = yield* ProviderAutoUpdater.ProviderAutoUpdater;
      yield* updater.runCycle;
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(updaterLayer));
  });

  it.effect("updates outdated managed CLI runtimes automatically", () => {
    const { updaterLayer, calls } = makeHarness({
      instances: [makeInstance(GROK_DRIVER, GROK_ID)],
      managedStates: {
        [GROK_ID]: makeManagedInstallState({
          driver: GROK_DRIVER,
          installedVersion: "1.0.99",
          version: "1.0.99",
        }),
      },
      checkedStates: {
        [GROK_ID]: makeManagedInstallState({
          driver: GROK_DRIVER,
          installedVersion: "1.0.99",
          version: "1.0.100",
        }),
      },
    });

    return Effect.gen(function* () {
      const updater = yield* ProviderAutoUpdater.ProviderAutoUpdater;
      yield* updater.runCycle;
      assert.deepStrictEqual(calls, [{ provider: GROK_DRIVER, instanceId: GROK_ID }]);
    }).pipe(Effect.provide(updaterLayer));
  });

  it.effect("skips external one-click updates while the driver is busy and runs when idle", () => {
    const busyHarness = makeHarness({
      isIdle: false,
      snapshots: [
        makeProviderSnapshot({
          driver: CODEX_DRIVER,
          instanceId: CODEX_ID,
          version: "0.100.0",
          latestVersion: "0.101.0",
          canUpdate: true,
        }),
      ],
    });
    const idleHarness = makeHarness({
      isIdle: true,
      snapshots: [
        makeProviderSnapshot({
          driver: CODEX_DRIVER,
          instanceId: CODEX_ID,
          version: "0.100.0",
          latestVersion: "0.101.0",
          canUpdate: true,
        }),
      ],
    });

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const updater = yield* ProviderAutoUpdater.ProviderAutoUpdater;
        yield* updater.runCycle;
      }).pipe(Effect.provide(busyHarness.updaterLayer));
      assert.deepStrictEqual(busyHarness.calls, []);

      yield* Effect.gen(function* () {
        const updater = yield* ProviderAutoUpdater.ProviderAutoUpdater;
        yield* updater.runCycle;
      }).pipe(Effect.provide(idleHarness.updaterLayer));
      assert.deepStrictEqual(idleHarness.calls, [{ provider: CODEX_DRIVER, instanceId: CODEX_ID }]);
    });
  });

  it.effect("backs off repeated auto-update attempts after a failure", () => {
    const { updaterLayer, calls } = makeHarness({
      instances: [makeInstance(MUSE_DRIVER, MUSE_ID)],
      managedStates: {
        [MUSE_ID]: makeManagedInstallState({
          driver: MUSE_DRIVER,
          installedVersion: "1.4.25-R9361.1",
          version: "1.4.25-R9362.0",
        }),
      },
      updateOutcome: "failed",
    });

    return Effect.gen(function* () {
      const updater = yield* ProviderAutoUpdater.ProviderAutoUpdater;
      yield* updater.runCycle;
      yield* updater.runCycle;
      assert.strictEqual(calls.length, 1);
    }).pipe(Effect.provide(updaterLayer));
  });

  it.effect("skips external updates when a live provider session is open", () => {
    const { updaterLayer, calls } = makeHarness({
      isIdle: true,
      hasActiveSessions: true,
      snapshots: [
        makeProviderSnapshot({
          driver: CODEX_DRIVER,
          instanceId: CODEX_ID,
          version: "0.100.0",
          latestVersion: "0.101.0",
          canUpdate: true,
        }),
      ],
    });

    return Effect.gen(function* () {
      const updater = yield* ProviderAutoUpdater.ProviderAutoUpdater;
      yield* updater.runCycle;
      assert.deepStrictEqual(calls, []);
    }).pipe(Effect.provide(updaterLayer));
  });

  it.effect("does not skip external instances of a driver that also has a managed instance", () => {
    const externalCodexId = ProviderInstanceId.make("codex_external");
    const { updaterLayer, calls } = makeHarness({
      instances: [
        makeInstance(CODEX_DRIVER, CODEX_ID),
        makeInstance(CODEX_DRIVER, externalCodexId),
      ],
      managedStates: {
        [CODEX_ID]: makeManagedInstallState({
          driver: CODEX_DRIVER,
          installedVersion: "0.101.0",
          version: "0.101.0",
        }),
      },
      snapshots: [
        makeProviderSnapshot({
          driver: CODEX_DRIVER,
          instanceId: CODEX_ID,
          version: "0.101.0",
          latestVersion: null,
          canUpdate: false,
        }),
        makeProviderSnapshot({
          driver: CODEX_DRIVER,
          instanceId: externalCodexId,
          version: "0.100.0",
          latestVersion: "0.101.0",
          canUpdate: true,
        }),
      ],
    });

    return Effect.gen(function* () {
      const updater = yield* ProviderAutoUpdater.ProviderAutoUpdater;
      yield* updater.runCycle;
      assert.deepStrictEqual(calls, [{ provider: CODEX_DRIVER, instanceId: externalCodexId }]);
    }).pipe(Effect.provide(updaterLayer));
  });

  it.effect(
    "parallelizes Phase A managed state and update checks up to concurrency 4 while installing sequentially",
    () =>
      Effect.gen(function* () {
        const drivers = ["grok", "muse", "codex", "pi", "fx", "kiro"].map((name) => ({
          driver: ProviderDriverKind.make(name),
          id: ProviderInstanceId.make(name),
        }));
        const instances = drivers.map(({ driver, id }) => makeInstance(driver, id));
        const managedStates = Object.fromEntries(
          drivers.map(({ driver, id }) => [
            id,
            makeManagedInstallState({ driver, installedVersion: "1.0.0", version: "1.0.0" }),
          ]),
        );
        const checkedStates = Object.fromEntries(
          drivers.map(({ driver, id }) => [
            id,
            makeManagedInstallState({ driver, installedVersion: "1.0.0", version: "2.0.0" }),
          ]),
        );

        let activeState = 0;
        let peakState = 0;
        let activeCheck = 0;
        let peakCheck = 0;
        let activeUpdate = 0;
        let peakUpdate = 0;
        const updatedDrivers: Array<string> = [];

        const settingsLayer = ServerSettingsModule.layerTest({});
        const instanceLayer = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (id) => Effect.succeed(instances.find((item) => item.instanceId === id)),
          listInstances: Effect.succeed(instances),
          listUnavailable: Effect.succeed([]),
          streamChanges: Stream.empty,
          subscribeChanges: PubSub.unbounded<void>().pipe(Effect.flatMap(PubSub.subscribe)),
        });
        const registryLayer = Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([]),
          refresh: () => Effect.succeed([]),
          refreshInstance: () => Effect.succeed([]),
          reloadSecretsAndRefresh: () => Effect.succeed([]),
          rebuildMissingAndRefresh: Effect.succeed([]),
          applySecretAndRefresh: () => Effect.succeed([]),
          refreshAfterUpdate: () => Effect.succeed([]),
          refreshWorkspaceSnapshot: () => Effect.succeed([]),
          runtimeModeLimits: () => Effect.succeed([]),
          invalidateModelCaches: () => Effect.void,
          refreshModelCatalog: Effect.void,
          refreshUsageLimits: () => Effect.void,
          getProviderMaintenanceCapabilitiesForInstance: (_instanceId, provider) =>
            Effect.succeed(
              makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
            ),
          setProviderMaintenanceActionState: () => Effect.succeed([]),
          streamChanges: Stream.empty,
        });
        const installationLayer = Layer.succeed(ProviderInstallation.ProviderInstallation, {
          start: ({ instanceId }) => Effect.succeed(managedStates[instanceId]!),
          cancel: ({ instanceId }) => Effect.succeed(managedStates[instanceId]!),
          subscribe: ({ instanceId }) => Stream.succeed(managedStates[instanceId]!),
          remove: ({ instanceId }) => Effect.succeed(managedStates[instanceId]!),
          getManagedState: (instanceId) =>
            Effect.gen(function* () {
              activeState += 1;
              peakState = Math.max(peakState, activeState);
              yield* Effect.yieldNow;
              activeState -= 1;
              return managedStates[instanceId];
            }),
          checkManagedUpdate: (instanceId) =>
            Effect.gen(function* () {
              activeCheck += 1;
              peakCheck = Math.max(peakCheck, activeCheck);
              yield* Effect.yieldNow;
              activeCheck -= 1;
              return checkedStates[instanceId];
            }),
        });
        const gateLayer = Layer.succeed(ProviderInstallationGate.ProviderInstallationGate, {
          execute: (_instanceId, effect) => effect,
          update: (_instanceIds, effect) => effect,
          isIdle: () => Effect.succeed(true),
        });
        const manifestLayer = Layer.succeed(ModelManifest.ModelManifest, {
          current: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
          refreshInBackground: Effect.void,
        });
        const maintenanceLayer = Layer.succeed(
          ProviderMaintenanceRunner.ProviderMaintenanceRunner,
          {
            updateProvider: (input) =>
              Effect.gen(function* () {
                const provider = typeof input === "string" ? input : input.provider;
                const targetInstanceId = typeof input === "string" ? undefined : input.instanceId;
                activeUpdate += 1;
                peakUpdate = Math.max(peakUpdate, activeUpdate);
                updatedDrivers.push(String(provider));
                yield* Effect.yieldNow;
                activeUpdate -= 1;
                return {
                  providers: [
                    makeProviderSnapshot({
                      driver: provider,
                      instanceId: targetInstanceId ?? ProviderInstanceId.make(String(provider)),
                      updateState: {
                        status: "succeeded",
                        startedAt: "2026-12-03T00:00:00.000Z",
                        finishedAt: "2026-12-03T00:00:01.000Z",
                        message: "Provider updated.",
                        output: null,
                      },
                    }),
                  ],
                };
              }),
          },
        );

        const updaterLayer = Layer.effect(
          ProviderAutoUpdater.ProviderAutoUpdater,
          ProviderAutoUpdater.make({ startBackgroundLoop: false }),
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              settingsLayer,
              instanceLayer,
              registryLayer,
              installationLayer,
              gateLayer,
              manifestLayer,
              maintenanceLayer,
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const updater = yield* ProviderAutoUpdater.ProviderAutoUpdater;
          yield* updater.runCycle;
        }).pipe(Effect.provide(updaterLayer));

        assert.isAbove(peakState, 1);
        assert.isAtMost(peakState, 4);
        assert.isAbove(peakCheck, 1);
        assert.isAtMost(peakCheck, 4);
        assert.strictEqual(peakUpdate, 1);
        assert.strictEqual(updatedDrivers.length, 6);
      }),
  );
});

describe("ProviderInstallationGate.isIdle", () => {
  it.effect(
    "reports busy while an execute effect is in flight and skips tryUpdate non-blockingly",
    () =>
      Effect.gen(function* () {
        const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
        const idleBefore = yield* gate.isIdle!([GROK_ID]);
        assert.strictEqual(idleBefore, true);

        const seenDuring = yield* Ref.make<boolean | null>(null);
        const tryDuring = yield* Ref.make<Option.Option<string> | null>(null);
        yield* gate.execute(
          GROK_ID,
          Effect.gen(function* () {
            const idleDuring = yield* gate.isIdle!([GROK_ID]);
            yield* Ref.set(seenDuring, idleDuring);
            const skipped = yield* gate.tryUpdate!([GROK_ID], Effect.succeed("ran"));
            yield* Ref.set(tryDuring, skipped);
          }),
        );

        assert.strictEqual(yield* Ref.get(seenDuring), false);
        assert.deepStrictEqual(yield* Ref.get(tryDuring), Option.none());
        assert.strictEqual(yield* gate.isIdle!([GROK_ID]), true);
        assert.deepStrictEqual(
          yield* gate.tryUpdate!([GROK_ID], Effect.succeed("ran")),
          Option.some("ran"),
        );
      }).pipe(Effect.provide(ProviderInstallationGate.layer)),
  );
});
