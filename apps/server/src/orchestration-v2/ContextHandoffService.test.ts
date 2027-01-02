import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  PlanId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as ContextHandoffService from "./ContextHandoffService.ts";

const layerTest = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const msg = (
  role: "user" | "assistant",
  id: string,
  text: string,
  ordinal: number,
  extra: {
    readonly threadId?: ThreadId;
    readonly runId?: RunId | null;
    readonly scheduledTaskId?: ScheduledTaskId;
  } = {},
): OrchestrationV2TurnItem => {
  const base = {
    id: TurnItemId.make(`turn-item:${id}`),
    threadId: extra.threadId ?? ThreadId.make("thread:legacy-context"),
    runId: extra.runId ?? null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${id}`),
    text,
  };
  return role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
        ...(extra.scheduledTaskId === undefined ? {} : { scheduledTaskId: extra.scheduledTaskId }),
      }
    : { ...base, type: "assistant_message", streaming: false };
};

it.layer(layerTest)("ContextHandoffService", (it) => {
  it.effect(
    "truncates oversized imported history with role attribution, well-formed Unicode, and no stale turns",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const handoff = yield* service.prepareLegacyImport({
          threadId: ThreadId.make("thread:legacy-context"),
          targetRunId: RunId.make("run:first-v2"),
          toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
          toProviderInstanceId: ProviderInstanceId.make("codex"),
          items: [
            msg("assistant", "older", "OLDER_TURN", 1),
            msg("user", "long-single-token", `${"🧪".repeat(36_000)}LATEST_SINGLE_TOKEN`, 2),
          ],
          createdAt: now,
        });
        assert.equal(handoff.strategy, "manual_context");
        assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
        assert.include(
          handoff.history?.omittedItemIds ?? [],
          TurnItemId.make("turn-item:long-single-token"),
        );
        assert.isAtMost(handoff.summaryText.length, 32_000);
        assert.include(handoff.summaryText, "User:\n... ");
        assert.include(handoff.summaryText, "LATEST_SINGLE_TOKEN");
        assert.notInclude(handoff.summaryText, "OLDER_TURN");
        assert.notInclude(handoff.summaryText, "\ufffd");
      }),
  );

  it.effect("does not displace the last instruction with a bare slash command", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const command = msg("user", "compact", "/compact", 4);
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:fork"),
        targetRunId: RunId.make("run:next"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:before")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:after"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("claudeAgent"),
        coveredRunOrdinals: { from: 1, to: 4 },
        createdAt: now,
        strategy: "full_thread_summary",
        items: [
          msg("user", "initial", "First question", 1),
          msg("user", "current", "Keep all pending tests", 2),
          msg("assistant", "large", "data".repeat(200_000), 3),
          command,
        ],
      });
      assert.include(handoff.summaryText, "Keep all pending tests");
      assert.include(handoff.history!.coverage, "thread:fork");
    }),
  );

  it.effect(
    "preserves code fences, plans, errors, initial fork goals, CJK text, and closed fences within 16k",
    () =>
      Effect.gen(function* () {
        const service = yield* ContextHandoffService.ContextHandoffServiceV2;
        const sourceThreadId = ThreadId.make("thread:fork-src");
        const targetThreadId = ThreadId.make("thread:fork-dst");
        const deltaItems: Array<OrchestrationV2TurnItem> = [
          msg("user", "fork-goal", "INITIAL_FORK_OBJECTIVE: 保持中文与代码块完整", 1, {
            threadId: sourceThreadId,
          }),
          {
            id: TurnItemId.make("turn-item:plan-1"),
            threadId: sourceThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "proposed_plan",
            planId: PlanId.make("plan:1"),
            markdown: "1. 校验输入边界\n2. 保持幂等回滚",
            streaming: false,
          },
          {
            id: TurnItemId.make("turn-item:err-1"),
            threadId: sourceThreadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 3,
            status: "failed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "error",
            failure: {
              class: "provider_error",
              message: "TypeError: boom\n    at runStep (src/engine.ts:42:15)",
              code: null,
              retryable: false,
            },
          },
          ...Array.from({ length: 40 }, (_, i) =>
            msg(
              i % 2 === 0 ? "assistant" : "user",
              `mid-${i}`,
              `第 ${i} 轮中文长文本上下文记录 ${"测试数据段落".repeat(90)}`,
              i + 4,
              {
                threadId: sourceThreadId,
              },
            ),
          ),
          msg(
            "assistant",
            "fork-code",
            "```ts\nexport const FINAL_TAIL_SENTINEL = true;\n```",
            50,
            { threadId: sourceThreadId },
          ),
        ];

        const fork = yield* service.prepareForkDelta({
          sourceThreadId,
          targetThreadId,
          targetRunId: RunId.make("run:merge-back"),
          transferId: ContextTransferId.make("transfer:fork-delta"),
          fromProviderThreadIds: [ProviderThreadId.make("pt:claude-1")],
          toProviderThreadId: ProviderThreadId.make("pt:codex-1"),
          fromProviderInstanceId: ProviderInstanceId.make("claude"),
          toProviderInstanceId: ProviderInstanceId.make("codex"),
          coveredRunOrdinals: { from: 1, to: 20 },
          deltaItems,
          createdAt: now,
        });
        assert.isAtMost(fork.summaryText.length, 16_000);
        assert.include(fork.summaryText, "INITIAL_FORK_OBJECTIVE:");
        assert.include(fork.summaryText, "FINAL_TAIL_SENTINEL = true;");
        assert.include(fork.summaryText, "- Earlier items truncated.");
        assert.isTrue(fork.summaryText.isWellFormed());

        const hugeRaw = `- Assistant: \`\`\`ts\n${"const payload = 42;\n".repeat(1_300)}\`\`\``;
        const sideChat = ContextHandoffService.makeSideChatContext({
          parentThreadId: sourceThreadId,
          digest: [hugeRaw],
        });
        assert.isAtMost(sideChat.length, 16_000);
        assert.include(sideChat, "- Earlier items truncated.");
        assert.include(sideChat, "const payload = 42;");
        assert.equal((sideChat.match(/```/g) ?? []).length % 2, 0);
        assert.isTrue(sideChat.isWellFormed());
      }),
  );
});

const ancestorId = ThreadId.make("thread:ancestor-before-clear");
const sourceId = ThreadId.make("thread:source-with-clear");
const ancestorRunId = RunId.make("run:ancestor-1");
const makeRun = (id: RunId, threadId: ThreadId, ordinal: number, freshContext?: boolean) => ({
  id,
  threadId,
  ordinal,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: ProviderThreadId.make(`pt:${id}`),
  userMessageId: MessageId.make(`msg:${id}`),
  rootNodeId: null as never,
  activeAttemptId: null,
  status: "completed" as const,
  queuePosition: null,
  requestedAt: now,
  startedAt: now,
  completedAt: now,
  checkpointId: null,
  contextHandoffId: null,
  ...(freshContext ? { freshContext: true } : {}),
});
const makeThread = (
  id: ThreadId,
  forkedFrom: OrchestrationV2AppThread["forkedFrom"],
): OrchestrationV2AppThread => ({
  createdBy: "user",
  creationSource: "web",
  id,
  projectId: ProjectId.make("project:clear-fork"),
  title: id,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: ancestorId },
  forkedFrom,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  deletedAt: null,
});
const readClearFork = Effect.fn(function* (
  sourceRuns: ReadonlyArray<ReturnType<typeof makeRun>>,
  sourceItems: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const sourceThread = makeThread(sourceId, {
    type: "run",
    threadId: ancestorId,
    runId: ancestorRunId,
  });
  const fork = makeThread(ThreadId.make("thread:clear-fork"), {
    type: "run",
    threadId: sourceId,
    runId: sourceRuns.at(-1)!.id,
  });
  const store = {
    getForkSourceRunIds: (id: ThreadId) =>
      Effect.succeed(id === sourceId ? [ancestorRunId] : sourceRuns.map((r) => r.id)),
    getHandoffItems: (id: ThreadId) =>
      Effect.succeed(
        id === ancestorId
          ? [
              msg("user", "anc", "ancestor history", 1, {
                threadId: ancestorId,
                runId: ancestorRunId,
              }),
            ]
          : sourceItems,
      ),
    getThreadRecords: (id: ThreadId) =>
      Effect.succeed(
        (id === ancestorId
          ? {
              thread: makeThread(ancestorId, null),
              runs: [makeRun(ancestorRunId, ancestorId, 1)],
              attempts: [],
            }
          : { thread: sourceThread, runs: sourceRuns, attempts: [] }) as never,
      ),
  };
  const items = yield* ContextHandoffService.readForkHistoryItems(
    store as never,
    { thread: sourceThread, runs: sourceRuns, attempts: [] } as never,
    sourceRuns.at(-1)!,
    fork,
  );
  return items.map((item) => (item.type === "user_message" ? item.text : ""));
});

it.effect("stops portable fork history at /clear but keeps it past restarted scheduled runs", () =>
  Effect.gen(function* () {
    const r1 = RunId.make("run:source-1");
    const r2 = RunId.make("run:source-2");
    const r3 = RunId.make("run:source-3");
    assert.deepEqual(
      yield* readClearFork(
        [makeRun(r1, sourceId, 1), makeRun(r2, sourceId, 2, true)],
        [
          msg("user", "old", "before clear", 1, { threadId: sourceId, runId: r1 }),
          msg("user", "new", "after clear", 2, { threadId: sourceId, runId: r2 }),
        ],
      ),
      ["after clear"],
    );
    const scheduled = {
      ...makeRun(r2, sourceId, 2, true),
      userMessageId: MessageId.make("message:steer"),
    };
    assert.deepEqual(
      yield* readClearFork(
        [makeRun(r1, sourceId, 1), scheduled, makeRun(r3, sourceId, 3)],
        [
          msg("user", "old", "before schedule", 1, { threadId: sourceId, runId: r1 }),
          msg("user", "sched", "scheduled prompt", 2, {
            threadId: sourceId,
            runId: r2,
            scheduledTaskId: ScheduledTaskId.make("task-1"),
          }),
          msg("user", "steer", "steer", 3, { threadId: sourceId, runId: r2 }),
          msg("user", "new", "after schedule", 4, { threadId: sourceId, runId: r3 }),
        ],
      ),
      ["ancestor history", "before schedule", "scheduled prompt", "steer", "after schedule"],
    );
  }),
);
