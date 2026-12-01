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
  return { window, close, reveal, isQuitting, dispose: handler.dispose };
}

const switchLanguage = (language: string) =>
  applyLanguage(language).pipe(
    Effect.provideService(ElectronApp.ElectronApp, {
      preferredSystemLanguages: Effect.succeed(["en-US"]),
    } as unknown as ElectronApp.ElectronApp["Service"]),
  );

it.effect(
  "keeps the same window reachable from the tray and releases the icon after a reveal",
  () =>
    Effect.gen(function* () {
      yield* switchLanguage("en");
      const { window, close, reveal, dispose } = setup();
      const tray = Object.assign(new NodeEvents.EventEmitter(), {
        setToolTip: vi.fn(),
        setContextMenu: vi.fn<(items: Electron.MenuItemConstructorOptions[]) => void>(),
        destroy: vi.fn(),
      });
      createTray.mockReturnValueOnce(tray);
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
      window.emit("show");
      dispose();
      expect(tray.destroy).toHaveBeenCalledOnce();
      yield* switchLanguage("zh");
    }),
);

vitestIt(
  "minimizes to the taskbar if the tray fails, does not retry Tray, and allows explicit quit",
  () => {
    const { window, close, isQuitting } = setup();
    createTray.mockImplementationOnce(() => {
      throw new Error("icon unavailable");
    });
    expect(close()).toHaveBeenCalledOnce();
    expect(window.minimize).toHaveBeenCalledOnce();
    expect(window.hide).not.toHaveBeenCalled();

    // Subsequent close after tray failure must NOT preventDefault so the window can close cleanly
    expect(close()).not.toHaveBeenCalled();
    expect(createTray).toHaveBeenCalledOnce();
    expect(window.minimize).toHaveBeenCalledOnce();

    isQuitting.mockReturnValue(true);
    expect(close()).not.toHaveBeenCalled();
    isQuitting.mockReturnValue(false);
    window.emit("session-end");
    expect(close()).not.toHaveBeenCalled();
  },
);

it.effect(
  "allows window close when isEnabled returns false and cleans up listeners on dispose",
  () =>
    Effect.gen(function* () {
      yield* switchLanguage("en");
      let enabled = false;
      const onHide = vi.fn();
      const { window, close, dispose } = setup({
        isEnabled: () => enabled,
        onHide,
      });

      expect(close()).not.toHaveBeenCalled();
      expect(window.hide).not.toHaveBeenCalled();
      expect(onHide).not.toHaveBeenCalled();

      enabled = true;
      const tray = Object.assign(new NodeEvents.EventEmitter(), {
        setToolTip: vi.fn(),
        setContextMenu: vi.fn<(items: Electron.MenuItemConstructorOptions[]) => void>(),
        destroy: vi.fn(),
      });
      createTray.mockReturnValueOnce(tray);
      expect(close()).toHaveBeenCalledOnce();
      expect(onHide).toHaveBeenCalledOnce();
      expect(tray.setContextMenu).toHaveBeenCalledOnce();

      yield* switchLanguage("zh");
      expect(tray.setContextMenu).toHaveBeenCalledTimes(2);

      dispose();
      // Further locale changes must not invoke tray.setContextMenu after dispose()
      yield* switchLanguage("en");
      yield* switchLanguage("zh");
      expect(tray.setContextMenu).toHaveBeenCalledTimes(2);
      expect(window.listenerCount("show")).toBe(0);
      expect(window.listenerCount("session-end")).toBe(0);
    }),
);
