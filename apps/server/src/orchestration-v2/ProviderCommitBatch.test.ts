import { assert, it } from "@effect/vitest";
import { MessageId, ProviderDriverKind, ProviderTurnId, ThreadId } from "@cheche/contracts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as KeyedLock from "@cheche/shared/KeyedLock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderCommitBatch from "./ProviderCommitBatch.ts";

const driver = ProviderDriverKind.make("codex");
const now = DateTime.makeUnsafe("2026-11-03T00:00:00Z");

const snapshot = (
  id: string,
  text: string,
  threadId = "single-thread",
): ProviderAdapter.ProviderAdapterV2Event => ({
  type: "message.updated",
  driver,
  message: {
    id: MessageId.make(id),
    threadId: ThreadId.make(threadId),
    runId: null,
    nodeId: null,
    createdBy: "agent",
    creationSource: "provider",
    role: "assistant",
    text,
    attachments: [],
    streaming: true,
    createdAt: now,
    updatedAt: now,
  },
});
const event = (index: number, text = `delta:${index}`) => snapshot(`message:${index}`, text);
const control: ProviderAdapter.ProviderAdapterV2Event = {
  type: "background_work.updated",
  driver,
  providerTurnId: ProviderTurnId.make("turn"),
  pending: false,
};

const blockFirstCommit = Effect.gen(function* () {
  const started = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let first = true;
  return {
    started,
    release,
    block: Effect.gen(function* () {
      if (!first) return;
      first = false;
      yield* Deferred.succeed(started, undefined);
      yield* Deferred.await(release);
    }),
  };
});

const recordBatches = Effect.fn("test.recordProviderBatches")(function* (
  beforeCommit: Effect.Effect<void> = Effect.void,
  isViewed?: (threadId: string) => boolean,
) {
  const output = yield* Queue.unbounded<ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>>();
  let current: ProviderAdapter.ProviderAdapterV2Event[] = [];
  const coordinator = yield* ProviderCommitBatch.make(
    (work) =>
      Effect.gen(function* () {
        yield* beforeCommit;
        current = [];
        yield* work;
        if (current.length > 0) yield* Queue.offer(output, current);
      }),
    true,
    undefined,
    isViewed,
  );
  const process = (raw: ProviderAdapter.ProviderAdapterV2Event) =>
    raw.type === "background_work.updated"
      ? Queue.offer(output, [raw]).pipe(Effect.asVoid)
      : Effect.sync(() => {
          current.push(raw);
        });
  return { ...coordinator, process, output };
});

it.effect("bounds transactions by count and bytes", () =>
  Effect.gen(function* () {
    for (const events of [
      Array.from({ length: 129 }, (_, index) => event(index)),
      [event(0, "x".repeat(600_000)), event(1, "y".repeat(600_000)), event(2)],
    ]) {
      const recorder = yield* recordBatches();
      const pulled = yield* Deferred.make<void>();
      let arrivals = 0;
      const consumer = yield* recorder
        .consume(
          Stream.fromArray(events).pipe(
            Stream.tap(() =>
              ++arrivals === events.length ? Deferred.succeed(pulled, undefined) : Effect.void,
            ),
          ),
          recorder.process,
          Effect.succeed(false),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);
      yield* recorder.barrier(Effect.void);
      yield* Fiber.join(consumer);
      const batches = yield* Queue.takeAll(recorder.output);
      assert.isTrue(batches.every((batch) => batch.length <= 64));
      assert.isTrue(
        batches.every(
          (batch) =>
            batch.length === 1 ||
            batch.reduce((bytes, raw) => bytes + Buffer.byteLength(JSON.stringify(raw)), 0) <=
              1024 * 1024,
        ),
      );
      assert.deepEqual(batches.flat(), events);
    }
  }),
);

it.effect.each(["job", "commit"] as const)(
  "isolates a %s failure at its transaction boundary",
  (mode) =>
    Effect.gen(function* () {
      const coordinator = yield* ProviderCommitBatch.make(
        (work) =>
          mode === "commit"
            ? work.pipe(
                Effect.andThen(
                  Effect.fail(new ProviderCommitBatch.CommitBatchError({ cause: "COMMIT failed" })),
                ),
              )
            : work,
        true,
      );
      const inputs = yield* Effect.forEach([0, 1], () =>
        Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>(),
      );
      const consumers = yield* Effect.forEach(inputs, (input, index) =>
        coordinator
          .consume(
            Stream.fromQueue(input),
            () => (mode === "job" && index === 1 ? Effect.fail("invalid update") : Effect.void),
            Effect.succeed(true),
          )
          .pipe(Effect.exit, Effect.forkScoped({ startImmediately: true })),
      );
      for (const input of inputs) yield* Queue.offer(input, event(0));
      yield* TestClock.adjust(0);
      yield* coordinator.barrier(Effect.void);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(consumers[1]!)));
      if (mode === "commit") assert.isTrue(Exit.isFailure(yield* Fiber.join(consumers[0]!)));
      else {
        yield* Queue.offer(inputs[0]!, control);
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(consumers[0]!)));
      }
      assert.equal(yield* coordinator.barrier(Effect.succeed("recovered")), "recovered");
    }),
);

it.effect("lets a command holding the thread lock commit while a control waits on it", () =>
  Effect.gen(function* () {
    const coordinator = yield* ProviderCommitBatch.make((work) => work, true);
    const locks = yield* KeyedLock.make<ThreadId>();
    const threadId = ThreadId.make("locked-thread");
    const held = yield* Deferred.make<void>();
    const waiting = yield* Deferred.make<void>();
    const committed = yield* Deferred.make<void>();
    const command = yield* locks
      .withLock(
        threadId,
        Deferred.succeed(held, undefined).pipe(
          Effect.andThen(Deferred.await(waiting)),
          Effect.andThen(coordinator.barrier(Deferred.succeed(committed, undefined))),
        ),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(held);
    const consumer = yield* coordinator
      .consume(
        Stream.make(control),
        () =>
          Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(locks.withLock(threadId, Effect.void)),
          ),
        Effect.succeed(true),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(waiting);
    yield* TestClock.adjust(0);
    assert.isTrue(yield* Deferred.isDone(committed));
    yield* Fiber.join(command);
    yield* Fiber.join(consumer);
  }),
);

it.effect(
  "coalesces superseded snapshots and orders backlog by focus, finishing, main, subagent",
  () =>
    Effect.gen(function* () {
      const writer = yield* blockFirstCommit;
      const recorder = yield* recordBatches(writer.block, (threadId) => threadId === "focused");
      const leading = yield* recorder
        .consume(Stream.make(event(-1)), recorder.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(writer.started);

      const keys = ["a", "b", "a", "b", "c", "a", "b"];
      const snaps = keys.map((key, i) => snapshot(key, `${key}:${i}`));
      const pulled = yield* Deferred.make<void>();
      const coalescedConsumer = yield* recorder
        .consume(
          Stream.fromIterable(snaps).pipe(
            Stream.tap((raw) =>
              raw === snaps.at(-1) ? Deferred.succeed(pulled, undefined) : Effect.void,
            ),
          ),
          recorder.process,
          Effect.succeed(false),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(pulled);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(writer.release, undefined);
      yield* Fiber.join(leading);
      yield* Fiber.join(coalescedConsumer);
      assert.deepEqual(yield* Queue.takeAll(recorder.output), [
        [event(-1)],
        [0, 2, 3, 4, 5, 6].map((i) => snaps[i]!),
      ]);

      const writer2 = yield* blockFirstCommit;
      const recorder2 = yield* recordBatches(writer2.block, (threadId) => threadId === "focused");
      const leading2 = yield* recorder2
        .consume(Stream.make(event(-1)), recorder2.process, Effect.succeed(false))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(writer2.started);
      const streams = [
        { name: "subagent", delegated: true, finishing: false },
        { name: "main", delegated: false, finishing: false },
        { name: "finishing", delegated: false, finishing: true },
        { name: "focused", delegated: false, finishing: false },
      ];
      const pulled2 = yield* Deferred.make<void>();
      let arrivals = 0;
      const consumers = yield* Effect.forEach(streams, ({ name, delegated, finishing }) =>
        recorder2
          .consume(
            Stream.concat(
              Stream.make(snapshot(name, name, name), ...(finishing ? [control] : [])),
              Stream.never,
            ).pipe(
              Stream.tap(() =>
                ++arrivals === streams.length + 1
                  ? Deferred.succeed(pulled2, undefined)
                  : Effect.void,
              ),
            ),
            recorder2.process,
            Effect.succeed(false),
            Effect.succeed(true),
            { threadId: name, delegated },
          )
          .pipe(Effect.forkScoped({ startImmediately: true })),
      );
      yield* Deferred.await(pulled2);
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(writer2.release, undefined);
      yield* Fiber.join(leading2);
      const outputs = yield* Queue.takeN(recorder2.output, 3);
      yield* Effect.forEach(consumers, Fiber.interrupt, { discard: true });
      assert.deepEqual(Array.from(outputs), [
        [event(-1)],
        ["focused", "finishing", "main", "subagent"].map((name) => snapshot(name, name, name)),
        [control],
      ]);
    }),
);

it.effect.each(["failure", "stop"] as const)(
  "flushes the prefix and respects a source %s barrier",
  (mode) =>
    Effect.gen(function* () {
      const seen: ProviderAdapter.ProviderAdapterV2Event[] = [];
      const coordinator = yield* ProviderCommitBatch.make((work) => work, true);
      const source =
        mode === "failure"
          ? Stream.concat(Stream.make(event(1), event(2)), Stream.fail("provider failed"))
          : Stream.make(event(1), control, event(2));
      const exit = yield* coordinator
        .consume(
          source,
          (raw) => Effect.sync(() => void seen.push(raw)),
          Effect.succeed(mode === "stop"),
        )
        .pipe(Effect.exit);
      assert.deepEqual(seen, mode === "failure" ? [event(1), event(2)] : [event(1), control]);
      assert.equal(Exit.isFailure(exit), mode === "failure");
    }),
);
