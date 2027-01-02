import { NotificationBadgeToneSchema, type NotificationBadgeTone } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import * as ElectronApp from "../../electron/ElectronApp.ts";
import { m } from "../../i18n/messages.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { SET_NOTIFICATION_BADGE_CHANNEL } from "../channels.ts";

const PngDataUrl = Schema.String.check(
  Schema.isMaxLength(16_384),
  Schema.isPattern(/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i),
);

const TrayPngDataUrl = Schema.String.check(
  Schema.isMaxLength(24_576),
  Schema.isPattern(/^data:image\/png;base64,[a-z0-9+/]+={0,2}$/i),
);

const NotificationBadge = Schema.Struct({
  count: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 })),
  image: Schema.NullOr(PngDataUrl),
  trayImage: Schema.optional(Schema.NullOr(TrayPngDataUrl)),
  tone: Schema.optional(NotificationBadgeToneSchema),
});

const MAX_SCALED_ICON_CACHE_ENTRIES = 32;

function formatBadgeDescription(count: number, tone: NotificationBadgeTone | undefined): string {
  if (count <= 0) return "";
  if (count === 1) {
    if (tone === "failed") return m(msg("1 thread failed"));
    if (tone === "attention") return m(msg("1 thread needs input or approval"));
    return m(msg("1 thread completed"));
  }
  if (tone === "failed" || tone === "attention") {
    return m(msg`${{ count: String(count) }} threads need attention`);
  }
  return m(msg`${{ count: String(count) }} threads with new notifications`);
}

function resolveScaleFactorForWindow(
  window: Electron.BrowserWindow,
  fallbackPrimary: () => number,
): number {
  try {
    if (Electron.screen?.getDisplayMatching) {
      // Minimized Windows windows report (-32000, -32000) for getBounds(); use normal bounds instead.
      const bounds =
        typeof window.isMinimized === "function" &&
        window.isMinimized() &&
        typeof window.getNormalBounds === "function"
          ? window.getNormalBounds()
          : typeof window.getBounds === "function"
            ? window.getBounds()
            : undefined;
      if (bounds) {
        const factor = Electron.screen.getDisplayMatching(bounds)?.scaleFactor;
        if (typeof factor === "number" && Number.isFinite(factor) && factor > 0) return factor;
      }
    }
  } catch {
    // Fall back to primary display or 1x when bounds/display queries are unavailable.
  }
  return fallbackPrimary();
}

function readPrimaryScaleFactor(): number {
  try {
    const factor = Electron.screen?.getPrimaryDisplay?.()?.scaleFactor;
    if (typeof factor === "number" && Number.isFinite(factor) && factor > 0) return factor;
  } catch {
    // Default to 1x in headless tests or before display initialization.
  }
  return 1;
}

function resizeSmallIcon(
  source: Electron.NativeImage | null,
  targetPx: number,
): Electron.NativeImage | null {
  if (!source || source.isEmpty()) return null;
  if (typeof source.resize !== "function") return source;
  const resized = source.resize({ width: targetPx, height: targetPx, quality: "best" });
  return resized && !resized.isEmpty() ? resized : source;
}

interface AppliedBadgeState {
  readonly count: number;
  readonly image: string | null;
  readonly trayImage: string | null;
  readonly tone: NotificationBadgeTone | undefined;
}

// On Windows a minimized or hidden window can still report focus; only a visible one clears alerts.
function isWindowVisibleAndFocused(window: Electron.BrowserWindow | null): boolean {
  if (!window) return false;
  if (typeof window.isDestroyed === "function" && window.isDestroyed()) return false;
  if (typeof window.isVisible === "function" && !window.isVisible()) return false;
  if (typeof window.isMinimized === "function" && window.isMinimized()) return false;
  return isWindowFocused(window);
}

function isWindowFocused(window: Electron.BrowserWindow): boolean {
  if (typeof window.isFocused === "function") return window.isFocused();
  return Electron.BrowserWindow.getFocusedWindow() === window;
}

function hasVisibleFocusedWindow(): boolean {
  return isWindowVisibleAndFocused(Electron.BrowserWindow.getFocusedWindow());
}

export const installNotificationBadge = Effect.fn("desktop.ipc.installNotificationBadge")(
  function* () {
    const ipc = yield* DesktopIpc.DesktopIpc;
    const app = yield* ElectronApp.ElectronApp;
    const platform = yield* HostProcess.Platform;
    const desktopWindow = yield* Effect.serviceOption(DesktopWindow.DesktopWindow);
    const runSync = Effect.runSyncWith(yield* Effect.context<never>());
    const scaledIconCache = new Map<string, Electron.NativeImage>();
    const hasDisplayEvents = platform === "win32" && typeof Electron.screen?.on === "function";
    let cachedPrimaryScaleFactor: number | null = null;
    let activeBadge: typeof NotificationBadge.Type | null = null;
    let lastApplied: AppliedBadgeState | null = null;

    const resolvePrimaryScaleFactor = (): number => {
      if (hasDisplayEvents) {
        cachedPrimaryScaleFactor ??= readPrimaryScaleFactor();
        return cachedPrimaryScaleFactor;
      }
      return readPrimaryScaleFactor();
    };

    const resolveScaledIcon = (
      dataUrl: string | null | undefined,
      scaleFactor: number,
    ): Electron.NativeImage | null => {
      if (!dataUrl) return null;
      const targetPx = Math.max(16, Math.round(16 * scaleFactor));
      const cacheKey = `${targetPx}:${dataUrl}`;
      const cached = scaledIconCache.get(cacheKey);
      if (cached) return cached;
      const decoded = Electron.nativeImage.createFromDataURL(dataUrl);
      const scaled = resizeSmallIcon(decoded, targetPx);
      if (!scaled) return null;
      if (scaledIconCache.size >= MAX_SCALED_ICON_CACHE_ENTRIES) {
        const oldestKey = scaledIconCache.keys().next().value;
        if (oldestKey !== undefined) scaledIconCache.delete(oldestKey);
      }
      scaledIconCache.set(cacheKey, scaled);
      return scaled;
    };

    const applyNotificationBadge = (
      badge: typeof NotificationBadge.Type,
      options?: { readonly force?: boolean },
    ): void => {
      try {
        const count = hasVisibleFocusedWindow() ? 0 : badge.count;
        const effective: AppliedBadgeState = {
          count,
          image: count > 0 ? badge.image : null,
          trayImage: count > 0 ? (badge.trayImage ?? null) : null,
          tone: count > 0 ? badge.tone : undefined,
        };
        activeBadge = count > 0 ? badge : null;
        if (
          options?.force !== true &&
          lastApplied !== null &&
          lastApplied.count === effective.count &&
          lastApplied.image === effective.image &&
          lastApplied.trayImage === effective.trayImage &&
          lastApplied.tone === effective.tone
        ) {
          return;
        }
        lastApplied = effective;

        if (platform === "win32") {
          const description = formatBadgeDescription(effective.count, effective.tone);

          for (const window of Electron.BrowserWindow.getAllWindows()) {
            if (!window.isDestroyed()) {
              const scaledOverlay = effective.image
                ? resolveScaledIcon(
                    effective.image,
                    resolveScaleFactorForWindow(window, resolvePrimaryScaleFactor),
                  )
                : null;
              window.setOverlayIcon(scaledOverlay, description);
            }
          }

          if (Option.isSome(desktopWindow)) {
            const scaledTray = effective.trayImage
              ? resolveScaledIcon(effective.trayImage, resolvePrimaryScaleFactor())
              : null;
            desktopWindow.value.syncWindowsTrayBadge?.({
              image: scaledTray,
              description,
            });
          }
        } else if (platform === "darwin" || platform === "linux") {
          Electron.app.setBadgeCount(effective.count);
        }
      } catch (error) {
        runSync(Effect.logWarning("Could not update notification badge", error));
      }
    };

    const notifyRendererCleared = () => {
      for (const window of Electron.BrowserWindow.getAllWindows()) {
        if (!window.isDestroyed() && window.webContents?.isDestroyed?.() !== true) {
          try {
            window.webContents.send(SET_NOTIFICATION_BADGE_CHANNEL);
          } catch {
            // Skip windows whose webContents fails during teardown so remaining windows are notified.
          }
        }
      }
    };

    const clear = (options?: { readonly alwaysNotifyRenderer?: boolean }) => {
      const hadActive = activeBadge !== null;
      applyNotificationBadge({ count: 0, image: null });
      if (hadActive || options?.alwaysNotifyRenderer) {
        notifyRendererCleared();
      }
    };

    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: SET_NOTIFICATION_BADGE_CHANNEL,
        payload: NotificationBadge,
        result: Schema.Void,
        handler: (badge) =>
          Effect.sync(() => {
            if (badge.count > 0 && hasVisibleFocusedWindow()) {
              clear({ alwaysNotifyRenderer: true });
            } else {
              applyNotificationBadge(badge);
            }
          }),
      }),
    );

    if (hasDisplayEvents) {
      const reapplyForDisplayChange = () => {
        cachedPrimaryScaleFactor = null;
        if (activeBadge !== null && !hasVisibleFocusedWindow()) {
          applyNotificationBadge(activeBadge, { force: true });
        }
      };
      const onDisplayMetricsChanged = (
        _event: Electron.Event,
        _display: Electron.Display,
        changedMetrics: ReadonlyArray<string>,
      ) => {
        if (changedMetrics.includes("scaleFactor")) {
          reapplyForDisplayChange();
        }
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          Electron.screen.on("display-metrics-changed", onDisplayMetricsChanged);
          Electron.screen.on("display-added", reapplyForDisplayChange);
          Electron.screen.on("display-removed", reapplyForDisplayChange);
        }),
        () =>
          Effect.sync(() => {
            Electron.screen.removeListener("display-metrics-changed", onDisplayMetricsChanged);
            Electron.screen.removeListener("display-added", reapplyForDisplayChange);
            Electron.screen.removeListener("display-removed", reapplyForDisplayChange);
          }),
      );
    }

    const windowCleanups = new Map<Electron.BrowserWindow, () => void>();
    // On Windows taskbar/tray restore, browser-window-focus can fire before isMinimized/isVisible
    // updates; clear on restore and show once the window is visible and focused.
    const watchWindow = (window: Electron.BrowserWindow | undefined) => {
      if (
        !window ||
        windowCleanups.has(window) ||
        (typeof window.isDestroyed === "function" && window.isDestroyed()) ||
        typeof window.on !== "function"
      ) {
        return;
      }
      const onReveal = () => {
        if (isWindowVisibleAndFocused(window)) clear();
      };
      const detach = () => {
        if (!windowCleanups.delete(window)) return;
        if (
          typeof window.removeListener === "function" &&
          !(typeof window.isDestroyed === "function" && window.isDestroyed())
        ) {
          window.removeListener("restore", onReveal);
          window.removeListener("show", onReveal);
          window.removeListener("closed", detach);
        }
      };
      window.on("restore", onReveal);
      window.on("show", onReveal);
      window.on("closed", detach);
      windowCleanups.set(window, detach);
    };
    for (const window of Electron.BrowserWindow.getAllWindows()) {
      watchWindow(window);
    }
    yield* app.on("browser-window-created", (_event: unknown, window?: Electron.BrowserWindow) => {
      watchWindow(window);
    });
    yield* app.on("browser-window-focus", (_event: unknown, window?: Electron.BrowserWindow) => {
      if (window === undefined || isWindowVisibleAndFocused(window)) clear();
    });
    yield* app.on("before-quit", () => clear());
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const detach of windowCleanups.values()) detach();
        clear();
        scaledIconCache.clear();
      }),
    );
  },
);
