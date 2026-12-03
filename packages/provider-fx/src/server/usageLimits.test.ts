import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { fxUsageLimits } from "./usageLimits.ts";
const at = "2026-12-03T00:00:00.000Z";
const parse = (data: unknown) =>
  fxUsageLimits(JSON.stringify({ kind: "usage", status: "ready", ...(data as object) }), at);
describe("fx usage JSON", () => {
  it("scopes ChatGPT windows to the selected backend", () => {
    expect(
      parse({
        source: "chatgpt",
        codex: {
          limits: [
            {
              name: "Codex",
              primary: { used_percent: 42, window_seconds: 18000, resets_at_ms: 1800000000000 },
              secondary: null,
            },
          ],
        },
      }).windows,
    ).toEqual([
      {
        id: "codex:Codex:primary",
        kind: "session",
        label: "Codex · 5h",
        usedPercent: 42,
        windowDurationMins: 300,
        providerIds: ["codex"],
        resetsAt: DateTime.formatIso(DateTime.makeUnsafe(1800000000000)),
      },
    ]);
  });
  it("reads Grok and Gateway limits separately from token totals", () => {
    expect(
      parse({ source: "grok", grok: { used_percent: 0, period: "weekly" } }).windows[0],
    ).toMatchObject({ kind: "weekly", usedPercent: 0, providerIds: ["grok"] });
    expect(
      parse({
        source: "ai_gateway",
        budget: { spent: 5, limit: 20, period: "monthly" },
        totals: { total_tokens: 99 },
      }).windows[0],
    ).toMatchObject({ kind: "monthly", usedPercent: 25, providerIds: ["gateway"] });
    expect(
      parse({ source: "ai_gateway", budget: { spent: 5, limit: 0, period: "monthly" } })
        .zeroSpendCap,
    ).toBe(true);
    expect(
      parse({ source: "ai_gateway", budget: null, totals: { total_tokens: 99 } }).unavailable
        ?.reason,
    ).toBe("unsupported");
    expect(
      parse({ source: "grok", status: "failed", grok: { used_percent: 0 } }).unavailable?.reason,
    ).toBe("probeFailed");
  });
});
