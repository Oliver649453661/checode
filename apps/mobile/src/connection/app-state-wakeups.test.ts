import { describe, expect, it } from "@effect/vitest";

import {
  MOBILE_LONG_BACKGROUND_AFTER_MS,
  resolveMobileApplicationActiveWakeup,
} from "./app-state-wakeups";

describe("resolveMobileApplicationActiveWakeup", () => {
  it.each([
    ["inactive without background", null, 5_000, null],
    ["background just under 10 s", 0, 9_999, "application-active-probe"],
    ["background of 10 s or more", 0, 10_000, "application-active-long"],
  ] as const)("fallback JS timestamps: %s", (_case, fallbackBackgroundedAtMs, nowMs, expected) => {
    expect(
      resolveMobileApplicationActiveWakeup({
        nativeBackgroundDurationMs: undefined,
        fallbackBackgroundedAtMs,
        nowMs,
      }),
    ).toBe(expected);
  });

  it("prefers native monotonic duration even when the JS background callback ran late on resume", () => {
    const resumeNowMs = 1_700_000_000_000;
    expect(
      resolveMobileApplicationActiveWakeup({
        nativeBackgroundDurationMs: 15 * 60 * 60 * 1_000,
        // Simulates OS suspension delaying JS's `background` event until right before resume.
        fallbackBackgroundedAtMs: resumeNowMs - 5,
        nowMs: resumeNowMs,
      }),
    ).toBe("application-active-long");
  });

  it("classifies brief native durations as probe and boundary duration as long", () => {
    expect(
      resolveMobileApplicationActiveWakeup({
        nativeBackgroundDurationMs: MOBILE_LONG_BACKGROUND_AFTER_MS - 1,
        fallbackBackgroundedAtMs: 0,
        nowMs: 60_000,
      }),
    ).toBe("application-active-probe");
    expect(
      resolveMobileApplicationActiveWakeup({
        nativeBackgroundDurationMs: MOBILE_LONG_BACKGROUND_AFTER_MS,
        fallbackBackgroundedAtMs: 59_999,
        nowMs: 60_000,
      }),
    ).toBe("application-active-long");
  });

  it("returns null when returning from inactive without backgrounding", () => {
    expect(
      resolveMobileApplicationActiveWakeup({
        nativeBackgroundDurationMs: undefined,
        fallbackBackgroundedAtMs: null,
        nowMs: 60_000,
      }),
    ).toBeNull();
    expect(
      resolveMobileApplicationActiveWakeup({
        nativeBackgroundDurationMs: null,
        fallbackBackgroundedAtMs: null,
        nowMs: 60_000,
      }),
    ).toBeNull();
  });

  it("falls back to JS timestamps when native duration is missing or invalid", () => {
    for (const invalid of [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        resolveMobileApplicationActiveWakeup({
          nativeBackgroundDurationMs: invalid,
          fallbackBackgroundedAtMs: 1_000,
          nowMs: 1_000 + MOBILE_LONG_BACKGROUND_AFTER_MS,
        }),
      ).toBe("application-active-long");
      expect(
        resolveMobileApplicationActiveWakeup({
          nativeBackgroundDurationMs: invalid,
          fallbackBackgroundedAtMs: 1_000,
          nowMs: 1_000 + MOBILE_LONG_BACKGROUND_AFTER_MS - 1,
        }),
      ).toBe("application-active-probe");
    }
  });
});
