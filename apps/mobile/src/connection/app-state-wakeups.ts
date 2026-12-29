import type { Wakeups } from "@cheche/client-runtime/connection";

export const MOBILE_LONG_BACKGROUND_AFTER_MS = 10_000;

export type MobileApplicationActiveWakeup = Extract<
  Wakeups.ConnectionWakeup,
  "application-active-probe" | "application-active-long"
>;

/**
 * Classifies a return to `active` as a brief switch (`probe`) or a long suspension (`long`).
 * Prefers the native monotonic background duration so a delayed JS `background` event after
 * OS suspension cannot misclassify an hours-long sleep as a brief switch.
 */
export function resolveMobileApplicationActiveWakeup(input: {
  readonly nativeBackgroundDurationMs: number | null | undefined;
  readonly fallbackBackgroundedAtMs: number | null;
  readonly nowMs: number;
}): MobileApplicationActiveWakeup | null {
  if (
    typeof input.nativeBackgroundDurationMs === "number" &&
    Number.isFinite(input.nativeBackgroundDurationMs) &&
    input.nativeBackgroundDurationMs >= 0
  ) {
    return input.nativeBackgroundDurationMs >= MOBILE_LONG_BACKGROUND_AFTER_MS
      ? "application-active-long"
      : "application-active-probe";
  }
  // iOS goes inactive without suspending for Control Center, alerts, and the app switcher.
  if (input.fallbackBackgroundedAtMs === null) return null;
  return input.nowMs - input.fallbackBackgroundedAtMs >= MOBILE_LONG_BACKGROUND_AFTER_MS
    ? "application-active-long"
    : "application-active-probe";
}
