import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EventId, ProviderDriverKind, type ProviderReplayEntry } from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import { readProviderReplayTranscript } from "@cheche/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "../Adapters/ClaudeAdapterV2.testkit.ts";
import * as EffectWorker from "../EffectWorker.ts";
import * as EventSink from "../EventSink.ts";
import * as Orchestrator from "../Orchestrator.ts";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import { CLAUDE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT } from "./fixtures/claude_background_subagent_after_root/input.ts";
import {
  CLAUDE_MODEL_SELECTION,
  materializeFixtureInput,
  projectionFor,
} from "./fixtures/shared.ts";
import { runOrchestratorV2Scenario } from "./OrchestratorScenario.ts";
import * as ProviderReplayHarness from "./ProviderReplayHarness.ts";

const SCENARIO = "claude_background_subagent_after_root";
const SESSION_ID = "cca274e4-25ae-4171-b972-bbb31118517e";
const FIRST = "Is the background subagent done yet?";
const SECOND = "Thanks. Anything else?";
const NOTE =
  "Note: the Che server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:\n" +
  "- subagent: Background subagent test (id a2995bfced8019363; resume it with SendMessage to 'a2995bfced8019363')";
const sqliteLayer = (dbPath: string) =>
  SqlitePersistence.layerFromPath(dbPath).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const resumedTurn = (label: string, text: string): ReadonlyArray<ProviderReplayEntry> => [
  {
    type: "expect_outbound",
    label: `prompt.offer:${label}`,
    frame: {
      type: "prompt.offer",
      message: { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null },
    },
  },
  {
    type: "emit_inbound",
    label: `assistant:${label}`,
    frame: {
      type: "assistant",
      message: {
        model: "claude-sonnet-4-6",
        id: `msg_restart_${label}`,
        type: "message",
        role: "assistant",
        content: [{ type: "text", text: `REPLY_${label}` }],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      parent_tool_use_id: null,
      session_id: SESSION_ID,
      uuid: `restart-assistant-${label}`,
    },
  },
  {
    type: "emit_inbound",
    label: `result:${label}`,
    frame: {
      type: "result",
      subtype: "success",
      is_error: false,
      num_turns: 1,
      result: `REPLY_${label}`,
      stop_reason: "end_turn",
      duration_ms: 1,
      duration_api_ms: 1,
      total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 },
      modelUsage: {},
      permission_denials: [],
      session_id: SESSION_ID,
      uuid: `restart-result-${label}`,
    },
  },
];

const readRestartTranscript = (prompts: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const recorded = yield* readProviderReplayTranscript(
      new URL(`./fixtures/${SCENARIO}/claude_transcript.ndjson`, import.meta.url),
    );
    const rootResult = recorded.entries.findIndex(
      (e) => e.type === "emit_inbound" && e.label === "result",
    );
    const openFrame =
      recorded.entries[0]?.type === "expect_outbound" ? recorded.entries[0].frame : undefined;
    const opts: unknown =
      typeof openFrame === "object" && openFrame !== null
        ? Reflect.get(openFrame, "options")
        : undefined;
    if (typeof opts !== "object" || opts === null)
      throw new Error(`${SCENARIO} must open with a query.open frame.`);
    const { sessionId: _sessionId, ...resumeOptions } = opts as Record<string, unknown>;
    return yield* ClaudeOrchestratorReplayHarness.decodeTranscript({
      ...recorded,
      entries: [
        ...recorded.entries.slice(0, rootResult + 1),
        // Hold the query open until the crash snapshot captures the running subagent.
        {
          type: "expect_outbound",
          label: "query.open:resume",
          frame: { type: "query.open", options: { ...resumeOptions, resume: SESSION_ID } },
        },
        ...prompts.flatMap((prompt, index) => resumedTurn(String(index + 1), prompt)),
      ],
    });
  });

describe("restart-cancelled background work", () => {
  it.effect("keeps the thread settled and tells the next user turn once after restart", () =>
    Effect.gen(function* () {
      const transcript = yield* readRestartTranscript([
        `${NOTE}\n\nUser message:\n${FIRST}`,
        SECOND,
      ]);
      const cwd = yield* checkpointWorkspace(SCENARIO);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ prefix: "che-orchestration-v2-restart-note-" }),
        (d) => fs.remove(d, { recursive: true, force: true }).pipe(Effect.orDie),
      );
      const m = yield* materializeFixtureInput({
        scenario: SCENARIO,
        fixtureInput: {
          steps: [CLAUDE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT, FIRST, SECOND].map((text) => ({
            type: "message" as const,
            text,
          })),
        },
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: CLAUDE_MODEL_SELECTION,
      });
      const firstIdle = m.steps.findIndex((s) => s.type === "await_thread_idle");
      const { harness, assertComplete } = makeClaudeRestartReplayHarness(transcript);
      const db = sqliteLayer(path.join(tempDir, "state.sqlite"));
      const snapshotPath = path.join(tempDir, "restart-state.sqlite");
      const scenario = (name: string, steps: typeof m.steps) => ({
        name: `${SCENARIO}:${name}`,
        transcript,
        commands: steps.flatMap((s) => (s.type === "dispatch" ? [s.command] : [])),
        steps,
        projectionThreadIds: m.projectionThreadIds,
        runtimePolicyOverride: { cwd },
      });

      const beforeScenario = scenario("before-restart", m.steps.slice(0, firstIdle + 1));
      const before = yield* Effect.scoped(
        Effect.gen(function* () {
          const result = yield* runOrchestratorV2Scenario(beforeScenario);
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          const threadId = m.projectionThreadIds[0];
          if (!threadId)
            return yield* Effect.die(new Error("restart scenario has no projection thread"));
          const session = (yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
            threadId,
          )).providerSessions[0];
          if (!session)
            return yield* Effect.die(new Error("restart scenario has no provider session"));
          const now = yield* DateTime.now;
          yield* (yield* EventSink.EventSinkV2).write({
            events: [
              {
                id: EventId.make("event:restart-background-note:stopped-provider-session"),
                type: "provider-session.updated",
                threadId,
                providerInstanceId: session.providerInstanceId,
                occurredAt: now,
                payload: { ...session, status: "stopped", updatedAt: now, lastError: null },
              },
            ],
          });
          yield* (yield* SqlClient.SqlClient)`VACUUM INTO ${snapshotPath}`;
          return result;
        }).pipe(
          Effect.provide(
            Layer.merge(
              ProviderReplayHarness.layerProviderReplay(beforeScenario, harness, {
                databaseLayer: db,
              }),
              db,
            ),
          ),
        ),
      );
      const settled = projectionFor(before, SCENARIO);
      assert.equal(settled.runs[0]?.status, "completed");
      assert.equal(settled.subagents[0]?.status, "running");

      const snapshotDb = sqliteLayer(snapshotPath);
      const restartScenario = scenario("restarted", []);
      const restarted = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          return yield* runOrchestratorV2Scenario(restartScenario);
        }).pipe(
          Effect.provide(
            ProviderReplayHarness.layerProviderReplay(restartScenario, harness, {
              databaseLayer: snapshotDb,
              recoverOnStartup: true,
              continueThreadsAfterServerUpdate: true,
            }),
          ),
        ),
      );
      const recovered = projectionFor(restarted, SCENARIO);
      assert.deepEqual(
        recovered.runs.map((r) => r.status),
        ["completed"],
      );
      assert.equal(recovered.subagents[0]?.status, "cancelled");
      assert.equal(recovered.runs[0]?.restartCancelledBackgroundWork?.[0]?.kind, "subagent");

      const after = yield* Effect.scoped(
        ProviderReplayHarness.runOrchestratorV2ProviderReplayScenario(
          scenario("after-restart", m.steps.slice(firstIdle + 1)),
          harness,
          { databaseLayer: snapshotDb, continueThreadsAfterServerUpdate: true },
        ),
      );
      yield* assertComplete;
      const projection = projectionFor(after, SCENARIO);
      assert.equal(projection.subagents[0]?.status, "cancelled");
      assert.deepEqual(
        projection.runs.map((r) => r.status),
        ["completed", "completed", "completed"],
      );
      assert.isFalse(projection.runs.some((r) => r.restartContinuationOfRunId !== undefined));
      assert.deepEqual(
        projection.turnItems.flatMap((i) => (i.type === "user_message" ? [i.text] : [])),
        [CLAUDE_BACKGROUND_SUBAGENT_AFTER_ROOT_PROMPT, FIRST, SECOND],
      );
    }).pipe(
      provideDeterministicTestRuntime,
      Effect.provide(Layer.mergeAll(IdAllocator.layer, NodeServices.layer, NodeCrypto.layer)),
    ),
  );
});
