import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstallState,
  type ServerProvider,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@cheche/provider-core/server/maintenanceResolver";

import * as ServerSettings from "../serverSettings.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import { ProviderDriverError } from "@cheche/provider-core/server/errors";
import type { ProviderInstance } from "@cheche/provider-core/server/driver";
import * as ProviderInstallation from "./providerInstallation.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const instanceId = ProviderInstanceId.make("antigravity");
const driver = ProviderDriverKind.make("antigravity");
const state: ProviderInstallState = {
  driver,
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

function instance(kind = driver, id = instanceId): ProviderInstance {
  return {
    instanceId: id,
    driverKind: kind,
    enabled: false,
    displayName: undefined,
    continuationIdentity: { driverKind: kind, continuationKey: instanceId },
    get orchestrationAdapter(): never {
      throw new Error("Installation must not start a provider session.");
    },
    get snapshot(): never {
      throw new Error("Installation routing must not probe the provider.");
    },
    get textGeneration(): never {
      throw new Error("Installation must not generate text.");
    },
  };
}

const makeHarness = Effect.fn("providerInstallation.test.makeHarness")(function* (
  input: {
    instance?: ProviderInstance;
    others?: ReadonlyArray<ProviderInstance>;
    settings?: Parameters<typeof ServerSettings.layerTest>[0];
    /** The states an install passes through, whoever started it. */
    installStates?: ReadonlyArray<ProviderInstallState>;
    /** A managed Antigravity runtime is on disk. */
    managedRuntime?: boolean;
    /** A compatible `agy` resolves on PATH. */
    agyOnPath?: boolean;
    /** Operation ids the vendor service owns. */
    vendorOperations?: ReadonlyArray<string>;
    /** The vendor service's current phase. */
    vendorPhase?: ProviderInstallState["phase"] | undefined;
  } = {},
) {
  const calls: string[] = [];
  const vendorStarts: VendorCliInstallation.VendorCliInstallInput[] = [];
  const observed = yield* Deferred.make<void>();
  let protectedPaths: ReadonlyArray<string> = [];
  const configured = input.instance ?? instance();
  const all = [configured, ...(input.others ?? [])];
  const refreshedInstances: ProviderInstanceId[] = [];
  const registryChanges = yield* PubSub.unbounded<void>();
  const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
  let codexState: ProviderInstallState = { ...state, driver: ProviderDriverKind.make("codex") };
  let agyState: ProviderInstallState = { ...state, canRemove: input.managedRuntime ?? false };
  const dependencies = Layer.mergeAll(
    ServerSettings.layerTest(input.settings),
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (id) => Effect.succeed(all.find((entry) => entry.instanceId === id)),
      listInstances: Effect.succeed(all),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.fromPubSub(registryChanges),
      subscribeChanges: PubSub.subscribe(registryChanges),
    }),
    Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed([]),
      refresh: () => Effect.succeed([]),
      refreshInstance: (id) =>
        Effect.sync(() => {
          calls.push("refresh");
          refreshedInstances.push(id);
          return [];
        }),
      reloadSecretsAndRefresh: () => Effect.succeed([]),
      rebuildMissingAndRefresh: Effect.succeed([]),
      applySecretAndRefresh: () => Effect.succeed([]),
      refreshAfterUpdate: () => Effect.succeed([]),
      refreshWorkspaceSnapshot: () => Effect.succeed([]),
      runtimeModeLimits: () => Effect.succeed([]),
      invalidateModelCaches: () => Effect.void,
      refreshModelCatalog: Effect.void,
      refreshUsageLimits: () => Effect.void,
      getProviderMaintenanceCapabilitiesForInstance: (_id, provider) =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({ provider, packageName: null }),
        ),
      setProviderMaintenanceActionState: () => Effect.succeed([]),
      streamChanges: Stream.fromPubSub(providerChanges),
    }),
    Layer.succeed(VendorCliInstallation.VendorCliInstallation, {
      start: (vendorInput) =>
        Effect.sync(() => {
          calls.push(`vendor-start:${vendorInput.driver}`);
          vendorStarts.push(vendorInput);
          return { ...state, driver: ProviderDriverKind.make(vendorInput.driver) };
        }),
      cancel: (vendorDriver, operationId) =>
        input.vendorOperations?.includes(operationId)
          ? Effect.sync(() => {
              calls.push(`vendor-cancel:${vendorDriver}`);
              return { ...state, driver: ProviderDriverKind.make(vendorDriver) };
            })
          : Effect.fail(
              new VendorCliInstallation.VendorCliInstallationError({
                driver: vendorDriver,
                operation: "cancel",
                detail: "This installation is no longer current.",
              }),
            ),
      state: (vendorDriver) =>
        Effect.succeed({
          ...state,
          driver: ProviderDriverKind.make(vendorDriver),
          phase: input.vendorPhase ?? "idle",
        }),
      changes: (vendorDriver) =>
        Stream.succeed({ ...state, driver: ProviderDriverKind.make(vendorDriver) }),
    }),
    Layer.succeed(CodexInstallation.CodexInstallation, {
      managedDirectory: "/unused-managed-codex",
      resolve: () =>
        Effect.fail(
          new CodexInstallation.CodexInstallationError({
            operation: "resolve",
            detail: "Not installed.",
          }),
        ),
      acquire: () =>
        Effect.fail(
          new CodexInstallation.CodexInstallationError({
            operation: "acquire",
            detail: "Not installed.",
          }),
        ),
      compatibility: () => Effect.undefined,
      start: Effect.sync(() => {
        calls.push("codex-start");
        codexState = { ...codexState, operationId: "codex-install-1", phase: "downloading" };
        return codexState;
      }),
      cancel: () =>
        Effect.sync(() => {
          calls.push("codex-cancel");
          codexState = { ...codexState, phase: "cancelled" };
          return codexState;
        }),
      state: Effect.sync(() => codexState),
      changes: Stream.sync(() => codexState),
      checkForUpdate: Effect.void,
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("codex-remove");
          codexState = { ...codexState, canRemove: false };
        }),
    }),
    Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
      managedDirectory: "/unused-managed-runtime",
      supported: true,
      resolve: () =>
        Effect.fail(
          new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Not installed.",
          }),
        ),
      acquire: () =>
        Effect.fail(
          new AntigravityInstallation.AntigravityInstallationError({
            operation: "acquire",
            detail: "Not installed.",
          }),
        ),
      compatibility: () => Effect.undefined,
      latestVersion: Effect.succeed(null),
      latestVersionChanges: Stream.succeed(null),
      checkForUpdate: Effect.void,
      fetchChannelVersion: Effect.succeed(null),
      invalidateUpdateCheck: Effect.void,
      start: Effect.sync(() => {
        calls.push("start");
        agyState = { ...agyState, operationId: "install-1", phase: "downloading" };
        return agyState;
      }),
      cancel: (id) =>
        id !== "install-1"
          ? Effect.fail(
              new AntigravityInstallation.AntigravityInstallationError({
                operation: "cancel",
                detail: "This installation is no longer current.",
              }),
            )
          : Effect.sync(() => {
              calls.push("cancel");
              agyState = { ...agyState, phase: "cancelled" };
              return agyState;
            }),
      state: Effect.sync(() => agyState),
      resolveCompatiblePath: () =>
        Effect.succeed(
          input.agyOnPath
            ? {
                executablePath: "/usr/local/bin/agy",
                source: "path" as const,
                version: "1.0.0",
                managedVersionDirectory: null,
              }
            : null,
        ),
      // Ends after its last state is handled, so `observed` marks the end of the service's watch.
      changes: Stream.fromIterable(input.installStates ?? [state]).pipe(
        Stream.ensuring(Deferred.succeed(observed, undefined)),
      ),
      remove: (paths) =>
        Effect.sync(() => {
          protectedPaths = paths ?? [];
          calls.push("remove");
          agyState = { ...agyState, canRemove: false };
        }),
    }),
  );
  const context = yield* Layer.build(ProviderInstallation.layer.pipe(Layer.provide(dependencies)));
  const router = yield* Effect.service(ProviderInstallation.ProviderInstallation).pipe(
    Effect.provide(context),
  );
  return {
    router,
    calls,
    vendorStarts,
    observed,
    refreshedInstances,
    protectedPaths: () => protectedPaths,
  };
});

const installed = (operationId: string, phase: ProviderInstallState["phase"]) => ({
  ...state,
  operationId,
  phase,
  installedVersion: phase === "succeeded" ? "1.5.8" : null,
});

describe("provider installation routing", () => {
  it.effect.each([
    { phase: "succeeded", enabled: true, expectedChecks: 1 },
    { phase: "succeeded", enabled: false, expectedChecks: 0 },
    { phase: "cancelled", enabled: true, expectedChecks: 0 },
  ] as const)(
    "checks account access once after an installation is $phase (enabled=$enabled)",
    ({ phase, enabled, expectedChecks }) =>
      Effect.gen(function* () {
        let checks = 0;
        const harness = yield* makeHarness({
          installStates: [
            installed("install-1", "downloading"),
            installed("install-1", phase),
            { ...installed("install-1", phase), version: "1.5.8" },
          ],
          instance: Object.assign(instance(), {
            enabled,
            refreshModels: () =>
              Effect.sync(() => {
                checks++;
              }).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ProviderDriverError({
                      driver,
                      instanceId,
                      detail: "Sign in required.",
                    }),
                  ),
                ),
              ),
          }),
        });
        yield* Deferred.await(harness.observed);
        assert.strictEqual(checks, expectedChecks);
        assert.deepEqual(harness.calls, expectedChecks > 0 ? ["refresh"] : []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("protects another instance's binary found through its own PATH", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({
        prefix: "che-provider-install-route-",
      });
      const binary = platform === "win32" ? "agy-test.exe" : "agy-test";
      const executable = path.join(directory, binary);
      yield* fs.writeFileString(executable, "test");
      yield* fs.chmod(executable, 0o755);
      const other = ProviderInstanceId.make("antigravity-work");
      const harness = yield* makeHarness({
        settings: {
          providerInstances: {
            [other]: {
              driver,
              config: { binaryPath: binary },
              environment: [{ name: "PATH", value: directory, sensitive: false }],
            },
          },
        },
      });
      yield* harness.router.remove({ instanceId });
      assert.include(harness.protectedPaths(), executable);
      assert.deepEqual(harness.calls, ["remove", "refresh"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "codex", config: {}, expected: "existing" },
    { kind: "codex", config: { setupMode: "managed" }, expected: "codex-start" },
    {
      kind: "antigravity",
      config: {},
      managedRuntime: true,
      agyOnPath: true,
      vendorPhase: "downloading",
      expected: "start",
    },
  ] as const)(
    "keeps $kind on the selected installation route ($expected)",
    ({ kind, config, managedRuntime, agyOnPath, vendorPhase, expected }) =>
      Effect.gen(function* () {
        const id = ProviderInstanceId.make(kind);
        const harness = yield* makeHarness({
          managedRuntime: managedRuntime === true,
          agyOnPath: agyOnPath === true,
          vendorPhase,
          instance: instance(ProviderDriverKind.make(kind), id),
          settings: {
            providerInstances: { [id]: { driver: ProviderDriverKind.make(kind), config } },
          },
        });
        const start = harness.router.start({ instanceId: id });
        if (expected === "existing") {
          const error = yield* Effect.flip(start);
          assert.include(error.detail, "Choose managed setup");
          assert.deepEqual(harness.calls, []);
        } else {
          const started = yield* start;
          assert.strictEqual(started.driver, ProviderDriverKind.make(kind));
          assert.deepEqual(harness.calls, [expected]);
        }
        assert.deepEqual(harness.vendorStarts, []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("only cancels an operation owned by the managed Antigravity controller", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ vendorOperations: ["vendor-1"] });
      const stale = yield* Effect.flip(
        harness.router.cancel({ instanceId, operationId: "vendor-1" }),
      );
      assert.include(stale.detail, "no longer current");
      yield* harness.router.cancel({ instanceId, operationId: "install-1" });
      assert.deepEqual(harness.calls, ["cancel"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not report a replacement operation as the requested update", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ installStates: [installed("another", "succeeded")] });
      const failed = yield* Effect.flip(harness.router.updateManagedInstance!(instanceId));
      assert.include(failed.detail, "Installation changed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { kind: "claudeAgent", binaryPath: "/opt/claude/bin/claude" },
    { kind: "codex", binaryPath: "~/bin/codex" },
  ])("refuses to install $kind over a custom executable", ({ kind, binaryPath }) =>
    Effect.gen(function* () {
      const id = ProviderInstanceId.make(kind);
      const harness = yield* makeHarness({
        instance: instance(ProviderDriverKind.make(kind), id),
        settings: {
          providerInstances: {
            [id]: { driver: ProviderDriverKind.make(kind), config: { binaryPath } },
          },
        },
      });
      const error = yield* Effect.flip(harness.router.start({ instanceId: id }));
      assert.include(error.detail, "custom executable");
      assert.deepEqual(harness.calls, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
