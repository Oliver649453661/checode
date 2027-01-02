import {
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type OrchestrationV2ThreadDetailSnapshot,
  UsageDay,
  UsageReadError,
  USAGE_CONTRACT_VERSION,
  type VcsListRefsResult,
  WS_METHODS,
  type ServerConfig,
  type ServerConfigStreamEvent,
  ServerSettings,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@cheche/contracts";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { runAtomCommand } from "./runtime.ts";
import { createServerEnvironmentAtoms } from "./server.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("usage-environment"),
  label: "Usage environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const INPUT: UsageSummaryInput = {
  sinceDay: UsageDay.make("2026-09-01"),
  untilDay: UsageDay.make("2026-09-04"),
  timeZone: "UTC",
};

const CONFIG = {
  settings: DEFAULT_SERVER_SETTINGS,
  environment: { serverVersion: "0.0.1", capabilities: {} },
  providers: [] as ServerConfig["providers"],
} as ServerConfig;

const PRICING = { status: "unavailable" as const, source: "test", fetchedAt: null, knownModels: 0 };

const cursorSource = (refreshing: boolean): UsageSource => ({
  fingerprint: {
    hostId: "cursor.com",
    provider: "cursor",
    resolvedHomePath: "cursor-account:abc",
    volumeId: "abc",
  },
  status: "ok",
  scannedFiles: 1,
  skippedFiles: 0,
  malformedRecords: 0,
  distinctSessions: 1,
  message: null,
  ...(refreshing ? { refreshing: true as const } : {}),
});

function makeMemoryCacheStore(): Persistence.EnvironmentCacheStore["Service"] {
  const shells = new Map<EnvironmentId, Persistence.CachedShellSnapshot>();
  const threads = new Map<string, OrchestrationV2ThreadDetailSnapshot>();
  const configs = new Map<EnvironmentId, ServerConfig>();
  const vcsRefs = new Map<string, VcsListRefsResult>();
  const compositeKey = (id: EnvironmentId, subkey: string) => `${id}\0${subkey}`;
  return Persistence.EnvironmentCacheStore.of({
    loadShell: (id) => Effect.sync(() => Option.fromUndefinedOr(shells.get(id))),
    saveShell: (id, snapshot, origin) =>
      Effect.sync(() => {
        shells.set(id, origin === undefined ? snapshot : { ...snapshot, origin });
      }),
    loadThread: (id, threadId) =>
      Effect.sync(() => Option.fromUndefinedOr(threads.get(compositeKey(id, threadId)))),
    saveThread: (id, snapshot) =>
      Effect.sync(() => {
        threads.set(compositeKey(id, snapshot.projection.thread.id), snapshot);
      }),
    removeThread: (id, threadId) =>
      Effect.sync(() => {
        threads.delete(compositeKey(id, threadId));
      }),
    loadServerConfig: (id) => Effect.sync(() => Option.fromUndefinedOr(configs.get(id))),
    saveServerConfig: (id, config) =>
      Effect.sync(() => {
        configs.set(id, config);
      }),
    loadVcsRefs: (id, cwd) =>
      Effect.sync(() => Option.fromUndefinedOr(vcsRefs.get(compositeKey(id, cwd)))),
    saveVcsRefs: (id, cwd, refs) =>
      Effect.sync(() => {
        vcsRefs.set(compositeKey(id, cwd), refs);
      }),
    removeVcsRefs: (id, cwd) =>
      Effect.sync(() => {
        vcsRefs.delete(compositeKey(id, cwd));
      }),
    clearVcsRefs: (id) =>
      Effect.sync(() => {
        for (const key of vcsRefs.keys()) if (key.startsWith(`${id}\0`)) vcsRefs.delete(key);
      }),
    clear: (id) =>
      Effect.sync(() => {
        shells.delete(id);
        configs.delete(id);
        for (const key of threads.keys()) if (key.startsWith(`${id}\0`)) threads.delete(key);
        for (const key of vcsRefs.keys()) if (key.startsWith(`${id}\0`)) vcsRefs.delete(key);
      }),
  });
}

const sameServerSettings = Schema.toEquivalence(ServerSettings);

const makeHarness = Effect.fn("ServerUsageTest.makeHarness")(function* (
  beforeRead: (
    request: number,
    input: UsageSummaryInput,
  ) => Effect.Effect<void, UsageReadError> = () => Effect.void,
  sources: (input: UsageSummaryInput) => readonly UsageSource[] = () => [],
  queryStore: typeof EnvironmentQueryStore.Service = null,
  refreshProviders?: (input: {
    readonly reloadSecrets?: boolean;
  }) => Effect.Effect<{ providers: ServerConfig["providers"] }>,
) {
  const events = yield* Queue.unbounded<ServerConfigStreamEvent>();
  let settings = DEFAULT_SERVER_SETTINGS;
  let requests = 0;
  const inputs: UsageSummaryInput[] = [];
  const client = {
    [WS_METHODS.serverRefreshProviders]: refreshProviders,
    [WS_METHODS.serverRefreshUsageRates]: () => Effect.succeed(PRICING),
    [WS_METHODS.subscribeServerConfig]: () =>
      Stream.concat(
        Stream.make({ version: 1 as const, type: "snapshot" as const, config: CONFIG }),
        Stream.fromQueue(events),
      ),
    [WS_METHODS.serverGetUsageSummary]: (input: UsageSummaryInput) =>
      Effect.gen(function* () {
        requests += 1;
        inputs.push(input);
        const price = settings.usagePriceOverrides["custom-model"]?.inputCostPerMillionTokens ?? 0;
        yield* beforeRead(requests, input);
        return {
          contractVersion: USAGE_CONTRACT_VERSION,
          readAt: "2026-09-04T12:00:00Z",
          ...input,
          buckets: [
            {
              day: input.sinceDay,
              provider: "codex",
              model: "custom-model",
              totals: {
                uncachedInputTokens: 1_000_000,
                cachedInputTokens: 0,
                cacheCreationTokens: 0,
                outputTokens: 0,
                reasoningTokens: 0,
              },
              costUsd: price,
              cacheSavingsUsd: 0,
              costSource: price === 0 ? "unpriced" : "modelPriced",
              records: 1,
              unpricedRecords: price === 0 ? 1 : 0,
              sessions: 1,
            },
          ],
          sources: sources(input),
          pricing: PRICING,
          scanDurationMs: 0,
        } satisfies UsageSummary;
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession = {
    client,
    initialConfig: Effect.succeed(CONFIG),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const cache = makeMemoryCacheStore();
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      Layer.succeed(Persistence.EnvironmentCacheStore, cache),
      Layer.succeed(EnvironmentQueryStore, queryStore),
    ),
  );
  const initialConfigValueAtom = Atom.make(CONFIG);
  const atoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () => initialConfigValueAtom,
  });
  const sessionState = createEnvironmentSessionAtoms(runtime).sessionStateAtom(
    TARGET.environmentId,
  );
  const registry = yield* Effect.acquireRelease(
    Effect.sync(() =>
      AtomRegistry.make({
        initialValues: [
          [
            sessionState,
            AsyncResult.success({ authenticated: true, permissions: [AuthOrchestrationReadScope] }),
          ],
        ],
      }),
    ),
    (registry) => Effect.sync(() => registry.dispose()),
  );
  const updateSettings = Effect.fn("ServerUsageTest.updateSettings")(function* (
    next: ServerSettings,
  ) {
    settings = next;
    yield* Queue.offer(events, {
      version: 1,
      type: "settingsUpdated",
      payload: { settings },
    });
    // An equal settings document keeps the previous object, so match on content.
    yield* AtomRegistry.toStream(registry, atoms.settingsValueAtom(TARGET.environmentId)).pipe(
      Stream.filter((current) => current !== null && sameServerSettings(current, next)),
      Stream.runHead,
    );
  });
  return {
    registry,
    atoms,
    requests: () => requests,
    inputs: () => inputs,
    updateSettings,
    summary: (input = INPUT) => atoms.usageSummary({ environmentId: TARGET.environmentId, input }),
  };
});

it.effect("an explicit account reload cannot join a background model refresh", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const reads: boolean[] = [];
    const { registry, atoms } = yield* makeHarness(undefined, undefined, null, (input) =>
      Effect.gen(function* () {
        reads.push(input.reloadSecrets === true);
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(release);
        return { providers: [] };
      }),
    );
    const refresh = (reloadSecrets: boolean) =>
      atoms.refreshProviders
        .run(registry, {
          environmentId: TARGET.environmentId,
          input: { refreshModels: true, reloadSecrets },
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
    const background = yield* refresh(false);
    yield* Deferred.await(started);
    const manual = yield* refresh(true);
    const repeated = yield* refresh(true);
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.joinAll([background, manual, repeated]);
    expect(reads).toEqual([false, true]);
  }),
);

function waitForSummary<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<UsageSummary, E>>,
  predicate: (summary: UsageSummary) => boolean = () => true,
  allowWaiting = false,
) {
  return AtomRegistry.toStream(registry, atom).pipe(
    Stream.filterMap((result) =>
      AsyncResult.isSuccess(result) && (allowWaiting || !result.waiting) && predicate(result.value)
        ? Result.succeed(result.value)
        : Result.failVoid,
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const makeRefreshingHarness = Effect.fn("ServerUsageTest.makeRefreshingHarness")(function* (
  followUp: Effect.Effect<void, UsageReadError>,
) {
  const followUpStarted = yield* Deferred.make<void>();
  const harness = yield* makeHarness(
    (_request, input) =>
      input.awaitRefresh === true
        ? Deferred.succeed(followUpStarted, undefined).pipe(Effect.andThen(followUp))
        : Effect.void,
    // The saved answer differs from the plain one, so a test can tell which was kept.
    (input) => [
      {
        ...cursorSource(input.awaitRefresh !== true),
        ...(input.provisional === true ? { scannedFiles: 0 } : {}),
      },
    ],
  );
  return { ...harness, followUpStarted };
});

it.effect("restarts a pending usage read after a price change", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const harness = yield* makeHarness((request) =>
      request === 1
        ? Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
          )
        : Effect.void,
    );
    const summary = harness.summary();
    const unmount = harness.registry.mount(summary);
    yield* Deferred.await(started);
    yield* harness.updateSettings({
      ...DEFAULT_SERVER_SETTINGS,
      usagePriceOverrides: {
        "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
      },
    });
    yield* waitForSummary(harness.registry, summary, (value) => value.buckets[0]?.costUsd === 5);
    yield* Deferred.await(interrupted);
    expect(harness.requests()).toBe(2);
    unmount();
  }),
);

it.effect("keeps the cached usage summary when the awaited refresh fails", () =>
  Effect.gen(function* () {
    const harness = yield* makeRefreshingHarness(
      Effect.fail(new UsageReadError({ reason: "scanFailed", detail: "Cursor is down" })),
    );
    const summary = harness.summary();
    const unmount = harness.registry.mount(summary);
    expect((yield* waitForSummary(harness.registry, summary)).sources).toEqual([
      cursorSource(true),
    ]);
    expect(AsyncResult.isSuccess(harness.registry.get(summary))).toBe(true);
    // The saved answer is followed by a plain read before the one that waits for Cursor.
    expect(
      harness.inputs().map(({ provisional, awaitRefresh }) => ({ provisional, awaitRefresh })),
    ).toEqual([
      { provisional: true, awaitRefresh: undefined },
      { provisional: undefined, awaitRefresh: undefined },
      { provisional: undefined, awaitRefresh: true },
    ]);
    // With figures on screen, a refresh reads them exactly instead of asking for saved ones.
    yield* harness.updateSettings({
      ...DEFAULT_SERVER_SETTINGS,
      usagePriceOverrides: {
        "custom-model": { inputCostPerMillionTokens: 5, outputCostPerMillionTokens: 10 },
      },
    });
    yield* waitForSummary(harness.registry, summary, (value) => value.buckets[0]?.costUsd === 5);
    expect(harness.inputs()[3]?.provisional).toBeUndefined();
    unmount();
  }),
);

it.effect(
  "persists settled daily usage summaries, skips provisional RPC when cached, and skips hourly persistence",
  () =>
    Effect.gen(function* () {
      const saved = new Map<string, string>();
      const store: NonNullable<typeof EnvironmentQueryStore.Service> = {
        load: (_environmentId, key) => Effect.succeed(Option.fromUndefinedOr(saved.get(key))),
        save: (_environmentId, key, payload) =>
          Effect.sync(() => {
            saved.set(key, payload);
          }),
      };

      const first = yield* makeHarness(
        () => Effect.void,
        () => [],
        store,
      );
      const firstSummary = first.summary();
      const unmountFirst = first.registry.mount(firstSummary);
      yield* waitForSummary(first.registry, firstSummary);
      yield* Effect.yieldNow;
      expect(saved.size).toBe(1);
      unmountFirst();

      // A fresh client registry emits the persisted summary immediately and skips provisional RPC.
      const liveStarted = yield* Deferred.make<void>();
      const releaseLive = yield* Deferred.make<void>();
      const second = yield* makeHarness(
        () =>
          Deferred.succeed(liveStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseLive)),
          ),
        () => [],
        store,
      );
      const secondSummary = second.summary();
      const unmountSecond = second.registry.mount(secondSummary);
      const cached = yield* waitForSummary(second.registry, secondSummary, undefined, true);
      expect(cached.sinceDay).toBe(INPUT.sinceDay);
      yield* Deferred.await(liveStarted);
      expect(
        second.inputs().map(({ provisional, maxStaleMs }) => ({ provisional, maxStaleMs })),
      ).toEqual([{ provisional: undefined, maxStaleMs: 60_000 }]);
      yield* Deferred.succeed(releaseLive, undefined);
      yield* waitForSummary(second.registry, secondSummary);
      unmountSecond();

      // Hourly windows are not persisted to EnvironmentQueryStore.
      const savedBeforeHourly = saved.size;
      const hourlySummary = second.summary({
        ...INPUT,
        resolution: "hour",
        sinceTime: "2026-09-03T12:00:00.000Z",
        untilTime: "2026-09-04T12:00:00.000Z",
      });
      const unmountHourly = second.registry.mount(hourlySummary);
      yield* waitForSummary(second.registry, hourlySummary);
      yield* Effect.yieldNow;
      expect(saved.size).toBe(savedBeforeHourly);
      unmountHourly();

      // Forced refresh disables maxStaleMs on both the initial read and any refreshing follow-up.
      const forcedHarness = yield* makeRefreshingHarness(Effect.void);
      const forcedSummary = forcedHarness.summary({ ...INPUT, maxStaleMs: 30_000 });
      const unmountForced = forcedHarness.registry.mount(forcedSummary);
      yield* waitForSummary(forcedHarness.registry, forcedSummary);
      const countBeforeForced = forcedHarness.inputs().length;
      yield* Effect.promise(() =>
        runAtomCommand(forcedHarness.registry, forcedHarness.atoms.refreshUsageRates, {
          environmentId: TARGET.environmentId,
          input: {},
        }),
      );
      forcedHarness.registry.refresh(forcedSummary);
      yield* waitForSummary(
        forcedHarness.registry,
        forcedSummary,
        () => forcedHarness.inputs().length >= countBeforeForced + 2,
      );
      const forcedCalls = forcedHarness.inputs().slice(countBeforeForced);
      expect(
        forcedCalls.map(({ awaitRefresh, maxStaleMs }) => ({ awaitRefresh, maxStaleMs })),
      ).toEqual([
        { awaitRefresh: undefined, maxStaleMs: undefined },
        { awaitRefresh: true, maxStaleMs: undefined },
      ]);
      unmountForced();
    }),
);
