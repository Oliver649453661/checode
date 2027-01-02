import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ContextHandoffId,
  EventId,
  MessageId,
  NodeId,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemJson,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
} from "@cheche/contracts";
import { restoreSubagentBodies } from "@cheche/shared/orchestrationV2DedupedBodies";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import { threadShellFromProjection } from "./ProjectionStore.ts";
import { coalesceLiveUpdatedEvents } from "./ThreadLiveEventCoalescer.ts";
import {
  compactHistoryPageForWire,
  compactThreadStreamItemForWire,
  isToolOutputExpired,
  makeLiveBodyDeduper,
  projectDomainEventForWire,
  projectThreadProjectionForWire,
  projectTurnItemForDetail,
  projectTurnItemForWire,
} from "./WireProjection.ts";

const decodeTurnItem = Schema.decodeUnknownSync(OrchestrationV2TurnItem);
const encodeTurnItemJson = Schema.encodeSync(OrchestrationV2TurnItemJson);
const decodeTurnItemJson = Schema.decodeUnknownSync(OrchestrationV2TurnItemJson);
const at = DateTime.makeUnsafe("2026-08-13T00:00:00.000Z");

const base = {
  id: TurnItemId.make("tool-1"),
  type: "dynamic_tool" as const,
  threadId: ThreadId.make("thread-1"),
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: "MCP tool",
  toolName: "mcp__github__fetch_pr",
  input: { pr: 42 },
  startedAt: at,
  completedAt: at,
  updatedAt: at,
};

const emptyProjection = (overrides: Record<string, unknown>): OrchestrationV2ThreadProjection =>
  ({
    thread: { id: base.threadId },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: at,
    ...overrides,
  }) as unknown as OrchestrationV2ThreadProjection;

describe("orchestration V2 wire projection", () => {
  it("keeps copied handoff transcripts out of activity items and live events", () => {
    const item = {
      ...base,
      type: "handoff" as const,
      contextHandoffId: ContextHandoffId.make("handoff:wire"),
      fromProviderThreadIds: [],
      toProviderThreadId: ProviderThreadId.make("target"),
      fromProviderInstanceIds: [],
      toProviderInstanceId: ProviderInstanceId.make("codex"),
      strategy: "full_thread_summary" as const,
      summary: "PRIVATE_HANDOFF_TRANSCRIPT",
    };
    const projected = projectTurnItemForWire(item);
    expect(projected).not.toHaveProperty("summary");
    expect(decodeTurnItem(projected)).toMatchObject({ contextHandoffId: item.contextHandoffId });
    const event = {
      id: EventId.make("handoff:wire"),
      type: "turn-item.updated" as const,
      threadId: base.threadId,
      occurredAt: at,
      payload: item,
    };
    expect(JSON.stringify(projectDomainEventForWire(event))).not.toContain(item.summary);
  });

  it("keeps transcript bodies out of shell rows", () => {
    const threadId = ThreadId.make("thread-shell-budget");
    const shell = threadShellFromProjection(
      emptyProjection({
        thread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-shell-budget"),
          title: "Shell payload budget",
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: null,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          activeProviderThreadId: null,
          createdAt: at,
          updatedAt: at,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          deletedAt: null,
        },
        messages: [
          {
            id: MessageId.make("message-shell"),
            role: "assistant",
            text: "x".repeat(1_000_000),
            updatedAt: at,
          },
        ],
      }),
    );
    expect(shell.latestVisibleMessage).toBeNull();
    expect(JSON.stringify(shell).length).toBeLessThan(2_000);
  });

  it("omits tool results while distinguishing expired outputs and bounding dynamic JSON bytes", () => {
    const expired = { ...base, outputExpired: true } satisfies OrchestrationV2TurnItem;
    expect(isToolOutputExpired(base)).toBe(false);
    expect(isToolOutputExpired(expired)).toBe(true);
    expect(projectTurnItemForWire(expired)).toEqual({ ...expired, outputOmitted: true });

    const withOutput = { ...base, output: { ok: true } } satisfies OrchestrationV2TurnItem;
    expect(projectTurnItemForWire(withOutput)).toEqual({ ...base, outputOmitted: true });

    const boundary = projectTurnItemForWire({
      ...base,
      input: { text: "a".repeat(149) + "😀" + "b".repeat(17_000) },
    });
    expect(boundary.type === "dynamic_tool" ? boundary.input : null).toEqual({
      summary: '{"text":"' + "a".repeat(149) + "…",
      truncated: true,
    });
    expect(projectTurnItemForWire({ ...base, input: '"'.repeat(8_191) }).type).toBe("dynamic_tool");
    expect(projectTurnItemForWire({ ...base, input: '"'.repeat(8_192) })).toMatchObject({
      input: { truncated: true },
    });
  });

  it("marks truncated command notices and strips screenshot bytes from detail output", () => {
    const notice = {
      ...base,
      type: "notification" as const,
      source: { kind: "command" as const },
      outcome: "completed" as const,
      summary: "Command finished",
      detail: `printf '${"é".repeat(20_000)}'`,
    } satisfies OrchestrationV2TurnItem;
    const projected = decodeTurnItem(
      decodeTurnItemJson(encodeTurnItemJson(projectTurnItemForWire(notice))),
    );
    expect(projected).toMatchObject({ detailTruncated: true });
    expect(projectTurnItemForDetail(notice)).toEqual(notice);

    const data = "A".repeat(600_000);
    const screenshot = {
      ...base,
      toolName: "mcp__che-code__device_screenshot",
      output: {
        content: [{ type: "image", source: { type: "base64", media_type: "image/png", data } }],
      },
    };
    const detail = projectTurnItemForDetail(screenshot);
    expect(detail).toMatchObject({
      output: { content: [{ type: "image", mimeType: "image/png" }] },
    });
    expect(JSON.stringify(detail)).not.toContain(data);

    const forged = projectTurnItemForDetail({
      ...base,
      toolName: "repro.chart",
      output: {
        cheMcpApp: { attachmentId: "app-html", server: "repro", tool: "chart", resourceUri: data },
        result: { content: [{ type: "text", text: "ok" }] },
      },
    });
    expect(
      JSON.stringify(forged.type === "dynamic_tool" ? forged.output : null).length,
    ).toBeLessThan(270_000);
  });

  it("keeps failure evidence without command output and trusts zero exit codes", () => {
    const item = {
      ...base,
      type: "command_execution" as const,
      input: "cat missing-file",
      output: "cat: missing-file: No such file or directory",
    };
    const projected = projectTurnItemForWire(item);
    expect(projected).not.toHaveProperty("output");
    expect(projected).toMatchObject({ outputIndicatesFailure: true });
    expect(projectTurnItemForWire({ ...item, output: "", exitCode: 2 })).toMatchObject({
      outputIndicatesFailure: true,
      exitCode: 2,
    });
    const zeroExit = projectTurnItemForWire({
      ...item,
      output: "logs/app.log:12: Error: ENOENT: no such file or directory",
      exitCode: 0,
    });
    expect(zeroExit).not.toHaveProperty("outputIndicatesFailure");
    expect(zeroExit).toMatchObject({ exitCode: 0, outputOmitted: true });
  });

  it("omits inline file bodies on wire while keeping identity, failed detail, and live result metadata", () => {
    const item = {
      ...base,
      type: "file_change" as const,
      fileName: "src/main.ts",
      additions: 3,
      deletions: 1,
      diffStr: "+new code",
      oldStr: "old code",
      newStr: "new code",
    };
    const projected = projectTurnItemForWire(item);
    expect(projected).not.toHaveProperty("diffStr");
    expect(projected).not.toHaveProperty("newStr");
    expect(projectTurnItemForDetail(item)).toMatchObject({ diffStr: "+new code" });
    expect(projectTurnItemForDetail(item)).not.toHaveProperty("newStr");
    const { diffStr: _diff, ...contentOnly } = item;
    expect(projectTurnItemForDetail(contentOnly)).toMatchObject({
      oldStr: "old code",
      newStr: "new code",
    });
    expect(
      projectTurnItemForWire({ ...item, status: "failed", diffStr: "String to replace not found" }),
    ).toMatchObject({ diffStr: "String to replace not found" });

    const event = {
      id: EventId.make("result-event"),
      type: "turn-item.updated" as const,
      threadId: base.threadId,
      occurredAt: at,
      payload: {
        ...base,
        output: {
          isError: true,
          structuredContent: {
            threadId: "child-thread",
            messageId: "message",
            text: "PRIVATE_BODY",
          },
          content: [{ type: "text", text: "PRIVATE_BODY" }],
        },
      },
    };
    const wireEvent = projectDomainEventForWire(event);
    expect(wireEvent.payload).toMatchObject({
      output: { isError: true, threadId: "child-thread", messageId: "message" },
    });
    expect(JSON.stringify(wireEvent)).not.toContain("PRIVATE_BODY");
  });
});

describe("live body deduper", () => {
  const messageId = MessageId.make("message-live");
  const event = (
    sequence: number,
    rest: Pick<OrchestrationV2DomainEvent, "type" | "payload">,
  ): Extract<OrchestrationV2ThreadStreamItem, { kind: "event" }> => ({
    kind: "event",
    sequence,
    event: {
      id: EventId.make(`event-${sequence}`),
      threadId: base.threadId,
      occurredAt: at,
      ...rest,
    } as OrchestrationV2DomainEvent,
  });
  const message = (sequence: number, text: string) =>
    event(sequence, {
      type: "message.updated",
      payload: {
        id: messageId,
        threadId: base.threadId,
        runId: null,
        nodeId: null,
        role: "assistant",
        text,
        attachments: [],
        streaming: true,
        createdBy: "agent",
        creationSource: "provider",
        createdAt: at,
        updatedAt: at,
      },
    });
  const reply = (sequence: number, text: string) =>
    event(sequence, {
      type: "turn-item.updated",
      payload: {
        ...base,
        status: "running",
        type: "assistant_message",
        messageId,
        text,
        streaming: true,
      },
    });
  const payloadOf = (item: OrchestrationV2ThreadStreamItem) =>
    item.kind === "event" ? item.event.payload : undefined;

  it("blanks duplicated replies after coalescing and keeps out-of-order replies intact", () => {
    const delivered = coalesceLiveUpdatedEvents([
      message(1, "a"),
      reply(2, "a"),
      message(3, "ab"),
      reply(4, "ab"),
    ]).map(makeLiveBodyDeduper());
    expect(
      delivered.map((item) => [item.kind === "event" && item.sequence, payloadOf(item)]),
    ).toEqual([
      [3, message(3, "ab").event.payload],
      [4, { ...reply(4, "ab").event.payload, text: "", textOmitted: true }],
    ]);
    const outOfOrder = reply(1, "a");
    expect([outOfOrder, message(2, "a")].map(makeLiveBodyDeduper())[0]).toBe(outOfOrder);
  });

  it("tracks matching message text-deltas and forgets tracked text on offset mismatch", () => {
    const matching = makeLiveBodyDeduper();
    const delta: OrchestrationV2ThreadStreamItem = {
      kind: "text-delta",
      sequence: 2,
      target: "message",
      id: messageId,
      offset: 3,
      chunk: "lo!",
      occurredAt: at,
      done: true,
    };
    const fallback = reply(3, "Hello!");
    expect(payloadOf([message(1, "Hel"), delta, fallback].map(matching)[2]!)).toMatchObject({
      text: "",
      textOmitted: true,
    });

    const mismatched = reply(3, "Hel");
    expect(
      [message(1, "Hel"), { ...delta, offset: 99 }, mismatched].map(makeLiveBodyDeduper())[2],
    ).toBe(mismatched);
  });

  it("caps a large checkpoint's files for the wire and still dedupes its item", () => {
    const files = Array.from({ length: 250 }, (_, index) => ({
      path: `vendor/file-${index}.ts`,
      kind: "modified",
      additions: 2,
      deletions: 1,
    }));
    const checkpointId = CheckpointId.make("checkpoint-large");
    const scopeId = CheckpointScopeId.make("scope-large");
    const dedupe = makeLiveBodyDeduper();
    const [record, card] = [
      event(1, {
        type: "checkpoint.captured",
        payload: {
          id: checkpointId,
          threadId: base.threadId,
          scopeId,
          runId: null,
          nodeId: NodeId.make("node-large"),
          parentCheckpointId: null,
          ordinalWithinScope: 1,
          appRunOrdinal: null,
          ref: CheckpointRef.make("refs/che/checkpoints/large"),
          status: "ready",
          files,
          capturedAt: at,
        },
      }),
      event(2, {
        type: "turn-item.updated",
        payload: { ...base, type: "checkpoint", checkpointId, scopeId, files },
      }),
    ].map((streamed) => dedupe({ ...streamed, event: projectDomainEventForWire(streamed.event) }));
    const filesTotal = { count: 250, additions: 500, deletions: 250 };
    expect(payloadOf(record!)).toMatchObject({ files: files.slice(0, 200), filesTotal });
    expect(payloadOf(card!)).toMatchObject({ files: [], filesOmitted: true, filesTotal });
  });
});

describe("compactItemBodies wire projection", () => {
  const { toolName: _toolName, input: _input, ...itemBase } = base;
  const subagentId = NodeId.make("node:subagent-compact");
  const checkpointId = CheckpointId.make("checkpoint-compact");
  const scopeId = CheckpointScopeId.make("scope-compact");
  const files = [
    { path: "src/a.ts", kind: "modified", additions: 12, deletions: 4 },
    { path: "src/b.ts", kind: "added", additions: 30, deletions: 0 },
  ];

  const makeReasoning = (
    text: string,
    overrides?: Partial<Extract<OrchestrationV2TurnItem, { type: "reasoning" }>>,
  ): Extract<OrchestrationV2TurnItem, { type: "reasoning" }> => ({
    ...itemBase,
    id: TurnItemId.make("reasoning-compact"),
    type: "reasoning",
    title: null,
    text,
    streaming: false,
    ...overrides,
  });

  const makeSubagentItem = (
    overrides?: Partial<Extract<OrchestrationV2TurnItem, { type: "subagent" }>>,
  ): Extract<OrchestrationV2TurnItem, { type: "subagent" }> => ({
    ...itemBase,
    id: TurnItemId.make("subagent-item-compact"),
    type: "subagent",
    subagentId,
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: null,
    title: "Audit cache",
    prompt: "Inspect the cache layer carefully. ".repeat(20),
    result: "Cache audit findings with full trace. ".repeat(20),
    ...overrides,
  });

  const makeSubagentRecord = (
    overrides?: Partial<OrchestrationV2Subagent>,
  ): OrchestrationV2Subagent => ({
    id: subagentId,
    threadId: base.threadId,
    runId: null,
    parentNodeId: NodeId.make("node:root"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: null,
    nativeTaskRef: null,
    prompt: "Inspect the cache layer carefully. ".repeat(20),
    title: "Audit cache",
    model: null,
    status: "completed",
    result: "Cache audit findings with full trace. ".repeat(20),
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    ...overrides,
  });

  const checkpointItem: Extract<OrchestrationV2TurnItem, { type: "checkpoint" }> = {
    ...itemBase,
    id: TurnItemId.make("checkpoint-item-compact"),
    type: "checkpoint",
    checkpointId,
    scopeId,
    files,
  };

  it("leaves legacy callers untouched and clips settled long reasoning surrogate-safely", () => {
    const emoji = `${"a".repeat(198)}😀${"b".repeat(80)}`;
    const reasoning = makeReasoning(emoji);
    expect(projectTurnItemForWire(reasoning)).toEqual(reasoning);
    const compacted = projectTurnItemForWire(reasoning, { compactItemBodies: true });
    expect(compacted).toMatchObject({ textOmitted: true, text: `${"a".repeat(198)}…` });
    expect(decodeTurnItem(compacted)).toEqual(compacted);
    expect(projectTurnItemForDetail(reasoning)).toMatchObject({ text: emoji });

    const running = makeReasoning(emoji, { status: "running", streaming: false });
    expect(projectTurnItemForWire(running, { compactItemBodies: true })).toBe(running);
  });

  it("compacts settled subagents with fallback previews while keeping active and failed results full", () => {
    const settled = makeSubagentItem();
    const compacted = projectTurnItemForWire(settled, { compactItemBodies: true });
    expect(compacted).toMatchObject({ prompt: "", promptOmitted: true, resultOmitted: true });

    const emptyResult = projectTurnItemForWire(makeSubagentItem({ result: null }), {
      compactItemBodies: true,
    });
    expect(emptyResult.type === "subagent" && emptyResult.prompt.length > 0).toBe(true);
    for (const activeStatus of ["pending", "running", "waiting", "idle"] as const) {
      const active = makeSubagentItem({ status: activeStatus });
      expect(projectTurnItemForWire(active, { compactItemBodies: true })).toEqual(active);
    }

    const failedError = `Unhandled rejection:\n${"at frame() src/worker.ts:42\n".repeat(30)}`;
    const failedItem = makeSubagentItem({ status: "failed", result: failedError });
    const failedRecord = makeSubagentRecord({ status: "failed", result: failedError });
    const projected = projectThreadProjectionForWire(
      emptyProjection({
        subagents: [failedRecord],
        turnItems: [failedItem],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local" as const,
            sourceThreadId: base.threadId,
            sourceItemId: failedItem.id,
            item: failedItem,
          },
        ],
      }),
      { compactItemBodies: true },
    );
    expect(projected.subagents[0]?.result).toBe(failedError);
    expect(projected.turnItems[0]).toMatchObject({ result: failedError });
    expect("resultOmitted" in projected.turnItems[0]!).toBe(false);
    const page = compactHistoryPageForWire({
      items: projected.visibleTurnItems,
      subagents: [failedRecord],
    });
    expect(page.subagents?.[0]?.result).toBe(failedError);
  });

  it("empties checkpoint item files with totals and round-trips live subagent compaction", () => {
    const record = {
      id: checkpointId,
      threadId: base.threadId,
      scopeId,
      runId: null,
      nodeId: NodeId.make("node:checkpoint"),
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: 1,
      ref: CheckpointRef.make("refs/che/checkpoints/compact"),
      status: "ready" as const,
      files,
      capturedAt: at,
    };
    const projected = projectThreadProjectionForWire(
      emptyProjection({
        subagents: [makeSubagentRecord()],
        turnItems: [checkpointItem],
        checkpoints: [record],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local" as const,
            sourceThreadId: base.threadId,
            sourceItemId: checkpointItem.id,
            item: checkpointItem,
          },
        ],
      }),
      { compactItemBodies: true },
    );
    expect(projected.checkpoints[0]?.files).toEqual(files);
    expect(projected.turnItems[0]).toMatchObject({
      files: [],
      filesOmitted: true,
      filesTotal: { count: 2, additions: 42, deletions: 4 },
    });

    const runningRecord = makeSubagentRecord({ status: "running", result: null });
    const settledRecord = makeSubagentRecord({ status: "completed" });
    const settledItem = makeSubagentItem({ status: "completed" });
    const dedupe = makeLiveBodyDeduper();
    const stream = (
      sequence: number,
      event:
        | { readonly type: "subagent.updated"; readonly payload: OrchestrationV2Subagent }
        | { readonly type: "turn-item.updated"; readonly payload: OrchestrationV2TurnItem },
    ) =>
      dedupe(
        compactThreadStreamItemForWire({
          kind: "event",
          sequence,
          event: {
            id: EventId.make(`live-${sequence}`),
            threadId: base.threadId,
            occurredAt: at,
            ...event,
          } as OrchestrationV2DomainEvent,
        }),
      );
    const first = stream(1, { type: "subagent.updated", payload: runningRecord });
    const second = stream(2, { type: "subagent.updated", payload: settledRecord });
    const third = stream(3, { type: "turn-item.updated", payload: settledItem });
    if (
      first.kind !== "event" ||
      first.event.type !== "subagent.updated" ||
      second.kind !== "event" ||
      second.event.type !== "subagent.updated" ||
      third.kind !== "event" ||
      third.event.type !== "turn-item.updated" ||
      third.event.payload.type !== "subagent"
    ) {
      throw new Error("Expected two subagent updates followed by a subagent turn item");
    }
    const clientSettled = restoreSubagentBodies(second.event.payload, first.event.payload);
    expect(clientSettled.prompt).toBe(runningRecord.prompt);
    expect(clientSettled.resultOmitted).toBe(true);
    expect(third.event.payload.result).toBeNull();
    expect(restoreSubagentBodies(third.event.payload, clientSettled).result).toBe(
      clientSettled.result,
    );
  });
});
