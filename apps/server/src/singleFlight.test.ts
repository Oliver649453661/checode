import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import { makeSingleFlight } from "./singleFlight.ts";

describe("makeSingleFlight", () => {
  it.effect("coalesces concurrent identical calls and shares the result", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
      const singleFlight = makeSingleFlight<string, never>({ scope });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let runs = 0;

      const work = Effect.gen(function* () {
        runs += 1;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return `run-${runs}`;
      });

      const first = yield* Effect.forkChild(singleFlight("k", work));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(singleFlight("k", work));
      yield* Effect.yieldNow;
      yield* Deferred.succeed(release, undefined);

      assert.strictEqual(yield* Fiber.join(first), "run-1");
      assert.strictEqual(yield* Fiber.join(second), "run-1");
      assert.strictEqual(runs, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("wakes waiters instead of hanging when the shared execution is interrupted", () =>
    Effect.gen(function* () {
      const workScope = yield* Scope.make();
      const singleFlight = makeSingleFlight<string, never>({ scope: workScope });
      const started = yield* Deferred.make<void>();

      const first = yield* Effect.forkChild(
        singleFlight("k", Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
      );
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(singleFlight("k", Effect.succeed("unused")));
      yield* Effect.yieldNow;

      yield* Scope.close(workScope, Exit.void);

      const firstExit = yield* Fiber.await(first);
      const secondExit = yield* Fiber.await(second);
      assert.isTrue(Exit.isFailure(firstExit) && Cause.hasInterrupts(firstExit.cause));
      assert.isTrue(Exit.isFailure(secondExit) && Cause.hasInterrupts(secondExit.cause));

      // Also verify self-interruption clears the in-flight slot and completes waiters.
      const detached = makeSingleFlight<string, never>();
      const interruptedExit = yield* detached("self", Effect.interrupt).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(interruptedExit) && Cause.hasInterrupts(interruptedExit.cause));
      assert.strictEqual(yield* detached("self", Effect.succeed("recovered")), "recovered");
    }),
  );

  it.effect("keeps running until the last waiter leaves, then interrupts the shared fiber", () =>
    Effect.gen(function* () {
      const singleFlight = makeSingleFlight<string, never>();
      const started = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const work = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      );

      const first = yield* Effect.forkChild(singleFlight("k", work));
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(singleFlight("k", work));
      yield* Effect.yieldNow;

      yield* Fiber.interrupt(first);
      yield* Effect.yieldNow;
      assert.isFalse(Deferred.isDoneUnsafe(interrupted));

      yield* Fiber.interrupt(second);
      yield* Deferred.await(interrupted);
    }),
  );
});
