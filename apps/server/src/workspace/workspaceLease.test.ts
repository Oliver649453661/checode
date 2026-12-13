import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { makeKeyedLease } from "./workspaceLease.ts";

it.effect(
  "an interrupted waiter keeps other users serialized while unrelated keys can proceed",
  () =>
    Effect.gen(function* () {
      const lease = makeKeyedLease();
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const entered: string[] = [];
      const enter = (name: string) => Effect.sync(() => void entered.push(name));
      const holder = yield* lease(
        "a",
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(started);
      const waiting = yield* lease("a", enter("cancelled")).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Fiber.interrupt(waiting);
      const next = yield* lease("a", enter("queued")).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* lease("b", enter("other key"));
      yield* makeKeyedLease()("a", enter("other lease"));
      expect(entered).toEqual(["other key", "other lease"]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(next);
      yield* lease("a", enter("later"));
      expect(entered).toEqual(["other key", "other lease", "queued", "later"]);
    }),
);

it.effect("a failed holder releases the key for the next caller", () =>
  Effect.gen(function* () {
    const lease = makeKeyedLease();
    expect(yield* lease("repo", Effect.fail("failed")).pipe(Effect.flip)).toBe("failed");
    expect(yield* lease("repo", Effect.succeed("ok"))).toBe("ok");
  }),
);

it.effect("readers overlap, but a writer needs the last reader to leave", () =>
  Effect.gen(function* () {
    const lease = makeKeyedLease();
    const events: string[] = [];
    const enter = (name: string) => Effect.sync(() => void events.push(name));
    const read = (name: string) =>
      lease("repo", enter(name).pipe(Effect.andThen(Effect.never)), "shared").pipe(
        Effect.forkChild({ startImmediately: true }),
      );
    const a = yield* read("a");
    const b = yield* read("b");
    const writing = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    const writer = yield* lease(
      "repo",
      enter("write").pipe(
        Effect.andThen(Deferred.succeed(writing, undefined)),
        Effect.andThen(Deferred.await(finish)),
      ),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Fiber.interrupt(a);
    yield* lease("other", enter("independent"));
    expect(events).toEqual(["a", "b", "independent"]);
    yield* Fiber.interrupt(b);
    yield* Deferred.await(writing);
    const next = yield* lease("repo", enter("after"), "shared").pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    expect(events).toEqual(["a", "b", "independent", "write"]);
    yield* Deferred.succeed(finish, undefined);
    yield* Fiber.join(writer);
    yield* Fiber.join(next);
    expect(events).toEqual(["a", "b", "independent", "write", "after"]);
  }),
);
