import { OrchestratorMcpFailure } from "@cheche/contracts";
import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { descriptorOf, layerLinkingEnvironment } from "../peer/PeerLinks.testkit.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";

const here = descriptorOf("env-a", "Here");
const turn = { threadId: "thread-1", turnId: "turn-1" };
const waited = { threadId: turn.threadId, runId: turn.turnId, timedOut: false };
const completed = { recentRuns: [{ runId: turn.turnId, status: "completed" }], items: [] };

type Request = Parameters<PeerMcpClient["Service"]["call"]>[0];
const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const peer = (respond: (request: Request) => unknown, enabled = true) =>
  WorkflowAgentLinks.make.pipe(
    Effect.provideService(PeerMcpClient, {
      call: (request) =>
        Effect.suspend(() => {
          const answer = respond(request);
          if (answer === undefined) return Effect.die(new Error(`Unexpected ${request.tool}`));
          return isOrchestratorMcpFailure(answer)
            ? Effect.fail(answer)
            : Effect.succeed(answer as typeof request.success.Type);
        }),
    }),
    Effect.provide(
      layerLinkingEnvironment(
        here,
        undefined,
        undefined,
        ServerSettings.layerTest({ linkedEnvironmentsEnabled: enabled }),
      ),
    ),
  );

it.effect("disabled links prevent remote launches and continued threads cannot change access", () =>
  Effect.gen(function* () {
    const input = {
      key: "run-1/write/0",
      origin: { runId: "run-1", workflow: "fix", step: "write" },
      title: "fix: write",
      prompt: "Write the fix.",
      project: "project",
      thread: undefined,
      model: undefined,
      outputSchema: undefined,
      environment: "env-b",
      launch: { runtimeMode: "full-access" as const },
    };
    const disabled = yield* peer(() => undefined, false);
    yield* Effect.flip(disabled.start(input, "env-b", input.key, here.environmentId));
    const enabled = yield* peer(() => undefined);
    yield* Effect.flip(
      enabled.start({ ...input, thread: turn.threadId }, "env-b", input.key, here.environmentId),
    );
  }),
);

it.effect(
  "recovers a dropped route and reads the continued turn's full reply after it leaves recent history",
  () =>
    Effect.gen(function* () {
      const waits = [
        { ...waited, timedOut: true },
        new OrchestratorMcpFailure({ code: "orchestration_error", message: "unreachable" }),
        { ...waited, runId: "turn-2", status: "completed", output: { pr: 7 } },
      ];
      const links = yield* peer(({ tool, arguments: args }) => {
        if (tool === "che_thread_wait") return waits.shift();
        if (args.itemId === "item-9" && args.textOffset === 6)
          return { items: [{ text: "pushed." }] };
        if (args.view === "messages")
          return {
            items: [
              {
                type: "assistant_message",
                runId: "turn-2",
                itemId: "item-9",
                text: "Done, ",
                textTruncated: true,
                nextTextOffset: 6,
              },
              { type: "assistant_message", runId: "another", text: "unrelated" },
            ],
          };
        return { recentRuns: [{ runId: "another", status: "running" }] };
      });
      const pending = yield* Effect.forkChild(links.result(turn, "env-b"));
      yield* TestClock.adjust("2 seconds");
      assert.deepStrictEqual(yield* Fiber.join(pending), {
        ending: "completed",
        detail: "",
        reply: "Done, pushed.",
        output: { pr: 7 },
      });
    }),
);

it.effect("does not mistake an interrupted turn for its successful continuation", () =>
  Effect.gen(function* () {
    const links = yield* peer(({ tool, arguments: args }) => {
      if (tool === "che_thread_wait") return { ...waited, runId: "turn-2" };
      if (args.view === "messages") return { items: [] };
      return {
        recentRuns: [
          { runId: "turn-2", status: "completed" },
          { runId: turn.turnId, status: "interrupted" },
        ],
      };
    });
    assert.equal((yield* links.result(turn, "env-b")).ending, "completed");
  }),
);

it.effect.each([true, false])(
  "waits past a quiet window only if another turn is active: %s",
  (active) =>
    Effect.gen(function* () {
      let expired = false;
      const links = yield* peer(({ tool, arguments: args }) => {
        if (tool === "che_thread_wait") {
          if (!args.untilOutput) return waited;
          if (expired) return { ...waited, output: { head: "abc" } };
          expired = true;
          return { ...waited, timedOut: true };
        }
        if (expired && active)
          return { recentRuns: [{ runId: "turn-2", status: "running" }], items: [] };
        return completed;
      });
      const result = yield* links.result(turn, "env-b", { quiet: Duration.seconds(30) });
      assert.deepStrictEqual(result.output, active ? { head: "abc" } : undefined);
    }),
);

it.effect(
  "cancellation targets only the workflow turn and distinguishes lost routes from final refusals",
  () =>
    Effect.gen(function* () {
      let failure: OrchestratorMcpFailure | undefined;
      const links = yield* peer(({ environmentId, arguments: args }) => {
        if (
          environmentId !== "env-b" ||
          args.threadId !== turn.threadId ||
          args.runId !== turn.turnId
        )
          return undefined;
        return failure ?? { status: "interrupt_requested" };
      });
      const stop = () => links.interrupt(turn.threadId, "env-b", turn.turnId, { once: true });
      assert.equal(yield* stop(), "stopped");
      failure = new OrchestratorMcpFailure({ code: "run_not_found", message: "gone" });
      assert.equal(yield* stop(), "ended");
      failure = new OrchestratorMcpFailure({ code: "capability_denied", message: "revoked" });
      assert.isTrue((yield* Effect.flip(stop())).final);
      failure = new OrchestratorMcpFailure({ code: "orchestration_error", message: "offline" });
      assert.isFalse((yield* Effect.flip(stop())).final);
    }),
);
