import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { assert, describe, it } from "@effect/vitest";
import {
  ContextHandoffId,
  OrchestrationV2ContextHandoff,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  contextUsageForHandoff,
  handoffBudget,
  handoffByteCap,
  handoffCoverage,
  historicalMessage,
  historyCost,
  historyResponseItems,
  limitCommandOutput,
  selectHistory,
} from "@cheche/provider-core/server/handoffBudget";
import { deliverContextHandoffs } from "./ContextHandoffDelivery.ts";
import { projectContextHandoffForWire } from "./WireProjection.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeHandoff = Schema.decodeUnknownSync(OrchestrationV2ContextHandoff);
const now = DateTime.makeUnsafe("2026-09-17T00:00:00Z");
const threadId = ThreadId.make("thread:handoff");
const providerThread: OrchestrationV2ProviderThread = {
  id: ProviderThreadId.make("provider-thread:target"),
  driver: ProviderDriverKind.make("codex"),
  providerInstanceId: ProviderInstanceId.make("codex"),
  providerSessionId: null,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: {
    driver: ProviderDriverKind.make("codex"),
    strength: "strong",
    nativeId: "native:target",
  },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
};
const message = (
  id: string,
  role: "user" | "assistant",
  text: string,
): OrchestrationV2HistoricalMessage => ({
  itemId: TurnItemId.make(id),
  role,
  text,
  threadId,
  runId: RunId.make("run:source"),
  providerThreadId: ProviderThreadId.make("provider-thread:source"),
  status: "interrupted",
  kind: role === "user" ? "user_message" : "assistant_message",
});
const messages = [
  message("item:one", "user", "Preserve every line.\n\n  And this indentation.\n"),
  message("item:two", "assistant", "Partial work: 日本語 🧪 مرحبا\n" + "x".repeat(600)),
];
const handoff: OrchestrationV2ContextHandoff = {
  id: ContextHandoffId.make("handoff:one"),
  threadId,
  targetRunId: RunId.make("run:target"),
  fromProviderThreadIds: [],
  toProviderThreadId: providerThread.id,
  coveredRunOrdinals: { from: 1, to: 2 },
  strategy: "full_thread_summary",
  status: "ready",
  summaryMessageId: null,
  summaryText: "",
  history: {
    messages,
    coverage: "Historical context; retrieve thread:handoff with che_thread_read.",
    omittedItems: 0,
  },
  createdByProviderInstanceId: null,
  createdAt: now,
  updatedAt: now,
};

describe("handoff budget", () => {
  it("strips private handoff text off the wire while keeping schemas readable", () => {
    const projected = projectContextHandoffForWire({
      ...handoff,
      summaryText: "private transcript and command output",
      delivery: {
        nativeThreadId: "native:target",
        status: "injected",
        itemIds: [messages[0]!.itemId],
      },
    });
    assert.equal(projected.summaryText, "");
    assert.isUndefined(projected.history);
    assert.deepEqual(projected.delivery, {
      nativeThreadId: "native:target",
      status: "injected",
      itemIds: [],
    });
    assert.equal(decodeHandoff(projected).id, handoff.id);
  });

  it("excludes reasoning, carries command outcomes, and prioritizes plans over verbose output", () => {
    const base = {
      id: TurnItemId.make("item:command"),
      threadId,
      runId: RunId.make("run:source"),
      nodeId: null,
      providerThreadId: providerThread.id,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "failed" as const,
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const command = historicalMessage({
      ...base,
      type: "command_execution",
      input: "vp test",
      output: "Failure: " + "界".repeat(300),
      exitCode: 1,
    });
    assert.include(command!.text, "Exit code: 1");
    assert.isNull(
      historicalMessage({ ...base, type: "reasoning", text: "private", streaming: false }),
    );
    const candidates = [1, 2, 3, 4, 5, 6].flatMap((run) => [
      message(`u${run}`, "user", `Write plan ${run}`),
      message(`a${run}`, "assistant", `Plan ${run}: ` + "word ".repeat(1_800)),
      historicalMessage(
        limitCommandOutput({
          ...base,
          id: TurnItemId.make(`c${run}`),
          type: "command_execution",
          input: `step ${run}`,
          output: "X".repeat(8_500),
          exitCode: 0,
        }),
      )!,
    ]);
    const selected = selectHistory({
      messages: candidates,
      coverage: "runs 1-6",
      budget: handoffByteCap(DEFAULT_HANDOFF_TOKEN_CAP),
    });
    assert.deepEqual(
      selected.messages
        .filter((m) => m.kind === "user_message" || m.kind === "assistant_message")
        .map((m) => m.itemId),
      candidates
        .filter((m) => m.kind === "user_message" || m.kind === "assistant_message")
        .map((m) => m.itemId),
    );
    assert.include(
      selected.messages.map((m) => m.itemId),
      TurnItemId.make("c6"),
    );
  });

  it("bounds JSON-escaped UTF-8 payloads and records omitted item IDs for recovery", () => {
    const omitted = message("item:omitted", "assistant", "o".repeat(4_000));
    const recovered = selectHistory({
      messages: [messages[0]!, omitted, message("item:recent", "assistant", "recent")],
      coverage: handoffCoverage({ threadId, coveredRunOrdinals: { from: 1, to: 46 }, items: [] }),
      budget: 3_000,
    });
    assert.deepEqual(recovered.omittedItemIds, [omitted.itemId]);
    assert.include(recovered.context, omitted.itemId);

    const escaped = Array.from({ length: 500 }, (_, i) =>
      message(`item:${i}`, i % 2 ? "assistant" : "user", '\u0000\\"🧪界'.repeat(15)),
    );
    for (const budget of [1_024, 16_000]) {
      const selected = selectHistory({ messages: escaped, coverage: "Retrieve omitted", budget });
      assert.isAtMost(historyCost(selected.messages, selected.context), budget);
      assert.isAbove(selected.omittedItems, 0);
    }
  });

  it("subtracts native usage, input, attachments, and reserves space for work", () => {
    const base = {
      tokenCap: 16_000,
      userText: "Continue",
      attachments: [],
      providerThread,
      nativeContextEstimate: 0,
      modelContextWindow: 32_000,
    };
    assert.isBelow(handoffBudget({ ...base, nativeContextEstimate: 8_000 }), handoffBudget(base));
    assert.equal(handoffBudget({ ...base, userText: "界".repeat(30_000) }), 0);
    assert.equal(
      handoffBudget({
        ...base,
        providerThread: {
          ...providerThread,
          contextUsage: { usedTokens: 23_000, maxTokens: 24_000 },
        },
      }),
      0,
    );
    assert.equal(handoffBudget({ ...base, tokenCap: 64_000, modelContextWindow: 8_192 }), 4_086);
    assert.equal(
      handoffBudget({
        ...base,
        tokenCap: 64_000,
        modelContextWindow: 131_072,
        nativeContextEstimate: 50_000,
      }),
      48_294,
    );
    const preserved = contextUsageForHandoff({
      sameNativeThread: true,
      sameSelection: false,
      reuseTelemetry: false,
      previousUsage: { usedTokens: 30_000, maxTokens: 32_000, autoCompactThreshold: 31_000 },
      knownModelWindow: 1_000_000,
    });
    assert.deepEqual(preserved, { usedTokens: 30_000, maxTokens: 1_000_000 });
    assert.isNull(
      contextUsageForHandoff({
        sameNativeThread: false,
        sameSelection: false,
        reuseTelemetry: false,
        previousUsage: preserved,
      }),
    );
  });
});

describe("handoff delivery", () => {
  it.effect("persists omitted recovery IDs on injection and skips re-injection on retry", () =>
    Effect.gen(function* () {
      const omittedBefore = TurnItemId.make("item:omitted-during-preparation");
      const oversized = message("item:oversized", "user", "x".repeat(20_000));
      let durable: OrchestrationV2ContextHandoff = {
        ...handoff,
        history: {
          ...handoff.history!,
          messages: [...messages, oversized],
          omittedItems: 1,
          omittedItemIds: [omittedBefore],
        },
      };
      const statuses: string[] = [];
      let injectCalls = 0;
      const run = (value: OrchestrationV2ContextHandoff) =>
        deliverContextHandoffs({
          handoffs: [value],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: (payload) => {
            injectCalls++;
            assert.include(payload.context, "omitted 2 items");
            assert.notInclude(
              payload.messages.map((item) => item.itemId),
              oversized.itemId,
            );
            return Effect.succeed(true);
          },
          persist: (next) =>
            Effect.sync(() => {
              durable = next;
              statuses.push(next.delivery!.status);
            }),
        });
      const first = yield* run(durable);
      yield* first.delivered;
      assert.deepEqual(statuses, ["pending", "injected"]);
      assert.deepEqual(
        durable.delivery?.itemIds,
        messages.map((item) => item.itemId),
      );
      assert.deepEqual(durable.delivery?.omittedItemIds, [omittedBefore, oversized.itemId]);
      assert.deepEqual(decodeHandoff(durable).delivery, durable.delivery);
      yield* run(durable);
      assert.equal(injectCalls, 1);
    }),
  );

  it.effect(
    "defers inline fallback during compaction and refuses redelivery after ambiguous failure",
    () =>
      Effect.gen(function* () {
        let durable = handoff;
        const persist = (value: OrchestrationV2ContextHandoff) =>
          Effect.sync(() => {
            durable = value;
          });
        const compact = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          deferInline: true,
          inject: () => Effect.succeed(false),
          persist,
        });
        yield* compact.delivered;
        assert.equal(compact.context, "");
        assert.isUndefined((() => durable.delivery)());
        const next = yield* deliverContextHandoffs({
          handoffs: [durable],
          providerThread,
          budget: 16_000,
          alreadyDeliveredItemIds: new Set(),
          inject: () => Effect.succeed(false),
          persist,
        });
        assert.include(next.context, messages[0]!.text);
        yield* next.delivered;
        assert.equal(durable.delivery?.status, "inline");

        let ambiguous = handoff;
        let calls = 0;
        const failOnce = () =>
          deliverContextHandoffs({
            handoffs: [ambiguous],
            providerThread,
            budget: 16_000,
            alreadyDeliveredItemIds: new Set(),
            inject: () => {
              calls++;
              return Effect.fail("connection lost");
            },
            persist: (value) =>
              Effect.sync(() => {
                ambiguous = value;
              }),
          }).pipe(Effect.result);
        yield* failOnce();
        assert.equal(ambiguous.delivery?.status, "pending");
        assert.equal((yield* failOnce())._tag, "Failure");
        assert.equal(calls, 1);
      }),
  );

  it.effect("budgets multiple handoffs together and fails before injecting when budget is 0", () =>
    Effect.gen(function* () {
      const extra = {
        ...handoff,
        id: ContextHandoffId.make("handoff:two"),
        history: {
          ...handoff.history!,
          messages: [...messages, message("item:three", "assistant", "Latest result")],
        },
      };
      let delivered: ReadonlyArray<unknown> = [];
      yield* deliverContextHandoffs({
        handoffs: [handoff, extra],
        providerThread,
        budget: 2_500,
        alreadyDeliveredItemIds: new Set(["item:one"]),
        inject: (value: ProviderAdapter.ProviderAdapterV2HistoricalContext) =>
          Effect.sync(() => {
            delivered = historyResponseItems(value.messages, value.context);
            return true;
          }),
        persist: () => Effect.void,
      });
      const serialized = yield* encodeJson(delivered);
      assert.isAtMost(Buffer.byteLength(serialized), 2_500);
      assert.notInclude(serialized, "Preserve every line");
      assert.include(serialized, "Latest result");

      let calls = 0;
      const zero = yield* deliverContextHandoffs({
        handoffs: [handoff],
        providerThread,
        budget: 0,
        alreadyDeliveredItemIds: new Set(),
        inject: () => {
          calls++;
          return Effect.succeed(true);
        },
        persist: () => Effect.void,
      }).pipe(Effect.result);
      assert.equal(zero._tag, "Failure");
      assert.equal(calls, 0);
    }),
  );

  // regression: #48992 quoted slash commands in inline history ran as user commands.
  it.effect("prevents slash commands quoted in inline history from reading as commands", () =>
    Effect.gen(function* () {
      const line = "Goals /goal Swarms /swarm Agent teams /teamwork";
      const result = yield* deliverContextHandoffs({
        handoffs: [
          {
            ...handoff,
            history: {
              ...handoff.history!,
              messages: [
                message("item:ask", "user", `Reply with exactly: ${line}`),
                message("item:reply", "assistant", line),
              ],
            },
          },
        ],
        providerThread,
        budget: 16_000,
        alreadyDeliveredItemIds: new Set(),
        persist: () => Effect.void,
      });
      assert.include(result.context, "Agent teams");
      assert.notMatch(result.context, /(?:^|\s)\/(?:goal|swarm|teamwork)\b/u);
    }),
  );
});
