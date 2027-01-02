import {
  EventId,
  OrchestrationV2RpcSchemas,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import { describe, expect, it } from "vite-plus/test";
import { projectDomainEventForWire } from "./WireProjection.ts";

const OUTPUT_BYTES = 8_192;
const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread-perf");
const encodeItem = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2RpcSchemas.subscribeThread.output),
);
const chunkBytes = (value: OrchestrationV2ThreadStreamItem) =>
  Buffer.byteLength(
    JSON.stringify({
      _tag: "Chunk",
      requestId: 0,
      values: [encodeItem(value)],
    } satisfies RpcMessage.ResponseChunkEncoded),
    "utf8",
  );

describe("thread transport payload budget", () => {
  it("omits command output from a live event without mutating persisted source data", () => {
    const sourceItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make("item-0"),
      type: "command_execution",
      threadId: THREAD_ID,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed",
      title: "Command 0",
      input: "cmd-0",
      output: "x".repeat(OUTPUT_BYTES),
      exitCode: 0,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    };
    const sourceEvent = {
      id: EventId.make("event-item-0"),
      type: "turn-item.updated" as const,
      threadId: THREAD_ID,
      occurredAt: NOW,
      payload: sourceItem,
    };
    const projectedEvent = projectDomainEventForWire(sourceEvent);
    const rawBytes = chunkBytes({ kind: "event", sequence: 1, event: sourceEvent });
    const projectedBytes = chunkBytes({ kind: "event", sequence: 1, event: projectedEvent });
    expect(rawBytes).toBe(8_790);
    expect(projectedBytes).toBeLessThanOrEqual(1_024);
    expect(projectedBytes / rawBytes).toBeLessThanOrEqual(0.1);
    expect(sourceItem).toHaveProperty("output", "x".repeat(OUTPUT_BYTES));
    expect(projectedEvent.payload).not.toHaveProperty("output");
  });
});
