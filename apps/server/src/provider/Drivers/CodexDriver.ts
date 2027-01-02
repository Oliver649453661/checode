import { resolveProviderProbeTimeoutMs } from "@cheche/provider-core/server/snapshotProbe";
import { CodexSettings, ProviderDriverKind } from "@cheche/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Signature from "effect/crypto/Signature";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import type * as CodexUsageHistory from "../../usage/CodexUsageHistory.ts";
import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@cheche/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@cheche/provider-core/server/ProviderEventLoggers";
import {
  createCodexAdapterV2,
  type CodexAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkCodexProviderStatus,
  makeCodexAppServerHelper,
  makePendingCodexProvider,
  makeCodexSkillsProbe,
  probeCodexUsageLimits,
  withCodexAppServerClient,
} from "../CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import {
  watchDirectoryEntry,
  watchDirectoryReplacements,
} from "../../watchDirectoryReplacements.ts";
import { makeManagedServerProvider } from "@cheche/provider-core/server/managedProvider";
import * as ModelCatalog from "@cheche/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import type { ProviderDriver, ProviderInstance } from "@cheche/provider-core/server/driver";
import { withInstanceIdentity } from "@cheche/provider-core/server/instanceIdentity";
import {
  mergeEnvironmentVariables,
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@cheche/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
  type ProviderMaintenanceCapabilities,
} from "@cheche/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@cheche/provider-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  codexHomeConfig,
  codexHomeLaunchArgs,
  codexLaunchEnvironment,
  materializeCodexShadowHome,
  normalizeCodexEnvironment,
  resolveCodexInstanceHomeLayout,
} from "./CodexHomeLayout.ts";
import {
  makeManagedCodexProvider,
  shouldRefreshCodexProviderOnInterval,
} from "./CodexManagedProvider.ts";
import { makeCodexNativeAuth } from "./CodexNativeAuth.ts";
import { codexUsageReader } from "./codexUsage.ts";
import {
  isDefaultCodexBinaryPath,
  resolveLocalCodexExecutable,
  type LocalCodexProbeCacheEntry,
  type WindowsAppxLocationsCacheEntry,
} from "../CodexExecutable.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostProcess from "@cheche/shared/HostProcess";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("codex");
const CODEX_STANDALONE_HOME_PATTERN = /^(.*)\/packages\/standalone\//is;

function codexStandaloneHome(commandPath: string): string | null {
  // Slash replacement preserves indices; Unicode lowercasing can change the path length.
  const match = CODEX_STANDALONE_HOME_PATTERN.exec(commandPath.replaceAll("\\", "/"));
  if (!match) {
    return null;
  }
  const home = match[1]!;
  // Keep root separators: `C:` is drive-relative, and an empty home is not `/`.
  const isRoot = home === "" || /^[a-z]:$/i.test(home);
  return commandPath.slice(0, home.length + (isRoot ? 1 : 0));
}

// Standalone updates locate their install through CODEX_HOME. Account and auth-overlay
// homes can share an executable, so only the updater uses the executable's owning home.
function makeCodexMaintenanceResolver(sharedHomePath: string) {
  return makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: "@openai/codex",
    mise: { tool: "codex" },
    nativeUpdate: {
      args: ["update"],
      isCommandPath: (commandPath) => codexStandaloneHome(commandPath) !== null,
      requiresCommandPath: true,
      env: (context) =>
        mergeEnvironmentVariables(
          context.env,
          {
            CODEX_HOME:
              codexStandaloneHome(context.realCommandPath) ??
              codexStandaloneHome(context.resolvedCommandPath) ??
              sharedHomePath,
          },
          context.platform,
        ),
    },
  });
}

// `codex update` installs this channel's release, which can lag npm's latest tag.
const CODEX_NATIVE_CHANNEL = "https://releases.openai.com/codex/channels/latest";
const CodexNativeRelease = Schema.Struct({ tag_name: Schema.String });

function withCodexNativeLatestVersion(
  capabilities: ProviderMaintenanceCapabilities,
  http: HttpClient.HttpClient,
): ProviderMaintenanceCapabilities {
  if (capabilities.update?.lockKey !== `${DRIVER_KIND}-native`) return capabilities;
  return {
    ...capabilities,
    latestVersion: null,
    latestVersionCacheKey: CODEX_NATIVE_CHANNEL,
    lookupLatestVersion: http.get(CODEX_NATIVE_CHANNEL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(CodexNativeRelease)),
      Effect.map((release) => /^rust-v(\d+\.\d+\.\d+)$/.exec(release.tag_name)?.[1] ?? null),
      Effect.timeoutOption("4 seconds"),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    ),
  };
}

export type CodexDriverEnv =
  | CodexAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | Digest.Digest
  | SecureRandom.SecureRandom
  | Signature.Signature
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironmentIdentity
  | CodexInstallation.CodexInstallation
  | CodexManagedTokenBroker.CodexManagedTokenBroker;

export const CodexDriver: ProviderDriver<
  CodexSettings,
  CodexDriverEnv,
  Path.Path | CodexUsageHistory.CodexUsageHistory
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  usage: codexUsageReader,
  create: Effect.fn("CodexDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    enabled,
    config,
  }) {
    if (config.setupMode === "managed")
      return yield* makeManagedCodexProvider({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
      });
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
    const fileSystem = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const host = yield* ProviderHost.ProviderHost;
    const providerScope = yield* Scope.Scope;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const installation = yield* CodexInstallation.CodexInstallation;
    const modelCatalog = yield* ModelCatalog.ModelCatalog;
    const currentCatalog = modelCatalog.current(DRIVER_KIND);
    const platform = yield* HostProcess.Platform;
    const rawProcessEnv = normalizeCodexEnvironment(
      yield* withVendorCliInstallPath(
        yield* mergeProviderInstanceEnvironment(environment, yield* HostProcess.Environment),
      ),
      platform,
    );
    const homeConfig = codexHomeConfig(config, rawProcessEnv);
    const homeLayout = yield* resolveCodexInstanceHomeLayout(
      serverConfig.stateDir,
      instanceId,
      homeConfig,
    );
    const effectiveLaunchArgs = codexHomeLaunchArgs(
      pathService,
      homeLayout,
      resolveCodexLaunchArgs(config.launchArgs, rawProcessEnv),
    );
    const processEnv = codexLaunchEnvironment(homeLayout, rawProcessEnv);
    const effectiveHomeConfig =
      homeLayout.mode === "authOverlay" && homeLayout.effectiveHomePath
        ? { ...homeConfig, shadowHomePath: homeLayout.effectiveHomePath }
        : homeConfig;
    const continuationIdentity = codexContinuationIdentity(homeLayout);
    const runtimePaths = {
      homePath: homeLayout.sharedHomePath,
      shadowHomePath:
        homeLayout.mode === "authOverlay" ? (homeLayout.effectiveHomePath ?? null) : null,
    };
    const stampInstance = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const stampSnapshot = <S extends Parameters<typeof stampInstance>[0]>(draft: S) =>
      stampInstance({
        ...draft,
        setup: { canAuthenticate: true, canInstall: draft.setup?.canInstall ?? false },
        runtimePaths,
      });
    yield* materializeCodexShadowHome(homeLayout).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: cause.message,
            cause,
          }),
      ),
    );
    const configuredBinaryPath = expandHomePath(
      config.binaryPath,
      yield* HostProcess.HomeDirectory,
    );
    const localDiscoveryCache =
      installation.localDiscoveryCache instanceof Map
        ? installation.localDiscoveryCache
        : new Map<string, LocalCodexProbeCacheEntry>();
    const localAppxCache =
      installation.localAppxCache instanceof Map
        ? installation.localAppxCache
        : new Map<string, WindowsAppxLocationsCacheEntry>();
    const localProbePath =
      typeof installation.localProbePath === "string"
        ? installation.localProbePath
        : pathService.join(host.paths.providerStatusCacheDir, "codex-local-probe.json");
    const resolveBinaryPath = Effect.fn("CodexDriver.resolveBinaryPath")(function* () {
      if (platform !== "win32" || !isDefaultCodexBinaryPath(configuredBinaryPath)) {
        return configuredBinaryPath;
      }
      const discovered = yield* resolveLocalCodexExecutable({
        platform,
        environment: processEnv,
        homePath: homeLayout.sharedHomePath,
        managedDirectory: installation.managedDirectory,
        localProbePath,
        cache: localDiscoveryCache,
        appxCache: localAppxCache,
        compatibility: (version) =>
          typeof installation.compatibility === "function"
            ? installation.compatibility(version)
            : Effect.succeed(
                ModelManifest.providerCompatibility(
                  ModelManifest.BUNDLED_MODEL_MANIFEST,
                  DRIVER_KIND,
                  version,
                ),
              ),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
      return discovered?.executablePath ?? configuredBinaryPath;
    });
    const resolvedBinaryPath = enabled ? yield* resolveBinaryPath() : configuredBinaryPath;
    const effectiveConfig = {
      ...config,
      enabled,
      binaryPath: resolvedBinaryPath,
      homePath: homeLayout.effectiveHomePath ?? "",
      launchArgs: effectiveLaunchArgs,
    } satisfies CodexSettings;
    const resolveCurrentConfig = !enabled
      ? Effect.succeed(effectiveConfig)
      : resolveBinaryPath().pipe(
          Effect.map((binaryPath) =>
            binaryPath === effectiveConfig.binaryPath
              ? effectiveConfig
              : { ...effectiveConfig, binaryPath },
          ),
        );
    const resolveRuntime = resolveCurrentConfig.pipe(
      Effect.map((currentConfig) => ({
        config: currentConfig,
        environment: processEnv,
        revision: currentConfig.binaryPath,
        subscriptionSharing: false,
      })),
    );
    const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
      resolveCurrentConfig.pipe(
        Effect.flatMap((currentConfig) =>
          resolveProviderMaintenanceCapabilitiesEffect(
            makeCodexMaintenanceResolver(homeLayout.sharedHomePath),
            {
              binaryPath: currentConfig.binaryPath,
              env: processEnv,
              npmCacheDir: pathService.join(host.paths.providerStatusCacheDir, "npm"),
            },
          ),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      ),
    );
    const resolveMaintenance: typeof resolveInstallation = (options) =>
      resolveInstallation(options).pipe(
        Effect.map((capabilities) => withCodexNativeLatestVersion(capabilities, httpClient)),
      );

    const skillNamesByCwd = new Map<string, ReadonlySet<string>>();
    const orchestrationAdapter = yield* createCodexAdapterV2(
      {
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config: { ...effectiveHomeConfig, binaryPath: resolvedBinaryPath },
      },
      {
        onUsageLimits: (update) => snapshot.applyUsageLimits(update),
        models: Effect.suspend(() => snapshot.getSnapshot).pipe(
          Effect.map((value) => value.models),
        ),
        resolveRuntime,
        homeLayout,
        compatibility: installation.compatibility,
        skillNamesByCwd,
      },
    ).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Codex orchestration adapter.",
            cause,
          }),
      ),
    );

    // Kick the TTL-gated manifest refresh in the background and classify with the in-memory
    // manifest, so a slow or hung fetch never delays the provider check.
    const checkProvider = modelCatalog.refreshInBackground.pipe(
      Effect.andThen(
        Effect.zipWith(
          resolveCurrentConfig.pipe(
            Effect.flatMap((currentConfig) =>
              checkCodexProviderStatus(currentConfig, undefined, processEnv).pipe(
                Effect.provideService(Scope.Scope, providerScope),
              ),
            ),
          ),
          currentCatalog,
          (draft, catalog) => stampSnapshot(applyCodexModelCatalog(draft, catalog)),
          { concurrent: true },
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );
    const codexHelper = yield* makeCodexAppServerHelper().pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const checkUsageLimits = resolveCurrentConfig.pipe(
      Effect.flatMap((currentConfig) =>
        probeCodexUsageLimits({
          helper: codexHelper,
          codexSettings: currentConfig,
          environment: processEnv,
        }),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        Effect.zipWith(
          makePendingCodexProvider(settings.provider),
          currentCatalog,
          (draft, catalog) => stampSnapshot(applyCodexModelCatalog(draft, catalog)),
        ),
      checkProvider,
      checkUsageLimits,
      refreshOnInterval: shouldRefreshCodexProviderOnInterval,
      recoverUsageOnInterval: true,
      awaitEnrichmentOnRefresh: true,
      enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
          Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Codex snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );
    // The auth.json directory. Auth overlays use effectiveHomePath; the continuation key would
    // conflate them with shared homes.
    const accountKey = homeLayout.effectiveHomePath ?? homeLayout.sharedHomePath;
    const textGeneration = yield* makeCodexTextGeneration(
      effectiveConfig,
      processEnv,
      snapshot.getSnapshot,
      resolveRuntime,
    );
    const probeSkills = yield* makeCodexSkillsProbe(codexHelper).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    const snapshotForCwd = (cwd: string) =>
      !effectiveConfig.enabled
        ? snapshot.getSnapshot
        : Effect.all([
            snapshot.getSnapshot,
            resolveCurrentConfig.pipe(
              Effect.flatMap((currentConfig) =>
                probeSkills({
                  binaryPath: currentConfig.binaryPath,
                  homePath: currentConfig.homePath,
                  launchArgs: resolveCodexLaunchArgs(currentConfig.launchArgs, processEnv),
                  cwd,
                  environment: processEnv,
                }),
              ),
              Effect.timeout(resolveProviderProbeTimeoutMs("codex", 20_000, processEnv)),
              Effect.tap((skills) =>
                Effect.sync(() =>
                  skillNamesByCwd.set(
                    cwd,
                    new Set(skills.flatMap((skill) => (skill.enabled ? [skill.name] : []))),
                  ),
                ),
              ),
            ),
          ]).pipe(
            Effect.map(([machineSnapshot, skills]) => ({ ...machineSnapshot, skills })),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: `Failed to probe Codex skills for '${cwd}'`,
                  cause,
                }),
            ),
          );

    // Redemption spends account credit; serialize by the auth.json directory, keep one idempotency key
    // until the outcome, and bound the wait so a hung app-server cannot hold the account lock.
    const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = () =>
      resetCreditCoordinator
        .redeem(accountKey, (idempotencyKey) =>
          Effect.gen(function* () {
            const currentConfig = yield* resolveCurrentConfig;
            const { client } = yield* withCodexAppServerClient({
              binaryPath: currentConfig.binaryPath,
              homePath: currentConfig.homePath,
              launchArgs: resolveCodexLaunchArgs(currentConfig.launchArgs, processEnv),
              cwd: process.cwd(),
              environment: processEnv,
            });
            const response = yield* client.request("account/rateLimitResetCredit/consume", {
              idempotencyKey,
            });
            return response.outcome;
          }).pipe(Effect.scoped, Effect.timeout("20 seconds")),
        )
        .pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail: "Codex could not redeem the reset credit.",
                cause,
              }),
          ),
          Effect.tap((outcome) =>
            ResetCreditCoordinator.refreshAfterRedemption({
              outcome,
              getSnapshot: snapshot.getSnapshot,
              refresh: snapshot.refresh,
            }).pipe(
              Effect.filterOrFail(
                (confirmed) => confirmed,
                () =>
                  new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail:
                      "The reset was applied, but Codex could not confirm the new limits. Refresh to check.",
                  }),
              ),
            ),
          ),
        );

    const auth = yield* makeCodexNativeAuth({
      instanceId,
      homeLayout,
      hasExplicitHomePath: homeConfig.homePath.trim().length > 0,
      processEnv,
      resolveCurrentConfig,
      invalidateHelper: codexHelper.invalidateAll,
      refreshSnapshot: snapshot.refresh,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, pathService),
    );

    // `codex login` and `codex logout` rewrite auth.json outside Che.
    // A missing home cannot be watched, so wait for it, watch it, and recheck once that watch
    // is ready: a login written before then produces no event.
    const authChanges = (
      recheckWhenReady: boolean,
    ): Stream.Stream<unknown, PlatformError.PlatformError> =>
      Stream.unwrap(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const changes = fileSystem
            .watch(accountKey, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
            .pipe(Stream.filter((event) => pathService.basename(event.path) === "auth.json"));
          return recheckWhenReady
            ? Stream.merge(changes, Stream.fromEffect(Deferred.await(ready)))
            : changes;
        }),
      ).pipe(
        Stream.catchReason("PlatformError", "NotFound", () =>
          Stream.fromEffect(
            fileSystem
              .exists(accountKey)
              .pipe(Effect.repeat({ until: Boolean, schedule: Schedule.spaced("1 second") })),
          ).pipe(Stream.drain, Stream.concat(Stream.suspend(() => authChanges(true)))),
        ),
      );
    // A watch follows the folder it opened, so when the home is replaced, watch the new one.
    let homeWatched = false;
    const homeChanges = watchDirectoryReplacements(
      (ready) => watchDirectoryEntry(pathService.resolve(accountKey), ready),
      Stream.suspend(() => {
        const replaced = homeWatched;
        homeWatched = true;
        return authChanges(replaced).pipe(Stream.as(undefined), Stream.ignoreCause({ log: true }));
      }),
    );
    if (effectiveConfig.enabled) {
      yield* homeChanges.pipe(
        Stream.debounce(Duration.millis(250)),
        Stream.runForEach(() =>
          codexHelper.invalidateAll.pipe(
            Effect.andThen(snapshot.refresh),
            Effect.ignoreCause({ log: true }),
          ),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkScoped,
      );
    }
    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd,
      consumeResetCredit,
      auth,
      orchestrationAdapter,
      textGeneration,
    } satisfies ProviderInstance;
  }),
};
