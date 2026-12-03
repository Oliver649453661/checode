import * as NodeEvents from "node:events";
import { expect, it as vitestIt, vi } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import { applyLanguage } from "../i18n/messages.ts";
import { makeWindowsCloseToTray } from "./WindowsCloseToTray.ts";

const { createTray } = vi.hoisted(() => ({ createTray: vi.fn<(icon: string) => object>() }));
vi.mock("electron", () => ({
  Tray: function Tray(icon: string) {
    return createTray(icon);
  },
  Menu: { buildFromTemplate: (items: Electron.MenuItemConstructorOptions[]) => items },
}));

function mockTray() {
  const tray = Object.assign(new NodeEvents.EventEmitter(), {
    setImage: vi.fn(),
    setToolTip: vi.fn(),
    setContextMenu: vi.fn<(items: Electron.MenuItemConstructorOptions[]) => void>(),
    destroy: vi.fn(),
  });
  createTray.mockReturnValueOnce(tray);
  return tray;
}

function setup(overrides: Partial<Parameters<typeof makeWindowsCloseToTray>[1]> = {}) {
  const window = Object.assign(new NodeEvents.EventEmitter(), {
    hide: vi.fn(),
    minimize: vi.fn(),
    isVisible: vi.fn(() => true),
    isDestroyed: () => false,
  });
  const reveal = vi.fn();
  const isQuitting = vi.fn(() => false);
  const handler = makeWindowsCloseToTray(window as unknown as Electron.BrowserWindow, {
    iconPath: "checode.ico",
    appName: "CheCode",
    tooltip: "CheCode (Dev)",
    isQuitting,
    reveal,
    ...overrides,
  });
  const close = () => {
    const preventDefault = vi.fn();
    handler.handleClose({ preventDefault } as unknown as Electron.Event);
    return preventDefault;
  };
  return { window, close, reveal, isQuitting, ...handler };
}

const switchLanguage = (language: string) =>
  applyLanguage(language).pipe(
    Effect.provideService(ElectronApp.ElectronApp, {
      preferredSystemLanguages: Effect.succeed(["en-US"]),
    } as unknown as ElectronApp.ElectronApp["Service"]),
  );

it.effect("keeps one tray icon from startup through minimize, close to tray, and reveal", () =>
  Effect.gen(function* () {
    yield* switchLanguage("en");
    createTray.mockReset();
    const tray = mockTray();
    const { window, close, reveal, isQuitting, dispose } = setup();
    expect(createTray).toHaveBeenCalledWith("checode.ico");
    window.isVisible.mockReturnValue(false);
    expect(close()).not.toHaveBeenCalled();
    window.isVisible.mockReturnValue(true);
    window.emit("show");
    window.emit("minimize");
    window.emit("restore");
    expect(close()).toHaveBeenCalledOnce();
    expect(window.hide).toHaveBeenCalledOnce();
    expect(tray.setToolTip).toHaveBeenCalledWith("CheCode (Dev)");
    window.isVisible.mockReturnValue(false);
    expect(close()).toHaveBeenCalledOnce();
    expect(tray.setContextMenu).toHaveBeenCalledOnce();
    const [items] = tray.setContextMenu.mock.calls[0]!;
    expect(items).toMatchObject([
      { label: "Show CheCode", click: expect.any(Function) },
      { label: "Quit CheCode", role: "quit" },
    ]);
    tray.emit("click");
    expect(reveal).toHaveBeenCalledOnce();
    window.isVisible.mockReturnValue(true);
    window.emit("show");
    expect(createTray).toHaveBeenCalledOnce();
    expect(tray.destroy).not.toHaveBeenCalled();
    isQuitting.mockReturnValue(true);
    expect(close()).not.toHaveBeenCalled();
    dispose();
    expect(tray.destroy).toHaveBeenCalledOnce();
    yield* switchLanguage("zh");
  }),
);

vitestIt(
  "minimizes once if the tray is unavailable and retries after the window is shown again",
  () => {
    createTray.mockReset().mockImplementation(() => {
      throw new Error("icon unavailable");
    });
    const { window, close, isQuitting, dispose } = setup();
    expect(close()).toHaveBeenCalledOnce();
    expect(window.minimize).toHaveBeenCalledOnce();
    expect(window.hide).not.toHaveBeenCalled();

    expect(close()).not.toHaveBeenCalled();
    expect(createTray).toHaveBeenCalledTimes(2);
    expect(window.minimize).toHaveBeenCalledOnce();

    const recoveredTray = mockTray();
    window.emit("show");
    expect(close()).toHaveBeenCalledOnce();
    expect(window.hide).toHaveBeenCalledOnce();
    isQuitting.mockReturnValue(true);
    expect(close()).not.toHaveBeenCalled();
    isQuitting.mockReturnValue(false);
    window.emit("session-end");
    expect(close()).not.toHaveBeenCalled();
    dispose();
    expect(recoveredTray.destroy).toHaveBeenCalledOnce();
  },
);

it.effect(
  "applies setting changes immediately and keeps a hidden window reachable when disabled",
  () =>
    Effect.gen(function* () {
      yield* switchLanguage("en");
      createTray.mockReset();
      let enabled = false;
      const onHide = vi.fn();
      const { window, close, reveal, syncEnabled, dispose } = setup({
        isEnabled: () => enabled,
        onHide,
      });

      expect(createTray).not.toHaveBeenCalled();
      expect(close()).not.toHaveBeenCalled();
      expect(window.hide).not.toHaveBeenCalled();
      expect(onHide).not.toHaveBeenCalled();

      enabled = true;
      const firstTray = mockTray();
      syncEnabled();
      syncEnabled();
      expect(createTray).toHaveBeenCalledOnce();
      enabled = false;
      syncEnabled();
      expect(firstTray.destroy).toHaveBeenCalledOnce();
      expect(reveal).not.toHaveBeenCalled();

      enabled = true;
      const tray = mockTray();
      syncEnabled();
      expect(close()).toHaveBeenCalledOnce();
      expect(onHide).toHaveBeenCalledOnce();
      expect(tray.setContextMenu).toHaveBeenCalledOnce();

      yield* switchLanguage("zh");
      expect(tray.setContextMenu).toHaveBeenCalledTimes(2);

      window.isVisible.mockReturnValue(false);
      enabled = false;
      syncEnabled();
      expect(reveal).toHaveBeenCalledOnce();
      expect(tray.destroy).toHaveBeenCalledOnce();
      expect(close()).not.toHaveBeenCalled();
      dispose();
      yield* switchLanguage("en");
      yield* switchLanguage("zh");
      expect(tray.setContextMenu).toHaveBeenCalledTimes(2);
      expect(window.listenerCount("show")).toBe(0);
      expect(window.listenerCount("session-end")).toBe(0);
    }),
);

vitestIt("updates and restores the system tray icon and tooltip when badged", () => {
  createTray.mockReset();
  const tray = mockTray();
  const { setNotificationBadge, dispose } = setup();
  const badgeImage = { isEmpty: () => false } as unknown as Electron.NativeImage;

  setNotificationBadge({ image: badgeImage, description: "1 thread completed" });
  expect(tray.setImage).toHaveBeenLastCalledWith(badgeImage);
  expect(tray.setToolTip).toHaveBeenLastCalledWith("CheCode (Dev) - 1 thread completed");

  setNotificationBadge({ image: null, description: "" });
  expect(tray.setImage).toHaveBeenLastCalledWith("checode.ico");
  expect(tray.setToolTip).toHaveBeenLastCalledWith("CheCode (Dev)");
  dispose();
});
