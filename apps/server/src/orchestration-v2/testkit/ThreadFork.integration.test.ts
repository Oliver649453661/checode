import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  type ProviderReplayTranscript,
  ThreadId,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import {
  decodeProviderReplayNdjson,
  materializeReplayTranscriptWorkspace,
} from "@cheche/provider-testing/replayTranscript";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ClaudeOrchestratorReplayHarness } from "../Adapters/ClaudeAdapterV2.testkit.ts";
import { CodexOrchestratorReplayHarness } from "../Adapters/CodexAdapterV2.testkit.ts";
import { provideDeterministicTestRuntime } from "./DeterministicRuntime.ts";
import {
  THREAD_FORK_NATIVE_PRIOR_TURN_ALPHA_PROMPT,
  THREAD_FORK_NATIVE_PRIOR_TURN_BETA_PROMPT,
  THREAD_FORK_NATIVE_PRIOR_TURN_REPEAT_PROMPT,
  THREAD_FORK_NATIVE_SOURCE_PROMPT,
  THREAD_FORK_NATIVE_TARGET_PROMPT,
} from "./fixtures/shared.ts";
import {
  type OrchestratorV2ProviderReplayHarness,
  runOrchestratorV2ProviderReplayScenario,
} from "./ProviderReplayHarness.ts";

const CODEX = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" } as const;
const CLAUDE = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-sonnet-4-6",
} as const;
const READ_ONLY = {
  approvalPolicy: "never",
  sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
} as const;
const FIXTURES = `${import.meta.dirname}/fixtures`;

class GitError extends Schema.TaggedError<GitError>()("GitError", {
  command: Schema.String,
  exitCode: Schema.Number,
}) {
  override get message(): string {
    return `${this.command} failed with exit ${this.exitCode}.`;
  }
}

const runGit = (
  cwd: string,
  args: ReadonlyArray<string>,
): Effect.Effect<
  void,
  GitError | PlatformError.PlatformError,
  ChildProcessSpawner.ChildProcessSpawner
> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const exitCode = Number(yield* spawner.exitCode(ChildProcess.make("git", args, { cwd })));
    if (exitCode !== 0) return yield* new GitError({ command: `git ${args.join(" ")}`, exitCode });
  });

const withWorkspace = Effect.acquireRelease(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectory({ prefix: "che-orchestrator-v2-thread-fork-" });
    yield* runGit(cwd, ["init"]);
    yield* runGit(cwd, ["config", "user.name", "CheCode Test"]);
    yield* runGit(cwd, ["config", "user.email", "checode-test@example.com"]);
    yield* fs.writeFileString(path.join(cwd, "README.md"), "# thread fork\n");
    yield* runGit(cwd, ["add", "README.md"]);
    yield* runGit(cwd, ["commit", "-m", "initial"]);
    return cwd;
  }),
  (dir) =>
    Effect.service(FileSystem.FileSystem).pipe(
      Effect.flatMap((fs) => fs.remove(dir, { recursive: true, force: true })),
      Effect.orDie,
    ),
);

const readTranscript = (relPath: string) =>
  Effect.service(FileSystem.FileSystem).pipe(
    Effect.flatMap((fs) => fs.readFileString(`${FIXTURES}/${relPath}`)),
    Effect.flatMap(decodeProviderReplayNdjson),
  );

const metaStr = (t: ProviderReplayTranscript, key: string): string => {
  const v = t.metadata?.[key];
  if (typeof v !== "string") throw new Error(`Missing metadata string ${key} in ${t.scenario}.`);
  return v;
};

const metaStrs = (t: ProviderReplayTranscript, key: string): ReadonlyArray<string> => {
  const v = t.metadata?.[key];
  if (!Array.isArray(v) || !v.every((e) => typeof e === "string")) {
    throw new Error(`Missing metadata string array ${key} in ${t.scenario}.`);
  }
  return v;
};

const createCmd = (
  cmdId: CommandId,
  tid: ThreadId,
  pid: ProjectId,
  model: ModelSelection,
): OrchestrationV2Command => ({
  type: "thread.create",
  createdBy: "user",
  creationSource: "web",
  commandId: cmdId,
  threadId: tid,
  projectId: pid,
  title: "Source thread",
  modelSelection: model,
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
});

const msgCmd = (
  cmdId: CommandId,
  tid: ThreadId,
  msgId: string,
  text: string,
  model: ModelSelection,
): OrchestrationV2Command => ({
  type: "message.dispatch",
  createdBy: "user",
  creationSource: "web",
  commandId: cmdId,
  threadId: tid,
  messageId: MessageId.make(msgId),
  text,
  attachments: [],
  modelSelection: model,
  dispatchMode: { type: "start_immediately" },
});

const forkCmd = (
  cmdId: CommandId,
  src: ThreadId,
  dst: ThreadId,
  sourcePoint: Extract<OrchestrationV2Command, { type: "thread.fork" }>["sourcePoint"],
  title: string,
): OrchestrationV2Command => ({
  type: "thread.fork",
  createdBy: "user",
  creationSource: "web",
  commandId: cmdId,
  sourceThreadId: src,
  targetThreadId: dst,
  sourcePoint,
  title,
});

const step = (command: OrchestrationV2Command) => ({
  type: "dispatch" as const,
  command,
  await: true,
});
const idle = (tid: ThreadId) => ({ type: "await_thread_idle" as const, threadId: tid });
const assistantText = (
  items: ReadonlyArray<OrchestrationV2ThreadProjection["turnItems"][number]>,
) =>
  items
    .filter((i) => i.type === "assistant_message")
    .map((i) => i.text)
    .join("\n");
const visibleText = (p: Pick<OrchestrationV2ThreadProjection, "visibleTurnItems">) =>
  p.visibleTurnItems
    .flatMap(({ item }) =>
      item.type === "user_message" || item.type === "assistant_message" ? [item.text] : [],
    )
    .join("\n");

const allocateIds = (fixtureName: string) =>
  Effect.gen(function* () {
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projectId = yield* ids.allocate.project({ fixtureName });
    const sourceThreadId = yield* ids.allocate.thread({
      fixtureName: `${fixtureName}-source`,
      projectId,
    });
    const targetThreadId = ThreadId.make(`${fixtureName}-target`);
    return {
      ids,
      projectId,
      sourceThreadId,
      targetThreadId,
      cid: (name: string) => ids.allocate.command({ fixtureName, commandName: name }),
    };
  });

const runFork = <T extends ProviderReplayTranscript, E = never>(
  name: string,
  transcript: T,
  harness: OrchestratorV2ProviderReplayHarness<T, E>,
  commands: ReadonlyArray<OrchestrationV2Command>,
  steps: NonNullable<Parameters<typeof runOrchestratorV2ProviderReplayScenario>[0]["steps"]>,
  projectionThreadIds: readonly [ThreadId, ThreadId],
  runtimePolicyOverride: { readonly cwd: string } & Partial<typeof READ_ONLY>,
) =>
  runOrchestratorV2ProviderReplayScenario(
    { name, transcript, commands, steps, projectionThreadIds, runtimePolicyOverride },
    harness,
  ).pipe(provideDeterministicTestRuntime);

describe("orchestration V2 thread fork", () => {
  it.effect(
    "creates an idle app fork and resolves it with Claude native session fork on first dispatch",
    () =>
      Effect.gen(function* () {
        const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript(
          yield* readTranscript("thread_fork_native/claude_transcript.ndjson"),
        );
        const cwd = yield* withWorkspace;
        const m = yield* allocateIds("thread-fork-native").pipe(
          Effect.flatMap(({ projectId, sourceThreadId, targetThreadId, cid }) =>
            Effect.gen(function* () {
              const c = [
                createCmd(yield* cid("thread-create-source"), sourceThreadId, projectId, CLAUDE),
                msgCmd(
                  yield* cid("source-message"),
                  sourceThreadId,
                  "message-thread-fork-native-source",
                  THREAD_FORK_NATIVE_SOURCE_PROMPT,
                  CLAUDE,
                ),
                forkCmd(
                  CommandId.make("command-thread-fork-native"),
                  sourceThreadId,
                  targetThreadId,
                  { type: "latest_stable" },
                  "Forked thread",
                ),
                msgCmd(
                  yield* cid("target-message"),
                  targetThreadId,
                  "message-thread-fork-native-target",
                  THREAD_FORK_NATIVE_TARGET_PROMPT,
                  CLAUDE,
                ),
              ];
              return { sourceThreadId, targetThreadId, c };
            }),
          ),
          Effect.provide(IdAllocator.layer),
          provideDeterministicTestRuntime,
        );
        const result = yield* runFork(
          "thread_fork_native/claude",
          transcript,
          ClaudeOrchestratorReplayHarness,
          m.c,
          [
            step(m.c[0]!),
            { type: "advance_clock", duration: "1 millis" },
            step(m.c[1]!),
            idle(m.sourceThreadId),
            step(m.c[2]!),
            step(m.c[3]!),
            idle(m.targetThreadId),
          ],
          [m.sourceThreadId, m.targetThreadId],
          { cwd },
        );
        const source = result.projections.get(m.sourceThreadId)!;
        const target = result.projections.get(m.targetThreadId)!;
        assert.equal(
          target.providerThreads[0]?.nativeThreadRef?.nativeId,
          metaStr(transcript, "forkedNativeSessionId"),
        );
        assert.equal(
          target.providerThreads[0]?.forkedFrom?.providerThreadId,
          source.providerThreads[0]?.id,
        );
        assert.include(assistantText(target.turnItems), "fork native ok");
        const transfers = target.contextTransfers.filter(
          (t) => t.targetThreadId === m.targetThreadId,
        );
        assert.lengthOf(transfers, 1);
        assert.equal(transfers[0]?.status, "consumed");
        assert.equal(transfers[0]?.resolution?.strategy, "native_fork");
        assert.isDefined(source.providerTurns[0]?.tokenUsage);
        assert.deepEqual(transfers[0]?.sourceTokenUsage, source.providerTurns[0]?.tokenUsage);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("forks a Codex native thread at the selected native turn boundary", () =>
    Effect.gen(function* () {
      const cwd = yield* withWorkspace;
      const transcript = yield* CodexOrchestratorReplayHarness.decodeTranscript(
        materializeReplayTranscriptWorkspace(
          yield* readTranscript("thread_fork_native_prior_turn/codex_transcript.ndjson"),
          cwd,
        ),
      );
      const f = "thread-fork-native-prior-turn";
      const m = yield* allocateIds(f).pipe(
        Effect.flatMap(({ ids, projectId, sourceThreadId, targetThreadId, cid }) =>
          Effect.gen(function* () {
            const firstRunId = ids.derive.run({ threadId: sourceThreadId, ordinal: 1 });
            const c = [
              createCmd(yield* cid("thread-create-source"), sourceThreadId, projectId, CODEX),
              msgCmd(
                yield* cid("source-message-alpha"),
                sourceThreadId,
                `message-${f}-alpha`,
                THREAD_FORK_NATIVE_PRIOR_TURN_ALPHA_PROMPT,
                CODEX,
              ),
              msgCmd(
                yield* cid("source-message-beta"),
                sourceThreadId,
                `message-${f}-beta`,
                THREAD_FORK_NATIVE_PRIOR_TURN_BETA_PROMPT,
                CODEX,
              ),
              forkCmd(
                CommandId.make(`command-${f}`),
                sourceThreadId,
                targetThreadId,
                { type: "run", runId: firstRunId },
                "Forked from first response",
              ),
              msgCmd(
                yield* cid("target-message-repeat"),
                targetThreadId,
                `message-${f}-repeat`,
                THREAD_FORK_NATIVE_PRIOR_TURN_REPEAT_PROMPT,
                CODEX,
              ),
            ];
            return { sourceThreadId, targetThreadId, c };
          }),
        ),
        Effect.provide(IdAllocator.layer),
        provideDeterministicTestRuntime,
      );
      const result = yield* runFork(
        "thread_fork_native_prior_turn/codex",
        transcript,
        CodexOrchestratorReplayHarness,
        m.c,
        [
          step(m.c[0]!),
          { type: "advance_clock", duration: "1 millis" },
          step(m.c[1]!),
          idle(m.sourceThreadId),
          step(m.c[2]!),
          idle(m.sourceThreadId),
          step(m.c[3]!),
          step(m.c[4]!),
          idle(m.targetThreadId),
        ],
        [m.sourceThreadId, m.targetThreadId],
        { cwd, ...READ_ONLY },
      );
      const target = result.projections.get(m.targetThreadId)!;
      assert.include(assistantText(target.turnItems), "fork boundary alpha");
      assert.notInclude(assistantText(target.turnItems), "fork boundary beta");
      assert.equal(target.contextTransfers[0]?.resolution?.strategy, "native_fork");
      const visible = target.visibleTurnItems.map((r) => r.item);
      assert.deepEqual(
        visible.slice(0, 2).map((i) => i.type),
        ["user_message", "assistant_message"],
      );
      assert.equal(
        visible[0]?.type === "user_message" ? visible[0].inputIntent : undefined,
        "turn_start",
      );
      assert.deepEqual(
        target.visibleTurnItems.slice(0, 2).map((r) => r.visibility),
        ["inherited", "inherited"],
      );
      assert.equal(
        target.visibleTurnItems.find((r) => r.item.type === "fork")?.visibility,
        "synthetic",
      );
      const shell = result.shellSnapshot.threads.find((t) => t.id === m.targetThreadId)!;
      assert.equal(shell.visibleItemCount, target.visibleTurnItems.length);
      assert.equal(shell.lineage.relationshipToParent, "fork");
      assert.equal(shell.forkedFrom?.type, "run");
      assert.include(visibleText(target), "fork boundary alpha");
      assert.notInclude(visibleText(target), "fork boundary beta");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rolls back a Claude native fork to an earlier fork-local turn", () =>
    Effect.gen(function* () {
      const transcript = yield* ClaudeOrchestratorReplayHarness.decodeTranscript(
        yield* readTranscript("thread_fork_native_fork_local_rollback/claude_transcript.ndjson"),
      );
      const [sourcePrompt, forkFirstPrompt, forkSecondPrompt, repeatPrompt] = metaStrs(
        transcript,
        "prompts",
      );
      if (!sourcePrompt || !forkFirstPrompt || !forkSecondPrompt || !repeatPrompt) {
        throw new Error("Claude fork-local rollback transcript is missing expected prompts.");
      }
      const cwd = yield* withWorkspace;
      const f = "thread-fork-native-fork-local-rollback";
      const m = yield* allocateIds(f).pipe(
        Effect.flatMap(({ ids, projectId, sourceThreadId, targetThreadId, cid }) =>
          Effect.gen(function* () {
            const targetSecondRunId = ids.derive.run({ threadId: targetThreadId, ordinal: 2 });
            const scopeId = yield* ids.allocate.checkpointScope({
              threadId: targetThreadId,
              name: "root",
            });
            const checkpointId = yield* ids.allocate.checkpoint({
              checkpointScopeId: scopeId,
              name: "1",
            });
            const c = [
              createCmd(yield* cid("thread-create-source"), sourceThreadId, projectId, CLAUDE),
              msgCmd(
                yield* cid("source-message"),
                sourceThreadId,
                `message-${f}-source`,
                sourcePrompt,
                CLAUDE,
              ),
              forkCmd(
                CommandId.make(`command-${f}`),
                sourceThreadId,
                targetThreadId,
                { type: "latest_stable" },
                "Forked thread",
              ),
              msgCmd(
                yield* cid("fork-first-message"),
                targetThreadId,
                `message-${f}-first`,
                forkFirstPrompt,
                CLAUDE,
              ),
              msgCmd(
                yield* cid("fork-second-message"),
                targetThreadId,
                `message-${f}-second`,
                forkSecondPrompt,
                CLAUDE,
              ),
              {
                type: "checkpoint.rollback" as const,
                restoreFiles: false,
                commandId: yield* cid("rollback-fork-to-first"),
                threadId: targetThreadId,
                scopeId,
                checkpointId,
              },
              msgCmd(
                yield* cid("fork-repeat-after-rollback"),
                targetThreadId,
                `message-${f}-repeat`,
                repeatPrompt,
                CLAUDE,
              ),
            ];
            return { sourceThreadId, targetThreadId, targetSecondRunId, c };
          }),
        ),
        Effect.provide(IdAllocator.layer),
        provideDeterministicTestRuntime,
      );
      const result = yield* runFork(
        "thread_fork_native_fork_local_rollback/claude",
        transcript,
        ClaudeOrchestratorReplayHarness,
        m.c,
        [
          step(m.c[0]!),
          { type: "advance_clock", duration: "1 millis" },
          step(m.c[1]!),
          idle(m.sourceThreadId),
          step(m.c[2]!),
          step(m.c[3]!),
          idle(m.targetThreadId),
          step(m.c[4]!),
          idle(m.targetThreadId),
          step(m.c[5]!),
          {
            type: "await_run_status",
            threadId: m.targetThreadId,
            runId: m.targetSecondRunId,
            status: "rolled_back",
          },
          step(m.c[6]!),
          idle(m.targetThreadId),
        ],
        [m.sourceThreadId, m.targetThreadId],
        { cwd },
      );
      const target = result.projections.get(m.targetThreadId)!;
      assert.equal(
        target.providerThreads[0]?.nativeThreadRef?.nativeId,
        metaStr(transcript, "forkedNativeSessionId"),
      );
      assert.isString(metaStr(transcript, "resumeSessionAt"));
      assert.include(visibleText(target), "fork local source alpha");
      assert.include(visibleText(target), "fork local first");
      assert.notInclude(visibleText(target), "fork local second");
      assert.notInclude(
        assistantText(target.visibleTurnItems.map((r) => r.item)),
        "fork local second",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
