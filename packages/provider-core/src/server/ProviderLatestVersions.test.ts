import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderLatestVersions from "./ProviderLatestVersions.ts";

describe("ProviderLatestVersions", () => {
  it.effect("concurrent misses for one key share a single lookup", () =>
    Effect.gen(function* () {
      const latestVersions = yield* ProviderLatestVersions.make();
      const release = yield* Deferred.make<void>();
      let lookups = 0;
      const lookup = Effect.suspend(() => {
        lookups += 1;
        return Deferred.await(release).pipe(Effect.as("2.0.0"));
      });

      const callers = yield* Effect.forEach([1, 2, 3], () =>
        Effect.forkChild(latestVersions.cached("@example/cli", lookup), {
          startImmediately: true,
        }),
      );
      yield* Deferred.succeed(release, undefined);
      expect(yield* Effect.forEach(callers, Fiber.join)).toEqual(["2.0.0", "2.0.0", "2.0.0"]);
      expect(lookups).toBe(1);
    }),
  );

  it.effect("interrupting the owner leaves the shared lookup running for its waiters", () =>
    Effect.gen(function* () {
      const latestVersions = yield* ProviderLatestVersions.make();
      const release = yield* Deferred.make<void>();
      let lookups = 0;
      const lookup = Effect.suspend(() => {
        lookups += 1;
        return Deferred.await(release).pipe(Effect.as("2.0.0"));
      });

      const owner = yield* Effect.forkChild(latestVersions.cached("@example/cli", lookup), {
        startImmediately: true,
      });
      const waiter = yield* Effect.forkChild(latestVersions.cached("@example/cli", lookup), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(owner);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(waiter)).toBe("2.0.0");
      expect(yield* latestVersions.cached("@example/cli", lookup)).toBe("2.0.0");
      expect(lookups).toBe(1);
    }),
  );

  it.effect("falls back to the last known version when a refreshed lookup returns null", () =>
    Effect.gen(function* () {
      const latestVersions = yield* ProviderLatestVersions.make();
      const responses: Array<string | null> = ["2.0.0", null, "2.1.0"];
      let lookups = 0;
      const lookup = Effect.sync(() => responses[lookups++] ?? null);

      expect(yield* latestVersions.cached("@example/cli", lookup)).toBe("2.0.0");
      yield* latestVersions.invalidate("@example/cli");

      // A failed lookup after invalidation still caches null for MISSING_TTL, while stale fallback and lastKnown retain 2.0.0.
      expect(yield* latestVersions.cached("@example/cli", lookup, { fallbackToStale: true })).toBe(
        "2.0.0",
      );
      expect(yield* latestVersions.lastKnown("@example/cli")).toBe("2.0.0");
      expect(yield* latestVersions.cached("@example/cli", lookup)).toBeNull();
      expect(lookups).toBe(2);

      // Once MISSING_TTL elapses, the next lookup refreshes cleanly.
      yield* TestClock.adjust("1 minute");
      expect(yield* latestVersions.cached("@example/cli", lookup, { fallbackToStale: true })).toBe(
        "2.1.0",
      );
      expect(lookups).toBe(3);
    }),
  );

  it.effect("interrupts superseded in-flight fibers on invalidate and invalidateAll", () =>
    Effect.gen(function* () {
      const latestVersions = yield* ProviderLatestVersions.make();
      const startedA = yield* Deferred.make<void>();
      const interruptedA = yield* Deferred.make<void>();
      const startedB = yield* Deferred.make<void>();
      const interruptedB = yield* Deferred.make<void>();

      const fiberA = yield* Effect.forkChild(
        latestVersions.cached(
          "@example/a",
          Deferred.succeed(startedA, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interruptedA, undefined)),
          ),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(startedA);
      yield* latestVersions.invalidate("@example/a");
      yield* Deferred.await(interruptedA);
      yield* Fiber.interrupt(fiberA);

      const fiberB = yield* Effect.forkChild(
        latestVersions.cached(
          "@example/b",
          Deferred.succeed(startedB, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interruptedB, undefined)),
          ),
        ),
        { startImmediately: true },
      );
      yield* Deferred.await(startedB);
      yield* latestVersions.invalidateAll;
      yield* Deferred.await(interruptedB);
      yield* Fiber.interrupt(fiberB);
    }),
  );
});
