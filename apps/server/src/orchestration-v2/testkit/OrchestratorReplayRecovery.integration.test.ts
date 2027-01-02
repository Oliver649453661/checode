import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ModelSelection,
  type OrchestrationV2ThreadProjection,
  ProviderDriverKind,
  type ProviderReplayTranscript,
  type ThreadId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import {
  materializeReplayTranscriptWorkspace,
  readProviderReplayTranscript,
} from "@cheche/provider-testing/replayTranscript";
import { checkpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import { assert, describe, it } from "@effect/vitest";
import * as CodexReplay from "effect-codex-app-server/replay";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import {
  ClaudeOrchestratorReplayHarness,
  makeClaudeRestartReplayHarness,
} from "../Adapters/ClaudeAdapterV2.testkit.ts";
import * as CodexAdapterV2Testkit from "../Adapters/CodexAdapterV2.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../Adapters/CodexAdapterV2.testkit.ts";
import * as CursorAdapterV2Testkit from "../Adapters/CursorAdapterV2.testkit.ts";
import {
  CursorOrchestratorReplayHarness,
  makeCursorAgentSdkReplayRunner,
} from "../Adapters/CursorAdapterV2.testkit.ts";
import * as EffectWorker from "../EffectWorker.ts";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import {
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertConversationMessageRoles,
  assertRunOrdinals,
  assertSemanticProjectionIntegrity,
  assertTurnItemTypes,
  assertUserMessagesInclude,
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
  CURSOR_MODEL_SELECTION,
  materializeFixtureInput,
  type MaterializedOrchestratorFixtureInput,
  projectionFor,
  PROVIDER_THREAD_RESUME_FIRST_PROMPT,
  PROVIDER_THREAD_RESUME_SECOND_PROMPT,
} from "./fixtures/shared.ts";
import {
  type OrchestratorV2ScenarioResult,
  runOrchestratorV2Scenario,
} from "./OrchestratorScenario.ts";
import {
  layerProviderReplay,
  type OrchestratorV2ProviderReplayHarness,
  runOrchestratorV2ProviderReplayScenario,
} from "./ProviderReplayHarness.ts";
import { materializeReplayTranscriptRuntimeInstructions } from "./ReplayRuntimeInstructions.ts";

const decodeCodex = Schema.decodeUnknownEffect(CodexReplay.CodexAppServerReplayTranscript);
const decodePrompts = Schema.decodeUnknownEffect(Schema.Tuple([Schema.String, Schema.String]));
const testDeps = Layer.mergeAll(IdAllocator.layer, NodeServices.layer, NodeCrypto.layer);
const sqliteLayer = (dbPath: string) =>
  SqlitePersistence.layerFromPath(dbPath).pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

const withTempDb = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* Effect.acquireRelease(fs.makeTempDirectory({ prefix }), (d) =>
      fs.remove(d, { recursive: true, force: true }).pipe(Effect.orDie),
    );
    return {
      dir,
      dbPath: path.join(dir, "state.sqlite"),
      snapshotPath: path.join(dir, "restart-state.sqlite"),
    };
  });

const readClaudeSubagent = (cancelFirstRun: boolean) =>
  Effect.gen(function* () {
    const recorded = yield* readProviderReplayTranscript(
      new URL(
        "./fixtures/claude_subagent_resume_after_restart/claude_transcript.ndjson",
        import.meta.url,
      ),
    );
    if (!cancelFirstRun) return yield* ClaudeOrchestratorReplayHarness.decodeTranscript(recorded);
    const field = (i: number, k: string): unknown => {
      const e = recorded.entries[i];
      return e?.type === "emit_inbound" && typeof e.frame === "object" && e.frame !== null
        ? Reflect.get(e.frame, k)
        : undefined;
    };
    const idx = recorded.entries.map((_, i) => i);
    const start = idx.find((i) => typeof field(i, "parent_tool_use_id") === "string");
    const end = idx.find((i) => field(i, "subtype") === "task_notification");
    const exit = recorded.entries.findIndex((e) => e.type === "runtime_exit");
    if (start === undefined || end === undefined || exit < 0)
      throw new Error("Expected the recorded subagent's first run.");
    const entries = recorded.entries
      .filter((_, i) => (i < start || i > end) && i !== exit)
      .map((e) => {
        if (e.type !== "expect_outbound" || e.label !== "prompt.offer:2") return e;
        const frame = e.frame as {
          readonly message: { readonly message: { readonly content: string } };
        };
        return {
          ...e,
          frame: {
            ...frame,
            message: {
              ...frame.message,
              message: {
                ...frame.message.message,
                content: [
                  "Note: the Che server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:",
                  "- subagent: Audit src/math.ts (id a44c0ed810da9e4f3; resume it with SendMessage to 'a44c0ed810da9e4f3')",
                  "",
                  "User message:",
                  frame.message.message.content,
                ].join("\n"),
              },
            },
          },
        };
      });
    return yield* ClaudeOrchestratorReplayHarness.decodeTranscript({ ...recorded, entries });
  });

const splitPhases = (m: MaterializedOrchestratorFixtureInput) => {
  const split = m.steps.findIndex((s) => s.type === "await_thread_idle");
  if (split < 0) throw new Error("Expected await_thread_idle after the first turn.");
  const toCmds = (steps: typeof m.steps) =>
    steps.flatMap((s) => (s.type === "dispatch" ? [s.command] : []));
  const s1 = m.steps.slice(0, split + 1);
  const s2 = m.steps.slice(split + 1);
  return { s1, c1: toCmds(s1), s2, c2: toCmds(s2) };
};

const runScenario = <T extends ProviderReplayTranscript, E = never>(
  name: string,
  transcript: T,
  harness: OrchestratorV2ProviderReplayHarness<T, E>,
  commands: MaterializedOrchestratorFixtureInput["commands"],
  steps: MaterializedOrchestratorFixtureInput["steps"],
  projectionThreadIds: ReadonlyArray<ThreadId>,
  cwd: string,
  options: Parameters<typeof runOrchestratorV2ProviderReplayScenario>[2],
) =>
  Effect.scoped(
    runOrchestratorV2ProviderReplayScenario(
      { name, transcript, commands, steps, projectionThreadIds, runtimePolicyOverride: { cwd } },
      harness,
      options,
    ),
  );

const runTwoPhase = <T extends ProviderReplayTranscript, E = never>(
  namePrefix: string,
  transcript: T,
  harness: OrchestratorV2ProviderReplayHarness<T, E>,
  dbPath: string,
  cwd: string,
  driver: ProviderDriverKind,
  modelSelection: ModelSelection,
  prompts: readonly [string, string],
) =>
  Effect.gen(function* () {
    const m = yield* materializeFixtureInput({
      scenario: transcript.scenario,
      fixtureInput: { steps: prompts.map((text) => ({ type: "message" as const, text })) },
      driver,
      modelSelection,
    });
    const { s1, c1, s2, c2 } = splitPhases(m);
    const db = sqliteLayer(dbPath);
    yield* runScenario(
      `${namePrefix}:first-runtime`,
      transcript,
      harness,
      c1,
      s1,
      m.projectionThreadIds,
      cwd,
      { databaseLayer: db },
    );
    return yield* runScenario(
      `${namePrefix}:second-runtime`,
      transcript,
      harness,
      c2,
      s2,
      m.projectionThreadIds,
      cwd,
      { databaseLayer: db, recoverOnStartup: true },
    );
  });

const assertPair = (result: OrchestratorV2ScenarioResult, transcript: ProviderReplayTranscript) => {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  const p = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(p);
  assertRunOrdinals(p, [1, 2]);
  assertConversationMessageRoles(p, ["user", "assistant", "user", "assistant"]);
  assertTurnItemTypes(p, ["user_message", "assistant_message"]);
  assertUserMessagesInclude(p, [
    PROVIDER_THREAD_RESUME_FIRST_PROMPT,
    PROVIDER_THREAD_RESUME_SECOND_PROMPT,
  ]);
  assertAssistantTextIncludes(p, "provider thread resume fixture first turn complete");
  assertAssistantTextIncludes(p, "provider thread resume fixture second turn complete");
  assert.lengthOf(p.providerThreads, 1);
};

const childOf = (result: OrchestratorV2ScenarioResult, parentId: ThreadId) =>
  [...result.projections.values()].find((c) => c.thread.lineage.parentThreadId === parentId);

const childConvo = (child: OrchestrationV2ThreadProjection | undefined) =>
  (child?.turnItems ?? [])
    .toSorted((a, b) => a.ordinal - b.ordinal)
    .flatMap((i) =>
      i.type === "user_message" || i.type === "assistant_message"
        ? [`${i.type === "user_message" ? "user" : "assistant"}:${i.text}`]
        : [],
    );

describe("orchestrator replay recovery", () => {
  it.effect(
    "resumes a provider-native Codex thread after recreating the orchestrator runtime",
    () =>
      Effect.gen(function* () {
        const workspace = yield* checkpointWorkspace("provider_thread_resume");
        const transcript = yield* decodeCodex(
          materializeReplayTranscriptWorkspace(
            yield* readProviderReplayTranscript(
              new URL("./fixtures/provider_thread_resume/codex_transcript.ndjson", import.meta.url),
            ),
            workspace,
          ),
        );
        const { dbPath } = yield* withTempDb("che-orchestration-v2-recovery-");
        const driver = yield* CodexReplay.makeReplayDriver(transcript);
        const result = yield* runTwoPhase(
          "provider_thread_resume/codex",
          transcript,
          {
            ...CodexOrchestratorReplayHarness,
            makeProviderAdapterRegistryLayer: () =>
              CodexAdapterV2Testkit.layer({ transcript, driver }),
          },
          dbPath,
          workspace,
          ProviderDriverKind.make("codex"),
          CODEX_MODEL_SELECTION,
          [PROVIDER_THREAD_RESUME_FIRST_PROMPT, PROVIDER_THREAD_RESUME_SECOND_PROMPT],
        );
        assertPair(result, transcript);
      }).pipe(provideDeterministicTestRuntime, Effect.provide(testDeps)),
  );

  it.effect(
    "resumes a provider-native Cursor thread after recreating the orchestrator runtime",
    () =>
      Effect.gen(function* () {
        const transcript = yield* CursorOrchestratorReplayHarness.decodeTranscript(
          materializeReplayTranscriptRuntimeInstructions(
            yield* readProviderReplayTranscript(
              new URL(
                "./fixtures/provider_thread_resume/cursor_transcript.ndjson",
                import.meta.url,
              ),
            ),
            { driver: ProviderDriverKind.make("cursor"), model: CURSOR_MODEL_SELECTION.model },
          ),
        );
        const runner = makeCursorAgentSdkReplayRunner(transcript);
        const { dir, dbPath } = yield* withTempDb("che-orchestration-v2-cursor-recovery-");
        const result = yield* runTwoPhase(
          "provider_thread_resume/cursor",
          transcript,
          {
            ...CursorOrchestratorReplayHarness,
            makeProviderAdapterRegistryLayer: () =>
              CursorAdapterV2Testkit.layer(transcript, { runner, assertCompleteOnFinalize: false }),
          },
          dbPath,
          dir,
          ProviderDriverKind.make("cursor"),
          CURSOR_MODEL_SELECTION,
          [PROVIDER_THREAD_RESUME_FIRST_PROMPT, PROVIDER_THREAD_RESUME_SECOND_PROMPT],
        );
        assertPair(result, transcript);
        yield* runner.assertComplete;
      }).pipe(provideDeterministicTestRuntime, Effect.provide(testDeps)),
  );

  it.effect("keeps a Claude subagent resumed after a server restart in its own thread", () =>
    Effect.gen(function* () {
      const transcript = yield* readClaudeSubagent(false);
      const prompts = yield* decodePrompts(transcript.metadata?.prompts);
      const cwd = yield* checkpointWorkspace(transcript.scenario);
      const { dbPath } = yield* withTempDb("che-orchestration-v2-claude-recovery-");
      const { harness, assertComplete } = makeClaudeRestartReplayHarness(transcript);
      const result = yield* runTwoPhase(
        transcript.scenario,
        transcript,
        harness,
        dbPath,
        cwd,
        ProviderDriverKind.make("claudeAgent"),
        CLAUDE_MODEL_SELECTION,
        prompts,
      );
      yield* assertComplete;
      const p = projectionFor(result, transcript.scenario);
      assertSemanticProjectionIntegrity(p);
      assert.lengthOf(p.subagents, 1);
      assert.equal(p.subagents[0]?.status, "completed");
      const child = childOf(result, p.thread.id);
      assert.equal(child?.thread.id, p.subagents[0]?.childThreadId);
      assert.deepEqual(child?.thread.modelSelection, {
        instanceId: CLAUDE_MODEL_SELECTION.instanceId,
        model: "claude-sonnet-5",
      });
      const convo = childConvo(child);
      assert.deepEqual(
        convo.map((e) => e.slice(0, e.indexOf(":"))),
        ["user", "assistant", "user", "assistant"],
      );
      assert.include(convo[0], "Your job is just the file");
      assert.include(convo[1], "is 1 line long");
      assert.include(convo[2], "Look again at");
      assert.include(convo[3], "Bug/edge case found and fixed");
      assert.lengthOf(
        (child?.turnItems ?? []).filter((i) => i.type === "command_execution"),
        3,
      );
      assert.isFalse(
        p.turnItems.some(
          (i) => i.type === "assistant_message" && i.text.includes("Bug/edge case found"),
        ),
      );
    }).pipe(provideDeterministicTestRuntime, Effect.provide(testDeps)),
  );

  it.effect("reopens the thread of a Claude subagent the restart cancelled when resumed", () =>
    Effect.gen(function* () {
      const transcript = yield* readClaudeSubagent(true);
      const prompts = yield* decodePrompts(transcript.metadata?.prompts);
      const cwd = yield* checkpointWorkspace(transcript.scenario);
      const { dbPath, snapshotPath } = yield* withTempDb("che-orchestration-v2-claude-recovery-");
      const m = yield* materializeFixtureInput({
        scenario: transcript.scenario,
        fixtureInput: { steps: prompts.map((text) => ({ type: "message" as const, text })) },
        driver: ProviderDriverKind.make("claudeAgent"),
        modelSelection: CLAUDE_MODEL_SELECTION,
      });
      const { s1, c1, s2, c2 } = splitPhases(m);
      const { harness, assertComplete } = makeClaudeRestartReplayHarness(transcript);
      const db = sqliteLayer(dbPath);
      const rootStatus = (child: OrchestrationV2ThreadProjection | undefined) =>
        child?.nodes.find((n) => n.kind === "root_turn" && n.runId === null)?.status;
      const beforeScenario = {
        name: `${transcript.scenario}:cancelled-first-runtime`,
        transcript,
        commands: c1,
        steps: s1,
        projectionThreadIds: m.projectionThreadIds,
        runtimePolicyOverride: { cwd },
      };
      const before = yield* Effect.scoped(
        Effect.gen(function* () {
          const result = yield* runOrchestratorV2Scenario(beforeScenario);
          yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
          // Preserve the orphan before scoped teardown settles its provider work.
          yield* (yield* SqlClient.SqlClient)`VACUUM INTO ${snapshotPath}`;
          return result;
        }).pipe(
          Effect.provide(
            Layer.merge(layerProviderReplay(beforeScenario, harness, { databaseLayer: db }), db),
          ),
        ),
      );
      const settled = projectionFor(before, transcript.scenario);
      assert.equal(settled.subagents[0]?.status, "running");
      assert.equal(rootStatus(childOf(before, settled.thread.id)), "running");

      const result = yield* runScenario(
        `${transcript.scenario}:cancelled-second-runtime`,
        transcript,
        harness,
        c2,
        s2,
        m.projectionThreadIds,
        cwd,
        {
          databaseLayer: sqliteLayer(snapshotPath),
          recoverOnStartup: true,
          continueThreadsAfterServerUpdate: false,
        },
      );
      yield* assertComplete;
      const p = projectionFor(result, transcript.scenario);
      assertSemanticProjectionIntegrity(p);
      assert.equal(p.subagents[0]?.status, "completed");
      const child = childOf(result, p.thread.id);
      assert.equal(child?.thread.id, p.subagents[0]?.childThreadId);
      assert.equal(rootStatus(child), "completed");
      const convo = childConvo(child);
      assert.deepEqual(
        convo.map((e) => e.slice(0, e.indexOf(":"))),
        ["user", "user", "assistant"],
      );
      assert.include(convo[0], "Your job is just the file");
      assert.include(convo[1], "Look again at");
      assert.include(convo[2], "Bug/edge case found and fixed");
      assert.lengthOf(
        (child?.turnItems ?? []).filter((i) => i.type === "command_execution"),
        2,
      );
    }).pipe(provideDeterministicTestRuntime, Effect.provide(testDeps)),
  );
});
