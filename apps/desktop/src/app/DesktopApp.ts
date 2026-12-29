import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as NetService from "@cheche/shared/Net";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronProtocol from "../electron/ElectronProtocol.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import { installDesktopIpcHandlers } from "../ipc/DesktopIpcHandlers.ts";
import { watchLocalEnvironmentBootstraps } from "../ipc/methods/window.ts";
import * as DesktopAppActivation from "./DesktopAppActivation.ts";
import * as DesktopAppIdentity from "./DesktopAppIdentity.ts";
import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopClerk from "./DesktopClerk.ts";
import * as DesktopCliShim from "./DesktopCliShim.ts";
import * as DesktopCliCommand from "./DesktopCliCommand.ts";
import * as DesktopApplicationMenu from "../window/DesktopApplicationMenu.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";
import * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopLinuxUrlHandler from "./DesktopLinuxUrlHandlerEntry.ts";
import * as DesktopManagedPolicy from "./DesktopManagedPolicy.ts";
import * as DesktopObservability from "./DesktopObservability.ts";
import * as DesktopPreReadyPlatform from "./DesktopPreReadyPlatform.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopServerExposure from "../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopStartupRecovery from "./DesktopStartupRecovery.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopRemoteUpdates from "../updates/DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "../updates/DesktopUpdates.ts";
import * as DesktopSnapShot from "../snapShot/DesktopSnapShot.ts";
import * as DesktopWslBackend from "../wsl/DesktopWslBackend.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import * as HostProcess from "@cheche/shared/HostProcess";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";

const DEFAULT_DESKTOP_BACKEND_PORT = 3773;
const MAX_TCP_PORT = 65_535;
const DESKTOP_BACKEND_PORT_PROBE_HOSTS = ["127.0.0.1", "0.0.0.0", "::"] as const;

const LinuxDesktopSessionConfig = Config.all({
  current: Config.String("XDG_CURRENT_DESKTOP").pipe(Config.option),
  session: Config.String("XDG_SESSION_DESKTOP").pipe(Config.option),
});

const makeDesktopRunId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.map((value) => value.replaceAll("-", "").slice(0, 12)),
);

export class DesktopBackendPortUnavailableError extends Schema.TaggedError<DesktopBackendPortUnavailableError>()(
  "DesktopBackendPortUnavailableError",
  {
    startPort: Schema.Int,
    maxPort: Schema.Int,
    hosts: Schema.Array(Schema.String),
  },
) {
  override get message(): string {
    return `No desktop backend port is available on hosts ${this.hosts.join(", ")} between ${this.startPort} and ${this.maxPort}.`;
  }
}

export class DesktopDevelopmentBackendPortRequiredError extends Schema.TaggedError<DesktopDevelopmentBackendPortRequiredError>()(
  "DesktopDevelopmentBackendPortRequiredError",
  {},
) {
  override get message(): string {
    return "CHECODE_PORT is required in desktop development.";
  }
}

const { logInfo: logBootstrapInfo, logWarning: logBootstrapWarning } =
  DesktopObservability.makeComponentLogger("desktop-bootstrap");

const { logInfo: logStartupInfo, logError: logStartupError } =
  DesktopObservability.makeComponentLogger("desktop-startup");

const resolveDesktopBackendPort = Effect.fn("resolveDesktopBackendPort")(function* (
  configuredPort: Option.Option<number>,
) {
  if (Option.isSome(configuredPort)) {
    return {
      port: configuredPort.value,
      selectedByScan: false,
    } as const;
  }

  const net = yield* NetService.NetService;
  for (let port = DEFAULT_DESKTOP_BACKEND_PORT; port <= MAX_TCP_PORT; port += 1) {
    const availability = yield* Effect.forEach(
      DESKTOP_BACKEND_PORT_PROBE_HOSTS,
      (host) => net.canListenOnHost(port, host),
      { concurrency: DESKTOP_BACKEND_PORT_PROBE_HOSTS.length },
    );

    if (availability.every(Boolean)) {
      return {
        port,
        selectedByScan: true,
      } as const;
    }
  }

  return yield* new DesktopBackendPortUnavailableError({
    startPort: DEFAULT_DESKTOP_BACKEND_PORT,
    maxPort: MAX_TCP_PORT,
    hosts: DESKTOP_BACKEND_PORT_PROBE_HOSTS,
  });
});

const handleFatalStartupError = Effect.fn("desktop.startup.handleFatalStartupError")(function* (
  stage: string,
  error: unknown,
): Effect.fn.Return<
  void,
  never,
  | DesktopShutdown.DesktopShutdown
  | DesktopState.DesktopState
  | ElectronApp.ElectronApp
  | ElectronDialog.ElectronDialog
> {
  const shutdown = yield* DesktopShutdown.DesktopShutdown;
  const state = yield* DesktopState.DesktopState;
  const electronApp = yield* ElectronApp.ElectronApp;
  const electronDialog = yield* ElectronDialog.ElectronDialog;
  const message = error instanceof Error ? error.message : String(error);
  const detail =
    error instanceof Error && typeof error.stack === "string" ? `\n${error.stack}` : "";
  yield* logStartupError("fatal startup error", {
    stage,
    message,
    ...(detail.length > 0 ? { detail } : {}),
  });
  const wasQuitting = yield* Ref.getAndSet(state.quitting, true);
  yield* state.startupRevealGate.open;
  if (!wasQuitting) {
    yield* electronDialog.showErrorBox(
      m(msg("CheCode failed to start")),
      `Stage: ${stage}\n${message}${detail}`,
    );
  }
  yield* shutdown.request;
  yield* electronApp.quit;
});

const fatalStartupCause = <E>(stage: string, cause: Cause.Cause<E>) =>
  handleFatalStartupError(stage, Cause.pretty(cause)).pipe(Effect.andThen(Effect.failCause(cause)));

const stopAllPoolInstances = Effect.fn("desktop.app.stopAllPoolInstances")(
  function* (): Effect.fn.Return<void, never, DesktopBackendPool.DesktopBackendPool> {
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const instances = yield* pool.list;
    yield* Effect.forEach(
      instances,
      (instance) => instance.stop({ timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT }),
      { concurrency: "unbounded" },
    );
  },
);

// Spawns the local backend as soon as the protocol, IPC, and legacy storage that every window needs exist.
/**
 * The server reads CHECODE_FEATURE_FLAGS once at start, from the value cached at the last
 * discovery. When the login shell now sets different flags, restart it so they apply.
 */
const restartOnFeatureFlagChange = Effect.fn("desktop.restartOnFeatureFlagChange")(function* (
  backend: DesktopBackendManager.DesktopBackendInstance,
) {
  const state = yield* DesktopState.DesktopState;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  let startedWith = (yield* HostProcess.Environment).CHECODE_FEATURE_FLAGS;
  yield* shellEnvironment.updates.pipe(
    Stream.filter((snapshot) => snapshot.discovered),
    Stream.runForEach(
      Effect.fnUntraced(function* (snapshot) {
        const flags = snapshot.environment.CHECODE_FEATURE_FLAGS ?? undefined;
        if (flags === startedWith || (yield* Ref.get(state.quitting))) return;
        startedWith = flags;
        yield* logBootstrapInfo("restarting backend for changed CHECODE_FEATURE_FLAGS");
        yield* backend.stop();
        yield* backend.start;
      }),
    ),
  );
});

export const prefetchPreReadyDiskReads = Effect.fn("desktop.prefetchPreReadyDiskReads")(function* (
  userDataPath: string,
) {
  const assets = yield* DesktopAssets.DesktopAssets;
  const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
  const legacyLocalStorage = yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage;
  const managedPolicy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
  // Overlap independent disk/registry reads with Chromium startup so ready-time caches are warm.
  const legacyLocalStorageFiber = yield* Effect.forkScoped(legacyLocalStorage.load(userDataPath), {
    startImmediately: true,
  });
  yield* Effect.forkScoped(clientSettings.get.pipe(Effect.ignore), { startImmediately: true });
  yield* Effect.forkScoped((assets.resolveTrayIconPath ?? Effect.void).pipe(Effect.asVoid), {
    startImmediately: true,
  });
  yield* Effect.forkScoped(managedPolicy.read.pipe(Effect.ignore), { startImmediately: true });
  return legacyLocalStorageFiber;
});

export interface DesktopBackendPortSelection {
  readonly port: number;
  readonly selectedByScan: boolean;
}

export const orchestrateWindowAndOwnershipStartup = Effect.fn(
  "desktop.orchestrateWindowAndOwnershipStartup",
)(function* <A0, E0, E1, E3, E4, E5, R1, R2, R4, R5, R6>(options: {
  readonly precreateMainWindow: boolean;
  readonly ensureMain: Effect.Effect<A0, E0, R1>;
  readonly configureUpdates: Effect.Effect<void, E1, R2>;
  readonly checkOwnership: Effect.Effect<boolean, E3, R4>;
  readonly resolvePort: Effect.Effect<DesktopBackendPortSelection, E4, R5>;
  readonly onOwnershipConflict: Effect.Effect<void, E5, R6>;
}) {
  const state = yield* DesktopState.DesktopState;
  const electronWindow = yield* ElectronWindow.ElectronWindow;

  // Pre-create the hidden main window in parallel with updater, home ownership, and port probes;
  // startupRevealGate keeps show: false until home ownership succeeds and !quitting holds.
  if (options.precreateMainWindow) {
    yield* state.startupRevealGate.close;
    yield* options.ensureMain.pipe(
      Effect.catchCause((cause) =>
        logStartupError("early main window creation failed", { cause: Cause.pretty(cause) }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
  }

  // Probe the port while the updater and home ownership checks run.
  const [, ownershipAvailable, backendPortSelection] = yield* Effect.all(
    [options.configureUpdates, options.checkOwnership, options.resolvePort],
    { concurrency: "unbounded" },
  );

  // A backend started while another server holds this home's lock can only exit with code 78.
  if (!ownershipAvailable) {
    yield* Ref.set(state.quitting, true);
    yield* state.startupRevealGate.open;
    yield* electronWindow.destroyAll.pipe(Effect.ignore);
    yield* options.onOwnershipConflict;
    return Option.none<DesktopBackendPortSelection>();
  }

  yield* state.startupRevealGate.open;
  return Option.some(backendPortSelection);
});

const startLocalBackend = Effect.fn("desktop.startLocalBackend")(function* (
  legacyLocalStorageFiber: Fiber.Fiber<void, never>,
) {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const updates = yield* DesktopUpdates.DesktopUpdates;
  const previewPasskeys = yield* PreviewPasskeys.PreviewPasskeys;
  const applicationMenu = yield* DesktopApplicationMenu.DesktopApplicationMenu;
  const linuxUrlHandler = yield* DesktopLinuxUrlHandler.DesktopLinuxUrlHandler;
  yield* logBootstrapInfo("bootstrap start");

  const settings = yield* desktopSettings.get;
  const electronProtocol = yield* ElectronProtocol.ElectronProtocol;
  yield* electronProtocol.registerDesktopProtocol({
    scheme: ElectronProtocol.getDesktopScheme(environment.isDevelopment),
    ...(environment.isDevelopment
      ? { targetOrigin: Option.getOrThrow(environment.devServerUrl) }
      : { assetDirectory: environment.clientAssetsDir }),
    clerkFrontendApiHostname: DesktopClerk.desktopClerkFrontendApiHostname,
  });
  yield* installDesktopIpcHandlers();
  yield* logBootstrapInfo("bootstrap ipc handlers registered");
  yield* watchLocalEnvironmentBootstraps().pipe(Effect.forkScoped);
  yield* previewPasskeys.configure;
  // Build native application menu concurrently so it does not gate main window creation / first paint.
  yield* applicationMenu.configure.pipe(Effect.forkScoped);
  // Portal identity is prepared pre-ready; MIME helpers must not gate the backend or window.
  if (environment.platform === "linux") {
    yield* linuxUrlHandler.register.pipe(Effect.forkScoped);
  }
  // Preload merges legacy items synchronously on window creation; join the pre-ready load before opening.
  yield* Fiber.join(legacyLocalStorageFiber);

  const configureUpdates = updates.configure.pipe(
    Effect.andThen(DesktopRemoteUpdates.listen),
    Effect.andThen(DesktopStartupRecovery.listen),
  );

  if (!settings.localEnvironmentEnabled) {
    yield* configureUpdates;
    yield* logBootstrapInfo("bootstrap skipping local environment (disabled in settings)");
    return false;
  }

  const primaryBackend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
  const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;

  if (environment.isDevelopment && Option.isNone(environment.configuredBackendPort)) {
    return yield* new DesktopDevelopmentBackendPortRequiredError();
  }

  const wslOnlyStartup = settings.wslOnly === true && settings.wslBackendEnabled === true;
  const maybePortSelection = yield* orchestrateWindowAndOwnershipStartup({
    precreateMainWindow: !environment.isDevelopment && !wslOnlyStartup,
    ensureMain: desktopWindow.ensureMain,
    configureUpdates,
    checkOwnership: DesktopBackendPool.recoverLocalBackend.pipe(
      Effect.andThen(
        wslOnlyStartup ? Effect.succeed(true) : DesktopHomeOwner.awaitHomeOwnershipRelease(),
      ),
    ),
    resolvePort: resolveDesktopBackendPort(environment.configuredBackendPort),
    onOwnershipConflict: Effect.gen(function* () {
      const owner = yield* DesktopHomeOwner.readLiveHomeOwner();
      yield* logBootstrapWarning("bootstrap found another server owning the Che home", {
        owner: Option.getOrNull(owner),
      });
      yield* (yield* ElectronDialog.ElectronDialog).showErrorBox(
        m(msg("This Che home is unavailable")),
        DesktopHomeOwner.homeOwnedMessage(owner),
      );
      yield* (yield* ElectronApp.ElectronApp).quit;
    }),
  });
  if (Option.isNone(maybePortSelection)) {
    return false;
  }
  const backendPortSelection = maybePortSelection.value;
  const backendPort = backendPortSelection.port;
  yield* logBootstrapInfo(
    backendPortSelection.selectedByScan
      ? "selected backend port via sequential scan"
      : "using configured backend port",
    {
      port: backendPort,
      ...(backendPortSelection.selectedByScan ? { startPort: DEFAULT_DESKTOP_BACKEND_PORT } : {}),
    },
  );

  if (settings.serverExposureMode !== environment.defaultDesktopSettings.serverExposureMode) {
    yield* logBootstrapInfo("bootstrap restoring persisted server exposure mode", {
      mode: settings.serverExposureMode,
    });
  }
  const serverExposureState = yield* serverExposure.configureFromSettings({ port: backendPort });
  const backendConfig = yield* serverExposure.backendConfig;
  yield* logBootstrapInfo("bootstrap resolved backend endpoint", {
    baseUrl: backendConfig.httpBaseUrl.href,
  });
  if (serverExposureState.endpointUrl) {
    yield* logBootstrapInfo("bootstrap enabled network access", {
      endpointUrl: serverExposureState.endpointUrl,
    });
  } else if (
    settings.serverExposureMode === "network-accessible" &&
    serverExposureState.mode === "local-only"
  ) {
    yield* logBootstrapWarning(
      "bootstrap fell back to local-only because no advertised network host was available",
    );
  }

  if (yield* Ref.get(state.quitting)) {
    return false;
  }
  if (wslOnlyStartup) {
    yield* desktopWindow.showConnectingSplash;
  }
  yield* primaryBackend.start;
  yield* logBootstrapInfo("bootstrap backend start requested");
  yield* Effect.forkScoped(restartOnFeatureFlagChange(primaryBackend));
  // The renderer asks for this token first; minting it at readiness saves a round trip.
  yield* Effect.forkScoped(
    (yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth).getBearerToken.pipe(
      Effect.ignore,
    ),
  );
  return true;
});

const bootstrap = Effect.fn("desktop.bootstrap")(function* (backendStarted: boolean) {
  const state = yield* DesktopState.DesktopState;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const desktopWindow = yield* DesktopWindow.DesktopWindow;
  const snapShot = yield* DesktopSnapShot.DesktopSnapShot;
  const appActivation = yield* DesktopAppActivation.DesktopAppActivation;
  const settings = yield* desktopSettings.get;
  if (settings.localEnvironmentEnabled && (!backendStarted || (yield* Ref.get(state.quitting)))) {
    return;
  }

  // Register capture shortcuts concurrently so window creation does not wait on OS shortcut APIs.
  const snapShotInitFiber = yield* Effect.forkScoped(snapShot.initialize, {
    startImmediately: true,
  });
  const startAppActivation = Fiber.join(snapShotInitFiber).pipe(
    Effect.andThen(appActivation.start),
    Effect.tap(() => logBootstrapInfo("desktop app control socket ready")),
    Effect.catch((error) => logStartupError("desktop app control socket unavailable", { error })),
  );
  // Only the user's own login shell PATH shows every che a new terminal runs; a fresh install has
  // no cached one. Without it, the command is left to Settings.
  const installCli = (yield* DesktopCliCommand.DesktopCliCommand).installOnFirstLaunch;
  yield* Effect.forkScoped(
    (yield* DesktopShellEnvironment.DesktopShellEnvironment).awaitUserShellDiscovery.pipe(
      Effect.flatMap((found) =>
        found || environment.platform === "win32"
          ? installCli
          : logBootstrapInfo("skipped installing the che command without the shell PATH"),
      ),
    ),
  );

  if (!settings.localEnvironmentEnabled) {
    // The backend config refreshes the launcher when the local environment runs; an update may move the app.
    yield* DesktopCliShim.install;
    if (!(yield* Ref.get(state.quitting))) {
      yield* desktopWindow.createMainIfBackendReady;
    }
    // `che <dir>` still reaches the renderer, which opens it on this machine's connected service.
    yield* startAppActivation;
    return;
  }

  const primaryBackend = yield* (yield* DesktopBackendPool.DesktopBackendPool).primary;
  const config = yield* primaryBackend.currentConfig;
  if (
    !environment.isDevelopment &&
    Option.isSome(config) &&
    Option.isNone(config.value.preflightFailure)
  ) {
    yield* desktopWindow.ensureMain;
  }
  yield* startAppActivation;
  yield* Effect.forkScoped((yield* DesktopWslBackend.DesktopWslBackend).reconcile);
});

const startup = Effect.gen(function* () {
  const appIdentity = yield* DesktopAppIdentity.DesktopAppIdentity;
  const fileSystem = yield* FileSystem.FileSystem;
  const electronApp = yield* ElectronApp.ElectronApp;
  const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
  const clerk = yield* DesktopClerk.DesktopClerk;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const desktopSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const preReadyElectronOptions = yield* DesktopPreReadyPlatform.DesktopPreReadyElectronOptions;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;

  yield* shellEnvironment.installIntoProcess;
  const hasCommandLinePasswordStore =
    preReadyElectronOptions.linuxPasswordStoreCommandLine !== null;
  const linuxElectronOptions =
    environment.platform === "linux" && !hasCommandLinePasswordStore
      ? DesktopPreReadyPlatform.resolveEarlyLinuxElectronOptionsFromProcess(
          yield* HostProcess.HomeDirectory,
        )
      : preReadyElectronOptions.linux;
  if (linuxElectronOptions !== null && !hasCommandLinePasswordStore) {
    if (
      linuxElectronOptions.passwordStore !== null ||
      preReadyElectronOptions.linux?.passwordStore !== null
    ) {
      yield* electronApp.removeCommandLineSwitch("password-store");
    }
    if (linuxElectronOptions.passwordStore !== null) {
      yield* electronApp.appendCommandLineSwitch(
        "password-store",
        linuxElectronOptions.passwordStore,
      );
    }
  }
  const userDataPath = yield* appIdentity.resolveUserDataPath;
  yield* electronApp.setPath("userData", userDataPath);
  if (environment.platform === "win32" && isNonSystemWindowsDrivePath(environment.baseDir)) {
    const tmpDir = environment.path.join(environment.baseDir, "tmp");
    const crashDir = environment.path.join(environment.baseDir, "logs", "crashes");
    yield* Effect.all(
      [
        fileSystem.makeDirectory(tmpDir, { recursive: true }).pipe(Effect.ignore),
        fileSystem.makeDirectory(crashDir, { recursive: true }).pipe(Effect.ignore),
        fileSystem.makeDirectory(environment.logDir, { recursive: true }).pipe(Effect.ignore),
      ],
      { concurrency: "unbounded" },
    );
    yield* electronApp.setPath("sessionData", userDataPath);
    yield* electronApp.setPath("temp", tmpDir);
    yield* electronApp.setPath("logs", environment.logDir);
    yield* electronApp.setPath("crashDumps", crashDir);
  }
  yield* logStartupInfo("runtime logging configured", { logDir: environment.logDir });
  yield* desktopSettings.load;

  if (linuxElectronOptions !== null) {
    const xdgDesktop = yield* LinuxDesktopSessionConfig;
    yield* logStartupInfo("linux password store configured", {
      passwordStore: hasCommandLinePasswordStore
        ? "command-line"
        : (linuxElectronOptions.passwordStore ?? "electron-default"),
      xdgCurrentDesktop: Option.getOrNull(xdgDesktop.current),
      xdgSessionDesktop: Option.getOrNull(xdgDesktop.session),
    });
  }

  yield* appIdentity.configure;
  yield* lifecycle.register;
  yield* clerk.configure;

  const legacyLocalStorageFiber = yield* prefetchPreReadyDiskReads(userDataPath);

  yield* electronApp.whenReady.pipe(
    Effect.withSpan("desktop.electron.whenReady"),
    Effect.catchCause((cause) => fatalStartupCause("whenReady", cause)),
  );
  yield* logStartupInfo("app ready");
  if (environment.platform === "linux") {
    const selectedBackend = yield* safeStorage.selectedStorageBackend;
    yield* logStartupInfo("safe storage ready", {
      backend: Option.getOrElse(selectedBackend, () => "unknown"),
    });
  }
  yield* appIdentity.configure;
  const state = yield* DesktopState.DesktopState;
  const backendStarted = yield* startLocalBackend(legacyLocalStorageFiber).pipe(
    Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)),
    Effect.ensuring(state.startupRevealGate.open),
  );
  if (yield* Ref.get(state.quitting)) return;
  yield* bootstrap(backendStarted).pipe(
    Effect.catchCause((cause) => fatalStartupCause("bootstrap", cause)),
  );
  yield* appIdentity.configureAboutPanel.pipe(Effect.forkScoped);
}).pipe(Effect.withSpan("desktop.startup"));

const scopedProgram = Effect.scoped(
  Effect.gen(function* () {
    const runId = yield* makeDesktopRunId;
    yield* Effect.annotateLogsScoped({ scope: "desktop", runId });
    yield* Effect.annotateCurrentSpan({ scope: "desktop", runId });

    const shutdown = yield* DesktopShutdown.DesktopShutdown;
    const rendererHistory = yield* DesktopRendererHistory.DesktopRendererHistory;

    yield* Effect.addFinalizer(() =>
      // Quit can outrun layer finalizers; stop pooled backends here so they receive SIGTERM before OS teardown.
      stopAllPoolInstances().pipe(
        Effect.ensuring(rendererHistory.shutdown),
        Effect.ensuring(shutdown.markComplete),
        Effect.withSpan("desktop.app.shutdown"),
      ),
    );

    yield* startup;
    yield* shutdown.awaitRequest;
  }),
);

export const program = scopedProgram.pipe(Effect.withSpan("desktop.app"));
