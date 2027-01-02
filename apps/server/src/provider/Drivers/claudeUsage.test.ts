import * as NodeServices from "@effect/platform-node/NodeServices";
import { ClaudeSettings, ProviderInstanceId } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../config.ts";
import { parseRateTable, priceUsage } from "../../usage/usagePricing.ts";
import { claudeUsageFormat, claudeUsageReader, parseClaudeLine } from "./claudeUsage.ts";

const decodeSettings = Schema.decodeSync(ClaudeSettings);

function claudeLine(messageId: string, contentType: string): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-07T04:05:13.944Z",
    sessionId: "5a128faa-8253-489e-b935-6c08e8e670c0",
    message: {
      id: messageId,
      model: "claude-fable-5",
      content: [{ type: contentType }],
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 66818,
        cache_read_input_tokens: 1000,
        output_tokens: 286,
      },
    },
  });
}

describe("claudeUsage", () => {
  it("extracts token totals and assigns the same dedupe key to every content block", () => {
    const [text] = parseClaudeLine(claudeLine("msg_1", "text"));
    const [toolUse] = parseClaudeLine(claudeLine("msg_1", "tool_use"));
    expect(text).toMatchObject({
      provider: "claude",
      model: "claude-fable-5",
      dedupeKey: "msg_1:",
      speed: "standard",
      totals: {
        uncachedInputTokens: 2,
        cachedInputTokens: 1000,
        cacheCreationTokens: 66818,
        outputTokens: 286,
        reasoningTokens: 0,
      },
    });
    expect(toolUse?.dedupeKey).toBe(text?.dedupeKey);
  });

  it("reports advisor iterations as a separate record beside the executor", () => {
    const turn = {
      type: "assistant",
      timestamp: "2026-10-22T01:31:11.984Z",
      sessionId: "5a128faa-8253-489e-b935-6c08e8e670c0",
      requestId: "req_1",
      message: {
        id: "msg_1",
        model: "claude-opus-5-5",
        usage: {
          input_tokens: 4,
          cache_read_input_tokens: 118320,
          cache_creation_input_tokens: 2676,
          output_tokens: 4506,
          speed: "standard",
          iterations: [
            {
              type: "message",
              input_tokens: 2,
              cache_read_input_tokens: 58352,
              cache_creation_input_tokens: 1616,
              output_tokens: 141,
            },
            {
              type: "advisor_message",
              model: "claude-fable-5-1",
              input_tokens: 54204,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 500,
              cache_creation: { ephemeral_5m_input_tokens: 200, ephemeral_1h_input_tokens: 300 },
              output_tokens: 4229,
            },
          ],
        },
      },
    };
    const executor = {
      provider: "claude",
      timestampMs: Date.parse("2026-10-22T01:31:11.984Z"),
      model: "claude-opus-5-5",
      sessionId: "5a128faa-8253-489e-b935-6c08e8e670c0",
      totals: {
        uncachedInputTokens: 4,
        cachedInputTokens: 118320,
        cacheCreationTokens: 2676,
        outputTokens: 4506,
        reasoningTokens: 0,
      },
      reportedCostUsd: null,
      speed: "standard",
      dedupeKey: "msg_1:req_1",
    };
    expect(claudeUsageFormat.parseLine(JSON.stringify(turn), undefined)).toEqual([
      executor,
      {
        ...executor,
        model: "claude-fable-5-1",
        totals: {
          uncachedInputTokens: 54204,
          cachedInputTokens: 0,
          cacheCreationTokens: 500,
          outputTokens: 4229,
          reasoningTokens: 0,
        },
        cacheCreation1hTokens: 300,
        dedupeKey: expect.any(String),
      },
    ]);
  });

  it("prices one-hour cache writes at the one-hour rate", () => {
    const model = "claude-opus-4-5-20251101";
    const rates = parseRateTable({
      [model]: {
        litellm_provider: "anthropic",
        input_cost_per_token: 5e-6,
        output_cost_per_token: 25e-6,
        cache_read_input_token_cost: 5e-7,
        cache_creation_input_token_cost: 6.25e-6,
        cache_creation_input_token_cost_above_1hr: 1e-5,
      },
    });
    const [record] = parseClaudeLine(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-08-07T04:05:13.944Z",
        sessionId: "s",
        message: {
          id: "msg_ttl",
          model,
          usage: {
            input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 1_000_000,
            cache_creation: {
              ephemeral_5m_input_tokens: 400_000,
              ephemeral_1h_input_tokens: 600_000,
            },
            output_tokens: 0,
          },
        },
      }),
    );
    expect(record).toBeDefined();
    expect(priceUsage(rates, record!).costUsd).toBeCloseTo(8.5, 9);
  });

  it.effect("scans the auto-isolated directory for secondary Claude instances", () =>
    Effect.gen(function* () {
      if (claudeUsageReader.kind !== "transcripts") {
        return yield* Effect.die(new Error("Expected a transcript reader"));
      }
      const reader = claudeUsageReader;
      const path = yield* Path.Path;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const dirsFor = (id: string, homePath?: string) =>
        reader.directories(
          {
            instanceId: ProviderInstanceId.make(id),
            config: decodeSettings(homePath === undefined ? {} : { homePath }),
            environment: {},
            configured: true,
          },
          { awaitRefresh: false },
        );

      expect(yield* dirsFor("claudeAgent")).toEqual([
        { dir: path.resolve("/home/ada", ".claude", "projects") },
      ]);
      expect(yield* dirsFor("claude-work")).toEqual([
        {
          dir: path.resolve(serverConfig.stateDir, "accounts", "claude", "claude-work", "projects"),
        },
      ]);
      expect(yield* dirsFor("claude-custom", "~/.claude_custom")).toEqual([
        { dir: path.resolve("/home/ada", ".claude_custom", "projects") },
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          Layer.succeed(HostProcess.HomeDirectory, "/home/ada"),
          ServerConfig.ServerConfig.layerTest("/workspace", { prefix: "che-claude-usage-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
    ),
  );
});
