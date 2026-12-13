import { describe, expect, it } from "vite-plus/test";

import { applyUsageLimitsUpdate, resolveUsageLimitsAfterProbe } from "./usageLimits.ts";

const checkedAt = "2026-09-03T12:00:00.000Z";
const session = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;
const weekly = {
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 20,
  windowDurationMins: 10_080,
} as const;
const published = { checkedAt, windows: [session, weekly] };

describe("applyUsageLimitsUpdate", () => {
  it("returns the published object itself when no window moved", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [
          { ...weekly },
          { id: "five_hour", kind: "session", label: "Session", usedPercent: 40 },
        ],
      },
    });
    expect(next).toBe(published);
    const scoped = { checkedAt, windows: [{ ...weekly, modelIds: ["opencode/a"] }] };
    const providerScoped = { checkedAt, windows: [{ ...weekly, providerIds: ["opencode"] }] };
    expect(
      applyUsageLimitsUpdate({
        previous: providerScoped,
        checkedAt,
        update: { windows: [{ ...weekly, providerIds: ["console-custom"] }] },
      })?.windows[0]?.providerIds,
    ).toEqual(["console-custom"]);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/a"] }] },
      }),
    ).toBe(scoped);
    expect(
      applyUsageLimitsUpdate({
        previous: scoped,
        checkedAt,
        update: { windows: [{ ...weekly, modelIds: ["opencode/b"] }] },
      })?.windows[0]?.modelIds,
    ).toEqual(["opencode/b"]);
  });

  it("upserts by id and keeps the reset a percent-only update omits", () => {
    const next = applyUsageLimitsUpdate({
      previous: published,
      checkedAt: "2026-09-03T12:00:05.000Z",
      update: {
        windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent: 55 }],
      },
    });
    expect(next).not.toBe(published);
    expect(next).toEqual({
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [{ ...session, usedPercent: 55 }, weekly],
    });
  });

  it("keeps newer readings and a later probe failure when a delayed token update arrives", () => {
    const latest = {
      ...published,
      lastProbeFailedAt: "2026-09-03T12:01:00.000Z",
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };
    const update = { windows: [{ ...session, usedPercent: 55 }] };
    expect(
      applyUsageLimitsUpdate({ previous: latest, checkedAt: "2026-09-03T11:59:59.000Z", update }),
    ).toBe(latest);
    const next = applyUsageLimitsUpdate({
      previous: latest,
      checkedAt: "2026-09-03T12:00:30.000Z",
      update,
    });
    expect(next).toEqual({
      ...latest,
      checkedAt: "2026-09-03T12:00:30.000Z",
      windows: [...update.windows, weekly],
    });
    expect(
      applyUsageLimitsUpdate({ previous: next, checkedAt: latest.lastProbeFailedAt, update })
        ?.lastProbeFailedAt,
    ).toBeUndefined();
  });
});

describe("resolveUsageLimitsAfterProbe", () => {
  it("keeps live windows received before the first probe without inventing a failed attempt", () => {
    const live = applyUsageLimitsUpdate({
      previous: undefined,
      checkedAt: "2026-09-03T12:01:00.000Z",
      update: { windows: [{ ...session, usedPercent: 72 }] },
    })!;
    const earlier = { ...published, resetCredits: { availableCount: 2 } };
    const enriched = resolveUsageLimitsAfterProbe({ published: live, probed: earlier });
    expect(enriched).toEqual({ ...earlier, windows: live.windows, checkedAt: live.checkedAt });
    const failed = {
      checkedAt: "2026-09-03T12:02:00.000Z",
      windows: [],
      unavailable: { reason: "probeFailed" as const },
    };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: failed })).toMatchObject({
      windows: live.windows,
      checkedAt: live.checkedAt,
      lastProbeFailedAt: failed.checkedAt,
    });
  });

  it("clears old windows when usage access changes even if the probes have different clocks", () => {
    const denied = {
      checkedAt: "2020-01-01T00:00:00.000Z",
      windows: [],
      needsUsageAccess: true as const,
    };
    expect(resolveUsageLimitsAfterProbe({ published, probed: denied })).toBe(denied);
    expect(
      resolveUsageLimitsAfterProbe({
        published: { ...denied, checkedAt: "2030-01-01T00:00:00.000Z" },
        probed: published,
      }),
    ).toBe(published);
  });
  it("uses read order for windows while taking metadata from the successful probe", () => {
    const live = {
      checkedAt: "2026-09-03T12:00:05.000Z",
      windows: [
        { ...session, usedPercent: 95 },
        { ...weekly, usedPercent: 70 },
      ],
      resetCredits: { availableCount: 2 },
      externalUsage: { label: "Old dashboard", url: "https://example.com/old" },
    };
    const probed = {
      ...published,
      windows: [{ ...session, usedPercent: 0 }],
      resetCredits: { availableCount: 1 },
      externalUsage: { label: "Usage dashboard", url: "https://example.com/usage" },
    };

    expect(resolveUsageLimitsAfterProbe({ published: live, probed })).toEqual({
      ...probed,
      checkedAt: live.checkedAt,
      windows: live.windows,
    });

    const sameTime = { ...probed, checkedAt: live.checkedAt };
    const newer = { ...probed, checkedAt: "2026-09-03T12:00:06.000Z" };
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: sameTime })).toEqual(sameTime);
    expect(resolveUsageLimitsAfterProbe({ published: live, probed: newer })).toEqual(newer);
  });

  it("keeps the last good windows through a failed probe but not an unsupported one", () => {
    const failed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } };
    const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" as const } };
    expect(resolveUsageLimitsAfterProbe({ published, probed: failed })).toBe(published);
    const later = "2026-09-03T12:01:00.000Z";
    const stale = resolveUsageLimitsAfterProbe({
      published,
      probed: { ...failed, checkedAt: later },
    });
    expect(stale).toEqual({ ...published, lastProbeFailedAt: later });
    expect(resolveUsageLimitsAfterProbe({ published: stale, probed: failed })).toBe(stale);
    const delayed = { ...published, checkedAt: "2026-09-03T12:00:30.000Z" };
    const failedFirst = { ...failed, checkedAt: later };
    expect(resolveUsageLimitsAfterProbe({ published: failedFirst, probed: failed })).toBe(
      failedFirst,
    );
    expect(resolveUsageLimitsAfterProbe({ published: failedFirst, probed: delayed })).toEqual({
      ...delayed,
      lastProbeFailedAt: later,
    });
    expect(
      resolveUsageLimitsAfterProbe({
        published: { ...published, checkedAt: later },
        probed: { ...published, lastProbeFailedAt: delayed.checkedAt },
      })?.lastProbeFailedAt,
    ).toBeUndefined();
    expect(resolveUsageLimitsAfterProbe({ published: stale, probed: delayed })).toEqual({
      ...delayed,
      lastProbeFailedAt: later,
    });
    expect(
      resolveUsageLimitsAfterProbe({ published: stale, probed: { ...published, checkedAt: later } })
        ?.lastProbeFailedAt,
    ).toBeUndefined();
    expect(resolveUsageLimitsAfterProbe({ published, probed: unsupported })).toBe(unsupported);
    expect(resolveUsageLimitsAfterProbe({ published: undefined, probed: failed })).toBe(failed);
  });
});
