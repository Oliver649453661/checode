import { ProviderDriverKind, TextGenerationError } from "@cheche/contracts";
import { KiroSettings } from "../settings.ts";
import {
  resolveEffectiveProviderBinary,
  withInAppProviderEnvironment,
} from "@cheche/shared/DataHome";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@cheche/provider-core/server/driver";
import { ProviderDriverError } from "@cheche/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@cheche/provider-core/server/instanceEnvironment";
import { withInstanceIdentity } from "@cheche/provider-core/server/instanceIdentity";
import {
  hasCliTerminalAuthRuntime,
  makeCliTerminalAuthController,
} from "@cheche/provider-core/server/cliTerminalAuth";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@cheche/provider-core/server/maintenanceResolver";
import { makeManagedServerProvider } from "@cheche/provider-core/server/managedProvider";
import { withUsageAccess } from "@cheche/provider-core/server/usageLimits";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@cheche/provider-core/server/snapshotSettings";
import type { ProviderTextGeneration } from "@cheche/provider-core/server/textGeneration";
import { type KiroAdapterV2DriverEnv, makeKiroAdapterV2Driver } from "./adapter.ts";
import {
  buildInitialKiroProviderSnapshot,
  checkKiroProviderStatus,
  readKiroAccountUsage,
  kiroDefaultModelId,
} from "./status.ts";

const DRIVER_KIND = ProviderDriverKind.make("kiro");
const decodeKiroSettings = Schema.decodeSync(KiroSettings);
const MAINTENANCE = makeManualOnlyProviderMaintenanceCapabilities({
  provider: DRIVER_KIND,
  packageName: null,
});

const unsupportedTextGeneration: ProviderTextGeneration = (() => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail: "Kiro does not provide application text generation.",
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

export type KiroDriverEnv =
  | KiroAdapterV2DriverEnv
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | ProviderHost.ProviderHost;

export const KiroDriver: ProviderDriver<KiroSettings, KiroDriverEnv> = {
  driverKind: DRIVER_KIND,
  usage: { kind: "limits", provider: "kiro" },
  metadata: {
    displayName: "Kiro",
    supportsMultipleInstances: true,
  },
  configSchema: KiroSettings,
  defaultConfig: (): KiroSettings => decodeKiroSettings({}),
  create: Effect.fn("KiroDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment,
    usageAccess = Effect.succeed(false),
    enabled,
    config,
  }) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const crypto = yield* SecureRandom.SecureRandom;
    const host = yield* ProviderHost.ProviderHost;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const mergedEnv = yield* mergeProviderInstanceEnvironment(
      environment,
      yield* HostProcess.Environment,
    );
    const resolveLiveKiro = () => {
      const env = withInAppProviderEnvironment(host.paths.baseDir, mergedEnv);
      return {
        env,
        config: {
          ...config,
          enabled,
          binaryPath: resolveEffectiveProviderBinary({
            configuredPath: config.binaryPath,
            defaultCommand: "kiro-cli",
            cliId: "kiro",
            baseDir: host.paths.baseDir,
            env,
            homeDirectory,
            platform,
          }),
        } satisfies KiroSettings,
      };
    };
    const initialLive = resolveLiveKiro();
    const continuationIdentity = defaultProviderContinuationIdentity({
      driverKind: DRIVER_KIND,
      instanceId,
    });
    const canTerminalAuth = yield* hasCliTerminalAuthRuntime;
    const stampInstanceIdentity = withInstanceIdentity({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
    });
    const stampIdentity = (provider: Parameters<typeof stampInstanceIdentity>[0]) => {
      const stamped = stampInstanceIdentity(provider);
      return canTerminalAuth
        ? {
            ...stamped,
            auth: { ...stamped.auth, canLogout: true },
            setup: { canInstall: stamped.setup?.canInstall ?? false, canAuthenticate: true },
          }
        : stamped;
    };
    let lastKnownVersion: string | null = null;
    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(initialLive.config);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<KiroSettings>>({
      resolveMaintenance: () => Effect.succeed(MAINTENANCE),
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      initialSnapshot: (settings) =>
        buildInitialKiroProviderSnapshot(settings.provider).pipe(Effect.map(stampIdentity)),
      checkUsageLimits: withUsageAccess(
        usageAccess,
        Effect.suspend(() => {
          const live = resolveLiveKiro();
          return readKiroAccountUsage(live.config, live.env, lastKnownVersion);
        }),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      checkProvider: Effect.suspend(() => {
        const live = resolveLiveKiro();
        return checkKiroProviderStatus(live.config, live.env).pipe(
          Effect.tap((draft) =>
            Effect.sync(() => {
              if (draft.version !== null) lastKnownVersion = draft.version;
            }),
          ),
        );
      }).pipe(
        Effect.map(stampIdentity),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(SecureRandom.SecureRandom, crypto),
      ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Kiro snapshot.",
            cause,
          }),
      ),
    );

    const orchestrationAdapter = yield* makeKiroAdapterV2Driver(
      snapshot.getSnapshot.pipe(Effect.map((current) => kiroDefaultModelId(current.models))),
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
              driver: DRIVER_KIND,
              instanceId,
              detail: "Failed to build Kiro orchestration adapter.",
              cause,
            }),
        ),
      );

    const auth = canTerminalAuth
      ? yield* makeCliTerminalAuthController({
          instanceId,
          displayName: displayName ?? "Kiro",
          credentialBinding: {
            owner: "provider",
            key: `kiro:${initialLive.env.KIRO_HOME?.trim() || "default"}`,
          },
          methods: [
            {
              id: "login",
              name: "Kiro CLI login",
              description: "Sign in with Kiro CLI in the terminal below.",
              args: ["login"],
            },
          ],
          defaultMethodId: "login",
          logoutArgs: ["logout"],
          resolveBinary: () => resolveLiveKiro().config.binaryPath,
          cwd: host.paths.cwd,
          environment: () => resolveLiveKiro().env,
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
      orchestrationAdapter,
      textGeneration: unsupportedTextGeneration,
    } satisfies ProviderInstance;
  }),
};
