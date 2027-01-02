import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  type SupervisorConnectionState,
} from "@cheche/client-runtime/connection";
import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@cheche/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  layer,
  observeBackgroundActivitySubscription,
  retainedBackgroundScopes,
} from "./backgroundActivityReporter.ts";

const reports: Array<ClientActivityReportInput> = [];

const makeRegistry = (
  entries: SubscriptionRef.SubscriptionRef<Map<EnvironmentId, { readonly enabled: boolean }>>,
  options: {
    readonly state?: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<SupervisorConnectionState, never>;
    readonly stateChanges?: (
      environmentId: EnvironmentId,
    ) => ReturnType<typeof SubscriptionRef.changes<SupervisorConnectionState>>;
    readonly onReport?: (
      environmentId: EnvironmentId,
      input: ClientActivityReportInput,
    ) => Effect.Effect<void, string>;
  } = {},
) => {
  const supervisors = new Map<
    EnvironmentId,
    Effect.Effect<EnvironmentSupervisor.EnvironmentSupervisor["Service"]>
  >();
  const getSupervisor = (environmentId: EnvironmentId) => {
    let cached = supervisors.get(environmentId);
    if (!cached) {
      cached = SubscriptionRef.make(
        Option.some({
          client: {
            [WS_METHODS.serverReportClientActivity]: (input: ClientActivityReportInput) => {
              reports.push(input);
              return options.onReport ? options.onReport(environmentId, input) : Effect.void;
            },
          },
        }),
      ).pipe(
        Effect.map(
          (session) =>
            ({
              target: { environmentId, label: environmentId },
              session,
            }) as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"],
        ),
      );
      supervisors.set(environmentId, cached);
    }
    return cached;
  };
  return EnvironmentRegistry.EnvironmentRegistry.of({
    entries,
    ...(options.state ? { state: options.state } : {}),
    ...(options.stateChanges ? { stateChanges: options.stateChanges } : {}),
    run: <A, E>(
      environmentId: EnvironmentId,
      effect: Effect.Effect<A, E, EnvironmentSupervisor.EnvironmentSupervisor>,
    ) =>
      getSupervisor(environmentId).pipe(
        Effect.flatMap((supervisor) =>
          Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        ),
      ),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
};

describe("wasRecentlyInteracted", () => {
  it.effect("retains an observed subscription until its returned finalizer runs", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-observation-test");
      const scope = { type: "vcs-status" as const, cwd: "/repo" };
      const releasePassive = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd, includeRemote: false },
      });
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd },
      });

      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* releasePassive;
      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* release;
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
    }),
  );
});

describe("layer", () => {
  let windowTarget: EventTarget;
  let documentTarget: EventTarget;
  let visibilityState: "visible" | "hidden";
  let focused: boolean;

  beforeEach(() => {
    reports.length = 0;
    windowTarget = new EventTarget();
    documentTarget = new EventTarget();
    visibilityState = "visible";
    focused = true;
    vi.stubGlobal("window", {
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      localStorage: { getItem: () => "client", setItem: () => undefined },
    });
    vi.stubGlobal("document", {
      addEventListener: documentTarget.addEventListener.bind(documentTarget),
      removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
      get visibilityState() {
        return visibilityState;
      },
      hasFocus: () => focused,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // As when an environment's connection is torn down while its report is in flight.
  it.effect("keeps reporting after a report is interrupted", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), { enabled: true }]]),
      );
      let calls = 0;
      const registry = makeRegistry(entries, {
        onReport: () => {
          calls += 1;
          return calls === 1 ? Effect.failCause(Cause.interrupt()) : Effect.void;
        },
      });

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      // Bounded 2s retry recovers promptly, then periodic 75s reporting continues.
      yield* TestClock.adjust("2 seconds");
      expect(calls).toBe(2);

      yield* TestClock.adjust("73 seconds");
      expect(calls).toBe(3);
    }),
  );

  it.effect("keeps reporting after a report never settles", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([
          [EnvironmentId.make("environment-reporter-test"), { enabled: true }],
          [EnvironmentId.make("environment-disabled-test"), { enabled: false }],
        ]),
      );
      const reported: Array<EnvironmentId> = [];
      let calls = 0;
      const registry = makeRegistry(entries, {
        onReport: (environmentId) => {
          reported.push(environmentId);
          calls += 1;
          return calls === 1 ? Effect.never : Effect.void;
        },
      });

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      // 15s timeout at 15.25s triggers one 2s retry at 17.25s, followed by the 75.25s heartbeat.
      yield* TestClock.adjust("17 seconds");
      expect(calls).toBe(2);

      yield* TestClock.adjust("58 seconds");
      expect(calls).toBe(3);
      expect(reported).toEqual([
        EnvironmentId.make("environment-reporter-test"),
        EnvironmentId.make("environment-reporter-test"),
        EnvironmentId.make("environment-reporter-test"),
      ]);
    }),
  );

  it.effect(
    "stays within the 120s server lease TTL while cutting 5-minute steady-state TX by >=60%",
    () =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.make(
          new Map([[EnvironmentId.make("environment-steady-test"), { enabled: true }]]),
        );
        const registry = makeRegistry(entries);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);
        expect(reports[0]?.ttlMs).toBe(120_000);

        // 5 minutes total: 5 reports at 75s intervals vs 13 previously at 25s intervals (61.5% fewer).
        yield* TestClock.adjust("300 seconds");
        expect(reports).toHaveLength(5);
        for (let index = 1; index < reports.length; index += 1) {
          const previousAt = DateTime.toEpochMillis(reports[index - 1]!.observedAt);
          const currentAt = DateTime.toEpochMillis(reports[index]!.observedAt);
          expect(currentAt - previousAt).toBeLessThan(reports[index - 1]!.ttlMs!);
        }
      }),
  );

  it.effect(
    "keeps renewing hidden tab leases within the 120s TTL while reporting visibility changes immediately",
    () =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.make(
          new Map([[EnvironmentId.make("environment-hidden-test"), { enabled: true }]]),
        );
        const registry = makeRegistry(entries);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        visibilityState = "hidden";
        focused = false;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);
        expect(reports.at(-1)).toMatchObject({
          visible: false,
          focused: false,
          appState: "background",
          ttlMs: 120_000,
        });

        // Duplicate unchanged hidden triggers within 15s are skipped.
        yield* TestClock.adjust("5 seconds");
        windowTarget.dispatchEvent(new Event("blur"));
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);

        // Hidden tabs still renew on the 75s cadence so server leases stay active under "performance".
        yield* TestClock.adjust("225 seconds");
        expect(reports.length).toBeGreaterThanOrEqual(5);
        for (let index = 2; index < reports.length; index += 1) {
          expect(reports[index]).toMatchObject({
            visible: false,
            focused: false,
            appState: "background",
            ttlMs: 120_000,
          });
          const previousAt = DateTime.toEpochMillis(reports[index - 1]!.observedAt);
          const currentAt = DateTime.toEpochMillis(reports[index]!.observedAt);
          expect(currentAt - previousAt).toBeLessThan(reports[index - 1]!.ttlMs!);
        }

        const countBeforeVisible = reports.length;
        visibilityState = "visible";
        focused = true;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(countBeforeVisible + 1);
        expect(reports.at(-1)).toMatchObject({
          visible: true,
          focused: true,
          appState: "active",
        });
      }),
  );

  it.effect(
    "re-reports immediately on WebSocket reconnect even within the unchanged-skip window",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment-reconnect-web");
        const entries = yield* SubscriptionRef.make(new Map([[environmentId, { enabled: true }]]));
        const connectionState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
          generation: 1,
        });
        const registry = makeRegistry(entries, {
          state: () => SubscriptionRef.get(connectionState),
          stateChanges: () => SubscriptionRef.changes(connectionState),
        });

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        // Drop and reconnect 5s later (well inside the 15s unchanged-skip window).
        yield* TestClock.adjust("5 seconds");
        const backoffState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "backoff",
          generation: 1,
        };
        const reconnectedState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
          generation: 2,
        };
        yield* SubscriptionRef.set(connectionState, backoffState);
        yield* SubscriptionRef.set(connectionState, reconnectedState);
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);
      }),
  );

  it.effect(
    "does not stall a healthy environment behind a hanging state lookup on another environment and cleanly interrupts lookups on shutdown",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("environment-stalled-state-a");
        const envB = EnvironmentId.make("environment-healthy-state-b");
        const entries = yield* SubscriptionRef.make(
          new Map([
            [envA, { enabled: true }],
            [envB, { enabled: true }],
          ]),
        );
        let envAStateCalls = 0;
        let stallEnvA = true;
        const sent: Array<readonly [number, EnvironmentId, boolean]> = [];
        const registry = makeRegistry(entries, {
          state: (environmentId: EnvironmentId) => {
            if (environmentId === envA) {
              envAStateCalls += 1;
              if (stallEnvA) return Effect.never;
            }
            return Effect.succeed({
              ...AVAILABLE_CONNECTION_STATE,
              desired: true,
              phase: "connected" as const,
              generation: 1,
            });
          },
          onReport: (environmentId, payload) =>
            Effect.gen(function* () {
              sent.push([yield* Clock.currentTimeMillis, environmentId, payload.visible]);
            }),
        });

        const layerScope = yield* Scope.make();
        yield* Layer.buildWithScope(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
          layerScope,
        );

        // t = 0.25s: envA's state lookup hangs for 2s (until t = 2.25s), while healthy envB
        // reports immediately without waiting for envA.
        yield* TestClock.adjust("1 second");
        expect(sent).toEqual([[250, envB, true]]);

        // t = 1.00s: hide then show tab; healthy envB reports promptly without waiting for envA.
        visibilityState = "hidden";
        focused = false;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("300 millis");
        visibilityState = "visible";
        focused = true;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("400 millis");

        expect(sent.filter(([, env]) => env === envB)).toEqual([
          [250, envB, true],
          [1250, envB, false],
          [1550, envB, true],
        ]);
        expect(envAStateCalls).toBe(1);

        // t = 2.25s: envA's hanging state lookup times out after 2s, falls back to undefined, and sends CURRENT visible state.
        yield* TestClock.adjust("1 second");
        expect(sent.filter(([, env]) => env === envA)).toEqual([[2250, envA, true]]);

        // Closing the layer scope while a new lookup is hanging interrupts it without leaking sends.
        const releaseEnvA = yield* observeBackgroundActivitySubscription({
          environmentId: envA,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/repo-stalled-a" },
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
});
