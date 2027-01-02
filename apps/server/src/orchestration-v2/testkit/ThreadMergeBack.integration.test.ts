import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderReplayTranscript,
  ThreadId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@cheche/provider-testing/replayTranscript";
import { makeCheckpointWorkspace } from "@cheche/provider-testing/replayWorkspace";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { ClaudeOrchestratorReplayHarness } from "../Adapters/ClaudeAdapterV2.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../Adapters/CodexAdapterV2.testkit.ts";
import * as ProviderAdapterRegistry from "../ProviderAdapterRegistry.ts";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import {
  CODEX_MODEL_SELECTION,
  THREAD_MERGE_BACK_SIBLINGS_FIRST_FORK_PROMPT,
  THREAD_MERGE_BACK_SIBLINGS_FIRST_HANDOFF_PROMPT,
  THREAD_MERGE_BACK_SIBLINGS_RECALL,
  THREAD_MERGE_BACK_SIBLINGS_RECALL_PROMPT,
  THREAD_MERGE_BACK_SIBLINGS_SECOND_FORK_PROMPT,
  THREAD_MERGE_BACK_SIBLINGS_SECOND_HANDOFF_PROMPT,
  THREAD_MERGE_BACK_SIBLINGS_SOURCE_PROMPT,
} from "./fixtures/shared.ts";
import { runOrchestratorV2ProviderReplayScenario } from "./ProviderReplayHarness.ts";

const CodexHistoryReplayHarness: typeof CodexOrchestratorReplayHarness = {
  ...CodexOrchestratorReplayHarness,
  makeProviderAdapterRegistryLayer: (transcript, options) =>
    Layer.effect(
      ProviderAdapterRegistry.ProviderAdapterRegistryV2,
      Effect.gen(function* () {
        const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
        return {
          ...registry,
          get: (id) =>
            registry.get(id).pipe(
              Effect.map((adapter) => ({
                ...adapter,
                openSession: (input) =>
                  adapter.openSession(input).pipe(
                    Effect.map((session) => ({
                      ...session,
                      injectHistory: (history) =>
                        Effect.sync(() => {
                          const userTexts = history.messages
                            .filter((message) => message.role === "user")
                            .map((message) => message.text);
                          assert.lengthOf(userTexts, 1);
                          assert.include(
                            [
                              THREAD_MERGE_BACK_SIBLINGS_FIRST_FORK_PROMPT,
                              THREAD_MERGE_BACK_SIBLINGS_SECOND_FORK_PROMPT,
                            ],
                            userTexts[0],
                          );
                          assert.isTrue(
                            history.messages.some(
                              (message) =>
                                message.role === "assistant" && message.text.includes("stored"),
                            ),
                          );
                          return true;
                        }),
                    })),
                  ),
              })),
            ),
        };
      }),
    ).pipe(
      Layer.provide(
        CodexOrchestratorReplayHarness.makeProviderAdapterRegistryLayer(transcript, options),
      ),
    ),
};

const CLAUDE_MODEL = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
} as const;
const FIRST_MERGE_TEXT =
  "Retain the first transferred marker for later. Respond with exactly: first merge delta stored";
const SECOND_MERGE_TEXT =
  "Retain the second transferred marker for later. Respond with exactly: second merge delta stored";

const PROVIDERS: ReadonlyArray<{
  readonly driver: ProviderDriverKind;
  readonly modelSelection: ModelSelection;
}> = [
  {
    driver: ProviderDriverKind.make("codex"),
    // Recorded on gpt-6-sol: gpt-6-luna tends to recall an acknowledgement instead of the markers.
    modelSelection: { ...CODEX_MODEL_SELECTION, model: "gpt-6-sol" },
  },
  { driver: ProviderDriverKind.make("claudeAgent"), modelSelection: CLAUDE_MODEL },
];

const readTranscript = (scenario: string, driver: ProviderDriverKind) =>
  Effect.service(FileSystem.FileSystem).pipe(
    Effect.flatMap((fs) =>
      fs.readFileString(
        `${import.meta.dirname}/fixtures/${scenario}/${driver === "codex" ? "codex" : "claude"}_transcript.ndjson`,
      ),
    ),
    Effect.flatMap(decodeProviderReplayNdjson),
  );

const compact = (text: string, maxLength = 240) => {
  const normalized = text.replace(/\s+/gu, " ").trim();
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 3)}...`;
};

const forkDeltaSummary = (
  sourceThreadId: ThreadId,
  targetThreadId: ThreadId,
  forkUserText: string,
  forkAssistantText: string,
) =>
  [
    "Merge-back context from forked conversation.",
    `Source thread: ${sourceThreadId}`,
    `Target thread: ${targetThreadId}`,
    "Covered fork runs: 1-1",
    "",
    "Fork delta:",
    `- User: ${compact(forkUserText)}`,
    `- Assistant: ${compact(forkAssistantText)}`,
    "- Checkpoint: 0 files",
  ].join("\n");

const providerMessage = (summary: string, userText: string) =>
  `Context handoff (merge_back / fork_delta_summary):\n${summary}\n\nUser message:\n${userText}`;

function replaceExactString(value: unknown, from: string, to: string): unknown {
  if (value === from) return to;
  if (Array.isArray(value)) return value.map((entry) => replaceExactString(entry, from, to));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, replaceExactString(entry, from, to)]),
  );
}

const parameterizeHandoffs = (
  transcript: ProviderReplayTranscript,
  replacements: ReadonlyArray<readonly [recorded: string, generated: string]>,
) =>
  replacements.reduce(
    (current, [recorded, generated]) =>
      replaceExactString(current, recorded, generated) as ProviderReplayTranscript,
    transcript,
  );

function nativeSourceThreadId(transcript: ProviderReplayTranscript): string {
  if (transcript.provider === "claudeAgent") {
    const value = transcript.metadata?.nativeSessionId;
    if (typeof value !== "string") {
      throw new Error(`${transcript.scenario} is missing metadata.nativeSessionId.`);
    }
    return value;
  }
  for (const entry of transcript.entries) {
    if (entry.type !== "emit_inbound") continue;
    const frame = entry.frame as {
      readonly method?: unknown;
      readonly params?: { readonly thread?: { readonly id?: unknown } };
    };
    if (frame.method === "thread/started" && typeof frame.params?.thread?.id === "string") {
      return frame.params.thread.id;
    }
  }
  throw new Error(`${transcript.scenario} is missing the source native thread id.`);
}

const visibleText = (projection: OrchestrationV2ThreadProjection) =>
  projection.visibleTurnItems
    .flatMap(({ item }) =>
      item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
    )
    .join("\n");

const dispatchCmd = (
  commandId: CommandId,
  threadId: ThreadId,
  messageId: string,
  text: string,
  modelSelection: ModelSelection,
): OrchestrationV2Command => ({
  type: "message.dispatch",
  createdBy: "user",
  creationSource: "web",
  commandId,
  threadId,
  messageId: MessageId.make(messageId),
  text,
  attachments: [],
  modelSelection,
  dispatchMode: { type: "start_immediately" },
});

const step = (command: OrchestrationV2Command) => ({
  type: "dispatch" as const,
  command,
  await: true,
});
const idle = (threadId: ThreadId) => ({ type: "await_thread_idle" as const, threadId });

describe("orchestration V2 merge-back provider replay", () => {
  it.effect.each(PROVIDERS)(
    "merges two sibling fork deltas into the original $driver thread",
    (variant) =>
      Effect.gen(function* () {
        const rawTranscript = yield* readTranscript("thread_merge_back_siblings", variant.driver);
        const m = yield* Effect.gen(function* () {
          const ids = yield* IdAllocator.IdAllocatorV2;
          const fixtureName = `thread-merge-back-siblings-${variant.driver}`;
          const projectId = yield* ids.allocate.project({ fixtureName });
          const sourceThreadId = yield* ids.allocate.thread({
            fixtureName: `${fixtureName}-source`,
            projectId,
          });
          const firstForkThreadId = ThreadId.make(`${fixtureName}-first-fork`);
          const secondForkThreadId = ThreadId.make(`${fixtureName}-second-fork`);
          const firstForkRunId = ids.derive.run({ threadId: firstForkThreadId, ordinal: 1 });
          const secondForkRunId = ids.derive.run({ threadId: secondForkThreadId, ordinal: 1 });
          const cid = (commandName: string) => ids.allocate.command({ fixtureName, commandName });
          const msg = (suffix: string) => `message-${fixtureName}-${suffix}`;
          const commands: ReadonlyArray<OrchestrationV2Command> = [
            {
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* cid("create"),
              threadId: sourceThreadId,
              projectId,
              title: "Merge-back source",
              modelSelection: variant.modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            },
            dispatchCmd(
              yield* cid("source"),
              sourceThreadId,
              msg("source"),
              THREAD_MERGE_BACK_SIBLINGS_SOURCE_PROMPT,
              variant.modelSelection,
            ),
            {
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* cid("first-fork"),
              sourceThreadId,
              targetThreadId: firstForkThreadId,
              sourcePoint: { type: "latest_stable" },
              title: "First merge-back sibling",
            },
            dispatchCmd(
              yield* cid("first-fork-delta"),
              firstForkThreadId,
              msg("first-fork"),
              THREAD_MERGE_BACK_SIBLINGS_FIRST_FORK_PROMPT,
              variant.modelSelection,
            ),
            {
              type: "thread.fork",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* cid("second-fork"),
              sourceThreadId,
              targetThreadId: secondForkThreadId,
              sourcePoint: { type: "latest_stable" },
              title: "Second merge-back sibling",
            },
            dispatchCmd(
              yield* cid("second-fork-delta"),
              secondForkThreadId,
              msg("second-fork"),
              THREAD_MERGE_BACK_SIBLINGS_SECOND_FORK_PROMPT,
              variant.modelSelection,
            ),
            {
              type: "thread.merge_back",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* cid("merge-first"),
              sourceThreadId: firstForkThreadId,
              targetThreadId: sourceThreadId,
              sourcePoint: { type: "run", runId: firstForkRunId },
            },
            dispatchCmd(
              yield* cid("consume-first"),
              sourceThreadId,
              msg("consume-first"),
              FIRST_MERGE_TEXT,
              variant.modelSelection,
            ),
            {
              type: "thread.merge_back",
              createdBy: "user",
              creationSource: "web",
              commandId: yield* cid("merge-second"),
              sourceThreadId: secondForkThreadId,
              targetThreadId: sourceThreadId,
              sourcePoint: { type: "run", runId: secondForkRunId },
            },
            dispatchCmd(
              yield* cid("consume-second"),
              sourceThreadId,
              msg("consume-second"),
              SECOND_MERGE_TEXT,
              variant.modelSelection,
            ),
            dispatchCmd(
              yield* cid("recall"),
              sourceThreadId,
              msg("recall"),
              THREAD_MERGE_BACK_SIBLINGS_RECALL_PROMPT,
              variant.modelSelection,
            ),
          ];
          return {
            commands,
            sourceThreadId,
            firstForkThreadId,
            secondForkThreadId,
            firstForkRunId,
            secondForkRunId,
          };
        }).pipe(Effect.provide(IdAllocator.layer), provideDeterministicTestRuntime);

        const firstSummary = forkDeltaSummary(
          m.firstForkThreadId,
          m.sourceThreadId,
          THREAD_MERGE_BACK_SIBLINGS_FIRST_FORK_PROMPT,
          "first merge sibling stored",
        );
        const secondSummary = forkDeltaSummary(
          m.secondForkThreadId,
          m.sourceThreadId,
          THREAD_MERGE_BACK_SIBLINGS_SECOND_FORK_PROMPT,
          "second merge sibling stored",
        );
        const transcript = parameterizeHandoffs(rawTranscript, [
          [
            THREAD_MERGE_BACK_SIBLINGS_FIRST_HANDOFF_PROMPT,
            variant.driver === "codex"
              ? FIRST_MERGE_TEXT
              : providerMessage(firstSummary, FIRST_MERGE_TEXT),
          ],
          [
            THREAD_MERGE_BACK_SIBLINGS_SECOND_HANDOFF_PROMPT,
            variant.driver === "codex"
              ? SECOND_MERGE_TEXT
              : providerMessage(secondSummary, SECOND_MERGE_TEXT),
          ],
        ]);
        const cwd = yield* Effect.acquireRelease(
          Effect.promise(() => makeCheckpointWorkspace(`merge-back-siblings-${variant.driver}`)),
          (directory) =>
            Effect.service(FileSystem.FileSystem).pipe(
              Effect.flatMap((fs) => fs.remove(directory, { recursive: true, force: true })),
              Effect.orDie,
            ),
        );
        const c = m.commands;
        const scenario = {
          name: `thread_merge_back_siblings/${variant.driver}`,
          commands: c,
          steps: [
            step(c[0]!),
            { type: "advance_clock" as const, duration: "1 millis" as const },
            step(c[1]!),
            idle(m.sourceThreadId),
            step(c[2]!),
            step(c[3]!),
            idle(m.firstForkThreadId),
            step(c[4]!),
            step(c[5]!),
            idle(m.secondForkThreadId),
            step(c[6]!),
            step(c[7]!),
            idle(m.sourceThreadId),
            step(c[8]!),
            step(c[9]!),
            idle(m.sourceThreadId),
            step(c[10]!),
            idle(m.sourceThreadId),
          ],
          projectionThreadIds: [m.sourceThreadId, m.firstForkThreadId, m.secondForkThreadId],
          runtimePolicyOverride: { cwd },
        };
        const result =
          variant.driver === "codex"
            ? yield* runOrchestratorV2ProviderReplayScenario(
                {
                  ...scenario,
                  transcript: yield* CodexOrchestratorReplayHarness.decodeTranscript(
                    materializeReplayTranscriptWorkspace(transcript, cwd),
                  ),
                },
                CodexHistoryReplayHarness,
              ).pipe(provideDeterministicTestRuntime)
            : yield* runOrchestratorV2ProviderReplayScenario(
                {
                  ...scenario,
                  transcript: yield* ClaudeOrchestratorReplayHarness.decodeTranscript(transcript),
                },
                ClaudeOrchestratorReplayHarness,
              ).pipe(provideDeterministicTestRuntime);

        const source = result.projections.get(m.sourceThreadId);
        const firstFork = result.projections.get(m.firstForkThreadId);
        const secondFork = result.projections.get(m.secondForkThreadId);
        assert.isDefined(source);
        assert.isDefined(firstFork);
        assert.isDefined(secondFork);
        assert.equal(
          source.providerThreads[0]?.nativeThreadRef?.nativeId,
          nativeSourceThreadId(rawTranscript),
        );
        const firstNative = firstFork.providerThreads[0]?.nativeThreadRef?.nativeId;
        const secondNative = secondFork.providerThreads[0]?.nativeThreadRef?.nativeId;
        assert.isDefined(firstNative);
        assert.isDefined(secondNative);
        assert.notEqual(firstNative, secondNative);
        assert.notEqual(firstNative, source.providerThreads[0]?.nativeThreadRef?.nativeId);
        assert.notEqual(secondNative, source.providerThreads[0]?.nativeThreadRef?.nativeId);
        assert.deepEqual(
          source.contextHandoffs.map((handoff) => handoff.summaryText),
          [firstSummary, secondSummary],
        );
        const mergeTransfers = source.contextTransfers.filter((t) => t.type === "merge_back");
        assert.lengthOf(mergeTransfers, 2);
        assert.deepEqual(
          mergeTransfers.map((t) => t.status),
          ["consumed", "consumed"],
        );
        assert.deepEqual(
          mergeTransfers.map((t) => t.sourcePoint.runId),
          [m.firstForkRunId, m.secondForkRunId],
        );
        assert.include(
          visibleText(source).replace(/\s*\|\s*/gu, "|"),
          THREAD_MERGE_BACK_SIBLINGS_RECALL,
        );
        assert.notInclude(visibleText(source), "Context handoff (");
        assert.include(visibleText(firstFork), "first merge sibling stored");
        assert.notInclude(visibleText(firstFork), "second merge sibling stored");
        assert.include(visibleText(secondFork), "second merge sibling stored");
        assert.notInclude(visibleText(secondFork), "first merge sibling stored");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
