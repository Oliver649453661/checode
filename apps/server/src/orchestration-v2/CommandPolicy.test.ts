import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";

import { CursorProviderCapabilitiesV2 } from "@cheche/provider-cursor/testing";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandPolicy from "./CommandPolicy.ts";

const commandId = CommandId.make("command-policy-test");
const threadId = ThreadId.make("command-policy-thread");
const activeRunId = RunId.make("command-policy-active-run");
const activeAttemptId = RunAttemptId.make("command-policy-active-attempt");
const userMessageId = MessageId.make("command-policy-user-message");

const withTurns = (turns: Partial<OrchestrationV2ProviderCapabilities["turns"]>) => ({
  ...CodexProviderCapabilitiesV2,
  turns: { ...CodexProviderCapabilitiesV2.turns, ...turns },
});

const projection = (
  capabilities?: OrchestrationV2ProviderCapabilities,
  overrides: {
    status?: "running" | "preparing";
    turnStatus?: "running" | "completed";
    attemptId?: RunAttemptId;
    text?: string;
  } = {},
): OrchestrationV2ThreadProjection => {
  const providerThreadId = ProviderThreadId.make("pt");
  const providerSessionId = ProviderSessionId.make("ps");
  return {
    runs:
      capabilities === undefined
        ? []
        : [
            {
              id: activeRunId,
              status: overrides.status ?? "running",
              providerThreadId,
              activeAttemptId,
              userMessageId,
            },
          ],
    messages: [{ id: userMessageId, text: overrides.text ?? "first", attachments: [] }],
    providerThreads:
      capabilities === undefined ? [] : [{ id: providerThreadId, providerSessionId }],
    providerSessions: capabilities === undefined ? [] : [{ id: providerSessionId, capabilities }],
    providerTurns:
      capabilities === undefined
        ? []
        : [
            {
              runAttemptId: overrides.attemptId ?? activeAttemptId,
              status: overrides.turnStatus ?? "running",
            },
          ],
  } as unknown as OrchestrationV2ThreadProjection;
};

it("resolves automatic and explicit message delivery from provider capabilities", () => {
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(projection(), { type: "start_immediately" }, "auto"),
    { type: "start_immediately" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection(CodexProviderCapabilitiesV2),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection(withTurns({ supportsActiveSteering: false, supportsQueuedMessages: true })),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection(
        withTurns({
          supportsActiveSteering: false,
          supportsQueuedMessages: false,
          supportsSteeringByInterruptRestart: true,
        }),
      ),
      { type: "start_immediately" },
      "auto",
    ),
    { type: "restart_active", targetRunId: activeRunId },
  );
  // Queues automatic delivery while preparing, completed turn, or prior attempt.
  for (const p of [
    projection(CodexProviderCapabilitiesV2, { status: "preparing" }),
    projection(CodexProviderCapabilitiesV2, { turnStatus: "completed" }),
    projection(CodexProviderCapabilitiesV2, { attemptId: RunAttemptId.make("prev") }),
  ]) {
    assert.deepEqual(
      CommandPolicy.resolveMessageDispatchIntent(p, { type: "start_immediately" }, "auto"),
      { type: "queue_after_active" },
    );
  }
});

// regression: #26695 and #32606
it("queues steers when unsupported, when sending slash commands, or during /compact", () => {
  const noSteer = projection(
    withTurns({
      supportsActiveSteering: false,
      supportsSteeringByInterruptRestart: false,
      supportsQueuedMessages: true,
    }),
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(noSteer, {
      type: "steer_active",
      targetRunId: activeRunId,
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(noSteer, { type: "start_immediately" }, "restart"),
    { type: "restart_active", targetRunId: activeRunId },
  );
  const active = projection(CodexProviderCapabilitiesV2);
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatch(active, {
      dispatchMode: { type: "start_immediately" },
      deliveryIntent: "steer",
      text: "/compact",
      attachments: [],
    }),
    { type: "queue_after_active" },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatch(active, {
      dispatchMode: { type: "start_immediately" },
      deliveryIntent: "steer",
      text: "/home/me/x.ts fails",
      attachments: [],
    }),
    { type: "steer_active", targetRunId: activeRunId },
  );
  assert.deepEqual(
    CommandPolicy.resolveMessageDispatchIntent(
      projection(CodexProviderCapabilitiesV2, { text: "/compact" }),
      { type: "steer_active", targetRunId: activeRunId },
    ),
    { type: "queue_after_active" },
  );
});

it.layer(CommandPolicy.layer)("CommandPolicyV2", (it) => {
  it.effect("chooses native fork vs portable context across busy capabilities", () =>
    Effect.gen(function* () {
      const policy = yield* CommandPolicy.CommandPolicyV2;
      const decide = (
        capabilities: OrchestrationV2ProviderCapabilities,
        hasNativeTurnBoundary: boolean,
        sourceBusy: boolean,
      ) =>
        policy.decideForkExecution({
          commandId,
          threadId,
          providerInstanceId: ProviderInstanceId.make("custom"),
          capabilities,
          sameProvider: true,
          hasStrongNativeSource: true,
          hasNativeTurnBoundary,
          sourceRunStatus: "completed",
          fromSpecificTurn: true,
          sourceBusy,
        });
      assert.equal(yield* decide(CursorProviderCapabilitiesV2, false, false), "portable_context");
      assert.equal(yield* decide(CodexProviderCapabilitiesV2, true, false), "native_fork");
      assert.equal(yield* decide(CodexProviderCapabilitiesV2, true, true), "native_fork");
      assert.equal(yield* decide(CodexProviderCapabilitiesV2, false, true), "portable_context");
      assert.equal(
        yield* decide(
          {
            ...CodexProviderCapabilitiesV2,
            threads: {
              ...CodexProviderCapabilitiesV2.threads,
              canForkWhileSourceRunning: undefined,
            },
          },
          true,
          true,
        ),
        "portable_context",
      );
      assert.equal(yield* decide(ClaudeProviderCapabilitiesV2, false, true), "native_fork");
    }),
  );
});
