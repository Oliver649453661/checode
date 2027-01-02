import { assert, it } from "@effect/vitest";
import { AuthSessionId, RpcClientId } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSettings from "../serverSettings.ts";
import * as BackgroundPolicy from "./BackgroundPolicy.ts";
import * as HostPowerMonitor from "./HostPowerMonitor.ts";

const layer = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
  Layer.provide(ServerSettings.layerTest({ backgroundActivityProfile: "performance" })),
);

it.effect(
  "disconnect and renewal affect only the session owning a lease, even with reused RPC IDs",
  () =>
    Effect.gen(function* () {
      const policy = yield* BackgroundPolicy.BackgroundPolicy;
      const client = RpcClientId.make(1);
      const first = AuthSessionId.make("session-1");
      const second = AuthSessionId.make("session-2");
      const scope = { type: "vcs-status", cwd: "/repo" } as const;
      const report = Effect.fnUntraced(function* (session: AuthSessionId) {
        yield* policy.reportClientActivity(session, client, {
          clientId: "client",
          clientKind: "web",
          visible: false,
          focused: false,
          recentlyInteracted: false,
          appState: "background",
          ttlMs: 120_000,
          scopes: [scope],
          observedAt: yield* DateTime.now,
        });
      });
      yield* report(first);
      yield* report(second);
      yield* policy.removeRpcClient(first, client);
      assert.deepEqual(
        (yield* policy.snapshot).leases.map((lease) => lease.sessionId),
        [second],
      );
      yield* TestClock.adjust("75 seconds");
      yield* report(second);
      yield* TestClock.adjust("75 seconds");
      assert.isTrue(yield* policy.shouldRunScopeWork(scope));
      yield* TestClock.adjust("50 seconds");
      assert.isFalse(yield* policy.shouldRunScopeWork(scope));
    }).pipe(Effect.provide(layer)),
);
