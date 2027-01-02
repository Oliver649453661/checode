import { assert, describe, it } from "@effect/vitest";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type TerminalAttachStreamEvent,
  TerminalAttachStreamEvent as TerminalAttachStreamEventSchema,
  WS_METHODS,
} from "@cheche/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Rpc, RpcGroup, RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";

import { terminalOutputStream, withOutputWindow } from "./OutputProtocol.ts";

describe("terminal output window", () => {
  const setupOutputWindow = (tag: string, ackWindow: number) =>
    Effect.gen(function* () {
      const group = RpcGroup.make(
        Rpc.make(tag, { success: TerminalAttachStreamEventSchema, stream: true }),
      );
      const output = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
      const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
      const protocol = yield* RpcServer.Protocol.make((write) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(receive, write);
          const serialization = yield* RpcSerialization.RpcSerialization;
          return {
            disconnects: yield* Queue.unbounded<number>(),
            send: (_clientId, response) => Queue.offer(responses, response),
            end: () => Effect.void,
            clientIds: Effect.succeed(new Set([0])),
            initialMessage: Effect.succeedNone,
            supportsAck: true,
            supportsTransferables: false,
            supportsSpanPropagation: false,
            supportsNotifications: true,
            codecFor: serialization.codecFor,
          };
        }),
      );
      yield* RpcServer.make(group).pipe(
        Effect.provide(group.toLayerHandler(tag, () => Stream.fromQueue(output))),
        Effect.provideService(
          RpcServer.Protocol,
          ackWindow === 1 ? withOutputWindow(protocol) : withOutputWindow(protocol, { ackWindow }),
        ),
        Effect.forkScoped,
      );
      const write = yield* Deferred.await(receive);
      yield* write(0, { _tag: "Request", id: "1", tag, payload: null, headers: [] });
      const send = (data: string) =>
        Queue.offer(output, outputEvent(data)).pipe(Effect.andThen(TestClock.adjust(0)));
      const receiveChunk = Effect.fnUntraced(function* (data: string) {
        assert.deepEqual(yield* Queue.take(responses), {
          _tag: "Chunk",
          requestId: "1",
          values: [outputEvent(data)],
        });
      });
      const blocked = Effect.gen(function* () {
        yield* TestClock.adjust(0);
        assert.equal(yield* Queue.size(responses), 0);
      });
      const ack = () => write(0, { _tag: "Ack", requestId: "1" });
      const interrupt = Effect.gen(function* () {
        yield* write(0, { _tag: "Interrupt", requestId: "1" });
        assert.equal((yield* Queue.take(responses))._tag, "Exit");
      });
      return { send, receiveChunk, blocked, ack, interrupt };
    });

  it.effect.each([
    { tag: WS_METHODS.terminalAttach, size: 1, limit: 8, ackWindow: 1, releasedPerAck: 1 },
    { tag: WS_METHODS.terminalAttach, size: 64 * 1024, limit: 1, ackWindow: 1, releasedPerAck: 1 },
    {
      tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      size: 64 * 1024,
      limit: 8,
      ackWindow: 1,
      releasedPerAck: 1,
    },
    {
      tag: WS_METHODS.subscribeTerminalMetadata,
      size: 1,
      limit: 1,
      ackWindow: 1,
      releasedPerAck: 1,
    },
    {
      tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      size: 1,
      limit: 8,
      ackWindow: 4,
      releasedPerAck: 4,
    },
    {
      tag: WS_METHODS.subscribeTerminalMetadata,
      size: 1,
      limit: 8,
      ackWindow: 4,
      releasedPerAck: 4,
    },
    { tag: WS_METHODS.terminalAttach, size: 1, limit: 8, ackWindow: 4, releasedPerAck: 1 },
  ] as const)(
    "limits $tag ($size bytes, ackWindow=$ackWindow) to $limit pending and releases $releasedPerAck per Ack",
    ({ tag, size, limit, ackWindow, releasedPerAck }) =>
      Effect.gen(function* () {
        const { send, receiveChunk, blocked, ack, interrupt } = yield* setupOutputWindow(
          tag,
          ackWindow,
        );
        let index = 0;
        const next = () => String(index++ % 10).repeat(size);
        const deliver = Effect.fnUntraced(function* (count: number) {
          for (let i = 0; i < count; i++) {
            const data = next();
            yield* send(data);
            yield* receiveChunk(data);
          }
        });
        yield* deliver(limit);
        for (let cycle = 0; cycle < (releasedPerAck > 1 ? 2 : 1); cycle++) {
          const data = next();
          yield* send(data);
          yield* blocked;
          yield* ack();
          yield* receiveChunk(data);
          yield* deliver(releasedPerAck - 1);
        }
        yield* send("j");
        yield* blocked;
        yield* interrupt;
      }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );

  it.effect.each([WS_METHODS.terminalAttach, WS_METHODS.terminalObserve] as const)(
    "preserves 64 KiB byte backpressure on %s across large chunks with a slow reader when ackWindow=4",
    (tag) =>
      Effect.gen(function* () {
        const { send, receiveChunk, blocked, ack, interrupt } = yield* setupOutputWindow(tag, 4);
        const deliver = Effect.fnUntraced(function* (data: string) {
          yield* send(data);
          yield* receiveChunk(data);
        });
        const large = (text: string) => text.repeat(40 * 1024);
        yield* deliver(large("a"));
        yield* deliver(large("b"));
        for (const data of [large("c"), large("d")]) {
          yield* send(data);
          yield* blocked;
          yield* ack();
          yield* receiveChunk(data);
        }
        yield* ack();
        yield* ack();
        // Acknowledging 32 KiB still leaves a full 64 KiB outstanding.
        yield* deliver("m".repeat(32 * 1024));
        yield* deliver("f".repeat(64 * 1024));
        const afterFull = "z".repeat(32 * 1024);
        yield* send(afterFull);
        yield* blocked;
        yield* ack();
        yield* blocked;
        yield* ack();
        yield* receiveChunk(afterFull);
        yield* interrupt;
      }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );
});

const outputEvent = (data: string, sequence?: number): TerminalAttachStreamEvent => ({
  type: "output",
  threadId: "thread-1",
  terminalId: "default",
  data,
  ...(sequence === undefined ? {} : { sequence }),
});

const snapshot = (history: string): TerminalAttachStreamEvent => ({
  type: "snapshot",
  snapshot: {
    threadId: "thread-1",
    terminalId: "default",
    cwd: "/repo",
    worktreePath: null,
    status: "running",
    pid: 1,
    history,
    exitCode: null,
    exitSignal: null,
    label: "bash",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
});

// Stands in for TerminalManager's fanout: listeners run in publish order and
// may release themselves while it iterates.
const makePublisher = () => {
  const listeners = new Set<(event: TerminalAttachStreamEvent) => Effect.Effect<void>>();
  return {
    listeners,
    subscribe: (
      listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
      registerCleanup?: (stop: () => void) => void,
    ) =>
      Effect.sync(() => {
        listeners.add(listener);
        const stop = () => {
          listeners.delete(listener);
        };
        registerCleanup?.(stop);
        return stop;
      }),
    publish: (event: TerminalAttachStreamEvent) =>
      Effect.forEach(listeners, (listener) => listener(event), { discard: true }),
  };
};

// Like TerminalManager.attachStream: a snapshot, then live events.
const attach =
  (publisher: ReturnType<typeof makePublisher>, history: string) =>
  (
    listener: (event: TerminalAttachStreamEvent) => Effect.Effect<void>,
    registerCleanup: (stop: () => void) => void,
  ) =>
    publisher
      .subscribe(listener, registerCleanup)
      .pipe(Effect.tap(() => listener(snapshot(history))));

const chunkBytes = (message: RpcMessage.FromServerEncoded) =>
  Buffer.byteLength(JSON.stringify(message));

describe("terminal output stream", () => {
  it.effect("releases only the ACK-stalled terminal subscriber and resumes safely", () =>
    Effect.gen(function* () {
      const tag = WS_METHODS.terminalAttach;
      const group = RpcGroup.make(
        Rpc.make(tag, {
          success: TerminalAttachStreamEventSchema,
          stream: true,
        }),
      );
      const publisher = makePublisher();
      const stalled = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
      const healthy = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
      const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
      const protocol = yield* RpcServer.Protocol.make((write) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(receive, write);
          const serialization = yield* RpcSerialization.RpcSerialization;
          return {
            disconnects: yield* Queue.unbounded<number>(),
            send: (clientId, response) => Queue.offer(clientId === 0 ? stalled : healthy, response),
            end: () => Effect.void,
            clientIds: Effect.succeed(new Set([0, 1])),
            initialMessage: Effect.succeedNone,
            supportsAck: true,
            supportsTransferables: false,
            supportsSpanPropagation: false,
            supportsNotifications: true,
            codecFor: serialization.codecFor,
          };
        }),
      );
      const initial = snapshot("");
      yield* RpcServer.make(group).pipe(
        Effect.provide(
          group.toLayerHandler(tag, () =>
            terminalOutputStream(
              (listener, registerCleanup) =>
                publisher
                  .subscribe(listener, registerCleanup)
                  .pipe(Effect.tap(() => listener(initial))),
              attach(publisher, "fresh history"),
              256 * 1024,
            ),
          ),
        ),
        Effect.provideService(RpcServer.Protocol, withOutputWindow(protocol)),
        Effect.forkScoped,
      );
      const write = yield* Deferred.await(receive);
      // Each event arrives after the batching window, so it is sent on its own.
      const publish = (event: TerminalAttachStreamEvent) =>
        TestClock.adjust("10 millis").pipe(Effect.andThen(publisher.publish(event)));
      const takeChunk = Effect.fnUntraced(function* (queue: typeof stalled) {
        const response = yield* Queue.take(queue);
        assert.equal(response._tag, "Chunk");
        if (response._tag !== "Chunk") throw new Error("Expected an RPC chunk");
        assert.isAtMost(chunkBytes(response), 70 * 1024);
        return response.values;
      });
      yield* write(0, { _tag: "Request", id: "1", tag, payload: null, headers: [] });
      assert.deepEqual(yield* takeChunk(stalled), [initial]);
      yield* write(1, { _tag: "Request", id: "2", tag, payload: null, headers: [] });
      assert.deepEqual(yield* takeChunk(healthy), [initial]);
      yield* write(1, { _tag: "Ack", requestId: "2" });

      // Eight unacknowledged chunks fill only client 0's output window.
      for (let index = 0; index < 7; index++) {
        const event = outputEvent("before-stall-" + index);
        yield* publish(event);
        assert.deepEqual(yield* takeChunk(stalled), [event]);
        assert.deepEqual(yield* takeChunk(healthy), [event]);
        yield* write(1, { _tag: "Ack", requestId: "2" });
      }
      assert.equal(publisher.listeners.size, 2);
      for (let index = 0; index < 100; index++) {
        const event = outputEvent(index + ":" + "界".repeat(1365));
        yield* publish(event);
        assert.deepEqual(yield* takeChunk(healthy), [event]);
        yield* write(1, { _tag: "Ack", requestId: "2" });
        if (index === 31) assert.equal(publisher.listeners.size, 2);
      }
      assert.equal(yield* Queue.size(stalled), 0);
      assert.equal(publisher.listeners.size, 1);

      yield* write(0, { _tag: "Ack", requestId: "1" });
      assert.deepEqual(yield* takeChunk(stalled), [snapshot("fresh history")]);
      assert.equal(publisher.listeners.size, 2);
      for (let index = 0; index < 7; index++) {
        yield* write(0, { _tag: "Ack", requestId: "1" });
      }
      const after = outputEvent("unique output after recovery");
      yield* publish(after);
      assert.deepEqual(yield* takeChunk(healthy), [after]);
      assert.deepEqual(yield* takeChunk(stalled), [after]);
      assert.equal(yield* Queue.size(stalled), 0);
    }).pipe(Effect.provide(RpcSerialization.layerJson)),
  );

  it.effect("emits idle output immediately and coalesces a burst until a fixed deadline", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const pull = yield* Stream.toPull(terminalOutputStream(attach(publisher, "")));
      assert.deepEqual(yield* pull, [snapshot("")]);

      yield* TestClock.adjust("10 millis");
      yield* publisher.publish(outputEvent("a"));
      assert.deepEqual(yield* pull, [outputEvent("a")]);

      yield* publisher.publish(outputEvent("b"));
      const burst = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("5 millis");
      assert.isUndefined(burst.pollUnsafe());
      // Arrivals inside the window never push the deadline back.
      yield* publisher.publish(outputEvent("c"));
      yield* publisher.publish(outputEvent("d"));
      yield* TestClock.adjust("5 millis");
      assert.deepEqual(yield* Fiber.join(burst), [outputEvent("bcd")]);
    }).pipe(Effect.scoped),
  );

  it.effect("coalesces consecutive output with latest sequence and preserves barriers", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const pull = yield* Stream.toPull(terminalOutputStream(attach(publisher, "")));
      assert.deepEqual(yield* pull, [snapshot("")]);

      yield* publisher.publish(outputEvent("foo", 2));
      yield* publisher.publish(outputEvent("bar", 3));
      const activity: TerminalAttachStreamEvent = {
        type: "activity",
        threadId: "thread-1",
        terminalId: "default",
        sequence: 4,
        hasRunningSubprocess: true,
        label: "node",
      };
      yield* publisher.publish(activity);
      yield* publisher.publish(outputEvent("baz", 5));
      yield* publisher.publish(outputEvent("qux", 6));
      yield* publisher.publish({
        type: "output",
        threadId: "thread-1",
        terminalId: "term-2",
        data: "other",
        sequence: 7,
      });

      assert.deepEqual(yield* pull, [
        outputEvent("foobar", 3),
        activity,
        outputEvent("bazqux", 6),
        {
          type: "output",
          threadId: "thread-1",
          terminalId: "term-2",
          data: "other",
          sequence: 7,
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("flushes pending output early, in order, when a lifecycle event arrives", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const pull = yield* Stream.toPull(terminalOutputStream(attach(publisher, "")));
      assert.deepEqual(yield* pull, [snapshot("")]);

      yield* publisher.publish(outputEvent("last words"));
      const waiting = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(waiting.pollUnsafe());
      const closed: TerminalAttachStreamEvent = {
        type: "closed",
        threadId: "thread-1",
        terminalId: "default",
      };
      yield* publisher.publish(closed);
      assert.deepEqual(yield* Fiber.join(waiting), [outputEvent("last words"), closed]);
    }).pipe(Effect.scoped),
  );

  it.effect("flushes full batches early and caps each at the output window in UTF-8 bytes", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const pull = yield* Stream.toPull(terminalOutputStream(attach(publisher, "")));
      assert.deepEqual(yield* pull, [snapshot("")]);
      // 1,024 code units but 3 KiB of UTF-8.
      const data = "界".repeat(1024);
      for (let index = 0; index < 1024; index++) yield* publisher.publish(outputEvent(data));

      // Twenty 3 KiB events fill a 64 KiB batch and coalesce into one output event per batch.
      let deliveredChars = 0;
      let batches = 0;
      while (deliveredChars < 1020 * data.length) {
        const batch = yield* pull;
        assert.lengthOf(batch, 1);
        const event = batch[0]!;
        assert.equal(event.type, "output");
        if (event.type !== "output") throw new Error("Expected output event");
        assert.isAtMost(Buffer.byteLength(event.data), 64 * 1024);
        deliveredChars += event.data.length;
        batches += 1;
      }
      assert.equal(batches, 51);
      assert.equal(deliveredChars, 1020 * data.length);
      const tail = yield* pull.pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(tail.pollUnsafe());
      yield* TestClock.adjust("10 millis");
      assert.deepEqual(yield* Fiber.join(tail), [outputEvent(data.repeat(4))]);
    }),
  );

  it.effect("charges snapshot history but never overflows on one snapshot", () =>
    Effect.gen(function* () {
      const publisher = makePublisher();
      const history = "界".repeat(16 * 1024);
      const events = terminalOutputStream(attach(publisher, history), undefined, 32 * 1024);
      const pull = yield* Stream.toPull(events);
      // A snapshot larger than the budget is still delivered.
      assert.deepEqual(yield* pull, [snapshot(history)]);
      assert.equal(publisher.listeners.size, 1);

      // Queued snapshots count their history: a second one overflows.
      yield* publisher.publish(snapshot(history));
      assert.equal(publisher.listeners.size, 1);
      yield* publisher.publish(snapshot(history));
      assert.equal(publisher.listeners.size, 0);
    }),
  );
});
