import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerSettingsError,
  type ServerProvider,
} from "@cheche/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeManagedServerProvider, shouldRefreshProviderOnInterval } from "./managedProvider.ts";
import * as ProviderHost from "./ProviderHost.ts";

interface TestSettings {
  readonly enabled: boolean;
}

const maint = {
  provider: ProviderDriverKind.make("codex"),
  packageName: "@openai/codex",
  update: {
    command: "npm install -g @openai/codex@latest",
    executable: "npm",
    args: ["install", "-g", "@openai/codex@latest"],
    lockKey: "npm-global",
  },
} as const;
const base: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "warning",
  auth: { status: "unknown" },
  checkedAt: "2026-04-10T00:00:00.000Z",
  message: "Checking...",
  models: [],
  slashCommands: [],
  skills: [],
};
const ready: ServerProvider = {
  ...base,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-04-10T00:00:01.000Z",
  message: undefined,
};
const ready2: ServerProvider = {
  ...ready,
  checkedAt: "2026-04-10T00:00:03.000Z",
  message: "Again",
};
const enriched: ServerProvider = {
  ...ready,
  checkedAt: "2026-04-10T00:00:02.000Z",
  models: [
    {
      slug: "composer-2",
      name: "Composer 2",
      isCustom: false,
      capabilities: {
        optionDescriptors: [{ id: "fastMode", label: "Fast Mode", type: "boolean" }],
      } as never,
    },
  ],
};
const behind = {
  status: "behind_latest" as const,
  currentVersion: "1.0.0",
  latestVersion: "2.0.0",
  updateCommand: maint.update.command,
  canUpdate: true,
  canInstallVersion: true,
  checkedAt: "2026-04-10T00:00:02.000Z",
  message: "Update available.",
};
const hostLayer = (runBackgroundWork: boolean, awaitServerReady?: Effect.Effect<void>) =>
  Layer.succeed(
    ProviderHost.ProviderHost,
    ProviderHost.ProviderHost.of({
      compatibility: () => Effect.undefined,
      paths: {
        cwd: process.cwd(),
        baseDir: "/che",
        stateDir: "/che/userdata",
        providerStatusCacheDir: "/che/caches",
        attachmentsDir: "/che/userdata/attachments",
      },
      settings: {
        get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        withSnapshot: (u) => u(DEFAULT_SERVER_SETTINGS),
        changes: Stream.empty,
        subscribe: Effect.succeed(Stream.empty),
      },
      shouldRunBackgroundWork: () => Effect.succeed(runBackgroundWork),
      ...(awaitServerReady ? { awaitServerReady } : {}),
      resolveAttachmentPath: () => null,
      credentials: () => Effect.die("unused"),
    }),
  );
const alwaysRun = hostLayer(true);

describe("makeManagedServerProvider", () => {
  it.effect(
    "runs initial check in background, awaits serverReady, and gates periodic checks on background demand",
    () =>
      Effect.gen(function* () {
        const checks = yield* Ref.make(0);
        const release = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const p = yield* makeManagedServerProvider<TestSettings>({
              resolveMaintenance: () => Effect.succeed(maint),
              getSettings: Effect.succeed({ enabled: true }),
              streamSettings: Stream.empty,
              haveSettingsChanged: (a, b) => a.enabled !== b.enabled,
              initialSnapshot: () => Effect.succeed(base),
              checkProvider: Ref.update(checks, (n) => n + 1).pipe(
                Effect.flatMap(() => Deferred.await(release)),
                Effect.as(ready),
              ),
              refreshInterval: "1 hour",
            });
            assert.deepStrictEqual(yield* p.getSnapshot, base);
            assert.strictEqual(yield* p.isAwaitingFirstCheck!, true);
            const f = yield* Stream.take(p.streamChanges, 1).pipe(
              Stream.runCollect,
              Effect.forkChild,
            );
            yield* Effect.yieldNow;
            yield* Deferred.succeed(release, undefined);
            assert.deepStrictEqual(Array.from(yield* Fiber.join(f)), [ready]);
            assert.strictEqual(yield* p.isAwaitingFirstCheck!, false);
          }),
        ).pipe(Effect.provide(alwaysRun));

        const srvReady = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const gatedChecks = yield* Ref.make(0);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* makeManagedServerProvider<TestSettings>({
              resolveMaintenance: () => Effect.succeed(maint),
              getSettings: Effect.succeed({ enabled: true }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed(base),
              refreshOnInterval: () => true,
              checkProvider: Ref.update(gatedChecks, (n) => n + 1).pipe(
                Effect.andThen(Deferred.succeed(started, undefined)),
                Effect.as(ready),
              ),
              refreshInterval: "1 second",
            });
            yield* TestClock.adjust("10 seconds");
            assert.strictEqual(yield* Ref.get(gatedChecks), 0);
            yield* Deferred.succeed(srvReady, undefined);
            yield* Deferred.await(started);
            yield* TestClock.adjust("1 second");
            yield* Effect.yieldNow;
            assert.strictEqual(yield* Ref.get(gatedChecks), 1);
          }),
        ).pipe(
          Effect.provide(
            Layer.mergeAll(hostLayer(false, Deferred.await(srvReady)), TestClock.layer()),
          ),
        );
      }),
  );

  it.effect(
    "rereads usage on interval, stops recovery once ready, uses fresh traces, and retries one failed periodic check",
    () =>
      Effect.gen(function* () {
        const limits = (usedPercent: number) =>
          ({
            checkedAt: "2026-04-10T00:00:01.000Z",
            windows: [{ id: "five_hour", kind: "session", label: "Session", usedPercent }],
          }) as const;
        const reads = yield* Ref.make(0);
        const checks = yield* Ref.make(0);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const p = yield* makeManagedServerProvider<TestSettings>({
              resolveMaintenance: () => Effect.succeed(maint),
              getSettings: Effect.succeed({ enabled: true }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed(base),
              checkProvider: Ref.update(checks, (n) => n + 1).pipe(
                Effect.as({ ...ready, usageLimits: limits(15) }),
              ),
              checkUsageLimits: Effect.die("unexpected"),
              refreshOnInterval: false,
              refreshUsageOnInterval: Ref.updateAndGet(reads, (n) => n + 1).pipe(
                Effect.map((n) => (n === 1 ? limits(42) : undefined)),
              ),
              refreshInterval: "1 minute",
            });
            yield* p.streamChanges.pipe(Stream.take(1), Stream.runDrain);
            yield* TestClock.adjust("1 minute");
            assert.deepStrictEqual((yield* p.getSnapshot).usageLimits, limits(42));
            yield* TestClock.adjust("1 minute");
            assert.deepStrictEqual((yield* p.getSnapshot).usageLimits, limits(42));
            assert.strictEqual(yield* Ref.get(checks), 1);
          }),
        ).pipe(Effect.provide(Layer.mergeAll(alwaysRun, TestClock.layer())));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const owner = yield* Effect.makeSpan("owner");
            const traces = yield* Queue.unbounded<string>();
            const p = yield* makeManagedServerProvider<TestSettings>({
              resolveMaintenance: () => Effect.succeed(maint),
              getSettings: Effect.succeed({ enabled: true }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed(base),
              checkProvider: Effect.currentSpan.pipe(
                Effect.orDie,
                Effect.flatMap((s) => Queue.offer(traces, s.traceId)),
                Effect.as(ready),
              ),
              refreshInterval: "1 second",
            }).pipe(Effect.withParentSpan(owner));
            yield* p.streamChanges.pipe(Stream.take(1), Stream.runDrain);
            yield* Queue.take(traces);
            yield* TestClock.adjust("1 second");
            const t1 = yield* Queue.take(traces);
            assert.notStrictEqual(t1, owner.traceId);
          }),
        ).pipe(Effect.provide(Layer.mergeAll(alwaysRun, TestClock.layer())));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const n = yield* Ref.make(0);
            const done = yield* Deferred.make<void>();
            const p = yield* makeManagedServerProvider<TestSettings>({
              resolveMaintenance: () => Effect.succeed(maint),
              getSettings: Effect.succeed({ enabled: true }),
              streamSettings: Stream.empty,
              haveSettingsChanged: () => false,
              initialSnapshot: () => Effect.succeed(base),
              checkProvider: Ref.updateAndGet(n, (c) => c + 1).pipe(
                Effect.tap((c) => (c === 1 ? Deferred.succeed(done, undefined) : Effect.void)),
                Effect.map((c) => (c === 2 ? { ...ready, status: "error" as const } : ready)),
              ),
              refreshInterval: "5 minutes",
            });
            yield* Deferred.await(done);
            const pub = yield* Ref.make<ReadonlyArray<ServerProvider>>([]);
            yield* p.streamChanges.pipe(
              Stream.runForEach((s) => Ref.update(pub, (a) => [...a, s])),
              Effect.forkChild,
            );
            yield* Effect.yieldNow;
            yield* TestClock.adjust("5 minutes");
            yield* TestClock.adjust("1 minute");
            assert.strictEqual((yield* p.getSnapshot).status, "ready");
            assert.deepStrictEqual(
              (yield* Ref.get(pub)).filter((s) => s.status === "error"),
              [],
            );
          }),
        ).pipe(Effect.provide(Layer.mergeAll(alwaysRun, TestClock.layer())));
      }),
  );

  it.effect(
    "survives settings check failure, ignores stale enrichments, preserves known updates, and merges usage limits",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const changes = yield* PubSub.unbounded<TestSettings>();
          const n = yield* Ref.make(0);
          const release1 = yield* Deferred.make<void>();
          const third = yield* Deferred.make<void>();
          const p1 = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maint),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.fromPubSub(changes),
            haveSettingsChanged: (a, b) => a.enabled !== b.enabled,
            initialSnapshot: () => Effect.succeed(base),
            checkProvider: Ref.updateAndGet(n, (c) => c + 1).pipe(
              Effect.flatMap((c) =>
                c === 1
                  ? Deferred.await(release1).pipe(Effect.as(ready))
                  : c === 2
                    ? Effect.fail(
                        new ServerSettingsError({
                          settingsPath: "/s.json",
                          operation: "read-file",
                        }),
                      )
                    : Deferred.succeed(third, undefined).pipe(Effect.as(ready2)),
              ),
            ),
            refreshInterval: "1 hour",
          });
          const u = yield* Stream.take(p1.streamChanges, 2).pipe(
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(release1, undefined);
          yield* Effect.yieldNow;
          yield* PubSub.publish(changes, { enabled: false });
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(n), 2);
          yield* PubSub.publish(changes, { enabled: false });
          yield* Deferred.await(third);
          assert.deepStrictEqual(Array.from(yield* Fiber.join(u)), [ready, ready2]);

          const firstCb = yield* Deferred.make<(s: ServerProvider) => Effect.Effect<void>>();
          let cbCount = 0;
          const release2 = yield* Deferred.make<void>();
          const p2 = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maint),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(base),
            checkProvider: Deferred.await(release2).pipe(
              Effect.as({
                ...ready,
                usageLimits: {
                  checkedAt: "2026-04-10T00:00:01.000Z",
                  windows: [
                    { id: "five_hour", kind: "session", label: "S", usedPercent: 10 },
                    { id: "seven_day", kind: "weekly", label: "W", usedPercent: 20 },
                  ],
                },
              }),
            ),
            enrichSnapshot: ({ publishSnapshot }) =>
              cbCount++ === 0
                ? Deferred.succeed(firstCb, publishSnapshot).pipe(Effect.asVoid)
                : Effect.void,
            refreshInterval: "1 hour",
          });
          const ready2F = yield* p2.streamChanges.pipe(
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Deferred.succeed(release2, undefined);
          yield* Fiber.join(ready2F);
          const stalePublish = yield* Deferred.await(firstCb);
          yield* p2.refresh;
          yield* stalePublish(enriched);
          assert.deepStrictEqual((yield* p2.getSnapshot).models, []);
          yield* p2.applyUsageLimits({
            checkedAt: "2026-04-10T00:05:00.000Z",
            windows: [{ id: "seven_day", kind: "weekly", label: "W", usedPercent: 25 }],
            authLabel: "tier-1",
          });
          assert.strictEqual((yield* p2.getSnapshot).auth.label, "tier-1");
          assert.deepStrictEqual(
            (yield* p2.getSnapshot).usageLimits?.windows.map((w) => w.usedPercent),
            [10, 25],
          );
        }),
      ).pipe(Effect.provide(alwaysRun)),
  );

  it.effect(
    "awaits one-shot enrichment, handles refresh superseding & 25s timeout, and leaves long-lived streams non-blocking",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const mode = yield* Ref.make<"done" | "hang" | "gated">("done");
          const hangStarted = yield* Deferred.make<void>();
          const gatedStarted = yield* Deferred.make<void>();
          const releaseGated = yield* Deferred.make<void>();
          const p = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.succeed(maint),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(base),
            checkProvider: Effect.succeed({ ...ready, version: "1.0.0" }),
            refreshOnInterval: false,
            awaitEnrichmentOnRefresh: true,
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Effect.gen(function* () {
                const m = yield* Ref.get(mode);
                if (m === "done") return;
                if (m === "hang") {
                  yield* Deferred.succeed(hangStarted, undefined);
                  return yield* Effect.never;
                }
                yield* Deferred.succeed(gatedStarted, undefined);
                yield* Deferred.await(releaseGated);
                yield* publishSnapshot({ ...snapshot, versionAdvisory: behind });
              }),
          });
          yield* p.streamChanges.pipe(Stream.take(1), Stream.runDrain);
          assert.deepStrictEqual((yield* p.refresh).version, "1.0.0");

          yield* Ref.set(mode, "hang");
          const rA = yield* p.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(hangStarted);
          yield* TestClock.adjust("24 seconds");
          assert.isUndefined(rA.pollUnsafe());
          yield* Ref.set(mode, "gated");
          const rB = yield* p.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(gatedStarted);
          yield* TestClock.adjust("2 seconds");
          assert.isUndefined(rB.pollUnsafe());
          yield* Deferred.succeed(releaseGated, undefined);
          assert.deepStrictEqual((yield* Fiber.join(rA)).versionAdvisory, behind);
          assert.deepStrictEqual((yield* Fiber.join(rB)).versionAdvisory, behind);

          yield* Ref.set(mode, "hang");
          const rT = yield* p.refresh.pipe(Effect.forkChild);
          yield* Deferred.await(hangStarted);
          yield* TestClock.adjust("25 seconds");
          assert.strictEqual((yield* Fiber.join(rT)).version, "1.0.0");
        }),
      ).pipe(Effect.provide(Layer.mergeAll(alwaysRun, TestClock.layer()))),
  );

  it.effect(
    "refreshes usage directly without probing maintenance and ignores stale enrichment after account switch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let idx = 0;
          const stale = yield* Deferred.make<() => Effect.Effect<void>>();
          const p = yield* makeManagedServerProvider<TestSettings>({
            resolveMaintenance: () => Effect.die("no maintenance"),
            getSettings: Effect.succeed({ enabled: true }),
            streamSettings: Stream.empty,
            haveSettingsChanged: () => false,
            initialSnapshot: () => Effect.succeed(base),
            checkProvider: Effect.succeed({
              ...ready,
              auth: { status: "authenticated", email: "a@e.com" },
            }),
            checkUsageLimits: Effect.sync(() =>
              idx++ === 0
                ? {
                    usageLimits: {
                      checkedAt: "t1",
                      windows: [{ id: "five_hour", kind: "session", label: "S", usedPercent: 42 }],
                    },
                    auth: { email: "a@e.com", label: "Pro" },
                  }
                : {
                    usageLimits: {
                      checkedAt: "t2",
                      windows: [],
                      unavailable: { reason: "probeFailed" as const },
                    },
                    auth: { email: "b@e.com" },
                  },
            ),
            enrichSnapshot: ({ snapshot, publishSnapshot }) =>
              Deferred.succeed(stale, () => publishSnapshot(snapshot)),
            refreshOnInterval: false,
          });
          yield* p.streamChanges.pipe(Stream.take(1), Stream.runDrain);
          yield* p.refreshUsage!();
          assert.strictEqual((yield* p.getSnapshot).auth.label, "Pro");
          yield* p.refreshUsage!();
          assert.strictEqual((yield* p.getSnapshot).auth.email, "b@e.com");
          yield* (yield* Deferred.await(stale))();
          assert.strictEqual((yield* p.getSnapshot).auth.email, "b@e.com");
        }),
      ).pipe(Effect.provide(alwaysRun)),
  );
});

it("shouldRefreshProviderOnInterval refreshes unhealthy/uninstalled providers and skips ready or unauthenticated ones", () => {
  const cases: ReadonlyArray<readonly [ServerProvider, boolean]> = [
    [ready, false],
    [{ ...ready, auth: { status: "unknown" } }, false],
    [base, true],
    [{ ...ready, status: "error" }, true],
    [{ ...ready, installed: false }, true],
    [{ ...base, installed: false, status: "error" }, true],
    [{ ...base, auth: { status: "unauthenticated" } }, false],
    [{ ...base, installed: false, status: "error", auth: { status: "unauthenticated" } }, false],
  ];
  for (const [snapshot, expected] of cases) {
    assert.strictEqual(shouldRefreshProviderOnInterval(snapshot), expected);
  }
});
