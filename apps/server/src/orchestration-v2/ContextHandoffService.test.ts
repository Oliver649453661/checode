import { assert, it } from "@effect/vitest";
import {
  ContextTransferId,
  MessageId,
  PlanId,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ContextHandoffService from "./ContextHandoffService.ts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import { ProjectionStoreThreadNotFoundError } from "./ProjectionStore.ts";

const layerTest = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));

function importedItem(
  input:
    | {
        readonly role: "user";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      }
    | {
        readonly role: "assistant";
        readonly id: string;
        readonly text: string;
        readonly ordinal: number;
      },
): OrchestrationV2TurnItem {
  const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const base = {
    id: TurnItemId.make(`turn-item:${input.id}`),
    threadId: ThreadId.make("thread:legacy-context"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    messageId: MessageId.make(`message:${input.id}`),
    text: input.text,
  };
  return input.role === "user"
    ? {
        ...base,
        createdBy: "user",
        creationSource: "server",
        type: "user_message",
        inputIntent: "turn_start",
        attachments: [],
      }
    : {
        ...base,
        type: "assistant_message",
        streaming: false,
      };
}

it.layer(layerTest)("ContextHandoffService legacy import", (it) => {
  it.effect("prepares imported history for the first native v2 turn", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "one", text: "What did we decide?", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "two",
            text: "We decided to keep the migration lightweight.",
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.equal(handoff.strategy, "manual_context");
      assert.deepStrictEqual(handoff.fromProviderThreadIds, []);
      assert.include(handoff.summaryText, "What did we decide?");
      assert.include(handoff.summaryText, "keep the migration lightweight");
    }),
  );

  it.effect("preserves role attribution when truncating imported history", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "user",
            id: "long",
            text: `${"x".repeat(35_000)} retained final words`,
            ordinal: 1,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... retained final words");
      assert.notMatch(handoff.summaryText, /\n+x+ retained final words/);
    }),
  );

  it.effect("retains the newest oversized import even when it has no whitespace", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({
            role: "assistant",
            id: "older",
            text: "older message",
            ordinal: 1,
          }),
          importedItem({
            role: "user",
            id: "long-single-token",
            text: `${"🧪".repeat(36_000)}LATEST_SINGLE_TOKEN`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(
        handoff.history?.omittedItemIds ?? [],
        TurnItemId.make("turn-item:long-single-token"),
      );
      assert.isAtMost(handoff.summaryText.length, 32_000);
      assert.include(handoff.summaryText, "User:\n... ");
      assert.include(handoff.summaryText, "LATEST_SINGLE_TOKEN");
      assert.notInclude(handoff.summaryText, "\ufffd");
    }),
  );

  it.effect("drops older turns once a newer turn is truncated", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const handoff = yield* service.prepareLegacyImport({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:first-v2"),
        toProviderThreadId: ProviderThreadId.make("provider-thread:first-v2"),
        toProviderInstanceId: ProviderInstanceId.make("codex"),
        items: [
          importedItem({ role: "user", id: "older", text: "OLDER_TURN", ordinal: 1 }),
          importedItem({
            role: "assistant",
            id: "truncated",
            text: `${"x".repeat(35_000)} final words`,
            ordinal: 2,
          }),
        ],
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
      });

      assert.include(handoff.summaryText, "Assistant:\n... final words");
      assert.notInclude(handoff.summaryText, "OLDER_TURN");
    }),
  );
});

it.layer(layerTest)("ContextHandoffService token cap", (it) => {
  it.effect("retains a long reply within the configured token cap", () =>
    Effect.gen(function* () {
      const service = yield* ContextHandoffService.ContextHandoffServiceV2;
      const replyText = "Detailed plan.\n".repeat(1_400);
      const handoff = yield* service.prepareProviderHandoff({
        threadId: ThreadId.make("thread:legacy-context"),
        targetRunId: RunId.make("run:handoff"),
        transferId: null,
        fromProviderThreadIds: [ProviderThreadId.make("provider-thread:source")],
        toProviderThreadId: ProviderThreadId.make("provider-thread:target"),
        fromProviderInstanceId: ProviderInstanceId.make("codex"),
        toProviderInstanceId: ProviderInstanceId.make("claude"),
        coveredRunOrdinals: { from: 1, to: 1 },
        createdAt: DateTime.makeUnsafe("2026-01-02T00:00:00.000Z"),
        strategy: "full_thread_summary",
        items: [
          importedItem({ role: "user", id: "request", text: "Write a plan", ordinal: 1 }),
          importedItem({ role: "assistant", id: "long-reply", text: replyText, ordinal: 2 }),
        ],
      });
      assert.deepEqual(
        handoff.history?.messages.map((message) => message.text),
        ["Write a plan", replyText],
      );
      assert.equal(handoff.history?.omittedItems, 0);
    }),
  );
});

it.effect("caps the side chat context block without summarizing discarded parent history", () =>
  Effect.gen(function* () {
    const parentThreadId = ThreadId.make("thread:side-chat-parent");
    let summarizedItems = 0;
    const parentItems = Array.from({ length: 90 }, (_, index) => ({
      ...importedItem({
        role: index % 2 === 0 ? "user" : "assistant",
        id: `parent-${index}`,
        text: `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`,
        ordinal: index,
      }),
      get text() {
        summarizedItems++;
        return `item-${index} ${"x".repeat(228)}😀${"x".repeat(70)}`;
      },
    }));
    const service = yield* ContextHandoffService.ContextHandoffServiceV2;
    const handoff = yield* service.prepareSideChatContext({
      parentThreadId,
      threadId: ThreadId.make("thread:side-chat"),
      targetRunId: RunId.make("run:side-chat"),
      transferId: ContextTransferId.make("transfer:side-chat"),
      toProviderThreadId: ProviderThreadId.make("provider-thread:side-chat"),
      fromProviderInstanceId: ProviderInstanceId.make("codex"),
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      coveredRunOrdinals: { from: 1, to: 1 },
      parentItems,
      createdAt: DateTime.makeUnsafe(0),
    });
    const context = handoff.summaryText;
    assert.isBelow(summarizedItems, parentItems.length);

    assert.include(context, "- Earlier items truncated.");
    assert.notInclude(context, "item-0 ");
    assert.include(context, "- Assistant: item-89 ");
    assert.isAtMost(context.length, 16_000);
    assert.isTrue(context.isWellFormed());
    assert.isTrue(
      context.endsWith(
        `Use che_thread_read on thread ${parentThreadId} to see the main thread's live state.`,
      ),
    );

    const framingOnly = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [],
    });
    assert.isTrue(framingOnly.startsWith("You are in a side chat beside the main thread."));
    assert.notInclude(framingOnly, "Main thread activity");

    const multiFilePatch = ContextHandoffService.makeSideChatContext({
      parentThreadId,
      digest: [
        {
          id: TurnItemId.make("turn-item:patch"),
          threadId: parentThreadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 60,
          status: "completed",
          title: null,
          startedAt: null,
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(0),
          type: "file_change",
          fileName: "src/a.ts",
          changes: [
            { operation: "update", path: "src/a.ts" },
            { operation: "add", path: "src/b.ts" },
            { operation: "update", path: "src/new.ts", oldPath: "src/old.ts" },
          ],
        },
      ],
    });
    assert.include(multiFilePatch, "- File change: src/a.ts, src/b.ts, src/new.ts");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("inherited history stops at a missing fork ancestor", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const threadId = ThreadId.make("thread:fork-of-missing");
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: ProjectId.make("project:fork-of-missing"),
      title: "Fork of a missing thread",
      providerInstanceId: ProviderInstanceId.make("codex"),
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: {
        type: "run",
        threadId: ThreadId.make("thread:missing-ancestor"),
        runId: RunId.make("run:missing-ancestor"),
      },
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      deletedAt: null,
    };
    const items = yield* ContextHandoffService.readInheritedHandoffItems(
      {
        getForkSourceRunIds: () => Effect.succeed([]),
        getThreadRecords: (missing) =>
          Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: missing })),
      },
      thread,
    );
    assert.deepEqual(items, []);
  }),
);

const clearNow = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const clearAncestorId = ThreadId.make("thread:ancestor-before-clear");
const clearSourceId = ThreadId.make("thread:source-with-clear");
const clearAncestorRunId = RunId.make("run:ancestor-1");

function clearRun(id: RunId, threadId: ThreadId, ordinal: number, freshContext?: boolean) {
  return {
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
    requestedAt: clearNow,
    startedAt: clearNow,
    completedAt: clearNow,
    checkpointId: null,
    contextHandoffId: null,
    ...(freshContext ? { freshContext: true } : {}),
  };
}

function clearUserItem(
  id: string,
  threadId: ThreadId,
  runId: RunId,
  text: string,
  ordinal: number,
  scheduledTaskId?: string,
) {
  return {
    ...importedItem({ role: "user", id, text, ordinal }),
    threadId,
    runId,
    ...(scheduledTaskId === undefined ? {} : { scheduledTaskId }),
  } as OrchestrationV2TurnItem;
}

function clearThread(
  id: ThreadId,
  forkedFrom: OrchestrationV2AppThread["forkedFrom"],
): OrchestrationV2AppThread {
  return {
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
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: clearAncestorId },
    forkedFrom,
    createdAt: clearNow,
    updatedAt: clearNow,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    deletedAt: null,
  };
}

/** Portable fork history of a source forked from an ancestor, through its last run. */
const readClearFork = Effect.fn(function* (
  sourceRuns: ReadonlyArray<ReturnType<typeof clearRun>>,
  sourceItems: ReadonlyArray<OrchestrationV2TurnItem>,
) {
  const sourceThread = clearThread(clearSourceId, {
    type: "run",
    threadId: clearAncestorId,
    runId: clearAncestorRunId,
  });
  const fork = clearThread(ThreadId.make("thread:clear-fork"), {
    type: "run",
    threadId: clearSourceId,
    runId: sourceRuns.at(-1)!.id,
  });
  const store = {
    getForkSourceRunIds: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === clearSourceId ? [clearAncestorRunId] : sourceRuns.map((run) => run.id),
      ),
    getThreadRecords: (threadId: ThreadId) =>
      Effect.succeed(
        (threadId === clearAncestorId
          ? {
              thread: clearThread(clearAncestorId, null),
              runs: [clearRun(clearAncestorRunId, clearAncestorId, 1)],
              attempts: [],
              turnItems: [
                clearUserItem("anc", clearAncestorId, clearAncestorRunId, "ancestor history", 1),
              ],
            }
          : {
              thread: sourceThread,
              runs: sourceRuns,
              attempts: [],
              turnItems: sourceItems,
            }) as never,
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

it.effect("portable fork history stops at /clear (freshContext) and drops ancestor history", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const clear = RunId.make("run:source-2-clear");
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), clearRun(clear, clearSourceId, 2, true)],
      [
        clearUserItem("old", clearSourceId, before, "before clear", 1),
        clearUserItem("new", clearSourceId, clear, "after clear", 2),
      ],
    );
    assert.deepEqual(texts, ["after clear"]);
  }),
);

it.effect("portable fork history keeps history past a restarted scheduled fresh run", () =>
  Effect.gen(function* () {
    const before = RunId.make("run:source-1");
    const scheduled = RunId.make("run:source-2-scheduled");
    const after = RunId.make("run:source-3");
    // A steering restart points userMessageId at the steer, which carries no scheduledTaskId.
    const scheduledRun = {
      ...clearRun(scheduled, clearSourceId, 2, true),
      userMessageId: MessageId.make("message:steer"),
    };
    const texts = yield* readClearFork(
      [clearRun(before, clearSourceId, 1), scheduledRun, clearRun(after, clearSourceId, 3)],
      [
        clearUserItem("old", clearSourceId, before, "before schedule", 1),
        clearUserItem("sched", clearSourceId, scheduled, "scheduled prompt", 2, "task-1"),
        clearUserItem("steer", clearSourceId, scheduled, "steer", 3),
        clearUserItem("new", clearSourceId, after, "after schedule", 4),
      ],
    );
    assert.deepEqual(texts, [
      "ancestor history",
      "before schedule",
      "scheduled prompt",
      "steer",
      "after schedule",
    ]);
  }),
);

it.layer(layerTest)(
  "ContextHandoffService structured preservation, CJK & fork/side-chat fidelity",
  (it) => {
    it.effect(
      "preserves fenced code blocks, stack traces, proposed plans, errors, and initial fork goal in prepareForkDelta",
      () =>
        Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          const now = DateTime.makeUnsafe("2026-01-03T00:00:00.000Z");
          const sourceThreadId = ThreadId.make("thread:fork-src");
          const targetThreadId = ThreadId.make("thread:fork-dst");
          const codeReply = [
            "修复后的核心实现如下：",
            "```ts",
            "export function computeTotal(items: readonly number[]): number {",
            "  return items.reduce((sum, n) => sum + n, 0);",
            "}",
            "```",
          ].join("\n");
          const stackTraceMsg = [
            "TypeError: Cannot read properties of undefined (reading 'id')",
            "    at runStep (src/engine.ts:42:15)",
            "    at async execute (src/runner.ts:18:5)",
          ].join("\n");

          const deltaItems: Array<OrchestrationV2TurnItem> = [
            {
              ...importedItem({
                role: "user",
                id: "fork-goal",
                text: "请重构数据流并保证中文与多行代码块不丢失",
                ordinal: 1,
              }),
              threadId: sourceThreadId,
            },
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
                message: stackTraceMsg,
                code: null,
                retryable: false,
              },
            },
            {
              ...importedItem({
                role: "assistant",
                id: "fork-code",
                text: codeReply,
                ordinal: 4,
              }),
              threadId: sourceThreadId,
            },
          ];

          const handoff = yield* service.prepareForkDelta({
            sourceThreadId,
            targetThreadId,
            targetRunId: RunId.make("run:merge-back"),
            transferId: ContextTransferId.make("transfer:fork-delta"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:claude-1")],
            toProviderThreadId: ProviderThreadId.make("pt:codex-1"),
            fromProviderInstanceId: ProviderInstanceId.make("claude"),
            toProviderInstanceId: ProviderInstanceId.make("codex"),
            coveredRunOrdinals: { from: 1, to: 2 },
            deltaItems,
            createdAt: now,
          });

          assert.include(handoff.summaryText, "```ts\nexport function computeTotal");
          assert.include(
            handoff.summaryText,
            "  return items.reduce((sum, n) => sum + n, 0);\n}\n```",
          );
          assert.include(handoff.summaryText, "- Proposed plan: 1. 校验输入边界\n2. 保持幂等回滚");
          assert.include(handoff.summaryText, "- Error (provider_error): TypeError:");
          assert.include(handoff.summaryText, "    at runStep (src/engine.ts:42:15)");
          assert.isTrue(handoff.summaryText.isWellFormed());
        }),
    );

    it.effect(
      "anchors initial fork user prompt when middle delta items exceed 16k summary budget and handles CJK provider handoff",
      () =>
        Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          const now = DateTime.makeUnsafe("2026-01-03T00:00:00.000Z");
          const sourceThreadId = ThreadId.make("thread:cjk-src");
          const targetThreadId = ThreadId.make("thread:cjk-dst");

          const manyItems: Array<OrchestrationV2TurnItem> = [
            importedItem({
              role: "user",
              id: "initial-task",
              text: "INITIAL_FORK_OBJECTIVE: 确保跨模型（Claude -> Codex -> Gemini）切换时保留初始任务目标",
              ordinal: 1,
            }),
            ...Array.from({ length: 40 }, (_, i) =>
              importedItem({
                role: i % 2 === 0 ? "assistant" : "user",
                id: `mid-${i}`,
                text: `第 ${i} 轮中文长文本上下文记录 ${"测试数据段落".repeat(90)}`,
                ordinal: i + 2,
              }),
            ),
          ];

          const forkHandoff = yield* service.prepareForkDelta({
            sourceThreadId,
            targetThreadId,
            targetRunId: RunId.make("run:cjk-merge"),
            transferId: ContextTransferId.make("transfer:cjk"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:1")],
            toProviderThreadId: ProviderThreadId.make("pt:2"),
            fromProviderInstanceId: ProviderInstanceId.make("claude"),
            toProviderInstanceId: ProviderInstanceId.make("gemini"),
            coveredRunOrdinals: { from: 1, to: 20 },
            deltaItems: manyItems,
            createdAt: now,
          });

          assert.isAtMost(forkHandoff.summaryText.length, 16_000);
          assert.include(forkHandoff.summaryText, "INITIAL_FORK_OBJECTIVE:");
          assert.include(forkHandoff.summaryText, "- Earlier items truncated.");
          assert.isTrue(forkHandoff.summaryText.isWellFormed());

          const providerHandoff = yield* service.prepareProviderHandoff({
            threadId: targetThreadId,
            targetRunId: RunId.make("run:provider-switch"),
            transferId: ContextTransferId.make("transfer:provider-switch"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:claude")],
            toProviderThreadId: ProviderThreadId.make("pt:codex"),
            fromProviderInstanceId: ProviderInstanceId.make("claude"),
            toProviderInstanceId: ProviderInstanceId.make("codex"),
            coveredRunOrdinals: { from: 1, to: 20 },
            strategy: "full_thread_summary",
            items: manyItems,
            createdAt: now,
          });
          assert.isAbove(providerHandoff.history?.messages.length ?? 0, 0);
          assert.isTrue(providerHandoff.summaryText.isWellFormed());
        }),
    );

    it.effect(
      "dynamically expands per-item budget for sparse large code blocks and slices oversized newest items instead of dropping to empty",
      () =>
        Effect.gen(function* () {
          const service = yield* ContextHandoffService.ContextHandoffServiceV2;
          const now = DateTime.makeUnsafe("2026-01-03T00:00:00.000Z");
          const sourceThreadId = ThreadId.make("thread:sparse-src");
          const targetThreadId = ThreadId.make("thread:sparse-dst");

          // 1. Two items where the assistant reply has ~5,500 chars (> old fixed 1,600 cap, well within 16k)
          const largeCodeBlock = [
            "完整事务状态机代码：",
            "```ts",
            ...Array.from(
              { length: 95 },
              (_, idx) => `export const step_${idx} = "state_transition_${idx}";`,
            ),
            "export const FINAL_TAIL_SENTINEL = true;",
            "```",
          ].join("\n");

          const sparseFork = yield* service.prepareForkDelta({
            sourceThreadId,
            targetThreadId,
            targetRunId: RunId.make("run:sparse-merge"),
            transferId: ContextTransferId.make("transfer:sparse"),
            fromProviderThreadIds: [ProviderThreadId.make("pt:1")],
            toProviderThreadId: ProviderThreadId.make("pt:2"),
            fromProviderInstanceId: ProviderInstanceId.make("claude"),
            toProviderInstanceId: ProviderInstanceId.make("codex"),
            coveredRunOrdinals: { from: 1, to: 1 },
            deltaItems: [
              importedItem({
                role: "user",
                id: "sparse-goal",
                text: "请输出完整状态机实现",
                ordinal: 1,
              }),
              importedItem({
                role: "assistant",
                id: "sparse-code",
                text: largeCodeBlock,
                ordinal: 2,
              }),
            ],
            createdAt: now,
          });
          assert.isAtMost(sparseFork.summaryText.length, 16_000);
          assert.include(sparseFork.summaryText, "FINAL_TAIL_SENTINEL = true;");

          // 2. Oversized 24k raw digest entry in makeSideChatContext is sliced cleanly and marked truncated (never dropped to empty)
          const hugeRawDigest = `- Assistant: \`\`\`ts\n${"const payload = 42;\n".repeat(1_300)}\`\`\``;
          const sideChat = ContextHandoffService.makeSideChatContext({
            parentThreadId: sourceThreadId,
            digest: [hugeRawDigest],
          });
          assert.isAtMost(sideChat.length, 16_000);
          assert.include(sideChat, "Main thread activity since this side chat's starting point:");
          assert.include(sideChat, "- Earlier items truncated.");
          assert.include(sideChat, "const payload = 42;");
          assert.equal((sideChat.match(/```/g) ?? []).length % 2, 0);
          assert.isTrue(sideChat.isWellFormed());
        }),
    );
  },
);
