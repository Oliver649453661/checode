// @effect-diagnostics globalDate:off -- Tests exercise local calendar and elapsed-time snooze input.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { resolveCustomSnooze } from "./threadSettled.ts";

const now = new Date(2026, 8, 14, 14, 30);

afterEach(() => vi.unstubAllEnvs());

describe("custom snooze", () => {
  it("rejects non-future calendar input and invalid duration", () => {
    expect(
      resolveCustomSnooze({ mode: "date", date: "2026-09-14", time: "14:30" }, now),
    ).toBeNull();
    expect(resolveCustomSnooze({ mode: "duration", amount: "0", unit: "hours" }, now)).toBeNull();
  });

  it("resolves fractional hours from the confirmation time", () => {
    const confirmedAt = new Date(now.getTime() + 5 * 60_000);
    expect(
      resolveCustomSnooze({ mode: "duration", amount: "1.5", unit: "hours" }, confirmedAt),
    ).toBe(new Date(confirmedAt.getTime() + 90 * 60_000).toISOString());
  });

  it("rejects nonexistent local times at the spring DST transition", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    expect(
      resolveCustomSnooze(
        { mode: "date", date: "2027-03-14", time: "02:30" },
        new Date("2027-03-01T00:00:00Z"),
      ),
    ).toBeNull();
  });

  it("treats duration days as 24 hours across DST", () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const before = new Date(2027, 2, 13, 12);
    const wake = resolveCustomSnooze({ mode: "duration", amount: "1", unit: "days" }, before);
    expect(wake).toBe(new Date(2027, 2, 14, 13).toISOString());
  });
});
