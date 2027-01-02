import { describe, expect, it } from "@effect/vitest";
import { totalTokens } from "@cheche/provider-core/server/usage";

import {
  type CodexScanState,
  codexRateModel,
  codexUsageFormat,
  initialCodexScanState,
  parseCodexLine as parseCodexRecords,
} from "./codexUsage.ts";

function parseCodexLine(line: string, state: CodexScanState) {
  const records = parseCodexRecords(line, state);
  expect(records.length).toBeLessThanOrEqual(1);
  return records[0] ?? null;
}

const sessionMeta = JSON.stringify({
  type: "session_meta",
  timestamp: "2026-08-01T05:17:41.289Z",
  payload: { type: "session_meta", id: "019fbbc1-b12c-7360-a685-28c181f0025f" },
});
const turnContext = JSON.stringify({
  type: "turn_context",
  timestamp: "2026-08-01T05:17:42.694Z",
  payload: { type: "turn_context", model: "gpt-5.6-sol" },
});
const counters = (input: number, output: number) => ({
  input_tokens: input,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: output,
  reasoning_output_tokens: 0,
  total_tokens: input + output,
});
const counted = (last: unknown, total?: unknown) =>
  JSON.stringify({
    type: "event_msg",
    timestamp: "2026-08-01T05:17:49.919Z",
    payload: { type: "token_count", info: { last_token_usage: last, total_token_usage: total } },
  });
const tokenCount = (input: number, cached: number, output: number, reasoning: number) =>
  counted({
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
  });

describe("parseCodexLine", () => {
  it("attributes usage to turn_context and skips repeated token_count snapshots", () => {
    const state = initialCodexScanState();
    parseCodexLine(sessionMeta, state);
    parseCodexLine(turnContext, state);
    const first = parseCodexLine(tokenCount(19239, 11008, 299, 116), state);
    expect(first).toMatchObject({
      provider: "codex",
      model: "gpt-5.6-sol",
      sessionId: "019fbbc1-b12c-7360-a685-28c181f0025f",
      totals: {
        uncachedInputTokens: 19239 - 11008,
        cachedInputTokens: 11008,
        reasoningTokens: 116,
      },
    });
    expect(parseCodexLine(tokenCount(19239, 11008, 299, 116), state)).toBeNull();
  });

  it("bills only the latest request on a continuation without an initial counter baseline", () => {
    const state = initialCodexScanState();
    parseCodexLine(
      JSON.stringify({
        type: "session_meta",
        timestamp: "2026-08-01T05:17:41.000Z",
        payload: { id: "child", model_provider: "openai", source: "vscode" },
      }),
      state,
    );
    parseCodexLine(turnContext, state);
    const request = {
      ...counters(100, 20),
      cached_input_tokens: 30,
      cache_write_input_tokens: 10,
      reasoning_output_tokens: 5,
    };
    const cumulative = {
      ...counters(500, 60),
      cached_input_tokens: 200,
      cache_write_input_tokens: 20,
      reasoning_output_tokens: 15,
    };
    expect(parseCodexLine(counted(request, cumulative), state)).toMatchObject({
      sessionId: "child",
      totals: {
        uncachedInputTokens: 60,
        cachedInputTokens: 30,
        cacheCreationTokens: 10,
        outputTokens: 20,
        reasoningTokens: 5,
      },
    });
    expect(parseCodexLine(counted(counters(10, 2), cumulative), state)).toBeNull();
    expect(
      parseCodexLine(
        counted(counters(10, 2), {
          ...cumulative,
          input_tokens: 510,
          output_tokens: 62,
          total_tokens: 572,
        }),
        state,
      )?.totals.outputTokens,
    ).toBe(2);
    expect(codexUsageFormat.readMalformedRecords?.(state).length).toBe(0);
  });

  it("bills interrupted turns under their active model, tier, and timestamp", () => {
    const state = initialCodexScanState();
    const line = (type: string, time: string, payload: Record<string, unknown>) =>
      JSON.stringify({ type, timestamp: `2026-11-0${time}Z`, payload });
    const parsed = [
      line("session_meta", "1T23:59:50", { id: "session-a", model_provider: "openai" }),
      line("turn_context", "1T23:59:50", { turn_id: "turn-1", model: "gpt-6-sol" }),
      line("token_usage_record", "1T23:59:51", { usage: counters(100, 20) }),
      line("event_msg", "1T23:59:52", {
        type: "token_count",
        info: { last_token_usage: counters(100, 20), total_token_usage: counters(100, 20) },
      }),
      line("token_usage_record", "1T23:59:59", { usage: counters(150, 10) }),
      line("token_usage_record", "2T00:00:01", { usage: counters(50, 5) }),
      line("event_msg", "2T00:00:02", {
        type: "thread_settings_applied",
        thread_settings: { service_tier: "priority" },
      }),
      line("turn_context", "2T00:00:02", { turn_id: "turn-2", model: "gpt-6-astra" }),
      line("token_usage_record", "2T00:00:03", { usage: counters(50, 5) }),
      line("event_msg", "2T00:00:04", {
        type: "token_count",
        info: { last_token_usage: counters(50, 5), total_token_usage: counters(350, 40) },
      }),
    ].flatMap((value) => parseCodexRecords(value, state));

    expect(
      parsed.map((r) => [totalTokens(r.totals), r.model, r.speed, r.unresolvedServiceTierTurnId]),
    ).toEqual([
      [120, "gpt-6-sol", "standard", "turn-1"],
      [160, "gpt-6-sol", "standard", "turn-1"],
      [55, "gpt-6-sol", "standard", "turn-1"],
      [55, "gpt-6-astra", "fast", undefined],
    ]);
    expect(state.malformedRecords).toBe(0);
  });

  it("reconciles request-ledger usage across resumed counters, compaction, and restarts", () => {
    const state = initialCodexScanState();
    const request = (response_id: string, usage: unknown) =>
      JSON.stringify({
        type: "token_usage_record",
        timestamp: "2026-08-01T05:17:45.000Z",
        payload: { response_id, usage },
      });
    parseCodexLine(sessionMeta, state);
    parseCodexLine(turnContext, state);
    parseCodexLine(counted(counters(100, 20), counters(1000, 200)), state);
    expect(parseCodexLine(request("r-1", counters(80, 10)), state)?.totals.outputTokens).toBe(10);
    expect(parseCodexLine(counted(counters(80, 10), counters(580, 110)), state)).toBeNull();
    expect(
      parseCodexLine(request("compaction", counters(90, 15)), state)?.totals.outputTokens,
    ).toBe(15);
    parseCodexLine(turnContext, state);
    expect(
      parseCodexLine(counted({ ...counters(0, 0), total_tokens: 40 }, counters(580, 110)), state),
    ).toBeNull();
    expect(parseCodexLine(request("", counters(15, 3)), state)).toBeNull();
    parseCodexLine(turnContext, state);
    expect(
      parseCodexRecords(request("upgraded", counters(25, 5)), state).map(
        (r) => r.totals.outputTokens,
      ),
    ).toEqual([3, 5]);
    expect(parseCodexLine(counted(counters(25, 5), counters(720, 130)), state)).toBeNull();
    expect(state.malformedRecords).toBe(0);

    const restarted = initialCodexScanState();
    parseCodexLine(turnContext, restarted);
    parseCodexLine(counted(counters(100, 20), counters(100, 20)), restarted);
    expect(
      parseCodexLine(counted(counters(30, 5), counters(30, 5)), restarted)?.totals.outputTokens,
    ).toBe(5);
  });

  it("drops copied burst lines in forked and subagent rollouts", () => {
    const meta = (overrides: {
      id: string;
      timestamp: string;
      forkedFromId?: string;
      spawnParentId?: string;
    }) =>
      JSON.stringify({
        type: "session_meta",
        timestamp: overrides.timestamp,
        payload: {
          type: "session_meta",
          id: overrides.id,
          ...(overrides.forkedFromId ? { forked_from_id: overrides.forkedFromId } : {}),
          ...(overrides.spawnParentId
            ? {
                source: {
                  subagent: { thread_spawn: { parent_thread_id: overrides.spawnParentId } },
                },
              }
            : {}),
        },
      });
    const stamped = (timestamp: string, line: string) =>
      JSON.stringify({ ...(JSON.parse(line) as object), timestamp });
    const forkAt = "2026-08-01T05:00:00.000Z";

    const forked = initialCodexScanState();
    parseCodexLine(meta({ id: "child", timestamp: forkAt, forkedFromId: "parent" }), forked);
    parseCodexLine(meta({ id: "parent", timestamp: forkAt }), forked);
    parseCodexLine(stamped(forkAt, turnContext), forked);
    expect(
      parseCodexLine(
        stamped("2026-08-01T05:00:00.001Z", counted(counters(100, 10), counters(100, 10))),
        forked,
      ),
    ).toBeNull();
    expect(
      parseCodexLine(
        stamped("2026-08-01T05:00:06.000Z", counted(counters(200, 20), counters(300, 30))),
        forked,
      )?.totals.outputTokens,
    ).toBe(20);

    const spawned = initialCodexScanState();
    parseCodexLine(meta({ id: "child", timestamp: forkAt, spawnParentId: "parent" }), spawned);
    parseCodexLine(stamped(forkAt, turnContext), spawned);
    expect(
      parseCodexLine(stamped("2026-08-01T05:00:00.001Z", tokenCount(100, 0, 10, 0)), spawned),
    ).toBeNull();
  });

  it("appends reasoning effort without leaking stale effort across models", () => {
    const state = initialCodexScanState();
    parseCodexLine(sessionMeta, state);
    parseCodexLine(
      JSON.stringify({
        type: "turn_context",
        timestamp: "2026-08-01T05:17:42.694Z",
        payload: { type: "turn_context", model: "gpt-6.2-astra", effort: "max" },
      }),
      state,
    );
    expect(parseCodexLine(tokenCount(100, 0, 10, 5), state)).toMatchObject({
      model: "gpt-6.2-astra-max",
      rateModel: "gpt-6.2-astra",
    });
    parseCodexLine(
      JSON.stringify({
        type: "turn_context",
        timestamp: "2026-08-01T05:19:00.000Z",
        payload: { type: "turn_context", model: "gpt-6.2-sol" },
      }),
      state,
    );
    const third = parseCodexLine(tokenCount(300, 0, 30, 0), state);
    expect(third?.model).toBe("gpt-6.2-sol");
    expect(third?.rateModel).toBeUndefined();
    expect(codexRateModel("gpt-6-astra-ultra")).toBe("gpt-6-astra");
  });
});
