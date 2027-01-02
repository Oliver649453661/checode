import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";
import { openCodeBackgroundCompactionConfig } from "../server.ts";

const unusedRuntimeMethod = () =>
  Effect.fail(
    new OpenCodeRuntime.OpenCodeRuntimeError({
      operation: "unused",
      detail: "unused test method",
    }),
  );

const runtimeWithStart = (
  startOpenCodeServerProcess: OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"],
): OpenCodeRuntime.OpenCodeRuntime["Service"] => ({
  startOpenCodeServerProcess,
  connectToOpenCodeServer: unusedRuntimeMethod,
  runOpenCodeCommand: unusedRuntimeMethod,
  createOpenCodeSdkClient: () => ({}) as never,
  loadOpenCodeInventory: unusedRuntimeMethod,
  loadOpenCodeSkills: unusedRuntimeMethod,
});

const makeRuntime = Effect.gen(function* () {
  const starts = yield* Ref.make(0);
  const closes = yield* Ref.make(0);
  const failNextStart = yield* Ref.make(false);
  const started = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  const runtime = runtimeWithStart(() =>
    Effect.gen(function* () {
      if (yield* Ref.getAndSet(failNextStart, false)) {
        return yield* new OpenCodeRuntime.OpenCodeRuntimeError({
          operation: "startOpenCodeServerProcess",
          detail: "start failed",
        });
      }
      const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
      yield* Deferred.succeed(started, undefined).pipe(Effect.ignore);
      yield* Effect.addFinalizer(() =>
        Ref.update(closes, (count) => count + 1).pipe(
          Effect.andThen(Deferred.succeed(closed, undefined)),
          Effect.ignore,
        ),
      );
      return {
        url: `http://127.0.0.1:${index}`,
        version: "1.14.19",
        isRunning: Effect.succeed(true),
        exitCode: Effect.never,
      };
    }),
  );
  return { runtime, starts, closes, failNextStart, started, closed };
});

it("disables native background compaction on compatible releases without replacing user settings", () => {
  const input = {
    version: "2.3.1",
    enabled: false,
    content: '{"model":"maker/model","compaction":{"auto":true,"background":true}}',
  };
  expect(JSON.parse(openCodeBackgroundCompactionConfig(input)!)).toEqual({
    model: "maker/model",
    compaction: { auto: true, background: false },
  });
  for (const version of ["2.3.0", "2.3.1-beta.1", "unknown", undefined]) {
    expect(openCodeBackgroundCompactionConfig({ ...input, version })).toBeUndefined();
  }
  expect(openCodeBackgroundCompactionConfig({ ...input, enabled: true })).toBeUndefined();
  for (const content of ["{", "[]", "null", '{"compaction":false}', '{"compaction":[]}']) {
    expect(openCodeBackgroundCompactionConfig({ ...input, content })).toBeUndefined();
  }
});

it.effect("applies changed launch settings only after the last borrower releases", () =>
  Effect.gen(function* () {
    const test = yield* makeRuntime;
    let launched = "first";
    const observed: Array<string | undefined> = [];
    const release = yield* Deferred.make<void>();
    const inUse = yield* Deferred.make<void>();
    const runtime = {
      ...test.runtime,
      startOpenCodeServerProcess: ((input) => {
        observed.push(input.environment?.SETTING);
        return test.runtime.startOpenCodeServerProcess(input);
      }) satisfies OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"],
    };
    const owner = yield* OpenCodeServerOwner.make({
      binaryPath: "opencode",
      directory: "/project",
      environmentAtLaunch: Effect.sync(() => ({ SETTING: launched })),
    }).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
    const active = yield* owner
      .withServer(() =>
        Deferred.succeed(inUse, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.await(inUse);
    launched = "second";
    yield* owner.retireWhenIdle;
    yield* owner.withRunningServer(() => Effect.void);
    expect(yield* Ref.get(test.closes)).toBe(0);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(active);
    expect(yield* Ref.get(test.closes)).toBe(1);
    yield* owner.withServer(() => Effect.void);
    expect(observed).toEqual(["first", "second"]);
    yield* owner.retireWhenIdle;
    expect(yield* Ref.get(test.closes)).toBe(2);
  }),
);

it.effect("shares concurrent borrowers and closes after the idle TTL", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const release = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const passiveRead = owner.withRunningServer((server) => Effect.succeed(server.url));
        expect(yield* passiveRead).toBeUndefined();
        expect(yield* Ref.get(testRuntime.starts)).toBe(0);
        const useServer = owner.withServer((server) =>
          Deferred.await(release).pipe(Effect.as(server.url)),
        );
        const fibers = yield* Effect.all([useServer, useServer], {
          concurrency: "unbounded",
        }).pipe(Effect.forkChild);
        yield* Deferred.await(testRuntime.started);
        expect(yield* passiveRead).toBe("http://127.0.0.1:1");
        expect(yield* Ref.get(testRuntime.starts)).toBe(1);
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(fibers)).toEqual(["http://127.0.0.1:1", "http://127.0.0.1:1"]);
        yield* TestClock.adjust(Duration.seconds(31));
        yield* Deferred.await(testRuntime.closed);
        expect(yield* passiveRead).toBeUndefined();
        expect(yield* Ref.get(testRuntime.starts)).toBe(1);
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect(
  "keeps the original idle deadline across passive checks and drains a read in progress",
  () =>
    Effect.gen(function* () {
      const test = yield* makeRuntime;
      const owner = yield* OpenCodeServerOwner.make({
        binaryPath: "opencode",
        directory: "/project",
      }).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, test.runtime));
      yield* owner.withServer(() => Effect.void);
      yield* TestClock.adjust("20 seconds");
      yield* owner.withRunningServer(() => Effect.void);
      yield* TestClock.adjust("9 seconds");
      const release = yield* Deferred.make<void>();
      const read = yield* owner
        .withRunningServer((server) => Deferred.await(release).pipe(Effect.as(server.url)))
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("2 seconds");
      expect(yield* Ref.get(test.closes)).toBe(0);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(read)).toBe("http://127.0.0.1:1");
      expect(yield* Ref.get(test.closes)).toBe(1);
      expect(yield* Ref.get(test.starts)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("retries a failed start and closes on owner scope shutdown", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    yield* Ref.set(testRuntime.failNextStart, true);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        expect(
          (yield* Effect.exit(owner.withServer((server) => Effect.succeed(server.url))))._tag,
        ).toBe("Failure");
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:1",
        );
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
    expect(yield* Ref.get(testRuntime.starts)).toBe(1);
    expect(yield* Ref.get(testRuntime.closes)).toBe(1);
  }),
);

it.effect("replaces a dead cached process before its exit watcher runs", () =>
  Effect.gen(function* () {
    const starts = yield* Ref.make(0);
    const closes = yield* Ref.make(0);
    const processRunning: Array<Ref.Ref<boolean>> = [];
    const runtime = runtimeWithStart(() =>
      Effect.gen(function* () {
        const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
        const isRunning = yield* Ref.make(true);
        processRunning.push(isRunning);
        yield* Effect.addFinalizer(() => Ref.update(closes, (count) => count + 1));
        return {
          url: `http://127.0.0.1:${index}`,
          version: "1.14.19",
          isRunning: Ref.get(isRunning),
          exitCode: Effect.never,
        };
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:1",
        );
        yield* Ref.set(processRunning[0]!, false);

        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
        expect(yield* Ref.get(starts)).toBe(2);
        expect(yield* Ref.get(closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  }),
);

it.effect("cleans up an interrupted startup and allows a retry", () =>
  Effect.gen(function* () {
    const starts = yield* Ref.make(0);
    const firstStartEntered = yield* Deferred.make<void>();
    const firstStartClosed = yield* Deferred.make<void>();
    const runtime = runtimeWithStart(() =>
      Effect.gen(function* () {
        const index = yield* Ref.updateAndGet(starts, (count) => count + 1);
        yield* Effect.addFinalizer(() =>
          index === 1
            ? Deferred.succeed(firstStartClosed, undefined).pipe(Effect.ignore)
            : Effect.void,
        );
        if (index === 1) {
          yield* Deferred.succeed(firstStartEntered, undefined);
          return yield* Effect.never;
        }
        return {
          url: `http://127.0.0.1:${index}`,
          version: "1.14.19",
          isRunning: Effect.succeed(true),
          exitCode: Effect.never,
        };
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const firstBorrower = yield* owner
          .withServer((server) => Effect.succeed(server.url))
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstStartEntered);
        yield* Fiber.interrupt(firstBorrower);
        yield* Deferred.await(firstStartClosed);
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  }),
);

it.effect("closeIdle closes an idle server immediately without disrupting active borrowers", () =>
  Effect.gen(function* () {
    const testRuntime = yield* makeRuntime;
    const release = yield* Deferred.make<void>();
    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        const borrower = yield* owner
          .withServer((server) => Deferred.await(release).pipe(Effect.as(server.url)))
          .pipe(Effect.forkChild);
        yield* Deferred.await(testRuntime.started);
        yield* owner.closeIdle!;
        expect(yield* Ref.get(testRuntime.closes)).toBe(0);

        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(borrower)).toBe("http://127.0.0.1:1");
        yield* owner.closeIdle!;
        expect(yield* Ref.get(testRuntime.closes)).toBe(1);
        expect(yield* owner.withServer((server) => Effect.succeed(server.url))).toBe(
          "http://127.0.0.1:2",
        );
        expect(yield* Ref.get(testRuntime.starts)).toBe(2);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, testRuntime.runtime));
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("never leaks borrower counts when interrupted during borrow or active use", () =>
  Effect.gen(function* () {
    const closes = yield* Ref.make(0);
    const isRunningEntered = yield* Deferred.make<void>();
    const allowIsRunning = yield* Deferred.make<boolean>();
    let blockIsRunning = false;
    const runtime = runtimeWithStart(() =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Ref.update(closes, (count) => count + 1));
        return {
          url: "http://127.0.0.1:1",
          version: "1.14.19",
          isRunning: Effect.suspend(() =>
            blockIsRunning
              ? Deferred.succeed(isRunningEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(allowIsRunning)),
                )
              : Effect.succeed(true),
          ),
          exitCode: Effect.never,
        };
      }),
    );

    yield* Effect.scoped(
      Effect.gen(function* () {
        const owner = yield* OpenCodeServerOwner.make({
          binaryPath: "opencode",
          directory: "/project",
        });
        // Prime the running server, then interrupt an in-flight withRunningServer borrow.
        yield* owner.withServer(() => Effect.void);

        blockIsRunning = true;
        const passiveBorrower = yield* owner
          .withRunningServer(() => Effect.never)
          .pipe(Effect.forkChild);
        yield* Deferred.await(isRunningEntered);
        const interrupting = yield* Fiber.interrupt(passiveBorrower).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(allowIsRunning, true);
        yield* Fiber.join(interrupting);

        blockIsRunning = false;
        const activeEntered = yield* Deferred.make<void>();
        const activeBorrower = yield* owner
          .withServer(() =>
            Deferred.succeed(activeEntered, undefined).pipe(Effect.andThen(Effect.never)),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(activeEntered);
        yield* Fiber.interrupt(activeBorrower);

        // If either interruption leaked state.borrowers, retireWhenIdle would defer instead of closing.
        yield* owner.retireWhenIdle;
        expect(yield* Ref.get(closes)).toBe(1);
      }),
    ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
  }),
);
