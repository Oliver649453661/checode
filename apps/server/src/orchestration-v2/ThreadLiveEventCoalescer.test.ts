import { it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import { applyOrchestrationV2ProjectionEvent } from "../../../../packages/client-runtime/src/state/orchestrationV2Projection.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import {
  coalesceLiveUpdatedEvents,
  coalesceThreadLiveStream,
  makeThreadLiveEventCoalescer,
} from "./ThreadLiveEventCoalescer.ts";

type ThreadEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;
const threadId = ThreadId.make("thread-coalescer-test");
const runId = RunId.make("run-coalescer-test");
const now = DateTime.makeUnsafe("2026-01-01T00:00:01.000Z");
const instanceId = ProviderInstanceId.make("codex");

const tool = (seq: number, id = "call-edit", completed = false): ThreadEvent => ({
  kind: "event",
  sequence: seq,
  event: {
    id: EventId.make(`event-${seq}`),
    type: "turn-item.updated",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(id),
      type: "command_execution",
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: completed ? "completed" : "running",
      title: "Editing",
      startedAt: now,
      completedAt: completed ? now : null,
      updatedAt: now,
      input: "echo app.ts",
      output: `output-${seq}`,
    },
  },
});

const msg = (seq: number, text = "Still working", id?: string, streaming = false): ThreadEvent => ({
  kind: "event",
  sequence: seq,
  event: {
    id: EventId.make(`event-${seq}`),
    type: "message.updated",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: MessageId.make(id ?? `message-${seq}`),
      threadId,
      runId,
      nodeId: null,
      createdBy: "agent",
      creationSource: "provider",
      role: "assistant",
      text,
      attachments: [],
      streaming,
      createdAt: now,
      updatedAt: now,
    },
  },
});

const textItem = (
  seq: number,
  id: string,
  text: string,
  opts: {
    type?: "assistant_message" | "reasoning";
    status?: OrchestrationV2TurnItem["status"];
    streaming?: boolean;
    ordinal?: number;
  } = {},
): ThreadEvent => ({
  kind: "event",
  sequence: seq,
  event: {
    id: EventId.make(`event-${seq}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id: TurnItemId.make(id),
      type: opts.type ?? "assistant_message",
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: opts.ordinal ?? 0,
      status: opts.status ?? "running",
      title: "Text",
      startedAt: now,
      completedAt: opts.status === "completed" ? now : null,
      updatedAt: now,
      messageId: MessageId.make("message"),
      text,
      streaming: opts.streaming ?? true,
    },
  },
});

describe("ThreadLiveEventCoalescer", () => {
  it.effect.each(["items", "bytes"] as const)(
    "replaces superseded tool output before charging %s budget",
    (limit) =>
      Effect.gen(function* () {
        const updates = Array.from({ length: 1_100 }, (_, i) => tool(i + 1));
        const latest = updates.at(-1)!;
        const coalescer = yield* makeThreadLiveEventCoalescer(
          limit === "items"
            ? { maxItems: 1 }
            : { maxSerializedBytes: Buffer.byteLength(JSON.stringify(latest)) },
        );
        yield* coalescer.offerAll(updates);
        expect((yield* coalescer.usage).retainedItems).toBe(1);
        yield* coalescer.end;
        expect(yield* Stream.runCollect(coalescer.stream)).toEqual([latest]);
      }),
  );

  it("preserves identity switches and completion boundaries", () => {
    expect(
      coalesceLiveUpdatedEvents([tool(1, "a"), tool(2, "b"), tool(3, "a")]).map((e) => e.sequence),
    ).toEqual([1, 2, 3]);
    expect(
      coalesceLiveUpdatedEvents([tool(1), tool(2), tool(3, "call-edit", true), tool(4)]).map(
        (e) => e.sequence,
      ),
    ).toEqual([2, 3, 4]);
    const textSeq = [
      msg(1, "a", "m-a", true),
      textItem(2, "i-a", "a"),
      msg(3, "b", "m-b", true),
      textItem(4, "i-b", "b"),
    ];
    expect(coalesceLiveUpdatedEvents(textSeq)).toEqual(textSeq);
  });

  it.effect(
    "preserves turn-item insertion and partial timeline state across survivor cursors",
    () =>
      Effect.gen(function* () {
        const events = [
          textItem(1, "a", "A", { type: "reasoning", ordinal: 1 }),
          textItem(2, "b", "B", { type: "reasoning", ordinal: 2 }),
          textItem(3, "a", "AA", { type: "reasoning", ordinal: 1 }),
          textItem(4, "a", "Final A", {
            type: "reasoning",
            ordinal: 1,
            status: "completed",
            streaming: false,
          }),
          textItem(5, "b", "Final B", {
            type: "reasoning",
            ordinal: 2,
            status: "completed",
            streaming: false,
          }),
        ];
        const base = ProjectionStore.emptyProjection({
          id: EventId.make("ev:t"),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project-reducer"),
            title: "Reducer",
            providerInstanceId: instanceId,
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
        const apply = (inputs: ReadonlyArray<ThreadEvent>, partialTimeline: boolean) => {
          let projection = base;
          let latestLocalTurnOrdinal = 0;
          for (const { event } of inputs) {
            const next = applyOrchestrationV2ProjectionEvent(projection, event, {
              partialTimeline,
              latestLocalTurnOrdinal,
            });
            if (next === null || next === projection) continue;
            projection = next;
            if (partialTimeline && event.type === "turn-item.updated") {
              latestLocalTurnOrdinal = Math.max(latestLocalTurnOrdinal, event.payload.ordinal);
            }
          }
          return projection;
        };
        const survivors = yield* Stream.fromIterable(events).pipe(
          coalesceThreadLiveStream,
          Stream.filter((input): input is ThreadEvent => input.kind === "event"),
          Stream.runCollect,
        );
        for (const partialTimeline of [true, false]) {
          const expected = apply(events, partialTimeline);
          expect(apply(survivors, partialTimeline)).toEqual(expected);
          for (const [index, survivor] of survivors.entries()) {
            const replay = yield* Stream.fromIterable(
              events.filter((e) => e.sequence > survivor.sequence),
            ).pipe(
              coalesceThreadLiveStream,
              Stream.filter((input): input is ThreadEvent => input.kind === "event"),
              Stream.runCollect,
            );
            expect(apply([...survivors.slice(0, index + 1), ...replay], partialTimeline)).toEqual(
              expected,
            );
          }
        }
      }),
  );

  it.effect("keeps unacknowledged batches charged and propagates upstream errors", () =>
    Effect.gen(function* () {
      const coalescer = yield* makeThreadLiveEventCoalescer({ maxItems: 3 });
      const first = msg(1, "é".repeat(1_024));
      yield* coalescer.offer(first);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* yield* Stream.toPull(coalescer.stream);
          yield* coalescer.offer(msg(2));
          yield* coalescer.offer(tool(3));
          expect(
            (yield* coalescer.offer(tool(4, "call-edit", true)).pipe(Effect.result))._tag,
          ).toBe("Failure");
          yield* coalescer.closed;
          expect(yield* coalescer.usage).toEqual({
            retainedItems: 1,
            retainedSerializedBytes: Buffer.byteLength(JSON.stringify(first)),
          });
        }),
      );
      expect(yield* coalescer.usage).toEqual({ retainedItems: 0, retainedSerializedBytes: 0 });
      expect(
        (yield* Stream.fail("stop").pipe(
          coalesceThreadLiveStream,
          Stream.runCollect,
          Effect.result,
        ))._tag,
      ).toBe("Failure");
    }),
  );
});
