import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { runCachePersistence } from "./cachePersistence.ts";
import { v2Project, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  createEnvironmentShellAtoms,
  EMPTY_SHELL_STATE,
  type EnvironmentShellState,
  makeEnvironmentShellState,
} from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});
const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};
const LIVE_SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};
const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const CACHED_SEQUENCE = 7;
const HTTP_SEQUENCE = 9;
const CURRENT_ORIGIN = {
  serverVersion: "1.0.0",
  databaseMigration: null,
  omitIdleSubagents: false,
  omitOlderSettled: false,
};
const RECENT_ORIGIN = { ...CURRENT_ORIGIN, snapshotAt: NOW - HOUR };
const FAMILY_DESCRIPTOR = {
  serverVersion: "1.0.0",
  capabilities: { shellThreadFamilies: true, shellOlderSettled: true },
} as ExecutionEnvironmentDescriptor;
const FAMILY_CONFIG = {
  shellThreadFamilies: true,
  shellOlderSettled: true,
  environment: { serverVersion: "1.0.0", environmentId: TARGET.environmentId },
};
const FAMILY_FLAGS = { omitIdleSubagents: true, omitOlderSettled: true };
const SHELL_WIRE_FLAGS = { compactShell: true, compactIds: true, acceptShellDeltas: true };

const session = (client: WsRpcProtocolClient): RpcSession.RpcSession => ({
  client,
  initialConfig: Effect.succeed({
    shellResumeCompletionMarker: true,
    environment: { serverVersion: "1.0.0" },
  } as never),
  subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
  ready: Effect.void,
  probe: Effect.void,
  inboundFrames: Effect.succeed(0),
  awaitingReply: Effect.succeed(false),
  closed: Effect.never,
});

const makeMemoryCacheStore = (options?: {
  readonly initialShell?: Persistence.CachedShellSnapshot;
  readonly onSaveShell?: Persistence.EnvironmentCacheStore["Service"]["saveShell"];
}): Persistence.EnvironmentCacheStore["Service"] => {
  const shells = new Map<EnvironmentId, Persistence.CachedShellSnapshot>(
    options?.initialShell ? [[TARGET.environmentId, options.initialShell]] : [],
  );
  return Persistence.EnvironmentCacheStore.of({
    loadShell: (id) => Effect.sync(() => Option.fromUndefinedOr(shells.get(id))),
    saveShell: (id, snapshot, origin) =>
      Effect.sync(() => void shells.set(id, origin ? { ...snapshot, origin } : snapshot)).pipe(
        Effect.andThen(options?.onSaveShell?.(id, snapshot, origin) ?? Effect.void),
      ),
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: (id) => Effect.sync(() => void shells.delete(id)),
  });
};

const makeShellHarness = Effect.fn("makeShellHarness")(function* (options: {
  readonly activeSession?: RpcSession.RpcSession | null;
  readonly openingSession?: RpcSession.RpcSession | null;
  readonly state?: SupervisorConnectionState;
  readonly prepared?: PreparedConnection;
  readonly cachedShell?: Persistence.CachedShellSnapshot;
  readonly onSaveShell?: Persistence.EnvironmentCacheStore["Service"]["saveShell"];
  readonly load?: ShellSnapshotLoader.ShellSnapshotLoader["Service"]["load"];
  readonly wakeups?: Stream.Stream<ConnectionWakeups.ConnectionWakeup>;
}) {
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>(
    options.state ?? AVAILABLE_CONNECTION_STATE,
  );
  const activeSession = yield* SubscriptionRef.make(
    Option.fromNullOr(options.activeSession ?? null),
  );
  const openingSession = yield* SubscriptionRef.make(
    Option.fromNullOr(options.openingSession ?? null),
  );
  const prepared = yield* SubscriptionRef.make(Option.some(options.prepared ?? PREPARED));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: supervisorState,
    session: activeSession,
    ...(options.openingSession === undefined ? {} : { openingSession }),
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
  const base = makeEnvironmentShellState().pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(
      Persistence.EnvironmentCacheStore,
      makeMemoryCacheStore({
        ...(options.cachedShell ? { initialShell: options.cachedShell } : {}),
        ...(options.onSaveShell ? { onSaveShell: options.onSaveShell } : {}),
      }),
    ),
    Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
      load: options.load ?? (() => Effect.succeedNone),
    }),
  );
  const shellState = yield* options.wakeups
    ? base.pipe(
        Effect.provideService(ConnectionWakeups.ConnectionWakeups, { changes: options.wakeups }),
      )
    : base;
  return { shellState, supervisorState, activeSession, openingSession, prepared };
});

const makeColdStart = Effect.fn("makeColdStart")(function* (
  origin: Persistence.ShellCacheOrigin | undefined,
  early?: {
    readonly serverResumes: boolean;
    readonly holdLoads?: boolean;
    readonly snapshotSequence?: number;
    readonly emptyCache?: boolean;
    readonly cachedSequence?: number;
    readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  },
) {
  yield* TestClock.setTime(NOW);
  const cachedSequence = early?.cachedSequence ?? CACHED_SEQUENCE;
  const subscriptions = yield* Queue.unbounded<{
    readonly input: unknown;
    readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
  }>();
  const saved = yield* Queue.unbounded<{
    readonly snapshot: OrchestrationV2ShellSnapshot;
    readonly origin: Persistence.ShellCacheOrigin | undefined;
  }>();
  const httpLoads = yield* Ref.make(0);
  const loadOptions = yield* Queue.unbounded<ShellSnapshotLoader.ShellSnapshotOptions>();
  const releases = yield* Queue.unbounded<void>();
  const scope = yield* Effect.scope;
  const holdLoad = early?.holdLoads
    ? Scope.addFinalizer(scope, Queue.shutdown(releases)).pipe(Effect.andThen(Queue.take(releases)))
    : Effect.void;
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
          yield* Queue.offer(subscriptions, { input, events });
          return Stream.fromQueue(events);
        }),
      ),
  } as unknown as WsRpcProtocolClient;
  const cachedShell: Persistence.CachedShellSnapshot | undefined = early?.emptyCache
    ? undefined
    : {
        ...v2ShellSnapshot,
        ...(early?.threads ? { threads: early.threads } : {}),
        snapshotSequence: cachedSequence,
        ...(origin ? { origin } : {}),
      };
  const { shellState, activeSession, prepared } = yield* makeShellHarness({
    activeSession: early ? null : session(client),
    prepared: early ? { ...PREPARED, descriptor: FAMILY_DESCRIPTOR } : PREPARED,
    ...(cachedShell ? { cachedShell } : {}),
    onSaveShell: (_id, snapshot, o) =>
      Queue.offer(saved, { snapshot, origin: o }).pipe(Effect.asVoid),
    load: (_p, options = {}) =>
      Queue.offer(loadOptions, options).pipe(
        Effect.andThen(holdLoad),
        Effect.andThen(Ref.updateAndGet(httpLoads, (c) => c + 1)),
        Effect.map((c) =>
          Option.some<ShellSnapshotLoader.ShellHttpAnswer>(
            early?.serverResumes && options.resumeFrom !== undefined
              ? { resumable: true }
              : {
                  ...v2ShellSnapshot,
                  snapshotSequence: early?.snapshotSequence ?? HTTP_SEQUENCE + c - 1,
                  projectIdentities: `identities-${c}`,
                },
          ),
        ),
      ),
  });
  return {
    shellState,
    subscriptions,
    saved,
    httpLoads,
    loadOptions,
    releaseLoads: Queue.offer(releases, undefined),
    prepareAgain: SubscriptionRef.set(prepared, Option.none()).pipe(
      Effect.andThen(
        SubscriptionRef.set(
          prepared,
          Option.some({ ...PREPARED, descriptor: { ...FAMILY_DESCRIPTOR } }),
        ),
      ),
    ),
    connect: (config: object, claimed?: Deferred.Deferred<void>) =>
      SubscriptionRef.set(
        activeSession,
        Option.some({
          ...session(client),
          initialConfig: (claimed ? Deferred.succeed(claimed, undefined) : Effect.void).pipe(
            Effect.as(config as never),
          ),
        }),
      ),
    reconnect: SubscriptionRef.set(activeSession, Option.some(session(client))),
    liveAt: (sequence: number) =>
      SubscriptionRef.changes(shellState).pipe(
        Stream.filter(
          (s) =>
            s.status === "live" &&
            Option.exists(s.snapshot, (snap) => snap.snapshotSequence === sequence),
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      ),
  };
});

describe("environment shell synchronization", () => {
  it("publishes a complete list for each shell update without intermediate rows", () => {
    const snapshot = (titles: string[]) =>
      AsyncResult.success<EnvironmentShellState>({
        ...EMPTY_SHELL_STATE,
        snapshot: Option.some({
          ...LIVE_SHELL_SNAPSHOT,
          threads: titles.map((title, i) => ({
            ...v2ThreadShell,
            id: ThreadId.make(`t-${i}`),
            title,
          })),
        }),
      });
    const source = Atom.make(snapshot(["a", "b", "c"]));
    const runtime = Atom.runtime(Layer.effectContext(Effect.die("Unexpected live connection")));
    const stream = vi.spyOn(runtime, "atom").mockReturnValue(source);
    const registry = AtomRegistry.make();
    try {
      const state = createEnvironmentShellAtoms(runtime).stateValueAtom(TARGET.environmentId);
      const rows = [0, 1, 2].map((i) =>
        Atom.map(state, (value) => Option.getOrThrow(value.snapshot).threads[i]!.title),
      );
      const list = Atom.make((get) => rows.map((row) => get(row)));
      const counts = [0, 0, 0];
      const seen: string[][] = [];
      rows.forEach((row, i) =>
        registry.subscribe(row, () => {
          counts[i]! += 1;
        }),
      );
      registry.subscribe(list, (titles) => seen.push(titles));
      registry.set(source, snapshot(["A", "B", "c"]));
      expect(seen).toEqual([["A", "B", "c"]]);
      expect(counts).toEqual([1, 1, 0]);
      registry.set(source, snapshot(["a", "b", "c"]));
      expect(seen).toEqual([
        ["A", "B", "c"],
        ["a", "b", "c"],
      ]);
    } finally {
      registry.dispose();
      stream.mockRestore();
    }
  });

  it.effect(
    "batches updates, resets cleanly on authoritative snapshots, and skips unchanged persists",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const saved = yield* SubscriptionRef.make<ReadonlyArray<OrchestrationV2ShellSnapshot>>([]);
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { shellState, supervisorState } = yield* makeShellHarness({
              activeSession: session(client),
              onSaveShell: (_id, snap) => SubscriptionRef.update(saved, (a) => [...a, snap]),
            });
            yield* SubscriptionRef.set(supervisorState, {
              ...AVAILABLE_CONNECTION_STATE,
              desired: true,
              network: "online" as const,
              phase: "connected" as const,
              attempt: 1,
              generation: 1,
            });
            yield* Queue.offerAll(events, [
              { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT },
              { kind: "synchronized" },
            ]);
            yield* SubscriptionRef.changes(shellState).pipe(
              Stream.filter((s) => s.status === "live"),
              Stream.runHead,
            );
            yield* TestClock.adjust("500 millis");
            yield* Queue.offer(events, {
              kind: "thread.updated",
              sequence: 10,
              location: "active",
              thread: v2ThreadShell,
            });
            yield* SubscriptionRef.changes(shellState).pipe(
              Stream.filter((s) => Option.exists(s.snapshot, (x) => x.snapshotSequence === 10)),
              Stream.runHead,
            );
            yield* TestClock.adjust("10 seconds");
            expect((yield* SubscriptionRef.get(saved)).map((s) => s.snapshotSequence)).toEqual([1]);

            const resetRow = { ...v2ThreadShell, id: ThreadId.make("reset-row") };
            yield* Queue.offerAll(events, [
              {
                kind: "snapshot",
                snapshot: {
                  ...LIVE_SHELL_SNAPSHOT,
                  snapshotSequence: 4,
                  projects: [{ ...v2Project, title: "Reset" }],
                  threads: [resetRow],
                },
              },
              { kind: "synchronized" },
            ]);
            const reset = Option.getOrThrow(
              yield* SubscriptionRef.changes(shellState).pipe(
                Stream.filter((s) => Option.exists(s.snapshot, (x) => x.snapshotSequence === 4)),
                Stream.runHead,
              ),
            );
            expect(reset.removedAt.size).toBe(0);
            expect(Option.getOrThrow(reset.snapshot).threads).toEqual([resetRow]);
          }),
        );
        expect(
          (yield* SubscriptionRef.get(saved)).map((s) => [
            s.snapshotSequence,
            s.projects[0]?.title,
          ]),
        ).toEqual([
          [1, v2Project.title],
          [4, "Reset"],
        ]);
      }),
  );

  it.effect(
    "reuses unchanged thread rows across reconnect snapshots and publishes stage transitions",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () => Stream.fromQueue(events),
        } as unknown as WsRpcProtocolClient;
        const { shellState, supervisorState } = yield* makeShellHarness({
          activeSession: session(client),
        });
        const renamed = { ...v2ThreadShell, id: ThreadId.make("renamed") };
        const linked = {
          ...v2ThreadShell,
          id: ThreadId.make("linked"),
          pullRequests: [{ linked: true }] as never,
        };
        yield* Queue.offerAll(events, [
          {
            kind: "snapshot",
            snapshot: {
              ...LIVE_SHELL_SNAPSHOT,
              snapshotSequence: 2,
              threads: [v2ThreadShell, renamed, linked],
            },
          },
          { kind: "synchronized" },
        ]);
        const first = Option.getOrThrow(
          Option.flatMap(
            yield* SubscriptionRef.changes(shellState).pipe(
              Stream.filter((s) => s.status === "live"),
              Stream.runHead,
            ),
            (s) => s.snapshot,
          ),
        );
        yield* Queue.offer(events, {
          kind: "snapshot",
          snapshot: {
            ...first,
            snapshotSequence: 3,
            threads: [
              { ...v2ThreadShell, modelSelection: { ...v2ThreadShell.modelSelection } },
              { ...renamed, title: "New" },
              { ...linked, pullRequests: undefined },
            ],
          },
        });
        const second = Option.getOrThrow(
          Option.getOrThrow(
            yield* SubscriptionRef.changes(shellState).pipe(
              Stream.filter((s) => Option.exists(s.snapshot, (x) => x.snapshotSequence === 3)),
              Stream.runHead,
            ),
          ).snapshot,
        );
        expect(second.threads[0]).toBe(first.threads[0]);
        expect(second.threads[1]?.title).toBe("New");
        expect(second.threads[2]?.pullRequests).toBeUndefined();

        let disconnects = 0;
        const statuses = yield* SubscriptionRef.changes(shellState).pipe(
          Stream.map((s) => s.status),
          Stream.takeUntil((st) => st === "cached" && ++disconnects === 2),
          Stream.runCollect,
          Effect.forkChild({ startImmediately: true }),
        );
        for (const phase of [
          { phase: "connected" as const, stage: null },
          { phase: "backoff" as const, stage: null },
          { phase: "connecting" as const, stage: "preparing" as const },
          { phase: "connecting" as const, stage: "synchronizing" as const },
          { phase: "backoff" as const, stage: null },
        ]) {
          yield* SubscriptionRef.set(supervisorState, {
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            ...phase,
          });
        }
        expect(yield* Fiber.join(statuses)).toEqual(["live", "cached", "synchronizing", "cached"]);
      }),
  );

  it.effect("coalesces bursty updates after the 10s throttle via the 500ms trailing debounce", () =>
    Effect.gen(function* () {
      const queue = yield* Queue.sliding<number>(1);
      const saved: number[] = [];
      yield* runCachePersistence(queue, (n) => Effect.sync(() => void saved.push(n))).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Queue.offer(queue, 1);
      yield* TestClock.adjust("500 millis");
      expect(saved).toEqual([1]);
      yield* TestClock.adjust("10 seconds");
      yield* Queue.offer(queue, 2);
      yield* TestClock.adjust("200 millis");
      expect(saved).toEqual([1]);
      yield* Queue.offer(queue, 3);
      yield* TestClock.adjust("300 millis");
      expect(saved).toEqual([1, 3]);
    }),
  );
});

describe("environment shell cold start", () => {
  it.effect.each([
    { label: "matching recent origin", origin: RECENT_ORIGIN, resumes: true },
    { label: "missing origin", origin: undefined, resumes: false },
    {
      label: "different migration",
      origin: { ...RECENT_ORIGIN, databaseMigration: 70 },
      resumes: false,
    },
    {
      label: "stale 12h origin",
      origin: { ...RECENT_ORIGIN, snapshotAt: NOW - 12 * HOUR },
      resumes: false,
    },
  ])("cold starts from $label (resumes: $resumes)", ({ origin, resumes }) =>
    Effect.gen(function* () {
      const h = yield* makeColdStart(origin);
      const first = yield* Queue.take(h.subscriptions);
      expect(first.input).toMatchObject({
        afterSequence: resumes ? CACHED_SEQUENCE : HTTP_SEQUENCE,
      });
      expect(yield* Ref.get(h.httpLoads)).toBe(resumes ? 0 : 1);
      yield* Queue.offer(first.events, { kind: "synchronized" });
      expect(
        (yield* h.liveAt(resumes ? CACHED_SEQUENCE : HTTP_SEQUENCE)).generation,
      ).toBeGreaterThan(0);
      if (!resumes) {
        yield* TestClock.adjust("500 millis");
        expect(yield* Queue.take(h.saved)).toMatchObject({
          snapshot: { snapshotSequence: HTTP_SEQUENCE },
          origin: { ...CURRENT_ORIGIN, snapshotAt: NOW },
        });
      }
    }),
  );

  it.effect(
    "resumes held rows while HTTP stalls, takes socket snapshot when empty, and reloads on snapshot-required",
    () =>
      Effect.gen(function* () {
        const held = yield* makeColdStart(
          { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          { serverResumes: false, holdLoads: true },
        );
        yield* Queue.take(held.loadOptions);
        const claimed = yield* Deferred.make<void>();
        yield* held.connect(FAMILY_CONFIG, claimed);
        yield* Deferred.await(claimed);
        const first = yield* Queue.take(held.subscriptions);
        expect(first.input).toMatchObject({
          afterSequence: CACHED_SEQUENCE,
          httpSnapshotFallback: true,
        });
        yield* Queue.offerAll(first.events, [
          {
            kind: "thread.removed",
            sequence: HTTP_SEQUENCE + 1,
            location: "active",
            threadId: ThreadId.make("gone"),
          },
          { kind: "synchronized" },
        ]);
        yield* held.liveAt(HTTP_SEQUENCE + 1);
        yield* held.releaseLoads;
        yield* TestClock.adjust("1 millis");
        expect(yield* Ref.get(held.httpLoads)).toBe(0);

        const empty = yield* makeColdStart(undefined, {
          serverResumes: false,
          holdLoads: true,
          emptyCache: true,
        });
        yield* Queue.take(empty.loadOptions);
        const emptyClaimed = yield* Deferred.make<void>();
        yield* empty.connect(FAMILY_CONFIG, emptyClaimed);
        yield* Deferred.await(emptyClaimed);
        yield* TestClock.adjust("30 millis");
        const emptySub = yield* Queue.take(empty.subscriptions);
        expect(emptySub.input).toEqual({
          ...FAMILY_FLAGS,
          ...SHELL_WIRE_FLAGS,
          requestCompletionMarker: true,
        });

        const reqSnap = yield* makeColdStart(RECENT_ORIGIN);
        const coldResume = yield* Queue.take(reqSnap.subscriptions);
        yield* Queue.offer(coldResume.events, { kind: "snapshot-required" });
        const coldReload = yield* Queue.take(reqSnap.subscriptions);
        expect(coldReload.input).toMatchObject({ afterSequence: HTTP_SEQUENCE });
        expect(coldReload.input).not.toHaveProperty("httpSnapshotFallback");
        expect(yield* Ref.get(reqSnap.httpLoads)).toBe(1);
      }),
  );

  it.effect(
    "recovers from stream defects, advances cursor only on valid synchronized markers, and reloads on missing thread.patched",
    () =>
      Effect.gen(function* () {
        const h = yield* makeColdStart(
          { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          { serverResumes: true, cachedSequence: 10_000, snapshotSequence: 12_000 },
        );
        yield* Queue.take(h.loadOptions);
        yield* h.connect(FAMILY_CONFIG);
        const first = yield* Queue.take(h.subscriptions);
        yield* Queue.offer(first.events, { kind: "synchronized", throughSequence: 10_900 });
        yield* h.liveAt(10_900);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(h.saved)).toBe(0);

        yield* Queue.offer(first.events, {
          kind: "thread.patched",
          sequence: 10_901,
          location: "active",
          threadId: ThreadId.make("missing"),
          patch: { title: "Ghost" },
        });
        const reloaded = yield* Queue.take(h.subscriptions);
        expect(reloaded.input).toMatchObject({ afterSequence: 12_000 });
        yield* Queue.failCause(reloaded.events, Cause.die(new Error("shell boom")));
        yield* SubscriptionRef.changes(h.shellState).pipe(
          Stream.filter((s) => Option.isSome(s.error)),
          Stream.runHead,
        );
        yield* TestClock.adjust("250 millis");
        expect((yield* Queue.take(h.subscriptions)).input).toMatchObject({ afterSequence: 12_000 });
      }),
  );

  it.effect(
    "discards opening-session snapshots with wrong environmentId and rejects invalid same-chunk missing patches",
    () =>
      Effect.gen(function* () {
        const wrongConfig = yield* Deferred.make<never>();
        const wrongSubs = yield* Queue.unbounded<{
          readonly input: unknown;
          readonly events: Queue.Queue<OrchestrationV2ShellStreamItem>;
        }>();
        const saved = yield* Queue.unbounded<OrchestrationV2ShellSnapshot>();
        const client = {
          [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
                yield* Queue.offer(wrongSubs, { input, events });
                return Stream.fromQueue(events);
              }),
            ),
        } as unknown as WsRpcProtocolClient;
        const { shellState } = yield* makeShellHarness({
          activeSession: null,
          openingSession: {
            ...session(client),
            initialConfig: Deferred.await(wrongConfig) as never,
          },
          prepared: { ...PREPARED, descriptor: FAMILY_DESCRIPTOR },
          onSaveShell: (_id, s) => Queue.offer(saved, s).pipe(Effect.asVoid),
        });
        const sub = yield* Queue.take(wrongSubs);
        yield* Queue.offerAll(sub.events, [
          { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 99 } },
          { kind: "synchronized" },
        ]);
        yield* TestClock.adjust("1 millis");
        expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());
        yield* Deferred.succeed(wrongConfig, {
          ...FAMILY_CONFIG,
          environment: { ...FAMILY_CONFIG.environment, environmentId: EnvironmentId.make("other") },
        } as never);
        yield* TestClock.adjust("500 millis");
        expect((yield* SubscriptionRef.get(shellState)).snapshot).toEqual(Option.none());
        expect(yield* Queue.size(saved)).toBe(0);

        const h = yield* makeColdStart(
          { ...RECENT_ORIGIN, ...FAMILY_FLAGS },
          {
            serverResumes: true,
            holdLoads: true,
            cachedSequence: 10_000,
            snapshotSequence: 12_000,
          },
        );
        yield* Queue.take(h.loadOptions);
        yield* h.connect(FAMILY_CONFIG);
        const initial = yield* Queue.take(h.subscriptions);
        yield* Queue.offerAll(initial.events, [
          {
            kind: "thread.updated",
            sequence: 10_050,
            location: "active",
            thread: { ...v2ThreadShell, title: "Should not commit" },
          },
          {
            kind: "thread.patched",
            sequence: 10_100,
            location: "active",
            threadId: ThreadId.make("missing"),
            patch: { title: "Missing" },
          },
          { kind: "synchronized", throughSequence: 10_900 },
        ]);
        expect(yield* Queue.take(h.loadOptions)).toEqual(FAMILY_FLAGS);
        expect(
          Option.getOrThrow((yield* SubscriptionRef.get(h.shellState)).snapshot).snapshotSequence,
        ).toBe(10_000);
        yield* h.releaseLoads;
      }),
  );
});
