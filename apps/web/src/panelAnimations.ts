import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { useOwnerWindow } from "./lib/ownerWindow";
import { subscribeDocumentActivity } from "./lib/documentActivity";
import { type PanelAnimationDurationMs } from "@cheche/contracts/settings";

import { useMediaQuery } from "./hooks/useMediaQuery";
import { useClientSettings } from "./hooks/useSettings";

const PanelAnimationSuppressionContext = createContext(false);

export const PanelAnimationSuppressionProvider = PanelAnimationSuppressionContext.Provider;

/**
 * Whether panel animations are held off while `navigationKey`'s route paints. Never while they
 * are off anyway: the flag is a context value, so each flip renders every reader again.
 */
export function usePanelNavigationSuppression(navigationKey: string, animated: boolean): boolean {
  const view = useOwnerWindow();
  const [paintedNavigationKey, setPaintedNavigationKey] = useState<string | null>(null);
  const suppressed = animated && paintedNavigationKey !== navigationKey;

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Wait two browser frames so the new route paints before panel animations are re-enabled; cancel the frames on change or unmount.
  useEffect(() => {
    if (!suppressed || view.document.hidden) return;
    let releaseFrame = 0;
    const paintFrame = view.requestAnimationFrame(() => {
      releaseFrame = view.requestAnimationFrame(() => setPaintedNavigationKey(navigationKey));
    });
    return () => {
      view.cancelAnimationFrame(paintFrame);
      view.cancelAnimationFrame(releaseFrame);
    };
  }, [navigationKey, suppressed, view]);

  return suppressed;
}

export function usePanelAnimationSettings(): {
  active: boolean;
  durationMs: PanelAnimationDurationMs;
} {
  const durationMs = useClientSettings((settings) => settings.panelAnimationDurationMs);
  const prefersReducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");
  const suppressed = useContext(PanelAnimationSuppressionContext);
  const view = useOwnerWindow();
  const hidden = useSyncExternalStore(
    (notify) => subscribeDocumentActivity(notify, view),
    () => view.document.hidden,
    () => false,
  );
  return { active: durationMs > 0 && !prefersReducedMotion && !suppressed && !hidden, durationMs };
}

export function usePanelPresence<T>(
  open: boolean,
  value: T | null,
  animated: boolean,
  scopeKey: string | null,
  durationMs: PanelAnimationDurationMs,
): { present: boolean; value: T | null } {
  const [present, setPresent] = useState(open);
  const [retained, setRetained] = useState<{ scopeKey: string | null; value: T | null } | null>(
    open ? { scopeKey, value } : null,
  );
  if (open && (retained?.scopeKey !== scopeKey || retained.value !== value)) {
    setRetained({ scopeKey, value });
  }

  if (open && !present) setPresent(true);
  if (!open && !animated && present) setPresent(false);
  if (!open && (!animated || !present || retained?.scopeKey !== scopeKey) && retained !== null) {
    setRetained(null);
  }

  // oxlint-disable-next-line checode/no-unreasoned-state-sync -- Keep the closing panel mounted for its CSS exit transition, then unmount it; the timer is cleared on reopen or unmount.
  useEffect(() => {
    if (open || !animated) return;
    const timeout = window.setTimeout(() => setPresent(false), durationMs);
    return () => window.clearTimeout(timeout);
  }, [animated, durationMs, open]);

  const retainedValue = retained?.scopeKey === scopeKey ? retained.value : null;
  const visible = open || (animated && present && retained?.scopeKey === scopeKey);
  return { present: visible, value: open ? value : visible ? retainedValue : null };
}
