import {
  EnvironmentId,
  GuestMessageId,
  MessageId,
  NonNegativeInt,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@cheche/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  formatThreadMarkdown,
  hasIncompleteThreadHistory,
  prepareThreadMarkdown,
  sanitizeThreadExportFileName,
} from "./threadMarkdownExport.ts";

const THREAD_ID = ThreadId.make("thread-1");
const NOW = DateTime.makeUnsafe("2026-12-29T08:00:00.000Z");

function projected(
  ordinal: number,
  item: OrchestrationV2TurnItem,
  visibility: OrchestrationV2ProjectedTurnItem["visibility"] = "local",
): OrchestrationV2ProjectedTurnItem {
  return {
    position: NonNegativeInt.make(ordinal),
    visibility,
    sourceThreadId: visibility === "inherited" ? ThreadId.make("thread-parent") : THREAD_ID,
    sourceItemId: item.id,
    item,
  };
}

function itemFields(ordinal: number, run = ordinal) {
  return {
    id: TurnItemId.make(`item-${ordinal}`),
    threadId: THREAD_ID,
    runId: RunId.make(`run-${run}`),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: NonNegativeInt.make(ordinal),
    status: "completed" as const,
    startedAt: NOW,
    completedAt: NOW,
    updatedAt: NOW,
    title: null,
  };
}

function userMessage(
  ordinal: number,
  text: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "user_message" }>> = {},
) {
  return {
    ...itemFields(ordinal),
    type: "user_message" as const,
    messageId: MessageId.make(`msg-${ordinal}`),
    createdBy: "user" as const,
    creationSource: "mobile" as const,
    inputIntent: "turn_start" as const,
    text,
    attachments: [],
    ...overrides,
  };
}

function assistantMessage(
  ordinal: number,
  text: string,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }>> = {},
) {
  return {
    ...itemFields(ordinal),
    type: "assistant_message" as const,
    messageId: MessageId.make(`msg-${ordinal}`),
    text,
    streaming: false,
    ...overrides,
  };
}

describe("threadMarkdownExport", () => {
  it("exports visible user and assistant text in order and preserves Markdown formatting", () => {
    const items: OrchestrationV2ProjectedTurnItem[] = [
      projected(0, userMessage(0, "Inherited question"), "inherited"),
      projected(1, assistantMessage(1, "Inherited answer"), "inherited"),
      projected(2, userMessage(2, "Show me a fence example.")),
      projected(
        3,
        assistantMessage(3, "Here it is:\n\n````md\n```ts\nconst x = 1;\n```\n````\n\n- item 1"),
      ),
    ];

    const result = formatThreadMarkdown({ title: "  Debug\n  build  ", items });

    expect(result.title).toBe("Debug build");
    expect(result.fileName).toBe("Debug build.md");
    expect(result.messageCount).toBe(4);
    expect(result.omittedMessageCount).toBe(0);
    expect(result.redactedLinkCount).toBe(0);
    expect(result.markdown).toBe(
      "# Debug build\n\n" +
        "## You\n\nInherited question\n\n" +
        "## Assistant\n\nInherited answer\n\n" +
        "## You\n\nShow me a fence example.\n\n" +
        "## Assistant\n\nHere it is:\n\n````md\n```ts\nconst x = 1;\n```\n````\n\n- item 1\n",
    );
  });

  it("excludes synthetic items, tool/internal items, withdrawn replies, rolled-back runs, and hidden prompts", () => {
    const rolledBackRunId = RunId.make("run-rolled-back");
    const heldRunId = RunId.make("run-held");
    const requestId = RuntimeRequestId.make("req-1");
    const runs: Array<Pick<OrchestrationV2Run, "id" | "status" | "startedAt">> = [
      { id: rolledBackRunId, status: "rolled_back", startedAt: NOW },
      { id: heldRunId, status: "queued", startedAt: null },
    ];
    const items: OrchestrationV2ProjectedTurnItem[] = [
      projected(0, userMessage(0, "Synthetic wakeup"), "synthetic"),
      projected(1, userMessage(1, "Rolled back prompt", { runId: rolledBackRunId })),
      projected(2, userMessage(2, "Held queued", { runId: heldRunId, inputIntent: "queued_turn" })),
      projected(
        3,
        userMessage(3, "Pending queued", { status: "pending", inputIntent: "queued_turn" }),
      ),
      projected(4, userMessage(4, "/compact")),
      projected(
        5,
        userMessage(5, "Server prompt", { createdBy: "agent", creationSource: "server" }),
      ),
      projected(
        6,
        userMessage(6, "Continue", {
          messageId: MessageId.make("thread:import:deadbeef:continue"),
          linkedSender: {
            environmentId: EnvironmentId.make("env-a"),
            title: "Previous thread",
            threadId: ThreadId.make("thread-old"),
          },
        }),
      ),
      projected(7, userMessage(7, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT)),
      projected(8, userMessage(8, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`)),
      projected(9, userMessage(9, "Visible question")),
      projected(10, {
        ...itemFields(10, 9),
        title: "Thinking",
        type: "reasoning",
        text: "Internal chain of thought",
        streaming: false,
      }),
      projected(11, {
        ...itemFields(11, 9),
        title: "Run command",
        type: "command_execution",
        input: "export SECRET_KEY=abc",
        output: "ok",
        exitCode: 0,
      }),
      projected(12, {
        ...itemFields(12, 9),
        title: "Ask answer",
        type: "user_input_request",
        requestId,
        questions: [],
        questionAnswer: {
          requestId,
          answers: {},
          attachmentsByQuestionId: {},
        },
      }),
      projected(
        13,
        userMessage(13, "Folded answer", {
          runId: RunId.make("run-9"),
          messageId: MessageId.make("async-answer:req-1"),
        }),
      ),
      projected(14, assistantMessage(14, "", { status: "cancelled" })),
      projected(15, assistantMessage(15, "Visible answer")),
    ];

    const result = formatThreadMarkdown({ title: "Clean export", items, runs });
    expect(result.messageCount).toBe(2);
    expect(result.markdown).toBe(
      "# Clean export\n\n## You\n\nVisible question\n\n## Assistant\n\nVisible answer\n",
    );
  });

  it("uses guest text and strips internal envelopes without touching fenced XML examples", () => {
    const items: OrchestrationV2ProjectedTurnItem[] = [
      projected(
        0,
        userMessage(0, "[Guest Alice] internal wrapper", {
          context: {
            version: 1,
            records: [],
            guest: {
              guestMessageId: GuestMessageId.make("gm-1"),
              name: "Alice",
              text: "Hello from guest",
            },
          },
        }),
      ),
      projected(
        1,
        userMessage(
          1,
          'Check [report.md](che-context://v1/file/ctx_1) and [docs](https://example.com/docs).\n\n<che_context version="1">\n<context kind="file" id="ctx_1">\nsecret_path: /tmp/x\n</context>\n</che_context>',
        ),
      ),
      projected(
        2,
        assistantMessage(
          2,
          'Example XML stays:\n\n```xml\n<che_context version="1">\n<context kind="file" id="demo"/>\n</che_context>\n```',
        ),
      ),
    ];

    const result = formatThreadMarkdown({ title: "Envelopes", items });
    expect(result.markdown).toContain("## Guest\n\nHello from guest");
    expect(result.markdown).not.toContain("internal wrapper");
    expect(result.markdown).toContain("Check report.md and [docs](https://example.com/docs).");
    expect(result.markdown).not.toContain("che-context://");
    expect(result.markdown).not.toContain("secret_path");
    expect(result.markdown).toContain('```xml\n<che_context version="1">');
  });

  it("redacts credential-bearing URLs, pairing links, and data URLs", () => {
    const items: OrchestrationV2ProjectedTurnItem[] = [
      projected(
        0,
        userMessage(
          0,
          "See https://user:pass@example.com/api?page=2&token=secret123&api_key=abc#id_token=xyz.",
        ),
      ),
      projected(
        1,
        assistantMessage(
          1,
          "Pair checode://pair?pairingUrl=https%3A%2F%2Fhost%2Fpair%3Ftoken%3Dabc and https://app.checode.dev/pair?host=https%3A%2F%2Fhost#token=PAIR and ![img](data:image/png;base64,AAAA).",
        ),
      ),
    ];

    const result = formatThreadMarkdown({
      title: "https://host.test/?%74oken=private-title",
      items,
    });
    expect(result.fileName).not.toContain("private-title");
    expect(result.markdown).not.toContain("private-title");
    expect(result.redactedLinkCount).toBe(5);
    expect(result.markdown).toContain(
      "https://[REDACTED]@example.com/api?page=2&token=[REDACTED]&api_key=[REDACTED]#id_token=[REDACTED].",
    );
    expect(result.markdown).toContain("[redacted pairing link]");
    expect(result.markdown).toContain("#token=[REDACTED]");
    expect(result.markdown).toContain("[redacted data URL]");
    expect(result.markdown).not.toContain("secret123");
    expect(result.markdown).not.toContain("user:pass");
    expect(result.markdown).not.toContain("PAIR");
    expect(result.markdown).not.toContain("AAAA");
  });

  it("adds an explicit partial notice when scope is loaded and counts omitted messages", () => {
    const result = formatThreadMarkdown({
      title: "Partial",
      scope: "loaded",
      items: [
        projected(0, assistantMessage(0, "", { textOmitted: true })),
        projected(1, userMessage(1, "Still here")),
      ],
    });
    expect(result.omittedMessageCount).toBe(1);
    expect(result.messageCount).toBe(1);
    expect(result.markdown).toContain("Partial export.");
    expect(result.markdown).toContain("## You\n\nStill here");
  });

  it("sanitizes filenames safely across platforms and Unicode code points", () => {
    expect(sanitizeThreadExportFileName("Fix: the build / again")).toBe("Fix the build again.md");
    expect(sanitizeThreadExportFileName("   ")).toBe("Conversation.md");
    expect(sanitizeThreadExportFileName("..hidden..")).toBe("hidden.md");
    expect(sanitizeThreadExportFileName("CON")).toBe("CON-export.md");
    expect(sanitizeThreadExportFileName("对话：一\n二")).toBe("对话：一 二.md");
    expect(sanitizeThreadExportFileName("长".repeat(90))).toBe(`${"长".repeat(80)}.md`);
  });

  it("detects incomplete history from pagination, gaps, deferred turns, and omitted messages", () => {
    const plain = [projected(0, userMessage(0, "Hello"))];
    expect(hasIncompleteThreadHistory({ items: plain })).toBe(false);
    expect(
      hasIncompleteThreadHistory({
        items: plain,
        history: { hasMoreHistory: true, gaps: [] },
      }),
    ).toBe(true);
    expect(
      hasIncompleteThreadHistory({
        items: plain,
        history: {
          hasMoreHistory: false,
          gaps: [{ seamItemId: "s1", ordinal: 1, afterOrdinal: 0, cursor: "c1" }],
        },
      }),
    ).toBe(true);
    expect(
      hasIncompleteThreadHistory({
        items: [projected(0, assistantMessage(0, "", { textOmitted: true }))],
      }),
    ).toBe(true);
    expect(
      hasIncompleteThreadHistory({
        items: [
          projected(0, {
            ...itemFields(0),
            title: "Thinking",
            type: "reasoning",
            text: "",
            textOmitted: true,
            streaming: false,
          }),
        ],
      }),
    ).toBe(false);
    expect(
      hasIncompleteThreadHistory({
        items: [
          projected(0, {
            ...userMessage(0, "Hi"),
            deferredWork: { cursor: "cur", deferredTurn: true, itemCount: 1, lastOrdinal: 2 },
          }),
        ],
      }),
    ).toBe(true);
  });

  it("asks before exporting a partial history and drops late results after a permission or thread change", async () => {
    const recent = projected(1, assistantMessage(1, "Recent reply"));
    const history = [projected(0, userMessage(0, "Earlier question")), recent];
    const input: Parameters<typeof prepareThreadMarkdown>[0] = {
      title: "Saved thread",
      threadId: THREAD_ID,
      resolve: mFallback,
      canRead: () => true,
      readSnapshot: () => ({ items: [recent], history: { hasMoreHistory: true } }),
      fetchTranscript: async () =>
        AsyncResult.success({
          title: "Saved thread",
          threadId: THREAD_ID,
          items: history,
          updatedAt: NOW,
        }),
      confirmPartial: async () => {
        throw new Error("Unexpected prompt for complete history");
      },
      onError: (message) => {
        throw new Error(message);
      },
    };
    const complete = await prepareThreadMarkdown(input);
    expect(complete?.messageCount).toBe(2);
    expect(complete?.scope).toBe("full");
    const local = await prepareThreadMarkdown({
      ...input,
      readSnapshot: () => ({ items: history, history: { hasMoreHistory: false } }),
      fetchTranscript: async () => {
        throw new Error("Reloaded a complete conversation");
      },
    });
    expect(local?.markdown).toBe(complete?.markdown);

    const offline: typeof input = {
      ...input,
      fetchTranscript: async () => AsyncResult.failure(Cause.fail(new Error("Offline"))),
    };
    expect(
      await prepareThreadMarkdown({ ...offline, confirmPartial: async () => false }),
    ).toBeNull();
    const partial = await prepareThreadMarkdown({ ...offline, confirmPartial: async () => true });
    expect(partial?.messageCount).toBe(1);
    expect(partial?.markdown).toContain("Partial export.");
    expect(partial?.markdown).not.toContain("Earlier question");

    let granted = true;
    const revoked = await prepareThreadMarkdown({
      ...input,
      canRead: () => granted,
      fetchTranscript: () => {
        granted = false;
        return input.fetchTranscript();
      },
    });
    expect(revoked).toBeNull();
    const controller = new AbortController();
    const departed = await prepareThreadMarkdown({
      ...offline,
      signal: controller.signal,
      confirmPartial: async () => {
        controller.abort();
        return true;
      },
    });
    expect(departed).toBeNull();
  });
});
