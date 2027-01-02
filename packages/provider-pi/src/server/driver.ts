// User-wide ~/.pi/agent state makes continuation identity use default instance grouping.
import { ProviderDriverKind, type ServerProvider } from "@cheche/contracts";
import {
  resolveEffectiveProviderBinary,
  resolveManagedProviderExecutable,
} from "@cheche/shared/DataHome";
import * as HostProcess from "@cheche/shared/HostProcess";
import { PiSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import { PiMaintenanceResolver } from "./maintenance.ts";
import { piUsageReader } from "./usage.ts";
import { makePiTextGeneration } from "./textGeneration.ts";
import { PiAdapterV2Driver, type PiAdapterV2DriverEnv } from "./adapter.ts";
import { ProviderDriverError } from "@cheche/provider-core/server/errors";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import {
  makeManagedServerProvider,
  shouldRefreshProviderOnInterval,
} from "@cheche/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@cheche/provider-core/server/driver";
import type { ServerProviderDraft } from "@cheche/provider-core/server/snapshotProbe";
import { resolveInAppProviderEnvironment } from "@cheche/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@cheche/provider-core/server/maintenanceResolver";
import {
  hasCliTerminalAuthRuntime,
  makeCliTerminalAuthController,
} from "@cheche/provider-core/server/cliTerminalAuth";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@cheche/provider-core/server/snapshotSettings";

const decodePiSettings = Schema.decodeSync(PiSettings);

const DRIVER_KIND = ProviderDriverKind.make("pi");

export type PiDriverEnv =
  | PiAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const PiDriver: ProviderDriver<PiSettings, PiDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Pi",
    supportsMultipleInstances: true,
  },
  usage: piUsageReader,
  configSchema: PiSettings,
  defaultConfig: (): PiSettings => decodePiSettings({}),
  create: Effect.fn("PiDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const host = yield* ProviderHost.ProviderHost;
    // Pi runs extensions' session_start in its cwd; the server's cwd is $HOME on packaged desktop.
    const probeCwd = pathService.join(host.paths.providerStatusCacheDir, "pi-status-probe");
    const hostEnvironment = yield* HostProcess.Environment;
    const processEnv = yield* resolveInAppProviderEnvironment(
      host.paths.baseDir,
      environment,
      hostEnvironment,
    );
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const canTerminalAuth = yield* hasCliTerminalAuthRuntime;
    const stampInstanceIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const stampIdentity = (provider: Parameters<typeof stampInstanceIdentity>[0]) => {
      const stamped = stampInstanceIdentity(provider);
      return canTerminalAuth
        ? {
            ...stamped,
            auth: { ...stamped.auth, canLogout: false },
            setup: { canInstall: stamped.setup?.canInstall ?? false, canAuthenticate: true },
          }
        : stamped;
    };
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const effectiveConfig = {
      ...config,
      enabled,
      // An install or update may complete while this provider instance is already running.
      get binaryPath() {
        return resolveEffectiveProviderBinary({
          configuredPath: config.binaryPath,
          defaultCommand: "pi",
          cliId: "pi",
          baseDir: host.paths.baseDir,
          env: processEnv,
          homeDirectory,
          platform,
        });
      },
    } satisfies PiSettings;
    const externalMaintenance = yield* makeCachedProviderMaintenanceResolution(
      Effect.suspend(() =>
        resolveProviderMaintenanceCapabilitiesEffect(PiMaintenanceResolver, {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnv,
          npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
        }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );
    const managedMaintenance = makeManualOnlyProviderMaintenanceCapabilities({
      provider: DRIVER_KIND,
      packageName: null,
    });
    const resolveMaintenance: typeof externalMaintenance = (options) =>
      Effect.suspend(() => {
        const managed = resolveManagedProviderExecutable(host.paths.baseDir, "pi");
        return managed !== undefined && effectiveConfig.binaryPath === managed
          ? Effect.succeed(managedMaintenance)
          : externalMaintenance(options);
      });

    const orchestrationAdapter = yield* PiAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config: effectiveConfig,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makePiTextGeneration(
      effectiveConfig,
      processEnv,
      host.compatibility,
    );

    const checkProvider = fileSystem
      .makeDirectory(probeCwd, { recursive: true })
      .pipe(
        Effect.ignore,
        Effect.andThen(
          checkPiProviderStatus(effectiveConfig, processEnv, probeCwd, host.compatibility),
        ),
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<PiSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialPiProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkProvider,
      refreshOnInterval: shouldRefreshProviderOnInterval,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichPiSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Pi snapshot.",
            cause,
          }),
      ),
    );

    const auth = canTerminalAuth
      ? yield* makeCliTerminalAuthController({
          instanceId,
          displayName: displayName ?? "Pi",
          credentialBinding: {
            owner: "provider",
            key: `pi:${processEnv.PI_CODING_AGENT_DIR?.trim() || "default"}`,
          },
          methods: [
            {
              id: "login",
              name: "Pi terminal (/login)",
              description: "Run /login in the terminal below, then type /exit or press Ctrl+C.",
              args: [],
              allowNonZeroExit: true,
            },
          ],
          defaultMethodId: "login",
          resolveBinary: () => effectiveConfig.binaryPath,
          cwd: host.paths.cwd,
          environment: () => processEnv,
          onAfterAuth: snapshot.refresh,
        })
      : undefined;

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      ...(auth ? { auth } : {}),
      snapshot,
      snapshotForCwd: (workspaceCwd) =>
        !effectiveConfig.enabled
          ? snapshot.getSnapshot
          : Effect.all([
              snapshot.getSnapshot,
              discoverPiCommandsForCwd(effectiveConfig, processEnv, workspaceCwd).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: DRIVER_KIND,
                      instanceId,
                      detail: "Failed to discover Pi workspace commands.",
                      cause,
                    }),
                ),
              ),
            ]).pipe(
              Effect.map(([machineSnapshot, commands]) => ({
                ...machineSnapshot,
                ...commands,
                slashCommandsPending: false,
              })),
            ),
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
