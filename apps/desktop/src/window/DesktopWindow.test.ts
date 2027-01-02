import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as Electron from "electron";
import { vi } from "vite-plus/test";

vi.mock("electron", async (importOriginal) => ({
  ...(await importOriginal<typeof import("electron")>()),
  app: {
    userAgentFallback: "",
    on: vi.fn(),
    removeListener: vi.fn(),
    quit: vi.fn(),
    getPath: vi.fn(() => "/tmp"),
    getPreferredSystemLanguages: vi.fn(() => ["en-US"]),
  },
  BrowserWindow: { fromWebContents: vi.fn(() => null) },
  dialog: {
    showMessageBox: vi.fn(async () => ({ response: 1, checkboxChecked: false })),
    showErrorBox: vi.fn(),
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
  Menu: {
    setApplicationMenu: vi.fn(),
    buildFromTemplate: vi.fn(() => ({ popup: vi.fn(), closePopup: vi.fn() })),
  },
  session: {
    defaultSession: { setUserAgent: vi.fn() },
    fromPartition: vi.fn(() => ({
      storagePath: null,
      getUserAgent: vi.fn(() => "Mozilla/5.0 Electron/41.5.0 checode/1.2.3"),
      availableSpellCheckerLanguages: ["en-US"],
      getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
      setSpellCheckerLanguages: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      setUserAgent: vi.fn(),
      on: vi.fn(),
      webRequest: { onBeforeSendHeaders: vi.fn() },
    })),
  },
  screen: {
    getAllDisplays: vi.fn(() => [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }]),
    getDisplayMatching: vi.fn(() => ({ workAreaSize: { width: 1024, height: 1040 } })),
  },
  shell: { showItemInFolder: vi.fn() },
  systemPreferences: {
    getMediaAccessStatus: vi.fn(() => "granted"),
    askForMediaAccess: vi.fn(async () => true),
  },
  webContents: { fromId: vi.fn(() => null) },
}));

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopPrimaryPaste from "../app/DesktopPrimaryPaste.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopClientSettings from "../settings/DesktopClientSettings.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopRendererHistory from "../telemetry/DesktopRendererHistory.ts";
import * as ElectronMenu from "../electron/ElectronMenu.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopWindow from "./DesktopWindow.ts";
import * as BrowserSession from "../preview/BrowserSession.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as PreviewPasskeys from "../preview/Passkeys.ts";

const environmentInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "1.2.3",
  appPath: "/repo",
  isPackaged: false,
  resourcesPath: "/repo/resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

function makeFakeBrowserWindow() {
  const windowListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const webContentsListeners = new Map<string, (...args: readonly unknown[]) => void>();
  const webContents = {
    id: 1,
    session: {
      setPermissionCheckHandler: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      availableSpellCheckerLanguages: ["en-GB", "en-US"],
      getSpellCheckerLanguages: vi.fn(() => ["en-US"]),
      setSpellCheckerLanguages: vi.fn(),
      webRequest: { onBeforeSendHeaders: vi.fn() },
    },
    getOSProcessId: vi.fn(() => 0),
    isDestroyed: vi.fn(() => false),
    getURL: vi.fn(() => "checode-dev://app/"),
    getZoomFactor: vi.fn(() => 1),
    getZoomLevel: vi.fn(() => 0),
    setZoomLevel: vi.fn(),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      webContentsListeners.set(eventName, listener);
    }),
    once: vi.fn(),
    removeListener: vi.fn(),
    openDevTools: vi.fn(),
    send: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setWindowOpenHandler: vi.fn(),
  };

  const window = {
    getBackgroundColor: vi.fn(() => "#000000"),
    getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    getNormalBounds: vi.fn(() => ({ x: 0, y: 0, width: 1100, height: 780 })),
    isDestroyed: vi.fn(() => false),
    isFullScreen: vi.fn(() => false),
    isMaximized: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    isVisible: vi.fn(() => true),
    loadURL: vi.fn<(url: string) => Promise<void>>(() => Promise.resolve()),
    on: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      const earlier = windowListeners.get(eventName);
      windowListeners.set(eventName, (...args) => {
        earlier?.(...args);
        listener(...args);
      });
    }),
    once: vi.fn((eventName: string, listener: (...args: readonly unknown[]) => void) => {
      windowListeners.set(eventName, listener);
    }),
    setAutoHideCursor: vi.fn(),
    setWindowButtonPosition: vi.fn(),
    webContents,
  };

  return {
    window: window as unknown as Electron.BrowserWindow,
    getBounds: window.getBounds,
    getNormalBounds: window.getNormalBounds,
    isMaximized: window.isMaximized,
    loadURL: window.loadURL,
    webContentsListeners,
    windowListeners,
  };
}

const layerDesktopAssets = Layer.succeed(DesktopAssets.DesktopAssets, {
  iconPaths: Effect.succeed({ ico: Option.none<string>(), png: Option.none<string>() }),
  resolveResourcePath: () => Effect.succeed(Option.none<string>()),
} satisfies DesktopAssets.DesktopAssets["Service"]);
const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
} satisfies ElectronTheme.ElectronTheme["Service"]);

function layerTest(input: {
  readonly window: Electron.BrowserWindow;
  readonly createCount: Ref.Ref<number>;
  readonly mainWindow: Ref.Ref<Option.Option<Electron.BrowserWindow>>;
  readonly openedExternalUrls?: unknown[];
  readonly onReveal?: (window: Electron.BrowserWindow) => void;
}) {
  const layerElectronWindow = Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Ref.update(input.createCount, (count) => count + 1).pipe(Effect.as(input.window)),
    main: Ref.get(input.mainWindow),
    currentMainOrFirst: Ref.get(input.mainWindow),
    focusedMainOrFirst: Ref.get(input.mainWindow),
    setMain: (window) => Ref.set(input.mainWindow, Option.some(window)),
    clearMain: () => Ref.set(input.mainWindow, Option.none()),
    prepareReveal: () => Effect.succeed(false),
    reveal: (window) => Effect.sync(() => input.onReveal?.(window)),
    sendAll: () => Effect.void,
    destroyAll: Effect.void,
    syncAllAppearance: (sync) => sync(input.window, { titleBarOverlay: true }),
  } satisfies ElectronWindow.ElectronWindow["Service"]);

  return Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "che-desktop-window-test-" });
      const layerPlatform = Layer.succeed(HostProcess.Platform, "darwin" as const);
      const layerDesktopEnvironment = DesktopEnvironment.layer({
        ...environmentInput,
        homeDirectory: tempHome,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            DesktopConfig.layerTest({
              CHECODE_HOME: tempHome,
              CHECODE_PORT: "3773",
              VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
            }),
          ),
        ),
      );
      const layerDesktopAppSettings = DesktopAppSettings.layerTest();
      const layerDesktopClientSettings = DesktopClientSettings.layer.pipe(
        Layer.provide(
          Layer.mergeAll(layerDesktopEnvironment, NodeServices.layer, NodeCrypto.layer),
        ),
      );
      const layerRendererHistory = DesktopRendererHistory.layer.pipe(
        Layer.provide(Layer.mergeAll(layerDesktopEnvironment, NodeServices.layer)),
      );
      const layerElectronMenu = ElectronMenu.layer.pipe(Layer.provide(layerPlatform));
      const layerPreviewPasskeys = PreviewPasskeys.layer.pipe(
        Layer.provide(Layer.mergeAll(layerDesktopEnvironment, NodeServices.layer)),
      );
      const layerBrowserSession = BrowserSession.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            ElectronDialog.layer,
            ElectronApp.layer,
            layerPlatform,
          ),
        ),
      );
      const layerPreviewManager = PreviewManager.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerDesktopEnvironment,
            layerBrowserSession,
            DesktopBrowserHost.layer,
            layerPreviewPasskeys,
            layerRendererHistory,
            NodeServices.layer,
            NodeCrypto.layer,
            layerPlatform,
          ),
        ),
      );
      return DesktopWindow.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerDesktopAssets,
            layerRendererHistory,
            layerDesktopEnvironment,
            layerDesktopAppSettings,
            layerDesktopClientSettings,
            DesktopState.layer,
            ElectronApp.layer,
            layerElectronMenu,
            Layer.succeed(ElectronShell.ElectronShell, {
              openExternal: (url) =>
                Effect.sync(() => {
                  input.openedExternalUrls?.push(url);
                  return true;
                }),
              openSystemSettings: () => Effect.succeed(true),
              copyText: () => Effect.void,
            } satisfies ElectronShell.ElectronShell["Service"]),
            layerElectronTheme,
            layerElectronWindow,
            Layer.succeed(DesktopPrimaryPaste.DesktopPrimaryPaste, { enabled: true }),
            layerPreviewPasskeys,
            layerPreviewManager,
          ),
        ),
        Layer.merge(DesktopState.layer),
        Layer.merge(layerDesktopAppSettings),
      );
    }),
  ).pipe(Layer.provide(NodeServices.layer));
}

function withDesktopWindow<A, E>(
  options: Omit<Parameters<typeof layerTest>[0], "window" | "createCount" | "mainWindow">,
  body: (ctx: {
    readonly fake: ReturnType<typeof makeFakeBrowserWindow>;
    readonly createCount: Ref.Ref<number>;
    readonly desktopWindow: DesktopWindow.DesktopWindow["Service"];
    readonly appSettings: DesktopAppSettings.DesktopAppSettings["Service"];
  }) => Effect.Effect<A, E>,
) {
  return Effect.gen(function* () {
    const fake = makeFakeBrowserWindow();
    const createCount = yield* Ref.make(0);
    const mainWindow = yield* Ref.make<Option.Option<Electron.BrowserWindow>>(Option.none());
    return yield* Effect.gen(function* () {
      const desktopWindow = yield* DesktopWindow.DesktopWindow;
      const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
      return yield* body({ fake, createCount, desktopWindow, appSettings });
    }).pipe(
      Effect.provide(layerTest({ window: fake.window, createCount, mainWindow, ...options })),
    );
  });
}

describe("DesktopWindow", () => {
  it("restores bounds only when the window fits within a connected display", () => {
    const persistedBounds = { x: 2040, y: 80, width: 1320, height: 880 };
    const displays = [
      { x: 0, y: 0, width: 1920, height: 1080 },
      { x: 1920, y: 0, width: 2560, height: 1440 },
    ];
    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, displays),
      persistedBounds,
    );
    assert.deepEqual(
      DesktopWindow.resolveInitialMainWindowBounds(persistedBounds, [displays[0]!]),
      DesktopAppSettings.DEFAULT_MAIN_WINDOW_SIZE,
    );
  });

  it("rejects renderer navigations whose origin only serializes as null", () => {
    for (const applicationUrl of ["checode://app/", "checode-dev://app/"]) {
      assert.isTrue(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl,
          navigationUrl: `${applicationUrl}threads?id=1#latest`,
        }),
      );
    }
    for (const navigationUrl of [
      "checode://other/",
      "checode://app.example/",
      "checode://app:8080/",
      "checode://user@other/",
      "checode:app",
      "checode-dev://app/",
      "file:///etc/passwd",
      "data:text/html,<p>hi</p>",
      "javascript:alert(1)",
      "about:blank",
      "blob:checode://app/0b5e2c4a",
    ]) {
      assert.isFalse(
        DesktopWindow.isSameOriginRendererNavigation({
          applicationUrl: "checode://app/",
          navigationUrl,
        }),
        navigationUrl,
      );
    }
    assert.isFalse(
      DesktopWindow.isSameOriginRendererNavigation({
        applicationUrl: "data:text/html,app",
        navigationUrl: "data:text/html,other",
      }),
    );
  });

  it.effect("creates one main window and loads the protocol URL once", () => {
    const reveal = vi.fn();
    const painted = Promise.withResolvers<void>();
    return withDesktopWindow(
      {
        onReveal: () => {
          reveal();
          painted.resolve();
        },
      },
      ({ fake, createCount, desktopWindow }) =>
        Effect.gen(function* () {
          yield* desktopWindow.ensureMain;
          yield* desktopWindow.activate;
          yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
          assert.equal(yield* Ref.get(createCount), 1);
          assert.deepEqual(fake.loadURL.mock.calls, [["checode-dev://app/"]]);
          assert.equal(reveal.mock.calls.length, 0);
          fake.windowListeners.get("ready-to-show")?.();
          yield* Effect.promise(() => painted.promise);
          assert.equal(reveal.mock.calls.length, 1);
        }),
    );
  });

  it.effect("persists normal bounds on the active display when a maximized window saves", () => {
    const displayOne = { x: 0, y: 0, width: 1920, height: 1080 };
    const displayTwo = { x: 1920, y: 0, width: 1920, height: 1080 };
    const getAllDisplays = vi.mocked(Electron.screen.getAllDisplays);
    return withDesktopWindow({}, ({ fake, desktopWindow, appSettings }) =>
      Effect.gen(function* () {
        getAllDisplays.mockReturnValue([
          { bounds: displayOne, workArea: displayOne },
          { bounds: displayTwo, workArea: displayTwo },
        ] as unknown as Electron.Display[]);
        fake.isMaximized.mockReturnValue(true);
        fake.getBounds.mockReturnValue(displayTwo);
        fake.getNormalBounds.mockReturnValue({ x: 220, y: 140, width: 1380, height: 920 });
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        fake.windowListeners.get("move")?.();
        yield* TestClock.adjust(500);
        yield* Effect.promise(() => Promise.resolve());

        const saved = yield* appSettings.get;
        const persisted = saved.mainWindowBounds;
        assert.isNotNull(persisted);
        assert.isTrue(
          persisted.x >= displayTwo.x &&
            persisted.x + persisted.width <= displayTwo.x + displayTwo.width,
        );
        assert.isTrue(saved.mainWindowMaximized);
      }),
    ).pipe(Effect.ensuring(Effect.sync(() => getAllDisplays.mockReset())));
  });

  it.effect("isolates preview webviews and blocks off-origin renderer navigations", () => {
    const openedExternalUrls: unknown[] = [];
    return withDesktopWindow({ openedExternalUrls }, ({ fake, desktopWindow }) =>
      Effect.gen(function* () {
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const willAttachWebview = fake.webContentsListeners.get("will-attach-webview");
        if (!willAttachWebview) return yield* Effect.die("will-attach-webview missing");
        const webPreferences: Electron.WebPreferences = { preload: "/repo/elsewhere/other.cjs" };
        willAttachWebview({ preventDefault: () => {} }, webPreferences, {
          partition: "persist:checode-preview-test",
        });
        assert.isTrue(webPreferences.contextIsolation);
        assert.equal(webPreferences.zoomMode, "isolated");
        assert.equal(
          webPreferences.preload?.replaceAll("\\", "/"),
          "/repo/apps/desktop/dist-electron/preview-pick-preload.cjs",
        );

        const willNavigate = fake.webContentsListeners.get("will-navigate");
        if (!willNavigate) return yield* Effect.die("will-navigate missing");
        for (const [url, expectedPrevented] of [
          ["checode-dev://app/threads?id=1#latest", false],
          ["checode-dev://other/", true],
          ["checode://app/", true],
          ["vscode://file/home/user/project/readme.md", true],
          ["grokbot://app/v1/prompt?text=hi", true],
          ["https://accounts.microsoft.com/oauth", true],
        ] as const) {
          const preventDefault = vi.fn();
          willNavigate({ preventDefault }, url);
          assert.equal(preventDefault.mock.calls.length, expectedPrevented ? 1 : 0, url);
        }
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(openedExternalUrls, ["https://accounts.microsoft.com/oauth"]);
      }),
    );
  });

  it.effect("gates popups with single-use tickets and enforces strict session permissions", () => {
    const popoutWindow = makeFakeBrowserWindow();
    const untrackedWindow = makeFakeBrowserWindow();
    const openedExternalUrls: unknown[] = [];
    return withDesktopWindow({ openedExternalUrls }, ({ fake, desktopWindow }) =>
      Effect.gen(function* () {
        yield* desktopWindow.handleBackendReady(new URL("http://127.0.0.1:3773"));
        const openHandler = vi.mocked(fake.window.webContents.setWindowOpenHandler).mock
          .lastCall?.[0];
        if (!openHandler) return yield* Effect.die("setWindowOpenHandler missing");
        for (const url of [
          "vscode://file/home/user/project/readme.md",
          "zed://ssh/remote.example/home/user/project",
          "jetbrains://gateway/ssh/environment?h=remote.example",
          "grokbot://app/v1/prompt?text=hi",
          "https://example.com/docs",
        ]) {
          assert.deepEqual(
            openHandler({ url } as Electron.HandlerDetails),
            { action: "deny" },
            url,
          );
        }
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(openedExternalUrls, ["https://example.com/docs"]);

        const popout = {
          url: "about:blank",
          frameName: "che-thread-popout:1",
        } as Electron.HandlerDetails;
        assert.deepEqual(openHandler(popout), { action: "deny" });
        yield* desktopWindow.allowThreadPopout("che-thread-popout:1");
        assert.deepEqual(openHandler({ ...popout, frameName: "other" }), { action: "deny" });
        assert.strictEqual(openHandler(popout).action, "allow");
        assert.deepEqual(openHandler(popout), { action: "deny" });

        fake.webContentsListeners.get("did-create-window")?.(popoutWindow.window, {
          frameName: "che-thread-popout:1",
        });
        const popoutWillNavigate = popoutWindow.webContentsListeners.get("will-navigate");
        if (!popoutWillNavigate) return yield* Effect.die("popout will-navigate missing");
        for (const url of [
          "vscode://file/home/user/project/readme.md",
          "https://example.org/help",
        ]) {
          const preventDefault = vi.fn();
          popoutWillNavigate({ preventDefault }, url);
          assert.equal(preventDefault.mock.calls.length, 1, url);
        }
        yield* Effect.promise(() => Promise.resolve());
        assert.deepEqual(openedExternalUrls, [
          "https://example.com/docs",
          "https://example.org/help",
        ]);

        const answerPermission = vi.mocked(
          fake.window.webContents.session.setPermissionRequestHandler,
        ).mock.lastCall?.[0];
        const checkPermission = vi.mocked(fake.window.webContents.session.setPermissionCheckHandler)
          .mock.lastCall?.[0];
        if (!answerPermission || !checkPermission) {
          return yield* Effect.die("permission handlers missing");
        }
        const ask = (
          contents: Electron.WebContents,
          permission: Parameters<typeof answerPermission>[1],
          details: Parameters<typeof answerPermission>[3],
        ) => {
          const callback = vi.fn();
          answerPermission(contents, permission, callback, details);
          return callback.mock.lastCall?.[0];
        };

        for (const details of [
          { isMainFrame: false, requestingUrl: "http://127.0.0.1:3773/api/assets/token/page.html" },
          { isMainFrame: true, requestingUrl: "https://example.com/embedded" },
        ]) {
          for (const denied of [
            "openExternal",
            "media",
            "clipboard-read",
            "notifications",
            "hid",
          ] as const) {
            assert.isFalse(ask(fake.window.webContents, denied, details), denied);
            assert.isFalse(
              checkPermission(fake.window.webContents, denied, details.requestingUrl, details),
              denied,
            );
          }
          assert.isTrue(ask(fake.window.webContents, "clipboard-sanitized-write", details));
        }

        const appDetails = { isMainFrame: true, requestingUrl: "checode-dev://app/" };
        assert.isTrue(ask(fake.window.webContents, "media", appDetails));
        assert.isTrue(ask(fake.window.webContents, "clipboard-read", appDetails));
        assert.isFalse(ask(fake.window.webContents, "openExternal", appDetails));
        assert.isFalse(ask(fake.window.webContents, "geolocation", appDetails));
        assert.isFalse(
          checkPermission(fake.window.webContents, "media", "checode-dev://app", {
            isMainFrame: true,
            requestingUrl: "checode-dev://app/",
            embeddingOrigin: "https://evil.example",
          }),
        );

        const blankDetails = { isMainFrame: true, requestingUrl: "about:blank" };
        assert.isTrue(ask(popoutWindow.window.webContents, "media", blankDetails));
        assert.isFalse(ask(popoutWindow.window.webContents, "openExternal", blankDetails));
        assert.isFalse(ask(untrackedWindow.window.webContents, "media", blankDetails));
      }),
    );
  });
});
