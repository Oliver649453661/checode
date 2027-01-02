import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderSetupError,
  ThreadId,
} from "@cheche/contracts";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@cheche/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as ModelManifest from "../provider/ModelManifest.ts";
import type { ProviderAuthController } from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const driver = ProviderDriverKind.make("codex");
const personalId = ProviderInstanceId.make("codex_personal");
const workId = ProviderInstanceId.make("codex_work");

const makeInstance = (
  instanceId: ProviderInstanceId,
  options: {
    version?: string | null;
    refreshedVersion?: string | null;
    checksVersionAtHandshake?: boolean;
    auth?: ProviderAuthController;
  } = {},
): ProviderInstance => ({
  instanceId,
  driverKind: driver,
  continuationIdentity: { driverKind: driver, continuationKey: `codex:test:${instanceId}` },
  displayName: String(instanceId),
  enabled: true,
  snapshot: {
    getSnapshot: Effect.succeed({ version: options.version ?? null }),
    refresh: Effect.succeed({ version: options.refreshedVersion ?? options.version ?? null }),
  } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId,
    driver,
    ...(options.checksVersionAtHandshake ? { checksVersionAtHandshake: true } : {}),
    getCapabilities: () => Effect.die(new Error("unused")),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.succeed({} as never),
  },
  textGeneration: {} as ProviderInstance["textGeneration"],
  ...(options.auth ? { auth: options.auth } : {}),
});

const openSessionOn = (
  instances: ReadonlyArray<ProviderInstance>,
  instanceId: ProviderInstanceId,
) =>
  Effect.gen(function* () {
    const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
    return yield* (yield* registry.get(instanceId))
      .openSession({
        threadId: ThreadId.make("thread"),
        providerSessionId: ProviderSessionId.make("session"),
        modelSelection: { instanceId, model: "test-model" },
        runtimePolicy: {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
        },
      })
      .pipe(Effect.exit);
  }).pipe(
    Effect.provide(
      ProviderAdapterRegistry.layerFromProviderInstanceRegistry.pipe(
        Layer.provide(ModelManifest.layerTest),
        Layer.provide(
          Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
            getInstance: (id) => Effect.succeed(instances.find((item) => item.instanceId === id)),
            listInstances: Effect.succeed(instances),
            listUnavailable: Effect.succeed([]),
            streamChanges: Stream.empty,
            subscribeChanges: Effect.never,
          }),
        ),
      ),
    ),
  );

it.effect("refuses broken version probes unless refreshed or handshake-checked", () =>
  Effect.gen(function* () {
    assert.include(
      JSON.stringify(
        yield* openSessionOn([makeInstance(personalId, { version: "0.100.0" })], personalId),
      ),
      "0.100.0",
    );
    assert.isTrue(
      Exit.isSuccess(
        yield* openSessionOn(
          [makeInstance(personalId, { version: "0.100.0", refreshedVersion: "0.200.0" })],
          personalId,
        ),
      ),
    );
    assert.isTrue(
      Exit.isSuccess(
        yield* openSessionOn(
          [makeInstance(personalId, { version: "0.100.0", checksVersionAtHandshake: true })],
          personalId,
        ),
      ),
    );
  }),
);

it.effect("blocks new sessions while another instance changes shared credentials", () =>
  Effect.gen(function* () {
    const unused = () => Effect.die(new Error("unused"));
    const auth: ProviderAuthController = {
      credentialBinding: { owner: "provider", key: "shared-cli" },
      isChangingCredentials: Effect.succeed(false),
      start: unused,
      complete: unused,
      cancel: unused,
      logout: unused,
      subscribe: () => Stream.empty,
    };
    const exit = yield* openSessionOn(
      [
        makeInstance(personalId, { auth }),
        makeInstance(workId, { auth: { ...auth, isChangingCredentials: Effect.succeed(true) } }),
      ],
      personalId,
    );
    assert.isTrue(Exit.isFailure(exit));
    if (Exit.isFailure(exit) && exit.cause.reasons[0]?._tag === "Fail") {
      const err = exit.cause.reasons[0].error;
      assert.instanceOf(err, ProviderAdapter.ProviderAdapterOpenSessionError);
      assert.instanceOf(err.cause, ProviderSetupError);
    }
  }),
);
