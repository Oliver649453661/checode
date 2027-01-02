import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect } from "vite-plus/test";
import {
  makeLiveStreamBudget,
  replayAndBufferProjectedLiveEvents,
  type RetainedLiveItem,
} from "./LiveStreamBudget.ts";

type Event = { readonly sequence: number; readonly text: string; readonly threadId?: string };

describe("LiveStreamBudget", () => {
  it.effect(
    "retains unacked items on close, enforces limits, and tracks exact JSON byte size",
    () =>
      Effect.gen(function* () {
        const budget = yield* makeLiveStreamBudget({ maxItems: 3 });
        const queue = yield* Queue.unbounded<RetainedLiveItem<{ text: string }>>();
        const sourceClosed = yield* Deferred.make<void>();
        yield* Queue.offerAll(queue, [
          yield* budget.retain({ text: "1" }),
          yield* budget.retain({ text: "2" }),
          yield* budget.retain({ text: "3" }),
        ]);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const pull = yield* Stream.toPull(
              budget.deliver(
                Stream.fromQueue(queue).pipe(
                  Stream.rechunk(1),
                  Stream.ensuring(Deferred.succeed(sourceClosed, undefined)),
                ),
              ),
            );
            expect(yield* pull).toEqual([{ text: "1" }]);
            expect((yield* budget.retain({ text: "4" }).pipe(Effect.result))._tag).toBe("Failure");
            yield* Deferred.await(sourceClosed);
            yield* budget.closed;
            expect((yield* budget.usage).retainedItems).toBe(1);
          }),
        );
        expect(yield* budget.usage).toEqual({ retainedItems: 0, retainedSerializedBytes: 0 });

        const byteBudget = yield* makeLiveStreamBudget({ maxItems: 5, maxSerializedBytes: 10_000 });
        const envelope = {
          kind: "event" as const,
          sequence: 1234,
          event: { id: "e1", text: 'café 🚀 "x"' },
        };
        const retained = yield* byteBudget.retain(envelope);
        expect(retained.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(envelope)));
        byteBudget.release([retained]);
        expect(yield* byteBudget.usage).toEqual({ retainedItems: 0, retainedSerializedBytes: 0 });
      }),
  );
});

describe("replayAndBufferProjectedLiveEvents", () => {
  it.effect.each(["items", "bytes"] as const)(
    "replays the undelivered tail after a %s overflow without loss or duplication",
    (limit) =>
      Effect.gen(function* () {
        const pubsub = yield* PubSub.unbounded<Event>();
        const subscribed = yield* Deferred.make<PubSub.Subscription<Event>>();
        const events = [
          { sequence: 1, text: "one" },
          { sequence: 2, text: "two" },
          { sequence: 3, text: "three" },
        ];
        const limits = limit === "items" ? { maxItems: 1 } : { maxSerializedBytes: 40 };
        const pull = yield* Stream.toPull(
          replayAndBufferProjectedLiveEvents(
            {
              project: (e: Event) => e,
              subscribe: PubSub.subscribe(pubsub).pipe(
                Effect.tap((sub) => Deferred.succeed(subscribed, sub)),
              ),
              latestSequence: Effect.succeed(1),
              replay: () => Stream.succeed(events[0]!),
            },
            limits,
          ),
        );
        const received = [...(yield* pull)];
        yield* PubSub.publishAll(pubsub, events.slice(1));
        yield* (yield* Deferred.await(subscribed)).shutdownHook.await;
        const overflow = yield* pull.pipe(Effect.result);
        expect(overflow._tag === "Failure" && overflow.failure._tag).toBe("LiveStreamBufferError");

        const afterSequence = received.at(-1)!.sequence;
        const resumed = yield* replayAndBufferProjectedLiveEvents(
          {
            project: (e: Event) => e,
            subscribe: PubSub.subscribe(pubsub),
            afterSequence,
            latestSequence: Effect.succeed(3),
            replay: (through) =>
              Stream.fromIterable(
                events.filter((e) => e.sequence > afterSequence && e.sequence <= through),
              ),
          },
          limits,
        ).pipe(Stream.take(2), Stream.runCollect);
        expect([...received, ...resumed]).toEqual(events);
      }),
  );

  it.effect(
    "replays pages larger than buffer limits, filters before buffering, and deduplicates overlap",
    () =>
      Effect.gen(function* () {
        const pubsub = yield* PubSub.unbounded<Event>();
        const page = Array.from({ length: 20 }, (_, i) => ({ sequence: i + 1, text: "h" }));
        expect(
          yield* replayAndBufferProjectedLiveEvents(
            {
              project: (e: Event) => e,
              subscribe: PubSub.subscribe(pubsub),
              latestSequence: Effect.succeed(20),
              replay: () => Stream.fromIterable(page),
            },
            { maxItems: 2, maxSerializedBytes: 100 },
          ).pipe(Stream.take(20), Stream.runCollect),
        ).toEqual(page);

        const started = yield* Deferred.make<void>();
        const highWater = yield* Deferred.make<number>();
        const first = { sequence: 1, text: "first", threadId: "selected" };
        const overlap = { sequence: 2, text: "overlap", threadId: "selected" };
        const last = { sequence: 10, text: "last", threadId: "selected" };
        const reader = yield* replayAndBufferProjectedLiveEvents(
          {
            project: (e: Event) => e,
            subscribe: PubSub.subscribe(pubsub),
            latestSequence: Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(highWater)),
            ),
            replay: () =>
              Stream.make({ sequence: 0, text: "skip", threadId: "other" }, first, overlap),
            filter: (e) => e.threadId === "selected",
          },
          { maxItems: 4 },
        ).pipe(Stream.take(3), Stream.runCollect, Effect.forkScoped);
        yield* Deferred.await(started);
        yield* PubSub.publishAll(pubsub, [
          overlap,
          ...Array.from({ length: 6 }, (_, i) => ({
            sequence: i + 3,
            text: "skip",
            threadId: "other",
          })),
          last,
        ]);
        yield* Deferred.succeed(highWater, 2);
        expect(yield* Fiber.join(reader)).toEqual([first, overlap, last]);
      }),
  );
});
