import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
} from "@cheche/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ProviderSessionManagerV2 } from "../orchestration-v2/ProviderSessionManager.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderMaintenanceRunner from "./providerMaintenanceRunner.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { isNewerManagedVersion } from "./managedProviderUpdate.ts";

const DEFAULT_INITIAL_DELAY = Duration.seconds(45);
const DEFAULT_CHECK_INTERVAL = Duration.hours(6);
const DEFAULT_FAILURE_BACKOFF_MS = 6 * 60 * 60 * 1_000;

export interface ProviderAutoUpdaterOptions {
  readonly initialDelay?: Duration.Input | undefined;
  readonly checkInterval?: Duration.Input | undefined;
  readonly failureBackoffMs?: number | undefined;
  readonly startBackgroundLoop?: boolean | undefined;
}

export class ProviderAutoUpdater extends Context.Service<
  ProviderAutoUpdater,
  {
    readonly runCycle: Effect.Effect<void>;
  }
>()("che/provider/ProviderAutoUpdater") {}

function chooseRepresentativeInstance<
  T extends {
    readonly driverKind?: ProviderDriverKind;
    readonly driver?: ProviderDriverKind;
    readonly instanceId: ProviderInstanceId;
  },
>(current: T | undefined, candidate: T): T {
  if (!current) return candidate;
  const driver = candidate.driverKind ?? candidate.driver;
  if (!driver) return current;
  const defaultId = defaultInstanceIdForDriver(driver);
  if (candidate.instanceId === defaultId) return candidate;
  if (current.instanceId === defaultId) return current;
  return current;
}

export const make = Effect.fn("ProviderAutoUpdater.make")(function* (
  options?: ProviderAutoUpdaterOptions,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const providerInstallation = yield* ProviderInstallation.ProviderInstallation;
  const maintenanceRunner = yield* ProviderMaintenanceRunner.ProviderMaintenanceRunner;
  const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
  const manifestService = yield* ModelManifest.ModelManifest;
  const sessionManagerOpt = yield* Effect.serviceOption(ProviderSessionManagerV2);

  const initialDelay = options?.initialDelay ?? DEFAULT_INITIAL_DELAY;
  const checkInterval = options?.checkInterval ?? DEFAULT_CHECK_INTERVAL;
  const failureBackoffMs = options?.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS;

  const cycleLock = yield* Semaphore.make(1);
  const wakeQueue = yield* Queue.sliding<void>(1);
  const failureCooldowns = new Map<string, number>();

  const isInCooldown = Effect.fn("ProviderAutoUpdater.isInCooldown")(function* (key: string) {
    const failedAt = failureCooldowns.get(key);
    if (failedAt === undefined) return false;
    const now = yield* Clock.currentTimeMillis;
    if (now - failedAt >= failureBackoffMs) {
      failureCooldowns.delete(key);
      return false;
    }
    return true;
  });

  const recordFailure = (key: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.tap((now) =>
        Effect.sync(() => {
          failureCooldowns.set(key, now);
        }),
      ),
      Effect.asVoid,
    );

  const clearFailure = (key: string) =>
    Effect.sync(() => {
      failureCooldowns.delete(key);
    });

  const runSingleAutoUpdate = Effect.fn("ProviderAutoUpdater.runSingleAutoUpdate")(
    function* (input: {
      readonly driver: ProviderDriverKind;
      readonly instanceId: ProviderInstanceId;
      readonly targetVersion: string;
      readonly kind: "managed" | "external";
    }) {
      const cooldownKey = `${input.kind}:${input.driver}:${input.targetVersion}`;
      if (yield* isInCooldown(cooldownKey)) return;

      const result = yield* maintenanceRunner
        .updateProvider({
          provider: input.driver,
          instanceId: input.instanceId,
          background: true,
          ...(input.kind === "external" ? { onlyIfIdle: true } : {}),
        })
        .pipe(Effect.result);

      if (result._tag === "Failure") {
        yield* recordFailure(cooldownKey);
        yield* Effect.logWarning("Background provider auto-update failed.", {
          driver: input.driver,
          instanceId: input.instanceId,
          targetVersion: input.targetVersion,
          kind: input.kind,
          reason: result.failure.reason,
        });
        return;
      }

      const updated = result.success.providers.find(
        (candidate) => candidate.instanceId === input.instanceId,
      );
      const status = updated?.updateState?.status;
      // External auto-updates with `onlyIfIdle` clear updateState when skipped because a session started.
      if (input.kind === "external" && (status === undefined || status === "idle")) {
        return;
      }
      if (status === "succeeded") {
        yield* clearFailure(cooldownKey);
        yield* Effect.logInfo("Background provider auto-update completed.", {
          driver: input.driver,
          instanceId: input.instanceId,
          targetVersion: input.targetVersion,
          kind: input.kind,
        });
        return;
      }

      yield* recordFailure(cooldownKey);
      yield* Effect.logWarning("Background provider auto-update did not succeed.", {
        driver: input.driver,
        instanceId: input.instanceId,
        targetVersion: input.targetVersion,
        kind: input.kind,
        status: status ?? "unknown",
        message: updated?.updateState?.message ?? null,
      });
    },
  );

  const runCycle = cycleLock.withPermits(1)(
    Effect.gen(function* () {
      const currentSettings = yield* settings.getSettings.pipe(Effect.option);
      if (Option.isNone(currentSettings) || !currentSettings.value.enableProviderUpdateChecks) {
        return;
      }
      const autoUpdateEnabled = currentSettings.value.autoUpdateProviders;

      const manifest = yield* manifestService.current;
      const handledManagedInstanceIds = new Set<ProviderInstanceId>();

      // Phase A: Check & auto-update CheCode-managed CLI runtimes (isolated versioned dirs;
      // downloading/installing a new version never disrupts running sessions).
      if (providerInstallation.getManagedState && providerInstallation.checkManagedUpdate) {
        const getManagedState = providerInstallation.getManagedState;
        const checkManagedUpdate = providerInstallation.checkManagedUpdate;
        const liveInstances = (yield* instances.listInstances).filter(
          (instance) => instance.enabled,
        );
        const managedStates = yield* Effect.forEach(
          liveInstances,
          (instance) =>
            getManagedState(instance.instanceId).pipe(Effect.map((state) => ({ instance, state }))),
          { concurrency: 4 },
        );
        const managedByDriver = new Map<ProviderDriverKind, (typeof liveInstances)[number]>();
        for (const { instance, state } of managedStates) {
          if (state?.source !== "managed" || !state.installedVersion) continue;
          handledManagedInstanceIds.add(instance.instanceId);
          managedByDriver.set(
            instance.driverKind,
            chooseRepresentativeInstance(managedByDriver.get(instance.driverKind), instance),
          );
        }

        const checkedUpdates = yield* Effect.forEach(
          Array.from(managedByDriver.entries()),
          ([driver, instance]) =>
            checkManagedUpdate(instance.instanceId).pipe(
              Effect.map((checked) => ({ driver, instance, checked })),
            ),
          { concurrency: 4 },
        );

        // Keep actual installs/swaps sequential under cycleLock.
        for (const { driver, instance, checked } of checkedUpdates) {
          if (
            !autoUpdateEnabled ||
            !checked ||
            checked.source !== "managed" ||
            !checked.installedVersion ||
            !checked.version ||
            !isNewerManagedVersion(driver, checked.installedVersion, checked.version)
          ) {
            continue;
          }
          const compatibility = ModelManifest.providerCompatibility(
            manifest,
            driver,
            checked.version,
          );
          if (compatibility?.status === "broken" || compatibility?.status === "unsupported") {
            continue;
          }
          yield* runSingleAutoUpdate({
            driver,
            instanceId: instance.instanceId,
            targetVersion: checked.version,
            kind: "managed",
          });
        }
      }

      if (!autoUpdateEnabled) {
        return;
      }

      // Phase B: Auto-update external one-click-updatable CLIs only when all instances of that
      // driver are completely idle (never blocks or interrupts active turns).
      const snapshots = yield* providerRegistry.getProviders;
      const externalCandidates = new Map<ProviderDriverKind, ServerProvider>();
      for (const provider of snapshots) {
        if (handledManagedInstanceIds.has(provider.instanceId)) continue;
        if (
          !provider.enabled ||
          !provider.installed ||
          provider.versionAdvisory?.status !== "behind_latest" ||
          provider.versionAdvisory.canUpdate !== true ||
          provider.versionAdvisory.latestVersion === null ||
          provider.compatibilityAdvisory?.latestVersionStatus === "broken" ||
          provider.compatibilityAdvisory?.latestVersionStatus === "unsupported" ||
          provider.updateState?.status === "running" ||
          provider.updateState?.status === "queued"
        ) {
          continue;
        }
        externalCandidates.set(
          provider.driver,
          chooseRepresentativeInstance(externalCandidates.get(provider.driver), provider),
        );
      }

      for (const [driver, candidate] of externalCandidates) {
        const latestVersion = candidate.versionAdvisory?.latestVersion;
        if (!latestVersion) continue;
        const driverInstanceIds = snapshots
          .filter((entry) => entry.driver === driver)
          .map((entry) => entry.instanceId);
        const idle = installationGate.isIdle
          ? yield* installationGate.isIdle(driverInstanceIds)
          : true;
        if (!idle) continue;
        const hasActiveSessions =
          Option.isSome(sessionManagerOpt) && sessionManagerOpt.value.hasActiveSessions
            ? yield* sessionManagerOpt.value.hasActiveSessions(driverInstanceIds)
            : false;
        if (hasActiveSessions) continue;
        yield* runSingleAutoUpdate({
          driver,
          instanceId: candidate.instanceId,
          targetVersion: latestVersion,
          kind: "external",
        });
      }
    }).pipe(Effect.ignoreCause({ log: true })),
  );

  if (options?.startBackgroundLoop !== false) {
    yield* ServerActivation.forkParked(
      Effect.gen(function* () {
        const initialEnabled = yield* settings.getSettings.pipe(
          Effect.map(
            (current) => current.enableProviderUpdateChecks && current.autoUpdateProviders,
          ),
          Effect.orElseSucceed(() => true),
        );
        yield* Stream.concat(
          Stream.make(initialEnabled),
          settings.streamChanges.pipe(
            Stream.map(
              (current) => current.enableProviderUpdateChecks && current.autoUpdateProviders,
            ),
          ),
        ).pipe(
          Stream.changes,
          Stream.drop(1),
          Stream.filter(Boolean),
          Stream.runForEach(() => Queue.offer(wakeQueue, undefined).pipe(Effect.asVoid)),
          Effect.ignoreCause({ log: true }),
          Effect.forkScoped,
        );

        yield* Effect.raceFirst(
          Effect.sleep(initialDelay).pipe(Effect.asVoid),
          Queue.take(wakeQueue).pipe(Effect.asVoid),
        );
        while (true) {
          yield* runCycle;
          yield* Effect.raceFirst(
            Effect.sleep(checkInterval).pipe(Effect.asVoid),
            Queue.take(wakeQueue).pipe(Effect.asVoid),
          );
        }
      }).pipe(Effect.scoped, Effect.ignoreCause({ log: true })),
    );
  }

  return ProviderAutoUpdater.of({ runCycle });
});

export const layer = Layer.effect(ProviderAutoUpdater, make());
