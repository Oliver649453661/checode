import type { ProviderInstanceId } from "@cheche/contracts";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

// Executions share `room` and an update drains it. A Semaphore lets a smaller request overtake a
// waiting larger one, so an update first holds `turnstile` and new executions queue behind it.
interface InstanceGate {
  readonly turnstile: Semaphore.Semaphore;
  readonly room: Semaphore.Semaphore;
  inFlight: number;
  updating: number;
}

const ROOM_PERMITS = Number.MAX_SAFE_INTEGER;

interface DrainOptions<A, E, R> {
  readonly drainTimeout: Duration.Input;
  readonly onTimeout: Effect.Effect<A, E, R>;
}

export class ProviderInstallationGate extends Context.Service<
  ProviderInstallationGate,
  {
    /** Runs provider work once no update of the instance's installation is running or waiting. */
    readonly execute: <A, E, R>(
      instanceId: ProviderInstanceId,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Runs an installation update after the instances' in-flight work, excluding new work. */
    readonly update: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
      options?: DrainOptions<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    /** Non-blocking update: skips immediately with Option.none() if any instance is busy or updating. */
    readonly tryUpdate?: <A, E, R>(
      instanceIds: ReadonlyArray<ProviderInstanceId>,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<Option.Option<A>, E, R>;
    /** Non-blocking check: true when none of the named instances have active work or updates. */
    readonly isIdle?: (instanceIds: ReadonlyArray<ProviderInstanceId>) => Effect.Effect<boolean>;
  }
>()("che/provider/ProviderInstallationGate") {}

export const layer = Layer.sync(ProviderInstallationGate, () => {
  // Instances are few and configured, so their gates are kept for the server's lifetime.
  const gates = new Map<ProviderInstanceId, InstanceGate>();
  const gateFor = (instanceId: ProviderInstanceId) =>
    Effect.sync(() => {
      const existing = gates.get(instanceId);
      if (existing) return existing;
      const gate: InstanceGate = {
        turnstile: Semaphore.makeUnsafe(1),
        room: Semaphore.makeUnsafe(ROOM_PERMITS),
        inFlight: 0,
        updating: 0,
      };
      gates.set(instanceId, gate);
      return gate;
    });

  const execute = Effect.fn("ProviderInstallationGate.execute")(function* <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
  ) {
    const gate = yield* gateFor(instanceId);
    yield* gate.turnstile.withPermits(1)(Effect.void);
    return yield* gate.room.withPermits(1)(
      Effect.acquireUseRelease(
        Effect.sync(() => {
          gate.inFlight += 1;
        }),
        () => effect,
        () =>
          Effect.sync(() => {
            gate.inFlight = Math.max(0, gate.inFlight - 1);
          }),
      ),
    );
  });

  const update = Effect.fn("ProviderInstallationGate.update")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
    options?: DrainOptions<A, E, R>,
  ) {
    // A stable order keeps two updates that share instances from deadlocking.
    const instanceGates = yield* Effect.forEach(Array.from(new Set(instanceIds)).sort(), gateFor);
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        for (const gate of instanceGates) gate.updating += 1;
      }),
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            // Only the wait is bounded. Interrupting a running installer can break the CLI.
            const drain = Effect.gen(function* () {
              for (const gate of instanceGates) yield* gate.turnstile.takeScoped(1);
              for (const gate of instanceGates) yield* gate.room.takeScoped(ROOM_PERMITS);
            });
            if (options === undefined) yield* drain;
            else if (Option.isNone(yield* drain.pipe(Effect.timeoutOption(options.drainTimeout)))) {
              return yield* options.onTimeout;
            }
            return yield* effect;
          }),
        ),
      () =>
        Effect.sync(() => {
          for (const gate of instanceGates) gate.updating = Math.max(0, gate.updating - 1);
        }),
    );
  });

  const tryUpdate = Effect.fn("ProviderInstallationGate.tryUpdate")(function* <A, E, R>(
    instanceIds: ReadonlyArray<ProviderInstanceId>,
    effect: Effect.Effect<A, E, R>,
  ) {
    const instanceGates = yield* Effect.forEach(Array.from(new Set(instanceIds)).sort(), gateFor);
    const acquireRooms = (index: number): Effect.Effect<Option.Option<A>, E, R> => {
      if (index >= instanceGates.length) {
        return Effect.acquireUseRelease(
          Effect.sync(() => {
            for (const gate of instanceGates) gate.updating += 1;
          }),
          () => effect.pipe(Effect.asSome),
          () =>
            Effect.sync(() => {
              for (const gate of instanceGates) gate.updating = Math.max(0, gate.updating - 1);
            }),
        );
      }
      return instanceGates[index]!.room.withPermitsIfAvailable(ROOM_PERMITS)(
        acquireRooms(index + 1),
      ).pipe(Effect.map(Option.flatten));
    };
    const acquireTurnstiles = (index: number): Effect.Effect<Option.Option<A>, E, R> => {
      if (index >= instanceGates.length) {
        return acquireRooms(0);
      }
      return instanceGates[index]!.turnstile.withPermitsIfAvailable(1)(
        acquireTurnstiles(index + 1),
      ).pipe(Effect.map(Option.flatten));
    };
    return yield* Effect.suspend(() => {
      if (instanceGates.some((gate) => gate.inFlight > 0 || gate.updating > 0)) {
        return Effect.succeed(Option.none<A>());
      }
      return acquireTurnstiles(0);
    });
  });

  const isIdle = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    Effect.sync(() =>
      instanceIds.every((instanceId) => {
        const gate = gates.get(instanceId);
        return gate === undefined || (gate.inFlight === 0 && gate.updating === 0);
      }),
    );

  return ProviderInstallationGate.of({ execute, update, tryUpdate, isIdle });
});
