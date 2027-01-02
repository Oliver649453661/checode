import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import { describe, it, assert, expect } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import {
  AuthSessionId,
  EnvironmentId,
  ClaudeSettings,
  CodexSettings,
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  RpcClientId,
  ServerSettings,
  type ServerProvider,
  type ServerProviderSlashCommand,
  type ServerProviderUpdateState,
  type ServerProviderVersionAdvisoryStatus,
  type ServerSettings as ContractServerSettings,
} from "@cheche/contracts";
import { HttpClient, HttpClientResponse } from "effect/http";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@cheche/shared/HostProcess";
import { WindowsShellEnvironment } from "@cheche/shared/shell";
import { deepMerge } from "@cheche/shared/Struct";
import { createModelCapabilities } from "@cheche/shared/model";
import { applyServerSettingsPatch } from "@cheche/shared/serverSettings";

import { checkCodexProviderStatus, type CodexAppServerProviderSnapshot } from "./CodexProvider.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "./ClaudeModelCatalog.ts";
import { checkClaudeProviderStatus, probeClaudeWorkspaceSnapshot } from "./ClaudeProvider.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { applyProviderCompatibility } from "./providerCompatibility.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as OpenCodeRuntime from "@cheche/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@cheche/provider-opencode/server/OpenCodeServerLedger";
import * as ProviderEventLoggers from "@cheche/provider-core/server/ProviderEventLoggers";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderInstanceRegistryHydration from "./ProviderInstanceRegistryHydration.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";
import { COMPACT_SLASH_COMMAND } from "@cheche/provider-core/server/snapshotProbe";
import type {
  AnyProviderDriver,
  ProviderInstance,
  ProviderWorkspaceSnapshot,
} from "@cheche/provider-core/server/driver";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { ProviderDriverError } from "@cheche/provider-core/server/errors";
import { mergeProviderInstanceEnvironment } from "@cheche/provider-core/server/instanceEnvironment";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@cheche/provider-core/server/maintenanceResolver";
import * as SecretResolver from "@cheche/secret-provider-core/server/SecretResolver";
import * as ProviderHostPathWatcher from "./ProviderHostPathWatcher.ts";
import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { providerHostEnvironment } from "../policy/managedProviders.ts";

const decodeServerSettings = Schema.decodeSync(ServerSettings);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodedDefaultServerSettings = encodeServerSettings(DEFAULT_SERVER_SETTINGS);
const defaultClaudeSettings: ClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const defaultCodexSettings: CodexSettings = Schema.decodeSync(CodexSettings)({});

process.env.CHECODE_CURSOR_ENABLED = "1";

const encoder = new TextEncoder();
const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const withBundledCompatibility = (snapshot: ServerProvider) =>
  applyProviderCompatibility(
    snapshot,
    undefined,
    ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
  );

const disabledDefaultSlots = (
  ...drivers: ReadonlyArray<string>
): ContractServerSettings["providerInstances"] =>
  Object.fromEntries(
    drivers.map((driver) => [
      ProviderInstanceId.make(driver),
      { driver: ProviderDriverKind.make(driver), enabled: false },
    ]),
  );

const makeProvider = (
  driver: string,
  instanceId = driver,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  status: "ready",
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  checkedAt: "2026-06-10T00:00:00.000Z",
  version: "1.0.0",
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const makeStubInstance = (
  provider: ServerProvider,
  snapshotOverrides: Partial<ProviderInstance["snapshot"]> = {},
  instanceOverrides: Partial<ProviderInstance> = {},
): ProviderInstance => ({
  instanceId: provider.instanceId,
  driverKind: provider.driver,
  continuationIdentity: {
    driverKind: provider.driver,
    continuationKey: `${provider.driver}:${provider.instanceId}`,
  },
  displayName: undefined,
  enabled: provider.enabled,
  snapshot: {
    resolveMaintenance: () =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: provider.driver,
          packageName: null,
        }),
      ),
    getSnapshot: Effect.succeed(provider),
    refresh: Effect.succeed(provider),
    streamChanges: Stream.empty,
    applyUsageLimits: () => Effect.void,
    ...snapshotOverrides,
  },
  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
  textGeneration: {} as ProviderInstance["textGeneration"],
  ...instanceOverrides,
});

const makeInMemoryMutator = (onRebuild?: (ids: ReadonlyArray<ProviderInstanceId>) => void) =>
  Layer.sync(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator, () => {
    const configs = new Map<ProviderInstanceId, unknown>();
    return ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator.of({
      reconcile: (configMap) =>
        Effect.sync(() => {
          configs.clear();
          for (const [id, entry] of Object.entries(configMap)) {
            configs.set(ProviderInstanceId.make(id), entry);
          }
        }),
      reloadSecrets: () => Effect.void,
      rebuild: (ids) =>
        Effect.sync(() => {
          onRebuild?.(ids);
        }),
      applySecret: () => Effect.succeed([]),
    });
  });

const layerUnusedMutator = makeInMemoryMutator();

const layerInstanceRegistryOf = (instances: ReadonlyArray<ProviderInstance>) =>
  Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
    getInstance: (id) => Effect.succeed(instances.find((item) => item.instanceId === id)),
    listInstances: Effect.succeed(instances),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.flatMap(PubSub.unbounded<void>(), PubSub.subscribe),
  });

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
).pipe(Layer.provideMerge(ModelManifest.layerTest));

const layerBackgroundPolicyAlwaysRun = Layer.effect(
  BackgroundPolicy.BackgroundPolicy,
  Effect.gen(function* () {
    const policy = yield* BackgroundPolicy.BackgroundPolicy;
    yield* policy.reportClientActivity(AuthSessionId.make("registry-test"), RpcClientId.make(1), {
      clientId: "registry-test",
      clientKind: "web",
      focused: true,
      visible: true,
      recentlyInteracted: true,
      scopes: [{ type: "server-config" }],
      ttlMs: 120_000,
      observedAt: DateTime.makeUnsafe(0),
    });
    return policy;
  }),
).pipe(
  Layer.provide(
    BackgroundPolicy.layer.pipe(
      Layer.provide(ServerSettingsModule.layerTest()),
      Layer.provide(
        Layer.effect(
          HostPowerMonitor.HostPowerMonitor,
          HostPowerMonitor.make({
            source: "unknown",
            idle: "unknown",
            idleSeconds: null,
            locked: "unknown",
            suspended: false,
            onBattery: "unknown",
            lowPowerMode: "unknown",
            thermalState: "unknown",
            stale: true,
            updatedAt: TEST_EPOCH,
          }),
        ),
      ),
    ),
  ),
);

const buildRegistryServices = Effect.fn("buildRegistryServices")(function* (
  instances: ReadonlyArray<ProviderInstance>,
  prefix: string,
  options: {
    readonly mutator?: Layer.Layer<ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator>;
    readonly modelManifest?: Layer.Layer<ModelManifest.ModelManifest>;
    readonly latestVersions?: Layer.Layer<ProviderLatestVersions.ProviderLatestVersions>;
  } = {},
) {
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const extraLayer = Layer.mergeAll(
    options.modelManifest ?? Layer.empty,
    options.latestVersions ?? Layer.empty,
  );
  return yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(options.mutator ?? layerUnusedMutator),
      Layer.provideMerge(extraLayer),
      Layer.provideMerge(layerInstanceRegistryOf(instances)),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
      Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
      Layer.provideMerge(Layer.succeed(WindowsShellEnvironment, () => Effect.succeed({}))),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ).pipe(Scope.provide(scope));
});

const makeWorkspaceRescanHarness = Effect.gen(function* () {
  const provider = makeProvider("claudeCode", "claude", { checkedAt: "1970-01-01T00:00:00.000Z" });
  const scans = yield* Queue.unbounded<{
    readonly cwd: string;
    readonly result: Deferred.Deferred<ProviderWorkspaceSnapshot>;
  }>();
  const rescans = yield* Queue.unbounded<string>();
  const instance = makeStubInstance(
    provider,
    {},
    {
      workspaceRescans: Stream.fromQueue(rescans),
      snapshotForCwd: (cwd) =>
        Effect.gen(function* () {
          const result = yield* Deferred.make<ProviderWorkspaceSnapshot>();
          yield* Queue.offer(scans, { cwd, result });
          return yield* Deferred.await(result);
        }),
    },
  );
  const services = yield* buildRegistryServices([instance], "che-workspace-rescan-");
  const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(services));
  const nextScan = Effect.fnUntraced(function* (cwd: string) {
    const scan = yield* Queue.take(scans);
    assert.equal(scan.cwd, cwd);
    return (name: string) =>
      Deferred.succeed(scan.result, {
        ...provider,
        skills: [{ name, path: `/workspace/${name}/SKILL.md`, enabled: true }],
      });
  });
  const seed = Effect.fnUntraced(function* (cwd: string) {
    const pending = yield* registry
      .refreshWorkspaceSnapshot({ instanceId: provider.instanceId, cwd })
      .pipe(Effect.forkChild);
    yield* (yield* nextScan(cwd))("initial");
    yield* Fiber.join(pending);
  });
  const drainRescans = Effect.gen(function* () {
    yield* Queue.offer(rescans, "/barrier");
    yield* (yield* nextScan("/barrier"))("initial");
  });
  return {
    rescans,
    registry,
    nextScan,
    seed,
    drainRescans,
    skillsOf: (cwd: string) =>
      Effect.map(registry.getProviders, (providers) =>
        providers[0]?.workspaceSnapshots?.find((s) => s.cwd === cwd)?.skills?.map((s) => s.name),
      ),
    rescannedAtOf: Effect.map(
      registry.getProviders,
      (providers) => providers[0]?.workspaceRescannedAt,
    ),
  };
});

function selectDescriptor(
  id: string,
  label: string,
  options: ReadonlyArray<{ id: string; label: string; isDefault?: boolean }>,
) {
  const defaultId = options.find((option) => option.isDefault)?.id;
  return {
    id,
    label,
    type: "select" as const,
    options: [...options],
    ...(defaultId ? { currentValue: defaultId } : {}),
  };
}

function booleanDescriptor(id: string, label: string) {
  return { id, label, type: "boolean" as const };
}

type TestClaudeCapabilities = {
  readonly email: string | undefined;
  readonly subscriptionType: string | undefined;
  readonly tokenSource: string | undefined;
  readonly apiKeySource: string | undefined;
  readonly apiProvider: string | undefined;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly models?: ReadonlyArray<ModelInfo>;
};

const claudeCapabilities =
  (overrides: Partial<TestClaudeCapabilities> = {}) =>
  () =>
    Effect.succeed({
      email: undefined,
      subscriptionType: undefined,
      tokenSource: undefined,
      apiKeySource: undefined,
      apiProvider: undefined,
      slashCommands: [],
      ...overrides,
    });

function layerMockSpawner(
  handler: (args: ReadonlyArray<string>) => { stdout: string; stderr: string; code: number },
) {
  return Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const result = handler((command as unknown as { args: ReadonlyArray<string> }).args);
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.code)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(result.code),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(encoder.encode(result.stdout)),
          stderr: Stream.make(encoder.encode(result.stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );
}

const layerClaudeVersion = layerMockSpawner((args) => {
  const joined = args.join(" ");
  if (joined === "--version") return { stdout: "1.0.0\n", stderr: "", code: 0 };
  throw new Error(`Unexpected args: ${joined}`);
});

const writeFakeCodexCli = Effect.fn("writeFakeCodexCli")(function* (script: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-fake-codex-" });
  const binaryPath = path.join(directory, "codex");
  yield* fs.writeFileString(binaryPath, `#!/bin/sh\n${script}\n`);
  yield* fs.chmod(binaryPath, 0o755);
  return { directory, binaryPath };
});

const codexModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    selectDescriptor("reasoningEffort", "Reasoning", [
      { id: "high", label: "High", isDefault: true },
      { id: "low", label: "Low" },
    ]),
    booleanDescriptor("fastMode", "Fast Mode"),
  ],
}) satisfies NonNullable<ServerProvider["models"][number]["capabilities"]>;

const makeCodexProbeSnapshot = (
  input: Partial<CodexAppServerProviderSnapshot> = {},
): CodexAppServerProviderSnapshot => ({
  version: "1.0.0",
  account: {
    account: { type: "chatgpt", email: "test@example.com", planType: "pro" },
    requiresOpenaiAuth: false,
  },
  models: [
    {
      slug: "gpt-live-codex",
      name: "GPT Live Codex",
      isCustom: false,
      capabilities: codexModelCapabilities,
    },
  ],
  skills: [],
  ...input,
});

function makeMutableServerSettingsService(
  initial: ContractServerSettings = DEFAULT_SERVER_SETTINGS,
) {
  return Effect.gen(function* () {
    const settingsRef = yield* Ref.make(initial);
    const changes = yield* PubSub.unbounded<ContractServerSettings>();
    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings: Ref.get(settingsRef),
      updateSettings: (patch) =>
        Effect.gen(function* () {
          const next = applyServerSettingsPatch(yield* Ref.get(settingsRef), patch);
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateProviderInstance: (mutation, patch = {}) =>
        Effect.gen(function* () {
          const next = ServerSettingsModule.applyProviderInstanceMutation(
            applyServerSettingsPatch(yield* Ref.get(settingsRef), patch),
            mutation,
          );
          encodeServerSettings(next);
          yield* Ref.set(settingsRef, next);
          yield* PubSub.publish(changes, next);
          return next;
        }),
      updateProjectMcpServer: () => Effect.die(new Error("Unexpected MCP server update")),
      withSettingsSnapshot: (use) => Ref.get(settingsRef).pipe(Effect.flatMap(use)),
      get streamChanges() {
        return Stream.fromPubSub(changes);
      },
      get subscribeChanges() {
        return PubSub.subscribe(changes).pipe(
          Effect.map((subscription) => Stream.fromSubscription(subscription)),
        );
      },
    } satisfies ServerSettingsModule.ServerSettingsService["Service"];
  });
}

const awaitPersistedProvider = (
  registry: ProviderRegistry.ProviderRegistry["Service"],
  checkedAt: string,
) =>
  registry.streamChanges.pipe(
    Stream.filter((providers) => providers.some((provider) => provider.checkedAt === checkedAt)),
    Stream.take(1),
    Stream.runDrain,
    Effect.forkScoped,
  );

const codexUpdateSnapshot = (advisory: ServerProviderVersionAdvisoryStatus) =>
  makeProvider("codex", "codex", {
    versionAdvisory: {
      status: advisory,
      currentVersion: "1.0.0",
      latestVersion: advisory === "unknown" ? null : advisory === "current" ? "1.0.0" : "2.0.0",
      updateCommand: null,
      canUpdate: true,
      checkedAt: "2026-06-10T00:00:00.000Z",
      message: null,
    },
  });

const makeUpdateState = (status: ServerProviderUpdateState["status"]) =>
  ({
    status,
    startedAt: "2026-06-10T00:00:00.000Z",
    finishedAt: status === "queued" || status === "running" ? null : "2026-06-10T00:01:00.000Z",
    message: `update ${status}`,
    output: null,
  }) satisfies ServerProviderUpdateState;

const layerTestNodeServices = Layer.mergeAll(
  ProviderLatestVersions.layer,
  CodexManagedTokenBroker.layer,
  CodexInstallation.CodexInstallation.layer,
).pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      ServerConfig.layerTest(process.cwd(), { prefix: "che-provider-registry-test-" }),
      ModelManifest.layerTest,
      layerTestHttpClient,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(
          EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
        ),
      }),
      Layer.effect(
        HostProcess.Environment,
        Effect.sync(() => ({ ...process.env, SHELL: "/usr/bin/true" })),
      ),
      Layer.effect(
        HostProcess.HomeDirectory,
        Effect.gen(function* () {
          return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        }),
      ).pipe(Layer.provide(NodeServices.layer)),
    ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
);

it.layer(
  Layer.mergeAll(layerTestNodeServices, ServerSettingsModule.layerTest(), layerTestHttpClient),
)("ProviderRegistry", (it) => {
  describe("checkCodexProviderStatus", () => {
    it.effect("uses the app-server account, model list, and skills", () =>
      Effect.gen(function* () {
        const skills = [
          {
            name: "github:gh-fix-ci",
            path: "/Users/test/.codex/skills/gh-fix-ci/SKILL.md",
            enabled: true,
            displayName: "CI Debug",
            shortDescription: "Debug failing GitHub Actions checks",
          },
        ];
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(makeCodexProbeSnapshot({ skills })),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "1.0.0");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.type, "chatgpt");
        assert.strictEqual(status.auth.email, "test@example.com");
        assert.deepStrictEqual(status.models[0]?.slug, "gpt-live-codex");
        assert.deepStrictEqual(status.skills, skills);
      }),
    );

    it.effect("returns unauthenticated when app-server requires OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({ account: { account: null, requiresOpenaiAuth: true } }),
          ),
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.strictEqual(status.usageLimits?.unavailable?.reason, "probeFailed");
      }),
    );

    it.effect("returns ready with unknown auth when app-server does not require OpenAI auth", () =>
      Effect.gen(function* () {
        const status = yield* checkCodexProviderStatus(defaultCodexSettings, () =>
          Effect.succeed(
            makeCodexProbeSnapshot({ account: { account: null, requiresOpenaiAuth: false } }),
          ),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "unknown");
      }),
    );

    it.effect("reads the version of a Codex CLI too old to run app-server (#20351)", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const codexHome = yield* FileSystem.FileSystem.pipe(
          Effect.flatMap((fs) => fs.makeTempDirectoryScoped({ prefix: "che-codex-home-" })),
        );
        const { binaryPath } = yield* writeFakeCodexCli(
          [
            `if [ "$1" = "--version" ]; then`,
            `  [ "$CODEX_HOME" = "${codexHome}" ] && [ "$FAKE_CODEX_ENV" = "kept" ] || exit 2`,
            `  echo 0.1.4161006; exit 0`,
            `fi`,
            `echo "Missing OpenAI API key." >&2; exit 1`,
          ].join("\n"),
        );
        const status = yield* checkCodexProviderStatus(
          decodeCodexSettings({ binaryPath, homePath: codexHome }),
          undefined,
          { ...process.env, FAKE_CODEX_ENV: "kept" },
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.installed, true);
        assert.strictEqual(status.version, "0.1.4161006");
        const classified = withBundledCompatibility({
          ...status,
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
        });
        assert.strictEqual(classified.compatibilityAdvisory?.status, "broken");
      }),
    );
  });

  describe("ProviderRegistry.layer", () => {
    it("marks folder catalogs pending when a machine refresh changes the machine models", () => {
      const machineModel = {
        slug: "opencode/big-pickle",
        name: "Big Pickle",
        isCustom: false,
        capabilities: null,
      } satisfies ServerProvider["models"][number];
      const projectModel = { ...machineModel, slug: "uni/medium-gpt", name: "Medium GPT" };
      const addedModel = { ...machineModel, slug: "opencode/new", name: "New" };
      const provider = makeProvider("opencode", "opencode", {
        version: "2.0.0",
        models: [machineModel],
      });
      const withCatalog = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        ProviderRegistry.upsertProviderWorkspaceSnapshot(provider, "/project", {
          ...provider,
          workspaceModels: [machineModel, projectModel],
        }),
        "/plain",
        provider,
      );

      const unchanged = ProviderRegistry.mergeProviderSnapshot(withCatalog, provider);
      assert.deepStrictEqual(
        unchanged.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
        ["/project", "/plain"],
      );
      const rescanned = { ...withCatalog, workspaceRescannedAt: "2026-03-25T00:01:00.000Z" };
      assert.equal(
        ProviderRegistry.mergeProviderSnapshot(rescanned, provider).workspaceRescannedAt,
        "2026-03-25T00:01:00.000Z",
      );
      assert.equal(
        ProviderRegistry.mergeProviderSnapshot(rescanned, {
          ...provider,
          workspaceRescannedAt: "2026-03-25T00:02:00.000Z",
        }).workspaceRescannedAt,
        "2026-03-25T00:02:00.000Z",
      );
      const changed = ProviderRegistry.mergeProviderSnapshot(withCatalog, {
        ...provider,
        models: [machineModel, addedModel],
      });
      assert.deepStrictEqual(
        changed.workspaceSnapshots?.map(({ cwd, models, modelsPending }) => ({
          cwd,
          models,
          modelsPending,
        })),
        [
          { cwd: "/project", models: [machineModel, projectModel], modelsPending: true },
          { cwd: "/plain", models: undefined, modelsPending: true },
        ],
      );
    });

    it("stores workspace skills, commands and options without changing machine metadata", () => {
      const provider = makeProvider("codex", "codex", {
        slashCommands: [{ name: "global" }],
        skills: [{ name: "global", path: "/global/SKILL.md", enabled: true }],
      });
      const projectModels = [
        { slug: "project-model", name: "Project Model", isCustom: false, capabilities: null },
      ] satisfies ServerProvider["models"];
      const optionDescriptors = [
        {
          id: "agent",
          label: "Agent",
          type: "select" as const,
          options: [{ id: "readonly", label: "Readonly" }],
        },
      ];
      const scopedSnapshot: ProviderWorkspaceSnapshot = {
        ...provider,
        checkedAt: "2026-03-25T00:01:00.000Z",
        slashCommands: [{ name: "project" }],
        skills: [{ name: "project", path: "/project/SKILL.md", enabled: true }],
        workspaceModels: projectModels,
        optionDescriptors,
      };
      const result = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        provider,
        "/project",
        scopedSnapshot,
      );
      assert.deepStrictEqual(result.slashCommands, provider.slashCommands);
      assert.deepStrictEqual(result.skills, provider.skills);
      assert.strictEqual(result.models, provider.models);

      const pendingSnapshot: ProviderWorkspaceSnapshot = {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND],
        slashCommandsPending: true,
        workspaceModelsPending: true,
      };
      const partial = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        result,
        "/project",
        pendingSnapshot,
      );
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.slashCommands, [{ name: "project" }]);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.slashCommandsPending, true);
      assert.deepStrictEqual(partial.workspaceSnapshots?.[0]?.models, projectModels);
      assert.strictEqual(partial.workspaceSnapshots?.[0]?.modelsPending, true);

      const recovered = ProviderRegistry.upsertProviderWorkspaceSnapshot(partial, "/project", {
        ...scopedSnapshot,
        slashCommands: [COMPACT_SLASH_COMMAND, { name: "replacement" }],
      });
      assert.deepStrictEqual(recovered.workspaceSnapshots?.[0]?.slashCommands, [
        COMPACT_SLASH_COMMAND,
        { name: "replacement" },
      ]);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.slashCommandsPending, undefined);
      assert.strictEqual(recovered.workspaceSnapshots?.[0]?.modelsPending, undefined);

      const withoutModels = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        recovered,
        "/project",
        { ...scopedSnapshot, workspaceModels: undefined },
      );
      assert.strictEqual(withoutModels.workspaceSnapshots?.[0]?.models, undefined);

      const { optionDescriptors: _omitted, ...failedSnapshot } = scopedSnapshot;
      const firstFailure = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        provider,
        "/project",
        failedSnapshot,
      );
      assert.isFalse(Object.hasOwn(firstFailure.workspaceSnapshots![0]!, "optionDescriptors"));
      const cleared = ProviderRegistry.upsertProviderWorkspaceSnapshot(recovered, "/project", {
        ...scopedSnapshot,
        optionDescriptors: [],
      });
      assert.deepStrictEqual(cleared.workspaceSnapshots?.[0]?.optionDescriptors, []);
      const failedRefresh = ProviderRegistry.upsertProviderWorkspaceSnapshot(
        recovered,
        "/project",
        failedSnapshot,
      );
      assert.deepStrictEqual(
        failedRefresh.workspaceSnapshots?.[0]?.optionDescriptors,
        optionDescriptors,
      );
    });

    it("preserves previously discovered models on empty/incomplete refreshes and drops authoritative removals", () => {
      const capabilities = createModelCapabilities({
        optionDescriptors: [
          selectDescriptor("reasoning", "Reasoning", [
            { id: "high", label: "High", isDefault: true },
          ]),
          booleanDescriptor("fastMode", "Fast Mode"),
        ],
      });
      const cursorPrev = makeProvider("cursor", "cursor", {
        models: [
          { slug: "current-model", name: "Current", isCustom: false, capabilities },
          { slug: "retired-model", name: "Retired", isCustom: false, capabilities: null },
        ],
        slashCommands: [{ name: "review" }],
        skills: [{ name: "ts", path: "/skills/ts/SKILL.md", enabled: true }],
      });
      const emptyWarning = ProviderRegistry.mergeProviderSnapshot(cursorPrev, {
        ...cursorPrev,
        status: "warning",
        models: [],
        slashCommands: [],
        skills: [],
      });
      assert.deepStrictEqual(emptyWarning.models, cursorPrev.models);
      assert.deepStrictEqual(emptyWarning.slashCommands, []);
      assert.deepStrictEqual(emptyWarning.skills, []);

      // Empty capability descriptors keep previous descriptors.
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(cursorPrev, {
          ...cursorPrev,
          models: [
            {
              ...cursorPrev.models[0]!,
              capabilities: createModelCapabilities({ optionDescriptors: [] }),
            },
          ],
        }).models,
        [cursorPrev.models[0]!],
      );

      // Authoritative completed listing drops retired model; error keeps it.
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(cursorPrev, {
          ...cursorPrev,
          models: [cursorPrev.models[0]!],
        }).models,
        [cursorPrev.models[0]!],
      );
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(cursorPrev, {
          ...cursorPrev,
          status: "error",
          models: [cursorPrev.models[0]!],
        }).models,
        cursorPrev.models,
      );

      // ACP Registry keeps previous models while background discovery is pending.
      const acpPrev = makeProvider("acpRegistry", "acpRegistry_codex", {
        models: [{ slug: "gpt-5.6-sol", name: "GPT-5.6-Sol", isCustom: false, capabilities: null }],
      });
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(acpPrev, {
          ...acpPrev,
          auth: { status: "unknown" },
          models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
        }).models.map((m) => m.slug),
        ["default", "gpt-5.6-sol"],
      );
    });

    it("marks a ready catalog retained for one failed check", () => {
      const ready = makeProvider("codex", "codex", {
        models: [{ slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null }],
      });
      const failed = {
        ...ready,
        status: "error" as const,
        auth: { status: "unknown" as const },
        checkedAt: "2026-10-30T00:01:00.000Z",
        models: [],
      };
      const merge = ProviderRegistry.mergeProviderSnapshot;
      const failedOnce = merge(ready, failed);
      assert.deepStrictEqual(failedOnce.models, ready.models);
      assert.strictEqual(failedOnce.modelsRetained, true);
      assert.strictEqual(merge(failedOnce, failed).modelsRetained, true);
      assert.strictEqual(
        merge(failedOnce, { ...failed, checkedAt: "2026-10-30T00:02:00.000Z" }).modelsRetained,
        undefined,
      );
      assert.strictEqual(merge(failedOnce, ready).modelsRetained, undefined);
      assert.strictEqual(merge(ready, { ...failed, installed: false }).modelsRetained, undefined);
      assert.strictEqual(
        merge(ready, { ...failed, auth: { status: "unauthenticated" } }).modelsRetained,
        undefined,
      );
    });

    it.each(["kiro", "claudeAgent"] as const)(
      "keeps %s models a ready probe can omit",
      (driver) => {
        const previous = makeProvider(driver, driver, {
          models: [
            { slug: "built-in-model", name: "Built-in", isCustom: false, capabilities: null },
            { slug: "listed-model", name: "Listed", isCustom: false, capabilities: null },
          ],
        });
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(previous, {
            ...previous,
            models: [previous.models[0]!],
            ...(driver === "claudeAgent" ? { modelsIncomplete: true } : {}),
          }).models,
          previous.models,
        );
      },
    );

    it("drops a Claude gateway model the same gateway no longer lists (#43603)", () => {
      const previous = makeProvider("claudeAgent", "claudeAgent", {
        version: "2.1.332",
        auth: {
          status: "authenticated",
          type: "customEndpoint",
          label: "Custom API endpoint",
          endpoint: "http://127.0.0.1:15721",
        },
        models: [
          { slug: "claude-sonnet-5-5", name: "Sonnet 5.5", isCustom: false, capabilities: null },
          {
            slug: "gw--model:free[1m]",
            name: "gw--model:free",
            isCustom: false,
            capabilities: null,
          },
          { slug: "gw--model:free", name: "gw--model:free", isCustom: false, capabilities: null },
        ],
      });
      assert.deepStrictEqual(
        ProviderRegistry.mergeProviderSnapshot(previous, {
          ...previous,
          models: [previous.models[0]!, previous.models[1]!],
        }).models.map((model) => model.slug),
        ["claude-sonnet-5-5", "gw--model:free[1m]"],
      );
    });

    it("retains stale OpenCode models when a refresh fails", () => {
      const previous = makeProvider("opencode", "opencode", {
        models: [
          {
            slug: "github/gpt-5",
            name: "GPT-5",
            subProvider: "GitHub",
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [{ name: "review" }],
        skills: [{ name: "typescript", path: "/skills/typescript/SKILL.md", enabled: true }],
      });
      const merged = ProviderRegistry.mergeProviderSnapshot(previous, {
        ...previous,
        status: "error",
        auth: { status: "unknown" },
        models: [],
        slashCommands: [],
        skills: [],
      });
      assert.deepStrictEqual(merged.models, previous.models);
      assert.deepStrictEqual(merged.slashCommands, previous.slashCommands);
      assert.deepStrictEqual(merged.skills, previous.skills);
    });

    it("retains Pi inventories during incomplete probes without restoring removed custom models", () => {
      const defaultModel = {
        slug: "default",
        name: "Pi default",
        isCustom: false,
        capabilities: null,
      };
      const currentModel = {
        slug: "openai/gpt-6.1-sol",
        name: "GPT-6.1-Sol",
        isCustom: false,
        capabilities: null,
      };
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        isCustom: true,
        capabilities: null,
      };
      const cached = makeProvider("pi", "pi-personal", {
        auth: { status: "authenticated", type: "pi" },
        models: [defaultModel, currentModel, { ...customModel, slug: "removed-custom" }],
      });
      for (const incomplete of [
        {
          ...cached,
          status: "warning" as const,
          version: null,
          auth: { status: "unknown" as const },
          models: [defaultModel, customModel],
        },
        { ...cached, status: "error" as const, models: [defaultModel, customModel] },
      ]) {
        assert.deepStrictEqual(ProviderRegistry.mergeProviderSnapshot(cached, incomplete).models, [
          defaultModel,
          customModel,
          currentModel,
        ]);
      }
    });

    it("clears Antigravity models after sign-out, disable, or empty refresh", () => {
      const previous = makeProvider("antigravity", "antigravity-personal", {
        models: [
          { slug: "gemini-3.1-pro-high", name: "Gemini", isCustom: false, capabilities: null },
        ],
      });
      const empty = { ...previous, models: [] };
      for (const cleared of [
        { ...empty, status: "error" as const, auth: { status: "unauthenticated" as const } },
        { ...empty, status: "disabled" as const, enabled: false },
        empty,
      ]) {
        const after = ProviderRegistry.mergeProviderSnapshot(previous, cleared);
        assert.deepStrictEqual(after.models, []);
        assert.deepStrictEqual(
          ProviderRegistry.mergeProviderSnapshot(after, {
            ...empty,
            status: "error",
            auth: { status: "unknown" },
          }).models,
          [],
        );
      }
    });

    it("keeps the saved Google account through Antigravity restart health checks", () => {
      const signedIn = makeProvider("antigravity", "antigravity-personal", {
        auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
        models: [
          { slug: "gemini-3.7-flash-high", name: "Gemini", isCustom: false, capabilities: null },
        ],
        slashCommands: [{ name: "plan" }],
      });
      const restartProbe: ServerProvider = {
        ...signedIn,
        status: "warning",
        auth: { status: "unknown" },
        message: "Antigravity is installed. Google account access is not checked yet.",
        models: [],
      };
      const merged = ProviderRegistry.mergeProviderSnapshot(signedIn, restartProbe);
      assert.strictEqual(merged.status, "ready");
      assert.deepStrictEqual(merged.auth, signedIn.auth);
      assert.deepStrictEqual(merged.models, signedIn.models);
      assert.isFalse("message" in merged);
    });

    it.effect.each(["in-flight missing", "installed error"] as const)(
      "recovers a copied driver environment after late PATH (%s)",
      (mode) =>
        Effect.gen(function* () {
          const failsEarly = mode === "installed error";
          const host = { PATH: "/early/bin", CHECODE_CODEX_LAUNCH_ARGS: "hidden" };
          const environment = providerHostEnvironment(
            { organization: "PATH test", lockedSettings: [] },
            host,
          );
          const updates = yield* DesktopTelemetryReceiver.makeDesktopShellEnvironmentUpdates(
            host,
            "linux",
          );
          const entered = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const finished = yield* Deferred.make<void>();
          const paths: Array<string | undefined> = [];
          let first = true;
          const driverKind = ProviderDriverKind.make("pi");
          const instanceId = ProviderInstanceId.make("late-path");
          const driver: AnyProviderDriver = {
            driverKind,
            metadata: { displayName: "PATH fixture" },
            configSchema: Schema.Unknown,
            defaultConfig: () => ({}),
            create: (input) =>
              Effect.gen(function* () {
                const copied = { ...environment };
                paths.push(copied.PATH);
                const late = copied.PATH?.includes("/late/bin") === true;
                const installed = failsEarly || late;
                const ready = failsEarly ? late : installed;
                const base = makeProvider("pi", input.instanceId, {
                  installed: false,
                  status: "warning",
                  auth: { status: "unknown" },
                  version: null,
                });
                const current = yield* Ref.make(base);
                return makeStubInstance(base, {
                  getSnapshot: Ref.get(current),
                  refresh: Effect.gen(function* () {
                    if (first && !failsEarly) {
                      first = false;
                      yield* Deferred.succeed(entered, undefined);
                      yield* Deferred.await(release);
                    }
                    const checked: ServerProvider = {
                      ...base,
                      installed,
                      status: ready ? "ready" : "error",
                      ...(ready ? {} : { message: "Provider probe failed: transport failed." }),
                    };
                    yield* Ref.set(current, checked);
                    return checked;
                  }),
                });
              }),
          };
          const built = yield* ProviderInstanceRegistry.makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [instanceId]: { driver: driverKind, enabled: true } },
          }).pipe(
            Effect.provideService(SecretResolver.SecretResolver, {
              label: (provider) => Effect.succeed(provider),
              read: (refs) => Effect.succeed(refs.map(() => undefined)),
              invalidate: () => Effect.void,
            }),
          );
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const running = failsEarly
              ? undefined
              : yield* registry.refresh().pipe(Effect.forkScoped);
            if (running) yield* Deferred.await(entered);
            yield* updates.apply({
              version: 1,
              type: "shellEnvironment",
              platform: "linux",
              discovered: true,
              environment: { PATH: "/early/bin:/late/bin" },
            });
            expect(paths).toEqual(["/early/bin"]);
            const rebuildMissingAndRefresh = registry.rebuildMissingAndRefresh.pipe(
              Effect.tap(() => Deferred.succeed(finished, undefined)),
            );
            if (failsEarly) {
              yield* Layer.build(
                ProviderHostPathWatcher.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(
                      DesktopTelemetryReceiver.layerTest({ pathChanges: updates.pathChanges }),
                      Layer.succeed(ProviderRegistry.ProviderRegistry, {
                        ...registry,
                        rebuildMissingAndRefresh,
                      }),
                    ),
                  ),
                ),
              );
            } else {
              yield* rebuildMissingAndRefresh.pipe(Effect.forkScoped({ startImmediately: true }));
            }
            yield* Deferred.succeed(release, undefined);
            if (running) yield* Fiber.join(running);
            yield* Deferred.await(finished);
            expect(
              (yield* registry.getProviders).find((row) => row.instanceId === instanceId)
                ?.installed,
            ).toBe(true);
            expect(paths).toEqual(
              failsEarly ? ["/early/bin"] : ["/early/bin", "/early/bin:/late/bin"],
            );
          }).pipe(
            Effect.provide(
              ProviderRegistry.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    Layer.succeed(
                      ProviderInstanceRegistry.ProviderInstanceRegistry,
                      built.registry,
                    ),
                    Layer.succeed(
                      ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
                      built.mutator,
                    ),
                    layerMockSpawner(() => ({ code: 0, stdout: "", stderr: "" })),
                  ),
                ),
              ),
            ),
            // Only the desktop update should rebuild a driver, not a separate shell PATH refresh.
            Effect.provideService(HostProcess.Environment, { ...host }),
            Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({})),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "che-late-path-" }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
    );

    describe("Codex model inventories", () => {
      const cachedProvider = makeProvider("codex", "codex-personal", {
        version: "0.153.3",
        models: ["vega-alpha", "joule-alpha"].map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          capabilities: null,
        })),
      });
      const customModel = {
        slug: "custom-model",
        name: "Custom model",
        isCustom: true,
        capabilities: null,
      };
      const refreshedProvider: ServerProvider = {
        ...cachedProvider,
        checkedAt: "2026-09-04T19:01:00.000Z",
        models: [
          { slug: "gpt-6-astra", name: "GPT 6 Astra", isCustom: false, capabilities: null },
          cachedProvider.models[0]!,
          customModel,
        ],
      };
      const pendingProvider: ServerProvider = {
        ...cachedProvider,
        status: "warning",
        installed: false,
        auth: { status: "unknown" },
        models: [customModel],
      };
      const failedProvider: ServerProvider = {
        ...pendingProvider,
        checkedAt: "2026-09-04T19:02:00.000Z",
        status: "error",
        installed: true,
      };

      it.effect("persists removals across failed refreshes and registry restarts", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cachedProvider.instanceId,
          });
          yield* writeProviderStatusCache({ filePath, provider: cachedProvider });
          const nextProvider = yield* Ref.make<ServerProvider>(refreshedProvider);
          const currentProvider = yield* Ref.make<ServerProvider>(pendingProvider);
          const instance = makeStubInstance(cachedProvider, {
            getSnapshot: Ref.get(currentProvider),
            isAwaitingFirstCheck: Ref.get(currentProvider).pipe(
              Effect.map((provider) => provider === pendingProvider),
            ),
            refresh: Ref.get(nextProvider).pipe(
              Effect.tap((provider) => Ref.set(currentProvider, provider)),
            ),
          });
          const retainedModels = [
            customModel,
            ...refreshedProvider.models.filter((model) => !model.isCustom),
          ];

          for (const restarted of [false, true]) {
            yield* Ref.set(currentProvider, pendingProvider);
            yield* Effect.gen(function* () {
              const registry = yield* ProviderRegistry.ProviderRegistry;
              assert.deepStrictEqual(
                (yield* registry.getProviders)[0]?.models,
                restarted ? retainedModels : [customModel, ...cachedProvider.models],
              );
              if (!restarted) {
                assert.strictEqual((yield* readProviderStatusCache(filePath))?.status, "ready");
              }
              yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.models,
                restarted ? retainedModels : refreshedProvider.models,
              );
              yield* Ref.set(nextProvider, failedProvider);
              const afterFailure = yield* registry.refreshInstance(instance.instanceId);
              assert.deepStrictEqual(afterFailure[0]?.models, retainedModels);
              assert.deepStrictEqual(
                (yield* readProviderStatusCache(filePath))?.models,
                retainedModels,
              );
            }).pipe(
              Effect.provide(
                ProviderRegistry.layer.pipe(
                  Layer.provide(
                    Layer.mergeAll(layerInstanceRegistryOf([instance]), layerUnusedMutator),
                  ),
                ),
              ),
              Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({})),
              Effect.scoped,
            );
          }
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), {
              prefix: "che-codex-retired-model-cache-",
            }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
          ),
        ),
      );

      it.effect("keeps a check that finished before boot over the cached status", () =>
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: cachedProvider.instanceId,
          });
          const instance = makeStubInstance(failedProvider, {
            isAwaitingFirstCheck: Effect.succeed(false),
          });
          yield* writeProviderStatusCache({ filePath, provider: cachedProvider });
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            assert.strictEqual((yield* registry.getProviders)[0]?.status, failedProvider.status);
            assert.strictEqual(
              (yield* readProviderStatusCache(filePath))?.status,
              failedProvider.status,
            );
          }).pipe(
            Effect.provide(
              ProviderRegistry.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(layerInstanceRegistryOf([instance]), layerUnusedMutator),
                ),
              ),
            ),
            Effect.scoped,
          );
        }).pipe(
          Effect.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "che-codex-probed-before-boot-" }).pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
        ),
      );
    });

    it.effect("invalidates model caches only for an explicit model refresh", () =>
      Effect.gen(function* () {
        const forceRefreshCalls = yield* Ref.make(0);
        const manifest = yield* Ref.make(ModelManifest.BUNDLED_MODEL_MANIFEST);
        const hookFails = yield* Ref.make(false);
        const makeInstance = (name: string) =>
          Effect.gen(function* () {
            const provider = makeProvider("codex", name);
            const snapshotRef = yield* Ref.make<ServerProvider>(provider);
            const invalidations = yield* Ref.make(0);
            const probes = yield* Ref.make(0);
            const maintenanceReads = yield* Ref.make<ReadonlyArray<boolean | "afterUpdate">>([]);
            const usageReads = yield* Ref.make<ReadonlyArray<boolean>>([]);
            const instance = makeStubInstance(
              provider,
              {
                resolveMaintenance: (options) =>
                  Ref.update(maintenanceReads, (reads) => [...reads, options?.fresh === true]).pipe(
                    Effect.as(
                      makeManualOnlyProviderMaintenanceCapabilities({
                        provider: provider.driver,
                        packageName: `${name}-package`,
                      }),
                    ),
                  ),
                getSnapshot: Ref.get(snapshotRef),
                refresh: Ref.update(probes, (count) => count + 1).pipe(
                  Effect.andThen(Ref.get(snapshotRef)),
                ),
                refreshUsage: (options) =>
                  Ref.update(usageReads, (reads) => [...reads, options?.fresh === true]).pipe(
                    Effect.andThen(
                      Ref.update(snapshotRef, (current) => ({
                        ...current,
                        usageLimits: { checkedAt: "2026-06-10T00:05:00.000Z", windows: [] },
                      })),
                    ),
                  ),
              },
              {
                invalidateCaches: Ref.update(invalidations, (count) => count + 1),
                afterUpdate: Ref.update(maintenanceReads, (reads) => [
                  ...reads,
                  "afterUpdate" as const,
                ]).pipe(
                  Effect.andThen(Ref.get(hookFails)),
                  Effect.flatMap((fails) =>
                    fails
                      ? Effect.fail(
                          new ProviderDriverError({
                            driver: provider.driver,
                            instanceId: provider.instanceId,
                            detail: "hook",
                          }),
                        )
                      : Effect.void,
                  ),
                ),
              },
            );
            return {
              instance,
              invalidations,
              probes,
              takeMaintenanceReads: Ref.getAndSet(maintenanceReads, []),
              takeUsageReads: Ref.getAndSet(usageReads, []),
            };
          });
        const first = yield* makeInstance("codex_first");
        const second = yield* makeInstance("codex_second");
        const services = yield* buildRegistryServices(
          [first.instance, second.instance],
          "che-provider-registry-model-cache-",
          {
            modelManifest: Layer.succeed(ModelManifest.ModelManifest, {
              current: Ref.get(manifest),
              refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
              forceRefresh: Ref.update(forceRefreshCalls, (count) => count + 1).pipe(
                Effect.as(ModelManifest.BUNDLED_MODEL_MANIFEST),
              ),
              refreshOnDemand: Ref.get(manifest),
              refreshInBackground: Effect.void,
            }),
            latestVersions: Layer.effect(
              ProviderLatestVersions.ProviderLatestVersions,
              ProviderLatestVersions.make([
                ["codex_first-package", "1.0.0"],
                ["codex_second-package", "1.0.0"],
              ]),
            ),
          },
        );
        const readCachedVersion = (key: string, latest = "2.0.0") =>
          ProviderLatestVersions.ProviderLatestVersions.use((latestVersions) =>
            latestVersions.cached(key, Effect.succeed(latest)),
          );

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          yield* registry.refreshInstance(first.instance.instanceId);
          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 0);
          assert.strictEqual(yield* Ref.get(first.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "1.0.0");
          yield* first.takeMaintenanceReads;

          yield* registry.invalidateModelCaches({ instanceId: first.instance.instanceId });
          assert.strictEqual(yield* Ref.get(forceRefreshCalls), 1);
          assert.strictEqual(yield* Ref.get(first.invalidations), 1);
          assert.strictEqual(yield* Ref.get(second.invalidations), 0);
          assert.strictEqual(yield* readCachedVersion("codex_first-package"), "2.0.0");
          assert.strictEqual(yield* readCachedVersion("codex_second-package"), "1.0.0");

          // Opening the model picker probes only when the manifest changes.
          const probesBefore = yield* Ref.get(second.probes);
          yield* registry.refreshModelCatalog;
          assert.strictEqual(yield* Ref.get(second.probes), probesBefore);
          yield* Ref.set(manifest, {
            ...ModelManifest.BUNDLED_MODEL_MANIFEST,
            updatedAt: "2999-01-01T00:00:00Z",
          });
          yield* registry.refreshModelCatalog;
          yield* registry.refreshModelCatalog;
          assert.strictEqual(yield* Ref.get(second.probes), probesBefore + 1);

          // A limits refresh skips full probes and maintenance checks.
          const probesBeforeLimits = yield* Ref.get(first.probes);
          yield* first.takeMaintenanceReads;
          yield* registry.refreshUsageLimits();
          assert.strictEqual(yield* Ref.get(first.probes), probesBeforeLimits);
          assert.deepStrictEqual(yield* first.takeMaintenanceReads, []);
          assert.deepStrictEqual(yield* first.takeUsageReads, [false]);
          yield* registry.refreshUsageLimits(second.instance.instanceId, { fresh: true });
          assert.deepStrictEqual(yield* second.takeUsageReads, [false, true]);

          yield* registry.refreshAfterUpdate(first.instance.driverKind, first.instance.instanceId);
          assert.deepStrictEqual((yield* first.takeMaintenanceReads).slice(0, 2), [
            "afterUpdate",
            true,
          ]);
          assert.notInclude(yield* second.takeMaintenanceReads, "afterUpdate");

          yield* Ref.set(hookFails, true);
          const probesBeforeFailedHook = yield* Ref.get(first.probes);
          yield* registry.refreshAfterUpdate(first.instance.driverKind, first.instance.instanceId);
          assert.strictEqual(yield* Ref.get(first.probes), probesBeforeFailedHook + 1);
        }).pipe(Effect.provide(services));
      }),
    );

    it.effect(
      "a second request for a cwd being scanned gets its result, even if the first leaves",
      () =>
        Effect.gen(function* () {
          const provider = makeProvider("codex");
          const scanStarted = yield* Deferred.make<void>();
          const releaseScan = yield* Deferred.make<void>();
          const scans = yield* Ref.make(0);
          const instance = makeStubInstance(
            provider,
            {},
            {
              snapshotForCwd: () =>
                Ref.update(scans, (count) => count + 1).pipe(
                  Effect.andThen(Deferred.succeed(scanStarted, undefined)),
                  Effect.andThen(Deferred.await(releaseScan)),
                  Effect.as(provider),
                ),
            },
          );
          const services = yield* buildRegistryServices(
            [instance],
            "che-provider-registry-shared-workspace-scan-",
          );
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const refresh = registry.refreshWorkspaceSnapshot({
              instanceId: provider.instanceId,
              cwd: "/workspace",
            });
            const first = yield* Effect.forkChild(refresh);
            yield* Deferred.await(scanStarted);
            const second = yield* Effect.forkChild(refresh, { startImmediately: true });
            yield* Fiber.interrupt(first);
            yield* Deferred.succeed(releaseScan, undefined);
            assert.deepStrictEqual(
              (yield* Fiber.join(second))[0]?.workspaceSnapshots?.map((snapshot) => snapshot.cwd),
              ["/workspace"],
            );
            assert.strictEqual(yield* Ref.get(scans), 1);
          }).pipe(Effect.provide(services));
        }),
    );

    it.effect.each([
      {
        name: "Windows PATH",
        platform: "win32" as const,
        path: "C:\\Windows",
        expectedPath: "C:\\Windows;C:\\Tools",
      },
      {
        name: "login-shell PATH",
        platform: "linux" as const,
        path: "/usr/bin",
        expectedPath: "/opt/late:/usr/bin",
      },
    ])("rebuilds only instances missing their CLI when a refresh finds a new $name", (host) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "che-login-shell-" });
        const shell = `${dir}/sh`;
        yield* fs.writeFileString(
          shell,
          '#!/bin/sh\nPATH=/opt/late:/usr/bin exec /bin/sh -c "$2"\n',
        );
        yield* fs.chmod(shell, 0o755);
        const env: NodeJS.ProcessEnv = { PATH: host.path, SHELL: shell };
        const instances = [
          makeStubInstance(makeProvider("codex", "present", { installed: true })),
          makeStubInstance(
            makeProvider("codex", "missing", {
              installed: false,
              status: "error",
              auth: { status: "unknown" },
            }),
          ),
        ];
        const rebuilt: Array<ReadonlyArray<ProviderInstanceId>> = [];
        const layerProviderRegistry = ProviderRegistry.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              makeInMemoryMutator((ids) => {
                rebuilt.push(ids);
              }),
              layerInstanceRegistryOf(instances),
              ServerConfig.layerTest(process.cwd(), {
                prefix: "che-provider-registry-path-",
              }).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
              layerBackgroundPolicyAlwaysRun,
              host.platform === "linux" && HostProcess.Platform.defaultValue() === "win32"
                ? layerMockSpawner(() => ({
                    code: 0,
                    stdout:
                      "__CHECODE_ENV_PATH_START__\n/opt/late:/usr/bin\n__CHECODE_ENV_PATH_END__\n",
                    stderr: "",
                  }))
                : Layer.empty,
            ),
          ),
        );
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          yield* registry.refresh();
          assert.strictEqual(env.PATH, host.expectedPath);
          assert.deepStrictEqual(rebuilt, [[ProviderInstanceId.make("missing")]]);
        }).pipe(
          Effect.provide(layerProviderRegistry),
          Effect.provideService(HostProcess.Platform, host.platform),
          Effect.provideService(HostProcess.Environment, env),
          Effect.provideService(WindowsShellEnvironment, () =>
            Effect.succeed({ PATH: "C:\\Windows;C:\\Tools" }),
          ),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("rescans a requested cwd whose snapshot is still current", () =>
      Effect.gen(function* () {
        const h = yield* makeWorkspaceRescanHarness;
        yield* h.seed("/barrier");
        yield* h.seed("/workspace");
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["initial"]);
        yield* Queue.offer(h.rescans, "/workspace");
        yield* (yield* h.nextScan("/workspace"))("hook");
        yield* h.drainRescans;
        assert.deepEqual(yield* h.skillsOf("/workspace"), ["hook"]);
        const scannedAt = (yield* h.registry.getProviders)[0]?.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === "/workspace",
        )?.checkedAt;
        assert.isString(scannedAt);
        assert.equal(yield* h.rescannedAtOf, scannedAt);
      }),
    );

    it.effect("scans scanCwd and keys the workspace snapshot by cwd", () =>
      Effect.gen(function* () {
        const provider = makeProvider("codex");
        const scannedDirectories = yield* Ref.make<ReadonlyArray<string>>([]);
        const instance = makeStubInstance(
          provider,
          {},
          {
            snapshotForCwd: (directory) =>
              Ref.update(scannedDirectories, (dirs) => [...dirs, directory]).pipe(
                Effect.as({
                  ...provider,
                  skills: [{ name: "finalize", path: `${directory}/finalize`, enabled: true }],
                }),
              ),
          },
        );
        const services = yield* buildRegistryServices(
          [instance],
          "che-provider-registry-scan-cwd-",
        );
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const providers = yield* registry.refreshWorkspaceSnapshot({
            instanceId: provider.instanceId,
            cwd: "/worktree",
            scanCwd: "/project",
          });
          assert.deepStrictEqual(yield* Ref.get(scannedDirectories), ["/project"]);
          assert.deepStrictEqual(
            providers[0]?.workspaceSnapshots
              ?.find((snapshot) => snapshot.cwd === "/worktree")
              ?.skills?.map((skill) => skill.path),
            ["/project/finalize"],
          );
        }).pipe(Effect.provide(services));
      }),
    );

    it.effect("shares one in-flight pass between concurrent untargeted refreshes", () =>
      Effect.gen(function* () {
        const provider = makeProvider("codex");
        const refreshCalls = yield* Ref.make(0);
        const latestSnapshot = yield* Ref.make<ServerProvider>(provider);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const stalePassStarted = yield* Deferred.make<void>();
        const releaseStalePass = yield* Deferred.make<void>();
        const instance = makeStubInstance(provider, {
          getSnapshot: Ref.get(latestSnapshot),
          refresh: Effect.gen(function* () {
            const call = yield* Ref.updateAndGet(refreshCalls, (count) => count + 1);
            if (call === 1) {
              yield* Deferred.succeed(probeStarted, undefined);
              yield* Deferred.await(releaseProbe);
            } else if (call === 3) {
              yield* Deferred.succeed(stalePassStarted, undefined);
              yield* Deferred.await(releaseStalePass);
            }
            const next = { ...provider, version: `1.0.${call}` };
            yield* Ref.set(latestSnapshot, next);
            return next;
          }),
        });
        const services = yield* buildRegistryServices(
          [instance],
          "che-provider-registry-shared-refresh-",
          { modelManifest: ModelManifest.layerTest },
        );
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const first = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Deferred.await(probeStarted);
          const second = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(refreshCalls), 1);
          yield* Deferred.succeed(releaseProbe, undefined);
          expect(yield* Fiber.join(first)).toEqual([expect.objectContaining({ version: "1.0.1" })]);
          expect(yield* Fiber.join(second)).toEqual([
            expect.objectContaining({ version: "1.0.1" }),
          ]);

          yield* registry.refresh();
          assert.strictEqual(yield* Ref.get(refreshCalls), 2);

          const preInvalidation = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Deferred.await(stalePassStarted);
          yield* registry.invalidateModelCaches({});
          const postInvalidation = yield* registry.refresh().pipe(Effect.forkChild);
          yield* Effect.yieldNow;
          assert.strictEqual(yield* Ref.get(refreshCalls), 3);

          yield* Deferred.succeed(releaseStalePass, undefined);
          expect(yield* Fiber.join(preInvalidation)).toEqual([
            expect.objectContaining({ version: "1.0.3" }),
          ]);
          expect(yield* Fiber.join(postInvalidation)).toEqual([
            expect.objectContaining({ version: "1.0.4" }),
          ]);
          assert.strictEqual(yield* Ref.get(refreshCalls), 4);
        }).pipe(Effect.provide(services));
      }),
    );

    it.effect("keeps an enriched snapshot that streams in before a manual refresh returns", () =>
      Effect.gen(function* () {
        const initial = makeProvider("acpRegistry", "gemini");
        const pending: ServerProvider = {
          ...initial,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-06-10T00:01:00.000Z",
          message: "Checking...",
        };
        const enriched: ServerProvider = {
          ...initial,
          status: "error",
          auth: { status: "unauthenticated" },
          checkedAt: "2026-06-10T00:01:01.000Z",
          message: "Sign in to Gemini.",
        };
        const snapshotRef = yield* Ref.make<ServerProvider>(initial);
        const changes = yield* PubSub.unbounded<ServerProvider>();
        const publish = (next: ServerProvider) =>
          Ref.set(snapshotRef, next).pipe(Effect.andThen(PubSub.publish(changes, next)));
        const releaseRefresh = yield* Deferred.make<void>();
        const instance = makeStubInstance(initial, {
          getSnapshot: Ref.get(snapshotRef),
          refresh: Effect.gen(function* () {
            yield* publish(pending);
            yield* publish(enriched);
            yield* Deferred.await(releaseRefresh);
            return pending;
          }),
          streamChanges: Stream.fromPubSub(changes),
        });
        const services = yield* buildRegistryServices(
          [instance],
          "che-provider-registry-enriched-refresh-",
        );
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const config = yield* ServerConfig.ServerConfig;
          const filePath = yield* resolveProviderStatusCachePath({
            cacheDir: config.providerStatusCacheDir,
            instanceId: initial.instanceId,
          });
          const observed = yield* awaitPersistedProvider(registry, enriched.checkedAt);
          const refreshed = yield* registry
            .refreshInstance(initial.instanceId)
            .pipe(Effect.forkChild);
          yield* Fiber.join(observed);
          yield* Deferred.succeed(releaseRefresh, undefined);
          const returned = yield* Fiber.join(refreshed);
          const expected = {
            status: enriched.status,
            auth: enriched.auth,
            message: enriched.message,
            checkedAt: enriched.checkedAt,
          };
          expect(yield* registry.getProviders).toEqual([expect.objectContaining(expected)]);
          expect(returned).toEqual([expect.objectContaining(expected)]);
          expect(yield* readProviderStatusCache(filePath)).toEqual(
            expect.objectContaining(expected),
          );
        }).pipe(Effect.provide(services));
      }),
    );

    it.effect(
      "persists authoritative OpenCode removals without resurrecting them on a failed live refresh",
      () =>
        Effect.gen(function* () {
          const initial = makeProvider("opencode", "opencode", {
            checkedAt: "2026-07-17T00:00:00.000Z",
            models: [
              { slug: "github/gpt-5", name: "GPT-5", isCustom: false, capabilities: null },
              {
                slug: "removed-plugin/model",
                name: "Removed",
                isCustom: false,
                capabilities: null,
              },
            ],
          });
          const authoritative: ServerProvider = {
            ...initial,
            checkedAt: "2026-07-17T00:01:00.000Z",
            models: [initial.models[0]!],
          };
          const failed: ServerProvider = {
            ...authoritative,
            status: "error",
            auth: { status: "unknown" },
            checkedAt: "2026-07-17T00:02:00.000Z",
            models: [],
          };
          const changes = yield* PubSub.unbounded<ServerProvider>();
          const instance = makeStubInstance(initial, {
            refresh: Effect.succeed(authoritative),
            streamChanges: Stream.fromPubSub(changes),
          });
          const services = yield* buildRegistryServices(
            [instance],
            "che-provider-registry-opencode-authoritative-persist-",
          );
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const config = yield* ServerConfig.ServerConfig;
            const filePath = yield* resolveProviderStatusCachePath({
              cacheDir: config.providerStatusCacheDir,
              instanceId: initial.instanceId,
            });
            const firstDone = yield* awaitPersistedProvider(registry, authoritative.checkedAt);
            yield* PubSub.publish(changes, authoritative);
            yield* Fiber.join(firstDone);
            assert.deepStrictEqual(
              (yield* readProviderStatusCache(filePath))?.models,
              authoritative.models,
            );

            const secondDone = yield* awaitPersistedProvider(registry, failed.checkedAt);
            yield* PubSub.publish(changes, failed);
            yield* Fiber.join(secondDone);
            assert.deepStrictEqual(
              (yield* readProviderStatusCache(filePath))?.models,
              authoritative.models,
            );
            assert.deepStrictEqual((yield* registry.getProviders)[0]?.models, authoritative.models);
          }).pipe(Effect.provide(services));
        }),
    );

    it.effect("returns the cached provider list when a manual refresh fails", () =>
      Effect.gen(function* () {
        const cached = makeProvider("codex", "codex", { checkedAt: "2026-04-29T10:00:00.000Z" });
        const instance = makeStubInstance(cached, {
          refresh: Effect.die(new Error("simulated refresh failure")),
        });
        const services = yield* buildRegistryServices(
          [instance],
          "che-provider-registry-refresh-failure-",
        );
        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const expected = [withBundledCompatibility(cached)];
          assert.deepStrictEqual(yield* registry.getProviders, expected);
          assert.deepStrictEqual(yield* registry.refresh(cached.driver), expected);
          assert.deepStrictEqual(yield* registry.refreshInstance(cached.instanceId), expected);
        }).pipe(Effect.provide(services));
      }),
    );

    it.effect.each([
      { status: "unchanged", advisory: "current", retired: true },
      { status: "unchanged", advisory: "behind_latest", retired: false },
      { status: "running", advisory: "current", retired: false },
    ] as const)(
      "retires a $status update result ($retired) when refresh reports $advisory",
      ({ status, advisory, retired }) =>
        Effect.gen(function* () {
          const snapshot = yield* Ref.make<ServerProvider>(codexUpdateSnapshot("behind_latest"));
          const instance = makeStubInstance(codexUpdateSnapshot("behind_latest"), {
            getSnapshot: Ref.get(snapshot),
            refresh: Ref.get(snapshot),
          });
          const services = yield* buildRegistryServices(
            [instance],
            "che-provider-registry-update-state-",
          );
          yield* Effect.gen(function* () {
            const registry = yield* ProviderRegistry.ProviderRegistry;
            const state = makeUpdateState(status);
            yield* registry.setProviderMaintenanceActionState({
              instanceIds: [instance.instanceId],
              action: "update",
              state,
            });
            yield* Ref.set(snapshot, codexUpdateSnapshot(advisory));
            const [refreshed] = yield* registry.refresh(instance.driverKind);
            expect(refreshed?.updateState).toEqual(retired ? undefined : state);
          }).pipe(Effect.provide(services));
        }),
    );

    it.effect("re-probes when settings change the codex binaryPath", () =>
      Effect.gen(function* () {
        const firstMissing = "checode_codex_first_";
        const secondMissing = "checode_codex_second_";
        const spawnedCommands: Array<string> = [];
        const secondProbeStarted = yield* Deferred.make<void>();
        const releaseSecondProbe = yield* Deferred.make<void>();
        const allowLazySettingsStream = yield* Deferred.make<void>();
        const mutableServerSettings = yield* makeMutableServerSettingsService(
          decodeServerSettings(
            deepMerge(encodedDefaultServerSettings, {
              providerInstances: {
                ...disabledDefaultSlots("claudeAgent", "cursor", "grok", "opencode"),
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: true,
                  config: { binaryPath: firstMissing },
                },
              },
            }),
          ),
        );
        const serverSettings = {
          ...mutableServerSettings,
          streamChanges: Stream.unwrap(
            Deferred.await(allowLazySettingsStream).pipe(
              Effect.as(mutableServerSettings.streamChanges),
            ),
          ),
        } satisfies ServerSettingsModule.ServerSettingsService["Service"];
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const runtimeServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provideMerge(
              ProviderInstanceRegistryHydration.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    PortScanner.layerTest,
                    ProviderInstallationGate.layer,
                    SqlitePersistence.layerMemory,
                  ),
                ),
              ),
            ),
            Layer.provideMerge(AntigravityInstallation.AntigravityInstallation.layer),
            Layer.provideMerge(
              Layer.succeed(ServerSettingsModule.ServerSettingsService, serverSettings),
            ),
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "che-provider-registry-" }),
            ),
            Layer.provideMerge(layerTestHttpClient),
            Layer.provideMerge(
              Layer.succeed(
                ProviderEventLoggers.ProviderEventLoggers,
                ProviderEventLoggers.NoOpProviderEventLoggers,
              ),
            ),
            Layer.provideMerge(ProviderLatestVersions.layer),
            Layer.provideMerge(McpProviderSessions.layer),
            Layer.provideMerge(ModelManifest.layerTest),
            Layer.provideMerge(ResetCreditCoordinator.layerTest),
            Layer.provideMerge(
              OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
            ),
            Layer.updateService(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
              ChildProcessSpawner.make((command) => {
                if (command._tag !== "StandardCommand") return spawner.spawn(command);
                spawnedCommands.push(command.command);
                const beforeSpawn =
                  command.command === secondMissing
                    ? Deferred.succeed(secondProbeStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(releaseSecondProbe)),
                      )
                    : Effect.void;
                return beforeSpawn.pipe(Effect.andThen(spawner.spawn(command)));
              }),
            ),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(layerBackgroundPolicyAlwaysRun),
          ),
        ).pipe(Scope.provide(scope));

        yield* Effect.gen(function* () {
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const codexSnapshots = registry.streamChanges.pipe(
            Stream.map((providers) =>
              providers.find((provider) => provider.instanceId === "codex"),
            ),
            Stream.filter((provider): provider is ServerProvider => provider !== undefined),
          );
          const nextSnapshot = (status: ServerProvider["status"]) =>
            codexSnapshots.pipe(
              Stream.filter((provider) => provider.status === status && !provider.installed),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
              Effect.forkScoped({ startImmediately: true }),
            );
          const firstError = yield* nextSnapshot("error");
          const currentCodex = (yield* registry.getProviders).find((p) => p.instanceId === "codex");
          const initialCodex =
            currentCodex?.status === "error" ? currentCodex : yield* Fiber.join(firstError);
          assert.strictEqual(initialCodex?.installed, false);
          assert.deepStrictEqual(spawnedCommands, [firstMissing]);

          const pendingRebuild = yield* nextSnapshot("warning");
          yield* serverSettings.updateSettings({
            providerInstances: {
              ...disabledDefaultSlots("claudeAgent", "cursor", "grok", "opencode"),
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                enabled: true,
                config: { binaryPath: secondMissing },
              },
            },
          });
          yield* Deferred.succeed(allowLazySettingsStream, undefined);
          yield* Deferred.await(secondProbeStarted);
          yield* Fiber.join(pendingRebuild);
          const rebuiltError = yield* nextSnapshot("error");
          yield* Deferred.succeed(releaseSecondProbe, undefined);
          assert.strictEqual((yield* Fiber.join(rebuiltError))?.installed, false);
          assert.deepStrictEqual(spawnedCommands, [firstMissing, secondMissing]);
        }).pipe(Effect.provide(runtimeServices));
      }),
    );
  });

  describe("checkClaudeProviderStatus", () => {
    it.effect("adds models Claude Code reports that the catalog does not know", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          {
            ...defaultClaudeSettings,
            customModels: [{ slug: "gateway/kimi-3[1m]", name: "Kimi (mine)" }],
          },
          claudeCapabilities({
            models: [
              { value: "default", displayName: "Default", description: "" },
              { value: "sonnet", displayName: "Sonnet", description: "" },
              { value: "gateway/kimi-3[1m]", displayName: "Kimi 3", description: "" },
              { value: "gateway/glm-5[1m]", displayName: "GLM 5", description: "" },
              { value: "gateway/glm-5", displayName: "GLM 5 again", description: "" },
              {
                value: "gateway/claude-relay",
                displayName: "Claude Relay",
                description: "",
                supportsEffort: true,
                supportedEffortLevels: ["low", "high"],
              },
            ],
          }),
        );
        const catalogSlugs = new Set(BUNDLED_CLAUDE_MODEL_CATALOG.models.map((m) => m.model.slug));
        const added = status.models.filter((model) => !catalogSlugs.has(model.slug));
        assert.deepStrictEqual(
          added.map((model) => [model.slug, model.name, model.isCustom]),
          [
            ["gateway/glm-5[1m]", "GLM 5", false],
            ["gateway/claude-relay", "Claude Relay", false],
            ["gateway/kimi-3[1m]", "Kimi (mine)", true],
          ],
        );
        assert.strictEqual(status.modelsIncomplete, undefined);
        assert.deepStrictEqual(added[0]?.capabilities?.optionDescriptors, []);
        assert.deepStrictEqual(added[1]?.capabilities?.optionDescriptors, [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            options: [
              { id: "default", label: "Default", isDefault: true },
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
        ]);
      }).pipe(Effect.provide(layerClaudeVersion)),
    );

    it.effect("leaves skills unscanned until a project's composer asks for them", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fs.makeTempDirectoryScoped({ prefix: "che-claude-skills-home-" });
        yield* fs.makeDirectory(path.join(homePath, "skills", "review"), { recursive: true });
        yield* fs.writeFileString(
          path.join(homePath, "skills", "review", "SKILL.md"),
          "---\nname: review\ndescription: Review a change\n---\n",
        );
        const settings = { ...defaultClaudeSettings, homePath };
        const status = yield* checkClaudeProviderStatus(settings, claudeCapabilities(), {
          ANTHROPIC_BASE_URL: "",
        });
        assert.deepStrictEqual(status.skills, []);
        const workspace = yield* probeClaudeWorkspaceSnapshot(
          settings,
          status as ServerProvider,
          path.join(homePath, "missing-project"),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.deepStrictEqual(
          workspace.skills.map((skill) => skill.name),
          ["review"],
        );
      }).pipe(Effect.provide(layerClaudeVersion)),
    );

    it.effect("reports a logged-out CLI as unauthenticated", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "" },
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
      }).pipe(Effect.provide(layerClaudeVersion)),
    );

    it.effect.each([
      { source: "inherited HTTPS endpoint", baseUrl: "https://proxy.example/api", overrides: [] },
      {
        source: "instance HTTP endpoint overriding Anthropic",
        baseUrl: "https://api.anthropic.com",
        overrides: [
          { name: "ANTHROPIC_BASE_URL", value: "http://localhost:8080", sensitive: false },
        ],
      },
    ])("keeps Claude ready with an empty first-party account: $source", ({ baseUrl, overrides }) =>
      Effect.gen(function* () {
        const environment = yield* mergeProviderInstanceEnvironment(overrides, {
          ANTHROPIC_BASE_URL: baseUrl,
        });
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          environment,
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.type, "customEndpoint");
        assert.strictEqual(status.modelsIncomplete, true);
      }).pipe(Effect.provide(layerClaudeVersion)),
    );

    it.effect("uses the settings endpoint before the process endpoint", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const configDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "che-claude-settings-",
        });
        yield* fileSystem.writeFileString(
          path.join(configDir, "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://hub.example.ts.net:8317" } }),
        );
        const stateDir = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(stateDir, ".claude"));
        yield* fileSystem.writeFileString(
          path.join(stateDir, ".claude", "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://state-dir.example" } }),
        );
        const status = yield* checkClaudeProviderStatus(
          { ...defaultClaudeSettings, homePath: configDir },
          claudeCapabilities({
            tokenSource: "ANTHROPIC_AUTH_TOKEN",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          { ANTHROPIC_BASE_URL: "https://api.anthropic.com" },
          stateDir,
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.type, "customEndpoint");
      }).pipe(Effect.provide(layerClaudeVersion)),
    );

    it.effect("keeps Claude logged out when the instance overrides the endpoint to Anthropic", () =>
      Effect.gen(function* () {
        const environment = yield* mergeProviderInstanceEnvironment(
          [{ name: "ANTHROPIC_BASE_URL", value: "https://api.anthropic.com", sensitive: false }],
          { ANTHROPIC_BASE_URL: "https://proxy.example/api" },
        );
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "none",
            apiProvider: "firstParty",
          }),
          environment,
        );
        assert.strictEqual(status.status, "error");
        assert.strictEqual(status.auth.status, "unauthenticated");
        assert.strictEqual(status.auth.type, undefined);
      }).pipe(Effect.provide(layerClaudeVersion)),
    );

    it.effect("keeps an API key install authenticated when it reports no token source", () =>
      Effect.gen(function* () {
        const status = yield* checkClaudeProviderStatus(
          defaultClaudeSettings,
          claudeCapabilities({
            tokenSource: "none",
            apiKeySource: "ANTHROPIC_API_KEY",
            apiProvider: "firstParty",
          }),
        );
        assert.strictEqual(status.status, "ready");
        assert.strictEqual(status.auth.status, "authenticated");
        assert.strictEqual(status.auth.label, "Claude API Key");
      }).pipe(Effect.provide(layerClaudeVersion)),
    );
  });
});
