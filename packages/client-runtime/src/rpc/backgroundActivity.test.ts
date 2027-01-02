import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "./protocol.ts";
import type * as RpcSession from "./session.ts";
import { makeBackgroundActivity } from "./backgroundActivity.ts";

function makeAppState() {
  const state: { current: string; listener: ((next: string) => void) | undefined } = {
    current: "active",
    listener: undefined,
  };
  return {
    source: {
      current: () => state.current,
      onChange: (listener: (next: string) => void) => {
        state.listener = listener;
        return () => {
          state.listener = undefined;
        };
      },
    },
    change: (next: string) => {
      state.current = next;
      state.listener?.(next);
    },
  };
}

const makeActivity = (
  appState = makeAppState(),
  clientId: Effect.Effect<string> = Effect.succeed("mobile-device"),
) =>
  makeBackgroundActivity({
    clientKind: "mobile",
    clientId,
    appState: appState.source,
  });

const connectedState = (generation: number): SupervisorConnectionState => ({
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  phase: "connected",
  generation,
});

const makeSupervisorFor = Effect.fn("TestBackgroundActivity.makeSupervisorFor")(function* (
  environmentId: EnvironmentId,
  onReport: (payload: ClientActivityReportInput) => Effect.Effect<void, string>,
) {
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: environmentId,
    httpBaseUrl: "https://environment.example.test",
    wsBaseUrl: "wss://environment.example.test",
  });
  const session: RpcSession.RpcSession = {
    client: {
      [WS_METHODS.serverReportClientActivity]: onReport,
    } as unknown as WsRpcProtocolClient,
    initialConfig: Effect.never,
    subscribeServerConfig: () => Stream.never,
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make(connectedState(1)),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
});

const makeReporterHarness = Effect.fn("TestBackgroundActivity.makeReporterHarness")(function* (
  environments: ReadonlyArray<readonly [EnvironmentId, { readonly enabled: boolean }]>,
  options?: {
    readonly clientId?: Effect.Effect<string>;
    readonly onReport?: (
      environmentId: EnvironmentId,
      payload: ClientActivityReportInput,
    ) => Effect.Effect<void, string>;
    readonly state?: EnvironmentRegistry.EnvironmentRegistry["Service"]["state"];
    readonly stateChanges?: EnvironmentRegistry.EnvironmentRegistry["Service"]["stateChanges"];
    readonly scope?: Scope.Scope;
  },
) {
  const appState = makeAppState();
  const activity = makeActivity(appState, options?.clientId);
  const reports: Array<ClientActivityReportInput> = [];
  const entries = yield* SubscriptionRef.make<
    ReadonlyMap<EnvironmentId, { readonly enabled: boolean }>
  >(new Map(environments));
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  const supervisorFor = (environmentId: EnvironmentId) =>
    Effect.gen(function* () {
      const existing = supervisors.get(environmentId);
      if (existing !== undefined) return existing;
      const created = yield* makeSupervisorFor(environmentId, (payload) => {
        reports.push(payload);
        return options?.onReport?.(environmentId, payload) ?? Effect.void;
      });
      supervisors.set(environmentId, created);
      return created;
    });
  const registry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries,
    ...(options?.state === undefined ? {} : { state: options.state }),
    ...(options?.stateChanges === undefined ? {} : { stateChanges: options.stateChanges }),
    run: <A, E, R>(environmentId: EnvironmentId, effect: Effect.Effect<A, E, R>) =>
      supervisorFor(environmentId).pipe(
        Effect.flatMap((supervisor) =>
          effect.pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          ),
        ),
      ),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const layer = activity.layerReporter.pipe(
    Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
  );
  if (options?.scope !== undefined) {
    yield* Layer.buildWithScope(layer, options.scope);
  } else {
    yield* Layer.build(layer);
  }
  return { appState, activity, reports, entries };
});

describe("mobile background activity", () => {
  it.effect("retains VCS demand only while the mobile subscription is active", () =>
    Effect.gen(function* () {
      const activity = makeActivity();
      const environmentId = EnvironmentId.make("mobile-environment");
      const releasePassive = yield* activity.observeSubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace", includeRemote: false },
      });
      expect(activity.retainedScopes(environmentId)).toEqual([]);
      const release = yield* activity.observeSubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });

      expect(activity.retainedScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* releasePassive;
      expect(activity.retainedScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(activity.retainedScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const activity = makeActivity();
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* activity.observeSubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* activity.observeSubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(activity.retainedScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(activity.retainedScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );

  it.effect("returns a release handle when a retained-scope listener throws", () =>
    Effect.gen(function* () {
      const activity = makeActivity();
      const environmentId = EnvironmentId.make("throwing-listener-environment");
      const removeListener = activity.onRetainedScopesChange(() => {
        throw new Error("listener failed");
      });

      const release = yield* activity.observeSubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "/workspace" },
      });
      expect(activity.retainedScopes(environmentId)).toEqual([
        { type: "vcs-status", cwd: "/workspace" },
      ]);

      yield* release;
      expect(activity.retainedScopes(environmentId)).toEqual([]);
      removeListener();
    }),
  );

  it.effect("ignores inactive and skips periodic reports while backgrounded", () =>
    Effect.gen(function* () {
      const { appState, reports } = yield* makeReporterHarness([
        [EnvironmentId.make("environment-reporter-test"), { enabled: true }],
      ]);
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(1);

      appState.change("background");
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(2);

      yield* TestClock.adjust("150 seconds");
      expect(reports).toHaveLength(2);

      appState.change("active");
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(3);

      yield* TestClock.adjust("75 seconds");
      expect(reports).toHaveLength(4);

      appState.change("inactive");
      yield* TestClock.adjust("75 seconds");
      expect(reports).toHaveLength(5);
      expect(reports.at(-1)).toMatchObject({
        appState: "inactive",
        visible: true,
        focused: true,
        recentlyInteracted: true,
        ttlMs: 120_000,
      });

      appState.change("active");
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(5);

      appState.change("background");
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(6);
      expect(reports.at(-1)).toMatchObject({ appState: "background", visible: false });

      appState.change("unknown");
      yield* TestClock.adjust("90 seconds");
      expect(reports).toHaveLength(6);
    }),
  );

  // The test clock never advances on its own, like Android's JS timers in the background.
  it.effect("tells hosts about backgrounding without waiting on a timer", () =>
    Effect.gen(function* () {
      const sent = yield* Queue.unbounded<ClientActivityReportInput>();
      const { appState } = yield* makeReporterHarness(
        [[EnvironmentId.make("environment-reporter-test"), { enabled: true }]],
        { onReport: (_environmentId, payload) => Queue.offer(sent, payload) },
      );

      appState.change("background");
      expect(yield* Queue.take(sent)).toMatchObject({
        appState: "background",
        visible: false,
        focused: false,
      });
    }),
  );

  it.effect("defers options.clientId until the first activity report and caches it", () =>
    Effect.gen(function* () {
      let clientIdCalls = 0;
      const { appState, reports, entries } = yield* makeReporterHarness([], {
        clientId: Effect.sync(() => {
          clientIdCalls += 1;
          return `mobile-device-${clientIdCalls}`;
        }),
      });
      expect(clientIdCalls).toBe(0);

      yield* TestClock.adjust("1 second");
      expect(clientIdCalls).toBe(0);
      expect(reports).toHaveLength(0);

      // Disabled-only entries must skip both clientId lookup and activity reports.
      yield* SubscriptionRef.set(
        entries,
        new Map([[EnvironmentId.make("env-disabled"), { enabled: false }]]),
      );
      yield* TestClock.adjust("1 second");
      expect(clientIdCalls).toBe(0);
      expect(reports).toHaveLength(0);

      yield* SubscriptionRef.set(
        entries,
        new Map([
          [EnvironmentId.make("env-lazy-client-id"), { enabled: true }],
          [EnvironmentId.make("env-disabled"), { enabled: false }],
        ]),
      );
      yield* TestClock.adjust("1 second");
      expect(clientIdCalls).toBe(1);
      expect(reports).toHaveLength(1);
      expect(reports[0]?.environmentId).toBe(EnvironmentId.make("env-lazy-client-id"));
      expect(reports[0]?.clientId).toBe("mobile-device-1");

      appState.change("background");
      yield* TestClock.adjust("1 second");
      expect(clientIdCalls).toBe(1);
      expect(reports).toHaveLength(2);
      expect(reports[1]?.clientId).toBe("mobile-device-1");
    }),
  );

  it.effect(
    "skips unchanged environments on scope edits and stays within the 120s lease TTL over 5 minutes",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("mobile-env-a");
        const envB = EnvironmentId.make("mobile-env-b");
        const { activity, reports } = yield* makeReporterHarness([
          [envA, { enabled: true }],
          [envB, { enabled: true }],
        ]);
        yield* TestClock.adjust("1 second");
        expect(reports.map((report) => report.environmentId)).toEqual([envA, envB]);
        expect(reports[0]?.ttlMs).toBe(120_000);

        const release = yield* activity.observeSubscription({
          environmentId: envA,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/workspace-a" },
        });
        yield* TestClock.adjust("1 second");
        expect(reports.slice(2).map((report) => report.environmentId)).toEqual([envA]);

        yield* release;
        yield* TestClock.adjust("1 second");

        // Advance 5 minutes from steady state and confirm every renewal stays within 120s TTL
        // at 75s spacing.
        reports.length = 0;
        yield* TestClock.adjust("300 seconds");
        const envBReports = reports.filter((report) => report.environmentId === envB);
        expect(envBReports).toHaveLength(4);
        for (let index = 1; index < envBReports.length; index += 1) {
          const previousAt = DateTime.toEpochMillis(envBReports[index - 1]!.observedAt);
          const currentAt = DateTime.toEpochMillis(envBReports[index]!.observedAt);
          expect(currentAt - previousAt).toBeLessThan(envBReports[index - 1]!.ttlMs!);
        }
      }),
  );

  it.effect(
    "re-reports immediately on WebSocket reconnect even within the unchanged-skip window",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("mobile-reconnect-env");
        const connectionState = yield* SubscriptionRef.make<SupervisorConnectionState>(
          connectedState(1),
        );
        const { reports } = yield* makeReporterHarness([[environmentId, { enabled: true }]], {
          state: () => SubscriptionRef.get(connectionState),
          stateChanges: () => SubscriptionRef.changes(connectionState),
        });
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        // Drop and reconnect 5s later (inside the 15s unchanged-skip window).
        yield* TestClock.adjust("5 seconds");
        yield* SubscriptionRef.set(connectionState, {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "backoff" as const,
          generation: 1,
        });
        yield* SubscriptionRef.set(connectionState, connectedState(2));
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);
      }),
  );

  it.effect(
    "reports quick foreground resume promptly while a slow background report is in flight and prevents late acks from clobbering newer state",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("mobile-quick-resume-a");
        const envB = EnvironmentId.make("mobile-quick-resume-b");
        const delivered: Array<{
          readonly atMs: number;
          readonly payload: ClientActivityReportInput;
        }> = [];
        const { appState, activity } = yield* makeReporterHarness(
          [
            [envA, { enabled: true }],
            [envB, { enabled: true }],
          ],
          {
            onReport: (environmentId, payload) =>
              Effect.gen(function* () {
                if (environmentId === envA && !payload.visible) {
                  yield* Effect.sleep("2 seconds");
                }
                delivered.push({ atMs: yield* Clock.currentTimeMillis, payload });
              }),
          },
        );

        yield* TestClock.adjust("1 second");
        const envADelivered = () =>
          delivered.filter((entry) => entry.payload.environmentId === envA);
        expect(envADelivered().map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
        ]);

        // Background envA RPC takes 2s (settles at t = 3.00s); user resumes at t = 1.50s.
        appState.change("background");
        yield* TestClock.adjust("500 millis");
        appState.change("active");
        yield* TestClock.adjust("500 millis");
        expect(envADelivered().map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1750, true],
        ]);

        // Late background ack must re-assert foreground promptly only for envA.
        yield* TestClock.adjust("1500 millis");
        expect(envADelivered().map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1750, true],
          [3000, false],
          [3250, true],
        ]);
        expect(
          delivered
            .filter((entry) => entry.payload.environmentId === envB)
            .map((entry) => [entry.atMs, entry.payload.visible]),
        ).toEqual([
          [250, true],
          [1000, false],
          [1750, true],
        ]);

        // Scope edit on envB must skip envA, proving the late ack did not clobber envA's state.
        const envACountBeforeScopeEdit = envADelivered().length;
        const releaseEnvBScope = yield* activity.observeSubscription({
          environmentId: envB,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/workspace-b" },
        });
        yield* TestClock.adjust("1 second");
        expect(envADelivered()).toHaveLength(envACountBeforeScopeEdit);
        yield* releaseEnvBScope;
      }),
  );

  it.effect(
    "does not stall foreground resume or rapid oscillations behind a slow background reconnect report and still re-asserts on late ack",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("mobile-bg-reconnect-env");
        const connectionState = yield* SubscriptionRef.make<SupervisorConnectionState>(
          connectedState(1),
        );
        let backgroundDelay: "none" | "timeout" | "late-ack" = "none";
        const delivered: Array<{
          readonly atMs: number;
          readonly payload: ClientActivityReportInput;
        }> = [];
        const { appState } = yield* makeReporterHarness([[environmentId, { enabled: true }]], {
          state: () => SubscriptionRef.get(connectionState),
          stateChanges: () => SubscriptionRef.changes(connectionState),
          onReport: (_environmentId, payload) => {
            const mode = !payload.visible ? backgroundDelay : "none";
            if (!payload.visible && backgroundDelay !== "none") {
              backgroundDelay = "none";
            }
            return Effect.gen(function* () {
              if (mode === "timeout") return yield* Effect.never;
              if (mode === "late-ack") yield* Effect.sleep("3 seconds");
              delivered.push({ atMs: yield* Clock.currentTimeMillis, payload });
            });
          },
        });

        yield* TestClock.adjust("1 second");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
        ]);

        appState.change("background");
        yield* TestClock.adjust("400 millis");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
        ]);

        const reconnect = (generation: number) =>
          SubscriptionRef.set(connectionState, {
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            phase: "backoff" as const,
            generation: generation - 1,
          }).pipe(Effect.andThen(SubscriptionRef.set(connectionState, connectedState(generation))));

        // Reconnect while backgrounded with a stalled RPC; resume and oscillation must not stall.
        backgroundDelay = "timeout";
        yield* reconnect(2);
        yield* TestClock.adjust("250 millis");
        appState.change("active");
        yield* TestClock.adjust("500 millis");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
          [1900, true],
        ]);

        appState.change("background");
        yield* TestClock.adjust("100 millis");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
          [1900, true],
          [2150, false],
        ]);

        // Reconnect again with a 3s delayed ack; foreground must re-assert promptly at t = 5.50s.
        backgroundDelay = "late-ack";
        yield* reconnect(3);
        yield* TestClock.adjust("250 millis");
        appState.change("active");
        yield* TestClock.adjust("500 millis");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
          [1900, true],
          [2150, false],
          [2750, true],
        ]);

        yield* TestClock.adjust("3 seconds");
        expect(delivered.map((entry) => [entry.atMs, entry.payload.visible])).toEqual([
          [250, true],
          [1000, false],
          [1900, true],
          [2150, false],
          [2750, true],
          [5250, false],
          [5500, true],
        ]);
      }),
  );

  it.effect(
    "re-asserts once and then goes quiet when every report takes longer than the debounce",
    () =>
      Effect.gen(function* () {
        const sent: Array<readonly [number, boolean]> = [];
        const { appState } = yield* makeReporterHarness(
          [[EnvironmentId.make("mobile-slow-link-env"), { enabled: true }]],
          {
            onReport: (_environmentId, payload) =>
              Effect.gen(function* () {
                sent.push([yield* Clock.currentTimeMillis, payload.visible]);
                yield* Effect.sleep("500 millis");
              }),
          },
        );
        yield* TestClock.adjust("1 second");
        expect(sent).toEqual([[250, true]]);

        appState.change("background");
        yield* TestClock.adjust("100 millis");
        appState.change("active");
        yield* TestClock.adjust("10 seconds");
        expect(sent).toEqual([
          [250, true],
          [1000, false],
          [1350, true],
          [1750, true],
        ]);
      }),
  );

  it.effect(
    "does not stall a healthy environment behind a hanging state lookup on another environment and cleanly interrupts lookups on shutdown",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("mobile-stalled-state-a");
        const envB = EnvironmentId.make("mobile-healthy-state-b");
        let envAStateCalls = 0;
        let stallEnvA = true;
        const sent: Array<readonly [number, EnvironmentId, boolean]> = [];
        const layerScope = yield* Scope.make();
        const { appState, activity } = yield* makeReporterHarness(
          [
            [envA, { enabled: true }],
            [envB, { enabled: true }],
          ],
          {
            scope: layerScope,
            state: (environmentId) => {
              if (environmentId === envA) {
                envAStateCalls += 1;
                if (stallEnvA) return Effect.never;
              }
              return Effect.succeed(connectedState(1));
            },
            onReport: (environmentId, payload) =>
              Effect.gen(function* () {
                sent.push([yield* Clock.currentTimeMillis, environmentId, payload.visible]);
              }),
          },
        );

        yield* TestClock.adjust("1 second");
        expect(sent).toEqual([[250, envB, true]]);

        appState.change("background");
        yield* TestClock.adjust("50 millis");
        appState.change("active");
        yield* TestClock.adjust("450 millis");

        expect(sent.filter(([, env]) => env === envB)).toEqual([
          [250, envB, true],
          [1000, envB, false],
          [1300, envB, true],
        ]);
        expect(envAStateCalls).toBe(1);

        yield* TestClock.adjust("1 second");
        expect(sent.filter(([, env]) => env === envA)).toEqual([[2250, envA, true]]);

        const releaseEnvA = yield* activity.observeSubscription({
          environmentId: envA,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/workspace-a" },
        });
        yield* TestClock.adjust("300 millis");
        expect(envAStateCalls).toBe(2);
        const sentCountBeforeClose = sent.length;
        yield* Scope.close(layerScope, Exit.void);
        yield* TestClock.adjust("30 seconds");
        expect(sent).toHaveLength(sentCountBeforeClose);
        stallEnvA = false;
        yield* releaseEnvA;
      }),
  );

  it.effect(
    "retries a failed or timed-out foreground renewal once within 2s before the 120s lease expires without looping",
    () =>
      Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const environmentId = EnvironmentId.make("mobile-retry-immediate");
            const startMs = yield* Clock.currentTimeMillis;
            const attempts: Array<number> = [];
            let failMode: "none" | "once" | "always" = "none";
            const { appState, activity } = yield* makeReporterHarness(
              [[environmentId, { enabled: true }]],
              {
                onReport: () =>
                  Effect.gen(function* () {
                    attempts.push((yield* Clock.currentTimeMillis) - startMs);
                    if (failMode === "once") {
                      failMode = "none";
                      return yield* Effect.fail("transient-transport-failure");
                    }
                    if (failMode === "always") {
                      return yield* Effect.fail("server-offline");
                    }
                  }),
              },
            );

            yield* TestClock.adjust("61 seconds");
            expect(attempts).toEqual([250]);

            const release = yield* activity.observeSubscription({
              environmentId,
              method: WS_METHODS.subscribeVcsStatus,
              input: { cwd: "/workspace-retry" },
            });
            yield* TestClock.adjust("1 second");
            expect(attempts).toEqual([250, 61250]);

            yield* TestClock.adjust("88 seconds");
            expect(attempts).toEqual([250, 61250]);

            failMode = "once";
            yield* TestClock.adjust("10 seconds");
            expect(attempts).toEqual([250, 61250, 150250, 152250]);
            expect(attempts.at(-1)! - 61250).toBeLessThan(120_000);

            failMode = "always";
            yield* TestClock.adjust("139 seconds");
            expect(attempts).toEqual([250, 61250, 150250, 152250, 225250, 227250]);

            failMode = "once";
            yield* TestClock.adjust("2 seconds");
            expect(attempts.at(-1)).toBe(300250);
            appState.change("background");
            yield* TestClock.adjust("10 seconds");
            expect(attempts).toEqual([250, 61250, 150250, 152250, 225250, 227250, 300250, 301000]);
            yield* release;
          }),
        );

        // Worst-case renewal: 2s lookup stall + 15s RPC timeout + 2s retry delay + 2s lookup stall = 110s < 120s.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const environmentId = EnvironmentId.make("mobile-retry-timeout");
            const startMs = yield* Clock.currentTimeMillis;
            const attempts: Array<number> = [];
            let stallLookup = false;
            let stalledLookupCount = 0;
            let hangNext = false;
            const { activity } = yield* makeReporterHarness([[environmentId, { enabled: true }]], {
              state: () => {
                if (stallLookup) {
                  stalledLookupCount += 1;
                  return Effect.never;
                }
                return Effect.succeed(connectedState(1));
              },
              onReport: () =>
                Effect.gen(function* () {
                  attempts.push((yield* Clock.currentTimeMillis) - startMs);
                  if (hangNext) {
                    hangNext = false;
                    return yield* Effect.never;
                  }
                }),
            });

            yield* TestClock.adjust("61 seconds");
            const release = yield* activity.observeSubscription({
              environmentId,
              method: WS_METHODS.subscribeVcsStatus,
              input: { cwd: "/workspace-timeout" },
            });
            yield* TestClock.adjust("89 seconds");
            expect(attempts).toEqual([250, 61250]);

            stallLookup = true;
            hangNext = true;
            yield* TestClock.adjust("22 seconds");
            expect(stalledLookupCount).toBe(2);
            expect(attempts).toEqual([250, 61250, 152250, 171250]);
            expect(attempts.at(-1)! - 61250).toBe(110_000);
            expect(attempts.at(-1)! - 61250).toBeLessThan(120_000);
            stallLookup = false;
            yield* release;
          }),
        );
      }),
  );
});
