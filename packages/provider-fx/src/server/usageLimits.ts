import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@cheche/contracts";
import {
  clampPercent,
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@cheche/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const optionalNumber = Schema.optionalKey(Schema.NullOr(Schema.Finite));
const meter = Schema.Struct({
  used_percent: Schema.Finite,
  window_seconds: Schema.Finite,
  resets_at_ms: optionalNumber,
});
const optionalMeter = Schema.optionalKey(Schema.NullOr(meter));
const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      kind: Schema.Literal("usage"),
      source: Schema.String,
      status: Schema.String,
      reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
      budget: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({ limit: Schema.Finite, spent: Schema.Finite, period: Schema.String }),
        ),
      ),
      codex: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            limits: Schema.Array(
              Schema.Struct({
                name: Schema.String,
                primary: optionalMeter,
                secondary: optionalMeter,
              }),
            ),
          }),
        ),
      ),
      grok: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            used_percent: optionalNumber,
            period: Schema.optionalKey(Schema.NullOr(Schema.String)),
            resets_at_ms: optionalNumber,
          }),
        ),
      ),
    }),
  ),
);

const reset = (ms: number | null | undefined) =>
  ms != null && ms > 0 && ms <= 8.64e15
    ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(ms)) }
    : {};

export function fxUsageLimits(output: string, checkedAt: string): ServerProviderUsageLimits {
  const parsed = decode(output);
  const failed = () =>
    makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: "fx could not read the selected provider's account usage.",
    });
  if (Option.isNone(parsed)) return failed();
  const data = parsed.value;
  if (data.status === "unavailable")
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: "The selected fx connection does not report an account quota.",
    });
  if (data.status !== "ready") return failed();
  const windows: ServerProviderUsageWindow[] = [];
  if (data.source === "chatgpt" && data.codex) {
    for (const limit of data.codex.limits) {
      for (const slot of ["primary", "secondary"] as const) {
        const w = limit[slot];
        if (!w || w.used_percent < 0 || w.window_seconds < 0) continue;
        const mins = Math.round(w.window_seconds / 60);
        const kind = mins === 10_080 ? "weekly" : mins === 300 ? "session" : "other";
        windows.push({
          id: "codex:" + limit.name + ":" + slot,
          kind,
          label:
            limit.name + " · " + (kind === "weekly" ? "Weekly" : kind === "session" ? "5h" : slot),
          usedPercent: clampPercent(w.used_percent),
          ...(mins > 0 ? { windowDurationMins: mins } : {}),
          ...reset(w.resets_at_ms),
          providerIds: limit.name.toLowerCase() === "codex" ? ["codex"] : [],
        });
      }
    }
  } else if (
    data.source === "grok" &&
    data.grok?.used_percent != null &&
    data.grok.used_percent >= 0
  ) {
    const kind =
      data.grok.period === "weekly" || data.grok.period === "monthly" ? data.grok.period : "other";
    windows.push({
      id: "grok:plan",
      kind,
      label: "Grok · " + (kind === "weekly" ? "Weekly" : kind === "monthly" ? "Monthly" : "Plan"),
      usedPercent: clampPercent(data.grok.used_percent),
      providerIds: ["grok"],
      ...reset(data.grok.resets_at_ms),
    });
  } else if (
    data.source === "ai_gateway" &&
    data.budget &&
    data.budget.limit >= 0 &&
    data.budget.spent >= 0
  ) {
    if (data.budget.limit === 0)
      return { ...makeUsageLimits({ checkedAt, windows: [] }), zeroSpendCap: true };
    windows.push({
      id: "gateway:budget",
      kind: data.budget.period === "monthly" ? "monthly" : "other",
      label: "AI Gateway · Budget",
      usedPercent: clampPercent((100 * data.budget.spent) / data.budget.limit),
      providerIds: ["gateway"],
    });
  }
  return windows.length
    ? makeUsageLimits({ checkedAt, windows })
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "This fx account reports no plan window or spend cap.",
      });
}
