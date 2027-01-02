import { expect, it } from "@effect/vitest";

import { parseGrokLine } from "./grokTranscriptUsage.ts";

function turn(agentTimestampMs: number) {
  return parseGrokLine(
    JSON.stringify({
      timestamp: 1_786_372_566,
      method: "_x.ai/session/update",
      params: {
        sessionId: "session",
        _meta: { agentTimestampMs },
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "prompt-1",
          usage: {
            inputTokens: 1200,
            outputTokens: 80,
            costUsdTicks: 60_000_000,
            modelUsage: {
              "grok-4.5": {
                inputTokens: 1000,
                outputTokens: 50,
                cachedReadTokens: 400,
                reasoningTokens: 20,
                costUsdTicks: 50_000_000,
                modelCalls: 8,
              },
              "grok-composer-2.5-fast": {
                inputTokens: 200,
                outputTokens: 30,
                cachedReadTokens: 100,
                costUsdTicks: 10_000_000,
              },
            },
          },
        },
      },
    }),
  );
}

it("splits a turn by model without charging the aggregate or double counting cache reads", () => {
  const records = turn(1_786_372_566_485);
  expect(records).toHaveLength(2);
  expect(records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        model: "grok-4.5",
        modelCalls: 8,
        reportedCostUsd: 0.005,
        totals: {
          uncachedInputTokens: 600,
          cachedInputTokens: 400,
          cacheCreationTokens: 0,
          outputTokens: 50,
          reasoningTokens: 20,
        },
      }),
      expect.objectContaining({ model: "grok-composer-2.5-fast", reportedCostUsd: 0.001 }),
    ]),
  );
});

it("deduplicates copies but not different models or a resumed turn reusing the prompt id", () => {
  const keys = (time: number) => turn(time).map((record) => record.dedupeKey);
  const first = keys(1_786_372_566_485);
  expect(keys(1_786_372_566_485)).toEqual(first);
  expect(new Set([...first, ...keys(1_786_459_000_000)]).size).toBe(4);
});
