import * as Effect from "effect/Effect";
import { beforeEach, expect, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";

const native = vi.hoisted(() => ({
  setBadgeCount: vi.fn(),
  setOverlayIcon: vi.fn(),
  getBounds: vi.fn(() => ({ x: 0, y: 0, width: 1200, height: 800 })),
  getNormalBounds: vi.fn(() => ({ x: 100, y: 100, width: 1200, height: 800 })),
  isMinimized: vi.fn(() => false),
  isDestroyed: vi.fn(() => false),
  getFocusedWindow: vi.fn(() => null as object | null),
  resizedImage: { isEmpty: vi.fn(() => false) },
  image: {
    isEmpty: vi.fn(() => false),
    resize: vi.fn(),
  },
  createFromDataURL: vi.fn(),
  scaleFactor: 1.5,
  webContents: { send: vi.fn() },
  listeners: new Map<string, () => void>(),
}));
vi.mock("electron", () => ({
  app: {
    setBadgeCount: native.setBadgeCount,
    on: (event: string, listener: () => void) => native.listeners.set(event, listener),
    removeListener: (event: string) => native.listeners.delete(event),
  },
  BrowserWindow: {
    getFocusedWindow: native.getFocusedWindow,
    getAllWindows: () => [native],
  },
  screen: {
    getDisplayMatching: () => ({ scaleFactor: native.scaleFactor }),
    getPrimaryDisplay: () => ({ scaleFactor: native.scaleFactor }),
  },
  nativeImage: { createFromDataURL: native.createFromDataURL },
}));

import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { installNotificationBadge } from "./notificationBadge.ts";

const badge = { count: 2, image: "data:image/png;base64,aGVsbG8=" };

beforeEach(() => {
  vi.clearAllMocks();
  native.getFocusedWindow.mockReturnValue(null);
  native.isMinimized.mockReturnValue(false);
  native.isDestroyed.mockReturnValue(false);
  native.image.isEmpty.mockReturnValue(false);
  native.resizedImage.isEmpty.mockReturnValue(false);
  native.image.resize.mockReturnValue(native.resizedImage);
  native.scaleFactor = 1.5;
  native.createFromDataURL.mockReturnValue(native.image);
  native.setBadgeCount.mockImplementation(() => true);
  native.listeners.clear();
});

it.effect("validates IPC and clears on native focus, quit, and disposal", () =>
  Effect.gen(function* () {
    const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* installNotificationBadge();
        const handler = handlers.get("desktop:set-notification-badge")!;
        const event = { sender: { id: 1 } };
        for (const invalid of [
          { ...badge, count: -1 },
          { ...badge, count: 0.5 },
          { ...badge, count: Infinity },
          { ...badge, image: "https://example.com/icon.png" },
          { ...badge, image: `data:image/png;base64,${"a".repeat(16_384)}` },
        ]) {
          yield* Effect.promise(() => expect(handler(event, invalid)).rejects.toBeDefined());
        }
        expect(native.setBadgeCount).not.toHaveBeenCalled();
        yield* Effect.promise(() => Promise.resolve(handler(event, badge)));
        expect(native.setBadgeCount).toHaveBeenLastCalledWith(2);
        native.listeners.get("browser-window-focus")!();
        expect(native.setBadgeCount).toHaveBeenLastCalledWith(0);
        expect(native.webContents.send).toHaveBeenCalledWith("desktop:set-notification-badge");
        native.getFocusedWindow.mockReturnValue({});
        yield* Effect.promise(() => Promise.resolve(handler(event, badge)));
        expect(native.setBadgeCount).toHaveBeenLastCalledWith(0);
        expect(native.webContents.send).toHaveBeenCalledTimes(2);
        yield* Effect.promise(() => Promise.resolve(handler(event, { count: 0, image: null })));
        expect(native.webContents.send).toHaveBeenCalledTimes(2);
        native.getFocusedWindow.mockReturnValue(null);
        yield* Effect.promise(() => Promise.resolve(handler(event, badge)));
        native.listeners.get("before-quit")!();
        expect(native.setBadgeCount).toHaveBeenLastCalledWith(0);
      }),
    ).pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provide([
        ElectronApp.layer,
        DesktopIpc.layerTest({
          handle: (channel, handler) => {
            handlers.set(channel, handler);
          },
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
      ]),
    );
    expect(native.setBadgeCount).toHaveBeenLastCalledWith(0);
    expect(native.listeners.size).toBe(0);
    expect(handlers.size).toBe(0);
  }),
);

it.effect("resamples Windows taskbar overlays to display DPI and syncs system tray badge", () =>
  Effect.gen(function* () {
    const handlers = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const syncWindowsTrayBadge = vi.fn();
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* installNotificationBadge();
        const handler = handlers.get("desktop:set-notification-badge")!;
        const event = { sender: { id: 1 } };

        yield* Effect.promise(() =>
          Promise.resolve(
            handler(event, {
              count: 1,
              image: badge.image,
              trayImage: badge.image,
              tone: "completion",
            }),
          ),
        );
        expect(native.image.resize).toHaveBeenCalledWith({
          width: 24,
          height: 24,
          quality: "best",
        });
        expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
          native.resizedImage,
          "1 thread completed",
        );
        expect(syncWindowsTrayBadge).toHaveBeenLastCalledWith({
          image: native.resizedImage,
          description: "1 thread completed",
        });

        yield* Effect.promise(() =>
          Promise.resolve(
            handler(event, {
              count: 1,
              image: badge.image,
              trayImage: badge.image,
              tone: "attention",
            }),
          ),
        );
        expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
          native.resizedImage,
          "1 thread needs input or approval",
        );

        native.listeners.get("browser-window-focus")!();
        expect(native.setOverlayIcon).toHaveBeenLastCalledWith(null, "");
        expect(syncWindowsTrayBadge).toHaveBeenLastCalledWith({
          image: null,
          description: "",
        });

        // Explicit undefined optional properties remain accepted by the IPC schema and minimized
        // windows resolve DPI via getNormalBounds instead of Windows (-32000, -32000) bounds.
        native.isMinimized.mockReturnValue(true);
        yield* Effect.promise(() =>
          Promise.resolve(
            handler(event, {
              count: 2,
              image: badge.image,
              trayImage: undefined,
              tone: undefined,
            }),
          ),
        );
        expect(native.getNormalBounds).toHaveBeenCalled();
        expect(native.setOverlayIcon).toHaveBeenLastCalledWith(
          native.resizedImage,
          "2 threads with new notifications",
        );
      }),
    ).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(DesktopWindow.DesktopWindow, {
        syncWindowsTrayBadge,
      } as unknown as DesktopWindow.DesktopWindow["Service"]),
      Effect.provide([
        ElectronApp.layer,
        DesktopIpc.layerTest({
          handle: (channel, handler) => {
            handlers.set(channel, handler);
          },
          removeHandler: (channel) => {
            handlers.delete(channel);
          },
          on: vi.fn(),
          removeAllListeners: vi.fn(),
        }),
      ]),
    );
  }),
);
