import { TextGenerationError } from "@cheche/contracts";
import { FxSettings } from "../settings.ts";
import * as HostProcess from "@cheche/shared/HostProcess";
import {
  resolveEffectiveProviderBinary,
  resolveManagedProviderExecutable,
} from "@cheche/shared/DataHome";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import { type FxAdapterV2DriverEnv, makeFxAdapterV2Driver } from "./adapter.ts";
import { ProviderDriverError } from "@cheche/provider-core/server/errors";
import {
  buildInitialFxProviderSnapshot,
  checkFxProviderStatus,
  readFxAccountUsage,
  readFxDefaultChoice,
} from "./status.ts";
import {
  makeManagedServerProvider,
  shouldRefreshProviderOnInterval,
} from "@cheche/provider-core/server/managedProvider";
import { withUsageAccess } from "@cheche/provider-core/server/usageLimits";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@cheche/provider-core/server/driver";
import { withInstanceIdentity } from "@cheche/provider-core/server/instanceIdentity";
import {
  hasCliTerminalAuthRuntime,
  makeCliTerminalAuthController,
} from "@cheche/provider-core/server/cliTerminalAuth";
import { resolveInAppProviderEnvironment } from "@cheche/provider-core/server/instanceEnvironment";
import { discoverFxSkills } from "./skills.ts";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@cheche/provider-core/server/maintenanceResolver";
import { fetchLatestFxVersion, makeFxMaintenance } from "./maintenance.ts";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@cheche/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@cheche/provider-core/server/textGeneration";
import { FX_DRIVER_KIND } from "./acpSupport.ts";

const decodeFxSettings = Schema.decodeSync(FxSettings);

// See `supportsTextGeneration` in status.ts.
const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "fx does not provide application text generation.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
})();

export type FxDriverEnv =
  | FxAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderHost.ProviderHost
  | ProviderLatestVersions.ProviderLatestVersions;

export const FxDriver: ProviderDriver<FxSettings, FxDriverEnv> = {
  driverKind: FX_DRIVER_KIND,
  usage: { kind: "limits", provider: "fx" },
  metadata: {
    displayName: "fx",
    supportsMultipleInstances: true,
  },
  configSchema: FxSettings,
  defaultConfig: (): FxSettings => decodeFxSettings({}),
  create: Effect.fn("FxDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    usageAccess = Effect.succeed(false),
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const host = yield* ProviderHost.ProviderHost;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const processEnv = yield* resolveInAppProviderEnvironment(
      host.paths.baseDir,
      environment,
      yield* HostProcess.Environment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: FX_DRIVER_KIND,
      instanceId,
    });
    const hasTerminalAuth = yield* hasCliTerminalAuthRuntime;
    const stampInstanceIdentity = withInstanceIdentity({
      instanceId,
      driverKind: FX_DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const stampIdentity = (provider: Parameters<typeof stampInstanceIdentity>[0]) => {
      const stamped = stampInstanceIdentity(provider);
      const canAuthenticate = hasTerminalAuth && (platform !== "win32" || stamped.installed);
      return canAuthenticate
        ? {
            ...stamped,
            auth: { ...stamped.auth, canLogout: false },
            setup: { canInstall: stamped.setup?.canInstall ?? false, canAuthenticate: true },
          }
        : stamped;
    };
    const effectiveConfig = {
      ...config,
      enabled,
      // An install or update may complete while this provider instance is already running.
      get binaryPath() {
        return resolveEffectiveProviderBinary({
          configuredPath: config.binaryPath,
          defaultCommand: "fx",
          cliId: "fx",
          baseDir: host.paths.baseDir,
          env: processEnv,
          homeDirectory,
          platform,
        });
      },
    } satisfies FxSettings;
    const externalMaintenance = yield* makeCachedProviderMaintenanceResolution(
      Effect.suspend(() =>
        resolveProviderMaintenanceCapabilitiesEffect(
          makeFxMaintenance(
            fetchLatestFxVersion().pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
          ),
          {
            binaryPath: effectiveConfig.binaryPath,
            env: processEnv,
            npmCacheDir: path.join(host.paths.providerStatusCacheDir, "npm"),
          },
        ),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );
    const managedMaintenance = makeManualOnlyProviderMaintenanceCapabilities({
      provider: FX_DRIVER_KIND,
      packageName: null,
    });
    let lastExternalBinaryPath: string | undefined;
    const resolveMaintenance: typeof externalMaintenance = (options) =>
      Effect.suspend(() => {
        const liveBinary = effectiveConfig.binaryPath;
        const managed = resolveManagedProviderExecutable(host.paths.baseDir, "fx");
        const isManaged =
          managed !== undefined &&
          (platform === "win32"
            ? liveBinary.toLowerCase() === managed.toLowerCase()
            : liveBinary === managed);
        if (isManaged) {
          return Effect.succeed(managedMaintenance);
        }
        const binaryChanged =
          lastExternalBinaryPath !== undefined && lastExternalBinaryPath !== liveBinary;
        lastExternalBinaryPath = liveBinary;
        return externalMaintenance(binaryChanged ? { fresh: true } : options);
      });
    const checkUsageLimits = withUsageAccess(
      usageAccess,
      Effect.suspend(() => readFxAccountUsage(effectiveConfig, processEnv)),
    ).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<FxSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialFxProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkUsageLimits,
      checkProvider: Effect.suspend(() => checkFxProviderStatus(effectiveConfig, processEnv)).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
      refreshOnInterval: shouldRefreshProviderOnInterval,
      recoverUsageOnInterval: true,
      refreshUsageOnInterval: checkUsageLimits,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(currentSnapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.flatMap(publishSnapshot),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: FX_DRIVER_KIND,
            instanceId,
            detail: "Failed to build the fx provider snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeFxAdapterV2Driver((cwd) =>
      readFxDefaultChoice(effectiveConfig, processEnv, cwd).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    )
      .create({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: FX_DRIVER_KIND,
              instanceId,
              detail: "Failed to build the fx orchestration adapter.",
              cause,
            }),
        ),
      );

    const auth = hasTerminalAuth
      ? yield* makeCliTerminalAuthController({
          instanceId,
          displayName: displayName ?? "fx",
          credentialBinding: {
            owner: "provider",
            key: `fx:${processEnv.FX_HOME?.trim() || "default"}`,
          },
          methods: [
            {
              id: "gateway",
              name: "Vercel AI Gateway (fx login)",
              description: "Sign in to Vercel AI Gateway.",
              args: ["login"],
            },
            {
              id: "codex",
              name: "Codex subscription (fx login codex)",
              description: "Connect your Codex subscription to fx.",
              args: ["login", "codex"],
            },
            {
              id: "grok",
              name: "Grok subscription (fx login grok)",
              description: "Connect your Grok subscription to fx.",
              args: ["login", "grok"],
            },
          ],
          defaultMethodId: "gateway",
          resolveBinary: () => effectiveConfig.binaryPath,
          cwd: host.paths.cwd,
          environment: () => processEnv,
          onAfterAuth: snapshot.refresh,
        })
      : undefined;

    return {
      instanceId,
      driverKind: FX_DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      ...(auth ? { auth } : {}),
      snapshot,
      snapshotForCwd: (cwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverFxSkills({ cwd, environment: processEnv }).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              ),
            ]).pipe(Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills }))),
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
