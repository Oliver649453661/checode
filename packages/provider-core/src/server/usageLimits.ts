import type {
  ProviderUsageLimitsUpdate,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const WINDOW_KIND_ORDER: Record<ServerProviderUsageWindow["kind"], number> = {
  session: 0,
  weekly: 1,
  monthly: 2,
  other: 3,
};

export function clampPercent(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 0;
}

function sortWindows(
  windows: Iterable<ServerProviderUsageWindow>,
): ReadonlyArray<ServerProviderUsageWindow> {
  return [...windows].toSorted(
    (left, right) =>
      WINDOW_KIND_ORDER[left.kind] - WINDOW_KIND_ORDER[right.kind] ||
      left.id.localeCompare(right.id),
  );
}

export function makeUsageLimits(input: {
  readonly checkedAt: string;
  readonly windows: Iterable<ServerProviderUsageWindow>;
}): ServerProviderUsageLimits {
  return { checkedAt: input.checkedAt, windows: sortWindows(input.windows) };
}

export function makeUnavailableUsageLimits(input: {
  readonly checkedAt: string;
  readonly reason: "unsupported" | "probeFailed";
  readonly message?: string;
}): ServerProviderUsageLimits {
  return {
    checkedAt: input.checkedAt,
    windows: [],
    unavailable: {
      reason: input.reason,
      ...(input.message ? { message: input.message } : {}),
    },
  };
}

/** A retained reading is stale only while the latest failed attempt is newer than it. */
function withLatestFailure(
  reading: ServerProviderUsageLimits,
  failedAt: string | undefined,
): ServerProviderUsageLimits {
  const current = reading.lastProbeFailedAt;
  const latest =
    failedAt && (!current || Date.parse(failedAt) > Date.parse(current)) ? failedAt : current;
  if (latest && Date.parse(latest) > Date.parse(reading.checkedAt)) {
    return latest === current ? reading : { ...reading, lastProbeFailedAt: latest };
  }
  if (!current) return reading;
  const { lastProbeFailedAt: _cleared, ...fresh } = reading;
  return fresh;
}

export function applyUsageLimitsUpdate(input: {
  readonly previous: ServerProviderUsageLimits | undefined;
  readonly update: ProviderUsageLimitsUpdate;
  readonly checkedAt: string;
}): ServerProviderUsageLimits | undefined {
  const { previous, update } = input;
  if (
    update.windows.length === 0 ||
    previous?.unavailable?.reason === "unsupported" ||
    (previous &&
      !previous.needsUsageAccess &&
      Date.parse(previous.checkedAt) > Date.parse(input.checkedAt))
  ) {
    return previous;
  }
  const merged = new Map(previous?.windows.map((window) => [window.id, window] as const));
  // Codex repeats unchanged limits on token ticks; avoid allocating snapshots for no-ops.
  let changed = false;
  for (const window of update.windows) {
    const existing = merged.get(window.id);
    const next: ServerProviderUsageWindow = {
      ...window,
      usedPercent: clampPercent(window.usedPercent),
      ...(window.resetsAt === undefined && existing?.resetsAt !== undefined
        ? { resetsAt: existing.resetsAt }
        : {}),
      ...(window.windowDurationMins === undefined && existing?.windowDurationMins !== undefined
        ? { windowDurationMins: existing.windowDurationMins }
        : {}),
    };
    if (existing === undefined || !usageWindowEquals(existing, next)) {
      merged.set(window.id, next);
      changed = true;
    }
  }
  if (!changed && previous !== undefined && !previous.lastProbeFailedAt) {
    return previous;
  }
  const unavailable =
    previous === undefined ? { reason: "probeFailed" as const } : previous.unavailable;
  return withLatestFailure(
    {
      ...makeUsageLimits({ checkedAt: input.checkedAt, windows: merged.values() }),
      ...(previous?.resetCredits !== undefined ? { resetCredits: previous.resetCredits } : {}),
      ...(previous?.zeroSpendCap ? { zeroSpendCap: true } : {}),
      ...(previous?.externalUsage ? { externalUsage: previous.externalUsage } : {}),
      ...(previous?.credentialFingerprint
        ? { credentialFingerprint: previous.credentialFingerprint }
        : {}),
      ...(unavailable !== undefined ? { unavailable } : {}),
    },
    previous?.lastProbeFailedAt,
  );
}

function usageWindowEquals(a: ServerProviderUsageWindow, b: ServerProviderUsageWindow): boolean {
  return (
    a.id === b.id &&
    a.kind === b.kind &&
    a.label === b.label &&
    a.usedPercent === b.usedPercent &&
    (a.modelIds === b.modelIds ||
      (a.modelIds !== undefined &&
        b.modelIds !== undefined &&
        a.modelIds.length === b.modelIds.length &&
        a.modelIds.every((id, index) => id === b.modelIds?.[index]))) &&
    (a.providerIds === b.providerIds ||
      (a.providerIds !== undefined &&
        b.providerIds !== undefined &&
        a.providerIds.length === b.providerIds.length &&
        a.providerIds.every((id, index) => id === b.providerIds?.[index]))) &&
    a.resetsAt === b.resetsAt &&
    a.windowDurationMins === b.windowDurationMins
  );
}

export function resolveUsageLimitsAfterProbe(input: {
  readonly published: ServerProviderUsageLimits | undefined;
  readonly probed: ServerProviderUsageLimits | undefined;
}): ServerProviderUsageLimits | undefined {
  const { published, probed } = input;
  // Consent changes clear the previous reading independently of its clock or the refresh order.
  if (
    !published ||
    !probed ||
    probed.needsUsageAccess ||
    published.needsUsageAccess ||
    probed.unavailable?.reason === "unsupported" ||
    published.unavailable?.reason === "unsupported"
  )
    return probed;
  const newerPublished = Date.parse(published.checkedAt) > Date.parse(probed.checkedAt);
  // Sparse updates carry a placeholder until the first full probe. Their clock dates real windows.
  const failedWithoutReading =
    published.unavailable !== undefined && published.windows.length === 0;
  if (probed.unavailable) {
    if (failedWithoutReading) return newerPublished ? published : probed;
    return withLatestFailure(published, probed.checkedAt);
  }
  if (failedWithoutReading) return withLatestFailure(probed, published.checkedAt);
  // Live updates may have fresher windows, but only the probe has full account metadata.
  return withLatestFailure(
    newerPublished
      ? { ...probed, checkedAt: published.checkedAt, windows: published.windows }
      : probed,
    published.lastProbeFailedAt,
  );
}

/** What a provider reports when its limits need the user's usage access first. */
const needsUsageAccessLimits: Effect.Effect<ServerProviderUsageLimits> = Effect.map(
  DateTime.now,
  (now) => ({ checkedAt: DateTime.formatIso(now), windows: [], needsUsageAccess: true }),
);

/** Runs a limits read that opens the provider's own sign-in files only once the user allows usage access. */
export const withUsageAccess = Effect.fn("ProviderUsageLimits.withUsageAccess")(function* <E, R>(
  usageAccess: Effect.Effect<boolean>,
  read: Effect.Effect<ServerProviderUsageLimits, E, R>,
): Effect.fn.Return<ServerProviderUsageLimits, E, R> {
  if (!(yield* usageAccess)) return yield* needsUsageAccessLimits;
  const limits = yield* read;
  return (yield* usageAccess) ? limits : yield* needsUsageAccessLimits;
});
