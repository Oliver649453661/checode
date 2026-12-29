import * as MacPermissions from "./permissions/MacPermissions.ts";
import { handleStdioError } from "./app/stdioErrors.ts";

for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", handleStdioError);
}

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Version output must flush before Electron exits, without acquiring the runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import type * as Digest from "effect/crypto/Digest";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Function from "effect/Function";
import type * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Scope from "effect/Scope";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as Electron from "electron";

import * as NetService from "@cheche/shared/Net";
import * as HostProcess from "@cheche/shared/HostProcess";

import * as DesktopIpc from "./ipc/DesktopIpc.ts";
import * as ElectronApp from "./electron/ElectronApp.ts";
import * as ElectronDialog from "./electron/ElectronDialog.ts";
import * as ElectronMenu from "./electron/ElectronMenu.ts";
import * as ElectronPowerMonitor from "./electron/ElectronPowerMonitor.ts";
import * as ElectronProtocol from "./electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "./electron/ElectronSafeStorage.ts";
import * as ElectronShell from "./electron/ElectronShell.ts";
import * as ElectronTheme from "./electron/ElectronTheme.ts";
import * as ElectronUpdater from "./electron/ElectronUpdater.ts";
import * as ElectronWindow from "./electron/ElectronWindow.ts";
import * as DesktopApp from "./app/DesktopApp.ts";
import * as DesktopAppActivation from "./app/DesktopAppActivation.ts";
import * as DesktopWebLinks from "./app/DesktopWebLinks.ts";
import * as DesktopAppIdentity from "./app/DesktopAppIdentity.ts";
import * as DesktopConnectionCatalogStore from "./app/DesktopConnectionCatalogStore.ts";
import * as DesktopClerk from "./app/DesktopClerk.ts";
import * as DesktopCliCommand from "./app/DesktopCliCommand.ts";
import * as DesktopApplicationMenu from "./window/DesktopApplicationMenu.ts";
import * as DesktopAssets from "./app/DesktopAssets.ts";
import * as DesktopPrimaryPaste from "./app/DesktopPrimaryPaste.ts";
import * as DesktopBackendConfiguration from "./backend/DesktopBackendConfiguration.ts";
import * as DesktopBackendPool from "./backend/DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "./backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopNetworkInterfaces from "./backend/DesktopNetworkInterfaces.ts";
import * as DesktopEnvironment from "./app/DesktopEnvironment.ts";
import * as DesktopManagedPolicy from "./app/DesktopManagedPolicy.ts";
import * as DesktopLifecycle from "./app/DesktopLifecycle.ts";
import * as DesktopLinuxUrlHandlerEntry from "./app/DesktopLinuxUrlHandlerEntry.ts";
import * as DesktopShutdown from "./app/DesktopShutdown.ts";
import * as DesktopObservability from "./app/DesktopObservability.ts";
import * as DesktopServerExposure from "./backend/DesktopServerExposure.ts";
import * as DesktopClientSettings from "./settings/DesktopClientSettings.ts";
import * as DesktopSavedEnvironments from "./settings/DesktopSavedEnvironments.ts";
import * as DesktopSnapShot from "./snapShot/DesktopSnapShot.ts";
import * as DesktopAppSettings from "./settings/DesktopAppSettings.ts";
import * as DesktopPreReadyFileSystem from "./app/DesktopPreReadyFileSystem.ts";
import * as DesktopPreReadyPlatform from "./app/DesktopPreReadyPlatform.ts";
import * as DesktopShellEnvironment from "./shell/DesktopShellEnvironment.ts";
import * as DesktopSshEnvironmentService from "./ssh/DesktopSshEnvironmentService.ts";
import * as DesktopSshPasswordPrompts from "./ssh/DesktopSshPasswordPrompts.ts";
import * as DesktopState from "./app/DesktopState.ts";
import * as DesktopLegacyLocalStorage from "./app/DesktopLegacyLocalStorage.ts";
import * as DesktopTelemetryPublisher from "./telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopRendererHistory from "./telemetry/DesktopRendererHistory.ts";
import * as DesktopUpdatePolicy from "./updates/DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./updates/DesktopUpdates.ts";
import * as BrowserImportService from "./preview/BrowserImport/BrowserImportService.ts";
import * as AppleSpeechService from "./speech/AppleSpeechService.ts";
import * as BrowserSession from "./preview/BrowserSession.ts";
import * as DesktopBrowserHost from "./preview/DesktopBrowserHost.ts";
import * as LoopbackTunnel from "./preview/LoopbackTunnel.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PreviewPasskeys from "./preview/Passkeys.ts";
import * as DesktopWindow from "./window/DesktopWindow.ts";
import * as DesktopWslBackend from "./wsl/DesktopWslBackend.ts";
import * as DesktopWslEnvironment from "./wsl/DesktopWslEnvironment.ts";
import * as DesktopWslServerTree from "./wsl/DesktopWslServerTree.ts";

if (process.argv.includes("--version")) {
  try {
    NodeFS.writeSync(process.stdout.fd, `${Electron.app.getVersion()}\n`);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EPIPE") throw error;
  }
  Electron.app.exit(0);
}

const layerDesktopEnvironment = Layer.unwrap(
  Effect.gen(function* () {
    const metadata = yield* Effect.service(ElectronApp.ElectronApp).pipe(
      Effect.flatMap((app) => app.metadata),
    );
    const platform = yield* HostProcess.Platform;
    const processArch = yield* HostProcess.Architecture;
    return DesktopEnvironment.layer({
      dirname: __dirname,
      homeDirectory: NodeOS.homedir(),
      platform,
      processArch,
      ...metadata,
    });
  }),
);

const layerDesktopSshEnvironment = Layer.effect(
  DesktopSshEnvironmentService.DesktopSshEnvironment,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const env = yield* HostProcess.Environment;
    const layerScope = yield* Scope.Scope;
    const runtimeContext = yield* Effect.context<
      | DesktopSshPasswordPrompts.DesktopSshPasswordPrompts
      | ChildProcessSpawner.ChildProcessSpawner
      | Digest.Digest
      | SecureRandom.SecureRandom
      | FileSystem.FileSystem
      | Path.Path
      | HttpClient.HttpClient
      | NetService.NetService
    >();
    const instanceRef = yield* SynchronizedRef.make(
      Option.none<DesktopSshEnvironmentService.DesktopSshEnvironment["Service"]>(),
    );
    const getService = SynchronizedRef.modifyEffect(instanceRef, (current) => {
      if (Option.isSome(current)) return Effect.succeed([current.value, current] as const);
      return Effect.gen(function* () {
        const mod = yield* Effect.promise(() => import("./ssh/DesktopSshEnvironment.ts"));
        const resolveLauncherId = yield* Effect.cached(
          mod
            .readOrCreateLauncherId(environment.path.join(environment.stateDir, "ssh-launcher-id"))
            .pipe(Effect.provide(runtimeContext)),
        );
        const sshLayer = mod.layer({
          // Per connect: the login shell's environment is installed after this layer is built.
          resolveCliRunner: Effect.sync(() => mod.resolveDesktopSshCliRunner(environment, env)),
          resolveLauncherId,
        });
        const built = yield* Layer.build(sshLayer).pipe(
          Scope.provide(layerScope),
          Effect.provide(runtimeContext),
        );
        const service = yield* Effect.service(
          DesktopSshEnvironmentService.DesktopSshEnvironment,
        ).pipe(Effect.provide(built));
        return [service, Option.some(service)] as const;
      });
    });

    return DesktopSshEnvironmentService.DesktopSshEnvironment.of({
      discoverHosts: Effect.fnUntraced(function* (input) {
        return yield* (yield* getService).discoverHosts(input);
      }),
      resolveHost: Effect.fnUntraced(function* (alias) {
        return yield* (yield* getService).resolveHost(alias);
      }),
      ensureEnvironment: Effect.fnUntraced(function* (target, options) {
        return yield* (yield* getService).ensureEnvironment(target, options);
      }),
      finishTunnelClaim: Effect.fnUntraced(function* (claim, retain) {
        const current = yield* SynchronizedRef.get(instanceRef);
        if (Option.isSome(current)) yield* current.value.finishTunnelClaim(claim, retain);
      }),
      disconnectEnvironment: Effect.fnUntraced(function* (target) {
        return yield* (yield* getService).disconnectEnvironment(target);
      }),
      closeAllTunnels: SynchronizedRef.get(instanceRef).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.void,
            onSome: (service) => service.closeAllTunnels,
          }),
        ),
      ),
    });
  }),
);

const layerAppleSpeech = Layer.unwrap(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin") {
      const unavailable = { ok: false, code: "unavailable" } as const;
      const returnUnavailable = Function.constant(Effect.succeed(unavailable));
      return Layer.succeed(AppleSpeechService.AppleSpeech, {
        supportedLocales: Effect.succeed([]),
        prepare: returnUnavailable,
        transcribe: returnUnavailable,
      });
    }
    const mod = yield* Effect.promise(() => import("./speech/AppleSpeech.ts"));
    return mod.layer;
  }),
);

const layerBrowserImport = Layer.effect(
  BrowserImportService.BrowserImport,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const runtimeContext = yield* Effect.context<
      | BrowserSession.BrowserSession
      | DesktopEnvironment.DesktopEnvironment
      | DesktopManagedPolicy.DesktopManagedPolicy
      | FileSystem.FileSystem
      | Path.Path
      | ChildProcessSpawner.ChildProcessSpawner
    >();
    const loadService = yield* Effect.cached(
      Effect.gen(function* () {
        const browserImportMod = yield* Effect.promise(
          () => import("./preview/BrowserImport/BrowserImport.ts"),
        );
        if (platform === "linux") {
          const linuxSecretMod = yield* Effect.promise(
            () => import("./preview/BrowserImport/LinuxBrowserSecret.ts"),
          );
          return yield* browserImportMod.make.pipe(
            Effect.provide(linuxSecretMod.layer),
            Effect.provide(runtimeContext),
          );
        }
        return yield* browserImportMod.make.pipe(Effect.provide(runtimeContext));
      }),
    );
    return BrowserImportService.BrowserImport.of({
      listSources: loadService.pipe(Effect.flatMap((service) => service.listSources)),
      importCookies: Effect.fnUntraced(function* (input) {
        return yield* (yield* loadService).importCookies(input);
      }),
    });
  }),
);

const layerDesktopLinuxUrlHandler = Layer.unwrap(
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "linux") {
      return Layer.succeed(DesktopLinuxUrlHandlerEntry.DesktopLinuxUrlHandler, {
        register: Effect.void,
      });
    }
    const mod = yield* Effect.promise(() => import("./app/DesktopLinuxUrlHandler.ts"));
    return mod.layer;
  }),
);

const layerElectron = Layer.mergeAll(
  ElectronApp.layer,
  ElectronDialog.layer,
  ElectronMenu.layer,
  ElectronPowerMonitor.layer,
  ElectronProtocol.layer,
  ElectronSafeStorage.layer,
  ElectronShell.layer,
  ElectronTheme.layer,
  ElectronUpdater.layer,
  ElectronWindow.layer,
  DesktopIpc.layer(Electron.ipcMain).pipe(Layer.provide(ElectronWindow.layer)),
);

const layerDesktopFoundation = Layer.mergeAll(
  MacPermissions.layer,
  DesktopManagedPolicy.layer,
  DesktopState.layer,
  DesktopShutdown.layer,
  DesktopLegacyLocalStorage.layer,
  DesktopAppSettings.layer,
  DesktopClientSettings.layer,
  DesktopConnectionCatalogStore.layer.pipe(Layer.provideMerge(DesktopSavedEnvironments.layer)),
  DesktopAssets.layer,
  DesktopPrimaryPaste.layer,
  DesktopObservability.layer,
  DesktopRendererHistory.layer,
  layerAppleSpeech,
).pipe(Layer.provideMerge(layerDesktopEnvironment));

const layerDesktopSsh = layerDesktopSshEnvironment.pipe(
  Layer.provideMerge(DesktopSshPasswordPrompts.layer()),
);

const layerDesktopServerExposure = DesktopServerExposure.layer.pipe(
  Layer.provideMerge(DesktopNetworkInterfaces.layer),
  Layer.provideMerge(layerDesktopFoundation),
);

const layerDesktopPreview = PreviewManager.layer.pipe(
  Layer.provideMerge(LoopbackTunnel.layer),
  Layer.provideMerge(DesktopBrowserHost.layer),
  // IPC needs both services on the same BrowserSession.
  Layer.provideMerge(layerBrowserImport),
  Layer.provideMerge(BrowserSession.layer),
  Layer.provideMerge(PreviewPasskeys.layer),
  Layer.provideMerge(layerDesktopFoundation),
);

const layerDesktopWindow = DesktopWindow.layer.pipe(
  Layer.provideMerge(layerDesktopServerExposure),
  Layer.provideMerge(layerDesktopPreview),
);

const layerDesktopSnapShot = DesktopSnapShot.layer.pipe(
  Layer.provideMerge(layerDesktopWindow),
  Layer.provideMerge(layerDesktopFoundation),
);
const layerDesktopAppActivation = DesktopAppActivation.layer.pipe(
  Layer.provide(layerDesktopWindow),
);

const layerDesktopBackend = DesktopBackendPool.layer.pipe(
  Layer.provideMerge(DesktopAppIdentity.layer),
  Layer.provideMerge(DesktopBackendConfiguration.layer),
  Layer.provideMerge(DesktopWslEnvironment.layer),
  Layer.provideMerge(DesktopWslServerTree.layer),
  Layer.provideMerge(DesktopTelemetryPublisher.layer),
  Layer.provideMerge(DesktopShellEnvironment.layer),
  Layer.provideMerge(layerDesktopWindow),
);

const layerDesktopWslBackend = DesktopWslBackend.layer.pipe(
  Layer.provideMerge(layerDesktopBackend),
);

const layerDesktopLocalEnvironmentAuth = DesktopLocalEnvironmentAuth.layer.pipe(
  Layer.provideMerge(layerDesktopBackend),
);

const layerDesktopApplication = Layer.mergeAll(
  DesktopLifecycle.layer,
  layerDesktopAppActivation,
  DesktopWebLinks.layer,
  DesktopApplicationMenu.layer,
  layerDesktopLinuxUrlHandler,
  DesktopCliCommand.layer,
).pipe(
  Layer.provideMerge(layerDesktopSnapShot),
  Layer.provideMerge(
    DesktopUpdates.layer.pipe(
      Layer.provide(DesktopUpdatePolicy.layer),
      // The same layer as the foundation's, so the policy is still read once.
      Layer.provide(DesktopManagedPolicy.layer),
    ),
  ),
  // Updates closes the same tunnels the SSH IPC opens before quitAndInstall.
  Layer.provideMerge(layerDesktopSsh),
  Layer.provideMerge(layerDesktopWslBackend),
  Layer.provideMerge(layerDesktopLocalEnvironmentAuth),
);

// Clerk resolves userData before Electron is ready, so it gets the synchronous FileSystem.
const layerDesktopClerk = DesktopClerk.layer.pipe(
  Layer.provide(DesktopPreReadyFileSystem.layer),
  Layer.provideMerge(ElectronShell.layer),
  Layer.provideMerge(layerDesktopEnvironment),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(ElectronApp.layer),
);

const layerDesktopApplicationRuntime = layerDesktopApplication.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(NodeHttpClient.layerUndici),
  Layer.provideMerge(NetService.layer),
  Layer.provideMerge(layerElectron),
);

// Pre-ready setup and Clerk must not yield before Clerk registers its scheme.
const layerDesktopRuntime = layerDesktopClerk.pipe(
  Layer.flatMap((clerkContext) =>
    layerDesktopApplicationRuntime.pipe(Layer.provideMerge(Layer.succeedContext(clerkContext))),
  ),
  Layer.provideMerge(DesktopPreReadyPlatform.layer),
);

DesktopApp.program.pipe(Effect.provide(layerDesktopRuntime), NodeRuntime.runMain);
