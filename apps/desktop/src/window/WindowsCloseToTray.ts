import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m, onLocaleChange } from "../i18n/messages.ts";

export function makeWindowsCloseToTray(
  window: Electron.BrowserWindow,
  options: {
    readonly iconPath: string | undefined;
    readonly appName: string;
    readonly tooltip?: string | undefined;
    readonly isQuitting: () => boolean;
    readonly isEnabled?: () => boolean;
    readonly reveal: () => void;
    readonly onHide?: () => void;
  },
) {
  let tray: Electron.Tray | undefined;
  let trayFailed = false;
  let sessionEnding = false;
  let disposed = false;
  let unsubscribeLocale: (() => void) | undefined;

  const buildMenu = () =>
    Electron.Menu.buildFromTemplate([
      { label: m(msg("Show {appName}"), { appName: options.appName }), click: reveal },
      { role: "quit", label: m(msg("Quit {appName}"), { appName: options.appName }) },
    ]);

  const destroyTray = () => {
    unsubscribeLocale?.();
    unsubscribeLocale = undefined;
    tray?.destroy();
    tray = undefined;
  };
  const onShow = () => {
    trayFailed = false;
    destroyTray();
  };
  const onSessionEnd = () => {
    sessionEnding = true;
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    destroyTray();
    window.removeListener("show", onShow);
    window.removeListener("session-end", onSessionEnd);
  };
  const reveal = () => {
    if (!disposed && !sessionEnding && !options.isQuitting() && !window.isDestroyed()) {
      options.reveal();
    }
  };
  window.on("show", onShow);
  window.once("session-end", onSessionEnd);

  return {
    handleClose(event: Electron.Event) {
      if (
        disposed ||
        sessionEnding ||
        options.isQuitting() ||
        options.isEnabled?.() === false ||
        (!tray && (trayFailed || !window.isVisible()))
      ) {
        return;
      }
      event.preventDefault();
      if (!tray) {
        if (options.iconPath) {
          try {
            tray = new Electron.Tray(options.iconPath);
            tray.setToolTip(options.tooltip ?? options.appName);
            tray.on("click", reveal);
            tray.setContextMenu(buildMenu());
            unsubscribeLocale = onLocaleChange(() => {
              if (tray && !disposed && !window.isDestroyed()) {
                tray.setContextMenu(buildMenu());
              }
            });
          } catch {
            // Without a working tray icon, minimize once and let a subsequent close exit cleanly.
            trayFailed = true;
            destroyTray();
          }
        } else {
          trayFailed = true;
        }
      }
      if (tray) {
        window.hide();
        options.onHide?.();
      } else {
        window.minimize();
      }
    },
    dispose,
  };
}
