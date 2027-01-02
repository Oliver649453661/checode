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
  let badgeImage: Electron.NativeImage | null = null;
  let badgeDescription = "";
  let enabled = false;
  let hiddenToTray = false;
  let minimizedAfterFailure = false;
  let sessionEnding = false;
  let disposed = false;
  let unsubscribeLocale: (() => void) | undefined;

  const buildMenu = () =>
    Electron.Menu.buildFromTemplate([
      { label: m(msg`Show ${{ appName: options.appName }}`), click: reveal },
      { role: "quit", label: m(msg`Quit ${{ appName: options.appName }}`) },
    ]);

  const destroyTray = () => {
    unsubscribeLocale?.();
    unsubscribeLocale = undefined;
    tray?.destroy();
    tray = undefined;
  };
  const canInteract = () =>
    !disposed && !sessionEnding && !options.isQuitting() && !window.isDestroyed();
  const reveal = () => {
    if (canInteract()) options.reveal();
  };
  const applyTrayBadge = () => {
    if (!tray) return;
    const baseTooltip = options.tooltip ?? options.appName;
    try {
      if (badgeImage && !badgeImage.isEmpty()) {
        tray.setImage?.(badgeImage);
      } else if (options.iconPath) {
        tray.setImage?.(options.iconPath);
      }
      tray.setToolTip(badgeDescription ? `${baseTooltip} - ${badgeDescription}` : baseTooltip);
    } catch {
      // Ignore transient shell notification area failures while updating badge appearance.
    }
  };
  const ensureTray = () => {
    if (tray || !options.iconPath) return;
    try {
      tray = new Electron.Tray(options.iconPath);
      tray.setToolTip(options.tooltip ?? options.appName);
      tray.on("click", reveal);
      tray.setContextMenu(buildMenu());
      if (badgeImage || badgeDescription) applyTrayBadge();
      unsubscribeLocale = onLocaleChange(() => {
        if (tray && !window.isDestroyed()) tray.setContextMenu(buildMenu());
      });
    } catch {
      destroyTray();
    }
  };
  const syncEnabledState = (retryTray: boolean) => {
    if (!canInteract()) {
      destroyTray();
      return false;
    }
    const nextEnabled = options.isEnabled?.() ?? true;
    if (nextEnabled === enabled) {
      if (retryTray && enabled && !tray) {
        ensureTray();
        if (tray) minimizedAfterFailure = false;
      }
      return enabled;
    }
    enabled = nextEnabled;
    minimizedAfterFailure = false;
    if (enabled) {
      ensureTray();
    } else {
      if (hiddenToTray) {
        hiddenToTray = false;
        reveal();
      }
      destroyTray();
    }
    return enabled;
  };
  const syncEnabled = () => syncEnabledState(true);
  const onShow = () => {
    hiddenToTray = false;
    minimizedAfterFailure = false;
    if (enabled && canInteract()) ensureTray();
  };
  const onSessionEnd = () => {
    sessionEnding = true;
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    badgeImage = null;
    badgeDescription = "";
    destroyTray();
    window.removeListener("show", onShow);
    window.removeListener("session-end", onSessionEnd);
  };
  window.on("show", onShow);
  window.once("session-end", onSessionEnd);
  syncEnabled();

  return {
    syncEnabled,
    setNotificationBadge(badge: {
      readonly image: Electron.NativeImage | null;
      readonly description: string;
    }) {
      if (badgeImage === badge.image && badgeDescription === badge.description) {
        return;
      }
      badgeImage = badge.image;
      badgeDescription = badge.description;
      applyTrayBadge();
    },
    handleClose(event: Electron.Event) {
      if (
        !syncEnabledState(false) ||
        minimizedAfterFailure ||
        (!hiddenToTray && !window.isVisible())
      ) {
        return;
      }
      event.preventDefault();
      ensureTray();
      if (tray) {
        hiddenToTray = true;
        window.hide();
        options.onHide?.();
      } else {
        // Keep the window on the taskbar and allow a subsequent close to exit.
        minimizedAfterFailure = true;
        window.minimize();
      }
    },
    dispose,
  };
}
