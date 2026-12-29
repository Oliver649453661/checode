import { assert, describe, it } from "@effect/vitest";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import { ChildProcessSpawner } from "effect/process";
import * as NetService from "@cheche/shared/Net";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));
vi.mock("@clerk/electron", () => ({ createClerkBridge: vi.fn() }));
vi.mock("@clerk/electron/storage", () => ({ storage: vi.fn() }));
vi.mock("../ipc/DesktopIpcHandlers.ts", () => ({
  installDesktopIpcHandlers: () => Effect.void,
}));
vi.mock("../updates/DesktopRemoteUpdates.ts", () => ({ listen: Effect.void }));
vi.mock("../backend/DesktopBackendRecoveryProcess.ts", () => ({
  make: () => ({ recover: async () => undefined }),
}));
vi.mock("./DesktopStartupRecovery.ts", () => ({ listen: Effect.void }));

import * as DesktopApp from "./DesktopApp.ts";
import * as DesktopAppActivation from "./DesktopAppActivation.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopClerk from "./DesktopClerk.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopLinuxUrlHandler from "./DesktopLinuxUrlHandlerEntry.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";

import * as BrowserImport from "../preview/BrowserImport/BrowserImportService.ts";
import * as DesktopBackendConfiguration from "../backend/DesktopBackendConfiguration.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopConnectionCatalogStore from "./DesktopConnectionCatalogStore.ts";
import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopManagedPolicy from "./DesktopManagedPolicy.ts";
import * as DesktopPrimaryPaste from "./DesktopPrimaryPaste.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironmentService.ts";
import * as DesktopSshPasswordPrompts from "../ssh/DesktopSshPasswordPrompts.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopWebLinks from "./DesktopWebLinks.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as MacPermissions from "../permissions/MacPermissions.ts";
import * as LoopbackTunnel from "../preview/LoopbackTunnel.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as AppleSpeech from "../speech/AppleSpeechService.ts";

interface StubbedDesktop {
  readonly localEnvironmentEnabled: boolean;
  readonly environment: Partial<DesktopEnvironment.DesktopEnvironment["Service"]>;
  readonly fileSystem: Layer.Layer<FileSystem.FileSystem>;
  readonly record: (event: string) => Effect.Effect<void>;
  readonly windowStarted: Deferred.Deferred<void>;
  readonly registerLinuxUrlHandler: Effect.Effect<void>;
  readonly initializeSnapShot?: Effect.Effect<void>;
  readonly backends?: ReadonlyArray<{ readonly stop: () => Effect.Effect<void> }>;
  readonly flushRendererHistory?: Effect.Effect<void>;
  readonly tokenRequested?: Deferred.Deferred<void>;
  readonly activationStarted?: Deferred.Deferred<void>;
}

const runStubbedDesktop = (stub: StubbedDesktop) =>
  Effect.gen(function* () {
    const quitting = yield* Ref.make(false);
    const startupRevealGate = yield* Latch.make(true);
    const runApp = DesktopApp.program
      .pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(DesktopAppIdentity.DesktopAppIdentity, {
          resolveUserDataPath: Effect.succeed("/isolated/userdata"),
          configure: stub.record("identity"),
          configureAboutPanel: Effect.void,
        } as DesktopAppIdentity.DesktopAppIdentity["Service"]),
        Effect.provideService(DesktopAssets.DesktopAssets, {
          iconPaths: Effect.succeed({
            ico: Option.none(),
            icns: Option.none(),
            png: Option.none(),
          }),
          resolveTrayIconPath: Effect.succeedNone,
          resolveResourcePath: () => Effect.succeedNone,
        }),
        Effect.provideService(ElectronApp.ElectronApp, {
          setPath: () => Effect.void,
          whenReady: stub.record("ready"),
        } as unknown as ElectronApp.ElectronApp["Service"]),
        Effect.provideService(ElectronDialog.ElectronDialog, {
          showErrorBox: () => Effect.die("unexpected fatal startup error"),
        } as unknown as ElectronDialog.ElectronDialog["Service"]),
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          platform: "linux",
          isDevelopment: false,
          isPackaged: true,
          stateDir: "/isolated/userdata",
          configuredBackendPort: Option.some(3773),
          defaultDesktopSettings: { serverExposureMode: "local-only" },
          ...stub.environment,
        } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(DesktopPreReadyPlatform.DesktopPreReadyElectronOptions, {
          linux: null,
          linuxPasswordStoreCommandLine: "basic",
        }),
        Effect.provideService(DesktopShellEnvironment.DesktopShellEnvironment, {
          installIntoProcess: Effect.succeed(true),
          awaitDiscovery: Effect.succeed(true),
          awaitUserShellDiscovery: Effect.succeed(true),
          discoveryFinished: Effect.succeed(true),
          updates: Stream.empty,
        }),
        Effect.provideService(DesktopAppSettings.DesktopAppSettings, {
          load: Effect.void,
          get: Effect.succeed({
            localEnvironmentEnabled: stub.localEnvironmentEnabled,
            serverExposureMode: "local-only",
          }),
        } as unknown as DesktopAppSettings.DesktopAppSettings["Service"]),
        Effect.provideService(DesktopLifecycle.DesktopLifecycle, {
          register: Effect.void,
          relaunch: () => Effect.void,
        }),
        Effect.provideService(DesktopClerk.DesktopClerk, {
          configure: Effect.void,
        } as DesktopClerk.DesktopClerk["Service"]),
        Effect.provideService(ElectronSafeStorage.ElectronSafeStorage, {
          selectedStorageBackend: Effect.succeedNone,
        } as unknown as ElectronSafeStorage.ElectronSafeStorage["Service"]),
        Effect.provideService(PreviewPasskeys.PreviewPasskeys, {
          configure: Effect.void,
        } as PreviewPasskeys.PreviewPasskeys["Service"]),
        Effect.provideService(DesktopApplicationMenu.DesktopApplicationMenu, {
          configure: stub.record("menu"),
        }),
        Effect.provideService(DesktopUpdates.DesktopUpdates, {
          configure: Effect.void,
        } as unknown as DesktopUpdates.DesktopUpdates["Service"]),
        Effect.provideService(DesktopLinuxUrlHandler.DesktopLinuxUrlHandler, {
          register: stub.registerLinuxUrlHandler,
        }),
      )
      .pipe(
        Effect.provideService(ElectronProtocol.ElectronProtocol, {
          registerDesktopProtocol: () => Effect.void,
        } as unknown as ElectronProtocol.ElectronProtocol["Service"]),
        Effect.provideService(DesktopLegacyLocalStorage.DesktopLegacyLocalStorage, {
          load: () => Effect.void,
        } as unknown as DesktopLegacyLocalStorage.DesktopLegacyLocalStorage["Service"]),
        Effect.provideService(DesktopSnapShot.DesktopSnapShot, {
          initialize: stub.initializeSnapShot ?? Effect.void,
        } as DesktopSnapShot.DesktopSnapShot["Service"]),
        Effect.provideService(DesktopState.DesktopState, {
          quitting,
          startupRevealGate,
        } as DesktopState.DesktopState["Service"]),
        Effect.provideService(DesktopWindow.DesktopWindow, {
          ensureMain: stub
            .record("window")
            .pipe(Effect.andThen(Deferred.succeed(stub.windowStarted, undefined))),
          createMainIfBackendReady: stub
            .record("window")
            .pipe(Effect.andThen(Deferred.succeed(stub.windowStarted, undefined))),
        } as unknown as DesktopWindow.DesktopWindow["Service"]),
        Effect.provideService(DesktopBackendPool.DesktopBackendPool, {
          primary: Effect.succeed({
            start: stub.record("backend"),
            currentConfig: Effect.succeedSome({ preflightFailure: Option.none() }),
          }),
          list: Effect.succeed(stub.backends ?? []),
        } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]),
        Effect.provideService(DesktopServerExposure.DesktopServerExposure, {
          configureFromSettings: () => Effect.succeed({ mode: "local-only" }),
          backendConfig: Effect.succeed({ httpBaseUrl: new URL("http://127.0.0.1:3773") }),
        } as unknown as DesktopServerExposure.DesktopServerExposure["Service"]),
        Effect.provideService(DesktopWslBackend.DesktopWslBackend, {
          reconcile: Effect.void,
        } as DesktopWslBackend.DesktopWslBackend["Service"]),
        Effect.provideService(DesktopAppActivation.DesktopAppActivation, {
          start: stub.activationStarted
            ? Deferred.succeed(stub.activationStarted, undefined)
            : Effect.void,
        } as unknown as DesktopAppActivation.DesktopAppActivation["Service"]),
        Effect.provideService(DesktopRendererHistory.DesktopRendererHistory, {
          shutdown: stub.flushRendererHistory ?? Effect.void,
        } as DesktopRendererHistory.DesktopRendererHistory["Service"]),
      );
    return yield* runApp.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BrowserImport.BrowserImport, {}),
          Layer.mock(ChildProcessSpawner.ChildProcessSpawner, {}),
          Layer.mock(DesktopBackendConfiguration.DesktopBackendConfiguration, {}),
          Layer.mock(DesktopCliCommand.DesktopCliCommand, {}),
          Layer.mock(DesktopClientSettings.DesktopClientSettings, {
            get: Effect.succeedNone,
          }),
          Layer.mock(DesktopConnectionCatalogStore.DesktopConnectionCatalogStore, {}),
          Layer.mock(DesktopIpc.DesktopIpc, {}),
          Layer.mock(DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth, {
            getBearerToken: stub
              .record("token")
              .pipe(
                Effect.andThen(
                  stub.tokenRequested
                    ? Deferred.succeed(stub.tokenRequested, undefined)
                    : Effect.void,
                ),
                Effect.as("token"),
              ),
          }),
          Layer.mock(DesktopManagedPolicy.DesktopManagedPolicy, {
            read: Effect.undefined,
          }),
          Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, { enabled: true }),
          Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {}),
          Layer.mock(DesktopSshPasswordPrompts.DesktopSshPasswordPrompts, {}),
          Layer.mock(DesktopTelemetryPublisher.DesktopTelemetryPublisher, {}),
          Layer.mock(DesktopWebLinks.DesktopWebLinks, {}),
          Layer.mock(DesktopWslEnvironment.DesktopWslEnvironment, {}),
          Layer.mock(ElectronMenu.ElectronMenu, {}),
          Layer.mock(ElectronShell.ElectronShell, {}),
          Layer.mock(ElectronTheme.ElectronTheme, {}),
          Layer.mock(ElectronWindow.ElectronWindow, {
            destroyAll: Effect.void,
          }),
          Layer.mock(MacPermissions.MacPermissions, {}),
          Layer.mock(AppleSpeech.AppleSpeech, {}),
          Layer.mock(LoopbackTunnel.LoopbackTunnel, {}),
          Layer.mock(PreviewManager.PreviewManager, {
            isBrowserPartition: () => {
              throw new Error("unexpected browser partition lookup");
            },
          }),
          stub.fileSystem,
          Layer.mock(NetService.NetService, {}),
          Path.layer,
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("unexpected HTTP request")),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  });

it.effect.each([false])(
  "stops backends together before flushing history and cancels Linux registration, stop defect=%s",
  (stopDefect) =>
    Effect.gen(function* () {
      const registrationStarted = yield* Deferred.make<void>();
      const releaseRegistration = yield* Deferred.make<void>();
      const releaseSnapShot = yield* Deferred.make<void>();
      const registrationStopped = yield* Deferred.make<void>();
      const windowStarted = yield* Deferred.make<void>();
      const menuStarted = yield* Deferred.make<void>();
      const firstStopStarted = yield* Deferred.make<void>();
      const secondStopStarted = yield* Deferred.make<void>();
      const releaseStops = yield* Deferred.make<void>();
      const historyStarted = yield* Deferred.make<void>();
      const releaseHistory = yield* Deferred.make<void>();
      const tokenRequested = yield* Deferred.make<void>();
      const events: string[] = [];
      const app = yield* runStubbedDesktop({
        localEnvironmentEnabled: true,
        environment: {},
        fileSystem: FileSystem.layerNoop({}),
        record: (event) =>
          Effect.sync(() => {
            events.push(event);
          }).pipe(
            Effect.andThen(
              event === "menu" ? Deferred.succeed(menuStarted, undefined) : Effect.void,
            ),
            Effect.asVoid,
          ),
        windowStarted,
        tokenRequested,
        initializeSnapShot: Deferred.await(releaseSnapShot),
        registerLinuxUrlHandler: Deferred.succeed(registrationStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseRegistration)),
          Effect.ensuring(Deferred.succeed(registrationStopped, undefined)),
        ),
        backends: [
          {
            stop: () =>
              Deferred.succeed(firstStopStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseStops)),
                Effect.andThen(stopDefect ? Effect.die("stop defect") : Effect.void),
              ),
          },
          {
            stop: () =>
              Deferred.succeed(secondStopStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseStops)),
              ),
          },
        ],
        flushRendererHistory: Deferred.succeed(historyStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseHistory)),
          Effect.asVoid,
        ),
      });
      // Unblock shutdown if an assertion fails before the normal releases.
      yield* Effect.addFinalizer(() =>
        Effect.all([
          Deferred.succeed(releaseRegistration, undefined),
          Deferred.succeed(releaseSnapShot, undefined),
          Deferred.succeed(releaseStops, undefined),
          Deferred.succeed(releaseHistory, undefined),
        ]).pipe(Effect.asVoid),
      );
      yield* Deferred.await(registrationStarted);
      // Window creation must not wait on capture shortcut registration.
      yield* Deferred.await(windowStarted);
      yield* Deferred.succeed(releaseSnapShot, undefined);
      yield* Deferred.await(tokenRequested);
      yield* Deferred.await(menuStarted);
      // Menu creation, window pre-creation, backend start and token minting proceed concurrently.
      assert.deepEqual(events.slice(0, 3), ["identity", "ready", "identity"]);
      const postIdentityEvents = new Set(events.slice(3));
      assert.isTrue(postIdentityEvents.has("backend"));
      assert.isTrue(postIdentityEvents.has("menu"));
      assert.isTrue(postIdentityEvents.has("token"));
      assert.isTrue(postIdentityEvents.has("window"));
      assert.isFalse(yield* Deferred.isDone(registrationStopped));
      const shutdown = yield* DesktopShutdown.DesktopShutdown;
      yield* shutdown.request;
      yield* Deferred.await(firstStopStarted);
      yield* Deferred.await(secondStopStarted);
      assert.isFalse(yield* Deferred.isDone(historyStarted));
      assert.isFalse(yield* shutdown.isComplete);
      yield* Deferred.succeed(releaseStops, undefined);
      yield* Deferred.await(historyStarted);
      assert.isFalse(yield* shutdown.isComplete);
      yield* Deferred.succeed(releaseHistory, undefined);
      const result = yield* Fiber.await(app);
      assert.equal(Exit.isFailure(result), stopDefect);
      assert.isTrue(yield* shutdown.isComplete);
      assert.isTrue(yield* Deferred.isDone(registrationStopped));
    }).pipe(Effect.provide(DesktopShutdown.layer)),
);

it.effect(
  "points a stale che launcher at the updated AppImage and accepts che <dir> with Local environment off",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-desktop-app-" });
      const launcher = DesktopCliShim.launcherPath({
        path,
        baseDir,
        platform: "linux",
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const removedAppImage = path.join(baseDir, "Che-Code-0.1.6-x86_64.AppImage");
      const updatedAppImage = path.join(baseDir, "Che-Code-0.1.7-x86_64.AppImage");
      yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
      yield* fs.writeFileString(
        launcher,
        DesktopCliShim.renderCliShim({
          target: { kind: "appimage", appImage: removedAppImage, executableName: "checode" },
          shimPath: launcher,
          cheHome: baseDir,
        }),
      );
      yield* fs.writeFileString(updatedAppImage, "", { mode: 0o755 });
      const windowStarted = yield* Deferred.make<void>();
      const activationStarted = yield* Deferred.make<void>();

      const app = yield* runStubbedDesktop({
        localEnvironmentEnabled: false,
        activationStarted,
        environment: {
          path,
          baseDir,
          serverRoot: path.join(baseDir, "resources", "app.asar"),
          appImagePath: Option.some(updatedAppImage),
        },
        fileSystem: Layer.succeed(FileSystem.FileSystem, fs),
        record: () => Effect.void,
        windowStarted,
        registerLinuxUrlHandler: Effect.void,
      });
      yield* Deferred.await(windowStarted);
      yield* (yield* DesktopShutdown.DesktopShutdown).request;
      yield* Fiber.join(app);

      const content = yield* fs.readFileString(launcher);
      assert.include(
        content,
        `app='${updatedAppImage}'`,
        "startup left the che launcher pointing at the removed AppImage",
      );
      assert.isTrue(
        yield* Deferred.isDone(activationStarted),
        "startup left the che <dir> control socket closed",
      );
    }).pipe(Effect.provide(Layer.mergeAll(DesktopShutdown.layer, NodeServices.layer))),
);

const makeTempBaseDir = Effect.fnUntraced(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempRoot = isNonSystemWindowsDrivePath(import.meta.dirname)
    ? path.resolve(import.meta.dirname, "../../node_modules/.cache")
    : undefined;
  if (tempRoot !== undefined) yield* fs.makeDirectory(tempRoot, { recursive: true });
  return yield* fs.makeTempDirectoryScoped({
    prefix,
    ...(tempRoot === undefined ? {} : { directory: tempRoot }),
  });
});

describe("DesktopApp cold-boot parallelization & DesktopAppIdentity", () => {
  it.effect("overlaps pre-ready disk and policy reads before whenReady resolves", () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const whenReadyGate = yield* Deferred.make<void>();
      const clientSettingsDone = yield* Deferred.make<void>();
      const legacyStorageDone = yield* Deferred.make<void>();
      const trayIconDone = yield* Deferred.make<void>();
      const managedPolicyDone = yield* Deferred.make<void>();

      const prefetchLayer = Layer.mergeAll(
        Layer.succeed(DesktopClientSettings.DesktopClientSettings, {
          get: Effect.sync(() => {
            events.push("clientSettings.get");
          }).pipe(
            Effect.andThen(Deferred.succeed(clientSettingsDone, undefined)),
            Effect.as(Option.none()),
          ),
          set: () => Effect.void,
        }),
        Layer.succeed(DesktopLegacyLocalStorage.DesktopLegacyLocalStorage, {
          load: (userDataPath) =>
            Effect.sync(() => {
              events.push(`legacyLocalStorage.load:${userDataPath}`);
            }).pipe(Effect.andThen(Deferred.succeed(legacyStorageDone, undefined)), Effect.asVoid),
          take: Effect.succeedNone,
          complete: Effect.void,
        }),
        Layer.succeed(DesktopAssets.DesktopAssets, {
          iconPaths: Effect.succeed({
            ico: Option.none(),
            icns: Option.none(),
            png: Option.none(),
          }),
          resolveTrayIconPath: Effect.sync(() => {
            events.push("assets.resolveTrayIconPath");
          }).pipe(
            Effect.andThen(Deferred.succeed(trayIconDone, undefined)),
            Effect.as(Option.none()),
          ),
          resolveResourcePath: () => Effect.succeedNone,
        }),
        Layer.succeed(DesktopManagedPolicy.DesktopManagedPolicy, {
          read: Effect.sync(() => {
            events.push("managedPolicy.read");
          }).pipe(
            Effect.andThen(Deferred.succeed(managedPolicyDone, undefined)),
            Effect.as(undefined),
          ),
        }),
      );

      yield* Effect.gen(function* () {
        const legacyFiber = yield* DesktopApp.prefetchPreReadyDiskReads("/userData");
        const whenReadyFiber = yield* Deferred.await(whenReadyGate).pipe(
          Effect.tap(() => Effect.sync(() => events.push("whenReady.resolved"))),
          Effect.forkScoped,
        );

        // All four pre-ready reads complete while Electron's whenReady is still pending.
        yield* Effect.all(
          [
            Deferred.await(clientSettingsDone),
            Deferred.await(legacyStorageDone),
            Deferred.await(trayIconDone),
            Deferred.await(managedPolicyDone),
          ],
          { concurrency: "unbounded" },
        );
        yield* Fiber.join(legacyFiber);
        assert.include(events, "clientSettings.get");
        assert.include(events, "legacyLocalStorage.load:/userData");
        assert.include(events, "assets.resolveTrayIconPath");
        assert.include(events, "managedPolicy.read");
        assert.notInclude(events, "whenReady.resolved");

        yield* Deferred.succeed(whenReadyGate, undefined);
        yield* Fiber.join(whenReadyFiber);
        assert.include(events, "whenReady.resolved");
      }).pipe(Effect.scoped, Effect.provide(prefetchLayer));
    }),
  );

  it.effect(
    "forks ensureMain in parallel with updates/ownership and holds startupRevealGate until ownership succeeds",
    () =>
      Effect.gen(function* () {
        const updatesGate = yield* Deferred.make<void>();
        const ensureMainStarted = yield* Deferred.make<void>();
        const windowRevealed = yield* Deferred.make<void>();
        const events: string[] = [];
        let revealedCount = 0;
        let destroyedCount = 0;

        const testLayer = Layer.mergeAll(
          DesktopState.layer,
          Layer.succeed(ElectronWindow.ElectronWindow, {
            destroyAll: Effect.sync(() => {
              destroyedCount += 1;
            }),
          } as unknown as ElectronWindow.ElectronWindow["Service"]),
        );

        yield* Effect.gen(function* () {
          const state = yield* DesktopState.DesktopState;
          const startupFiber = yield* DesktopApp.orchestrateWindowAndOwnershipStartup({
            precreateMainWindow: true,
            ensureMain: Effect.gen(function* () {
              events.push("desktopWindow.ensureMain");
              yield* Deferred.succeed(ensureMainStarted, undefined);
              // Mirrors DesktopWindow.revealWhenReady waiting on startupRevealGate.
              yield* state.startupRevealGate.await.pipe(
                Effect.andThen(
                  Effect.gen(function* () {
                    if (!(yield* Ref.get(state.quitting))) {
                      revealedCount += 1;
                      yield* Deferred.succeed(windowRevealed, undefined);
                    }
                  }),
                ),
                Effect.forkScoped,
              );
            }),
            configureUpdates: Effect.sync(() => events.push("updates.configure.start")).pipe(
              Effect.andThen(Deferred.await(updatesGate)),
              Effect.andThen(Effect.sync(() => events.push("updates.configure.done"))),
            ),
            checkOwnership: Effect.succeed(true),
            resolvePort: Effect.succeed({ port: 4123, selectedByScan: false }),
            onOwnershipConflict: Effect.void,
          }).pipe(Effect.forkScoped);

          // ensureMain starts BEFORE updates.configure completes, while reveal remains gated.
          yield* Deferred.await(ensureMainStarted);
          assert.include(events, "desktopWindow.ensureMain");
          assert.notInclude(events, "updates.configure.done");
          const immediateRevealFiber = yield* state.startupRevealGate.await.pipe(
            Effect.as(true),
            Effect.timeoutOrElse({
              duration: "10 millis",
              orElse: () => Effect.succeed(false),
            }),
            Effect.forkScoped,
          );
          yield* TestClock.adjust("10 millis");
          assert.isFalse(yield* Fiber.join(immediateRevealFiber));
          assert.equal(revealedCount, 0);

          // Once updates/ownership finish, reveal gate opens and port selection returns.
          yield* Deferred.succeed(updatesGate, undefined);
          const result = yield* Fiber.join(startupFiber);
          yield* Deferred.await(windowRevealed);
          assert.isTrue(Option.isSome(result));
          if (Option.isSome(result)) {
            assert.equal(result.value.port, 4123);
          }
          assert.equal(revealedCount, 1);
          assert.equal(destroyedCount, 0);
        }).pipe(Effect.scoped, Effect.provide(testLayer));
      }),
  );

  it.effect("destroys the hidden pre-created window without flashing on home-owner conflict", () =>
    Effect.gen(function* () {
      let revealedCount = 0;
      let destroyedCount = 0;
      let conflictHandled = false;

      const testLayer = Layer.mergeAll(
        DesktopState.layer,
        Layer.succeed(ElectronWindow.ElectronWindow, {
          destroyAll: Effect.sync(() => {
            destroyedCount += 1;
          }),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
      );

      yield* Effect.gen(function* () {
        const state = yield* DesktopState.DesktopState;
        const revealWatcherDone = yield* Deferred.make<void>();
        const result = yield* DesktopApp.orchestrateWindowAndOwnershipStartup({
          precreateMainWindow: true,
          ensureMain: state.startupRevealGate.await.pipe(
            Effect.andThen(
              Effect.gen(function* () {
                if (!(yield* Ref.get(state.quitting))) {
                  revealedCount += 1;
                }
                yield* Deferred.succeed(revealWatcherDone, undefined);
              }),
            ),
            Effect.forkScoped,
          ),
          configureUpdates: Effect.void,
          checkOwnership: Effect.succeed(false),
          resolvePort: Effect.succeed({ port: 4124, selectedByScan: false }),
          onOwnershipConflict: Effect.sync(() => {
            conflictHandled = true;
          }),
        });

        yield* Deferred.await(revealWatcherDone);
        assert.isTrue(Option.isNone(result));
        assert.isTrue(yield* Ref.get(state.quitting));
        assert.isTrue(conflictHandled);
        assert.equal(destroyedCount, 1);
        assert.equal(revealedCount, 0);
      }).pipe(Effect.scoped, Effect.provide(testLayer));
    }),
  );

  it.effect(
    "DesktopAppIdentity defers package.json read to configureAboutPanel and skips win32",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* makeTempBaseDir("che-app-identity-test-");
        yield* fs.writeFileString(
          `${baseDir}/package.json`,
          JSON.stringify({ checodeCommitHash: "abcdef1234567890" }),
        );

        for (const platform of ["win32", "darwin"] as const) {
          const aboutCalls: Array<Electron.AboutPanelOptionsOptions> = [];
          const envLayer = DesktopEnvironment.layer({
            dirname: "/repo/apps/desktop/dist-electron",
            homeDirectory: baseDir,
            platform,
            processArch: "x64",
            appVersion: "1.0.0",
            appPath: baseDir,
            isPackaged: true,
            resourcesPath: baseDir,
            runningUnderArm64Translation: false,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                NodeServices.layer,
                DesktopConfig.layerTest({ CHECODE_HOME: baseDir }),
              ),
            ),
          );
          const identityLayer = DesktopAppIdentity.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                envLayer,
                NodeServices.layer,
                Layer.succeed(DesktopAssets.DesktopAssets, {
                  iconPaths: Effect.succeed({
                    ico: Option.none(),
                    icns: Option.none(),
                    png: Option.none(),
                  }),
                  resolveResourcePath: () => Effect.succeedNone,
                }),
                Layer.succeed(ElectronApp.ElectronApp, {
                  setName: () => Effect.void,
                  setAppUserModelId: () => Effect.void,
                  setDockIcon: () => Effect.void,
                  setAboutPanelOptions: (options: Electron.AboutPanelOptionsOptions) =>
                    Effect.sync(() => {
                      aboutCalls.push(options);
                    }),
                } as unknown as ElectronApp.ElectronApp["Service"]),
              ),
            ),
          );

          yield* Effect.gen(function* () {
            const identity = yield* DesktopAppIdentity.DesktopAppIdentity;
            yield* identity.configure;
            assert.equal(aboutCalls.length, 0);
            yield* identity.configureAboutPanel;
            if (platform === "win32") {
              assert.equal(aboutCalls.length, 0);
            } else {
              assert.equal(aboutCalls.length, 1);
              assert.equal(aboutCalls[0]!.version, "abcdef123456");
            }
          }).pipe(Effect.provide(identityLayer));
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
