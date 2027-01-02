import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

interface InFlightEntry<A, E> {
  readonly deferred: Deferred.Deferred<A, E>;
  fiber: Fiber.Fiber<void, never> | undefined;
  waiters: number;
  cancelled: boolean;
}

/**
 * Coalesces concurrent identical effects by key into one shared execution.
 * Interrupts the underlying fiber when the last waiter leaves, and resolves waiters on any exit.
 */
export function makeSingleFlight<A, E>(options?: { readonly scope?: Scope.Scope }) {
  const inFlight = new Map<string, InFlightEntry<A, E>>();

  return <R>(key: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        const joined = yield* Effect.sync(() => {
          const existing = inFlight.get(key);
          if (existing !== undefined) {
            existing.waiters += 1;
            return { entry: existing, isLeader: false } as const;
          }
          const created: InFlightEntry<A, E> = {
            deferred: Deferred.makeUnsafe<A, E>(),
            fiber: undefined,
            waiters: 1,
            cancelled: false,
          };
          inFlight.set(key, created);
          return { entry: created, isLeader: true } as const;
        });
        if (joined.isLeader) {
          const entry = joined.entry;
          const finish = (exit: Exit.Exit<A, E>) =>
            Effect.sync(() => {
              if (inFlight.get(key) === entry) {
                inFlight.delete(key);
              }
            }).pipe(Effect.andThen(Deferred.done(entry.deferred, exit)), Effect.asVoid);
          // onExit runs uninterruptibly on fiber interruption, preventing permanent waiter hangs.
          const guarded = work.pipe(Effect.onExit(finish), Effect.ignoreCause);
          const fiber = yield* options?.scope !== undefined
            ? Effect.forkIn(guarded, options.scope, { startImmediately: true })
            : Effect.forkDetach(guarded, { startImmediately: true });
          entry.fiber = fiber;
          const earlyExit = fiber.pollUnsafe();
          if (
            earlyExit !== undefined &&
            !Deferred.isDoneUnsafe(entry.deferred) &&
            Exit.isFailure(earlyExit)
          ) {
            yield* finish(Exit.failCause(earlyExit.cause));
          }
          if (entry.cancelled) {
            yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
          }
        }
        return joined.entry;
      }),
      (entry) => Deferred.await(entry.deferred),
      (entry) =>
        Effect.suspend(() => {
          entry.waiters -= 1;
          if (entry.waiters > 0 || Deferred.isDoneUnsafe(entry.deferred)) {
            return Effect.void;
          }
          entry.cancelled = true;
          if (inFlight.get(key) === entry) {
            inFlight.delete(key);
          }
          return entry.fiber === undefined
            ? Effect.void
            : Fiber.interrupt(entry.fiber).pipe(Effect.ignore);
        }),
    );
}
