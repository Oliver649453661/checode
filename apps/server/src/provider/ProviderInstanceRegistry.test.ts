// @effect-diagnostics nodeBuiltinImport:off - Proxy routing test opens a local HTTP server.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CodexInstallation from "./CodexInstallation.ts";
import * as CodexManagedTokenBroker from "./CodexManagedTokenBroker.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  EnvironmentId,
  type ClaudeSettings,
  type CodexSettings,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ResolvedProviderInstanceEnvironment,
  ProviderInstanceId,
  RpcClientId,
  SecretProviderId,
  SettingsSecretValue,
  type SecretReference,
} from "@cheche/contracts";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeDriver, type ClaudeDriverEnv } from "./Drivers/ClaudeDriver.ts";
import { CodexDriver, type CodexDriverEnv } from "./Drivers/CodexDriver.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ResetCreditCoordinator from "./resetCreditCoordinator.ts";
import * as ProviderEventLoggers from "@cheche/provider-core/server/ProviderEventLoggers";
import { makeProviderInstanceRegistry } from "./ProviderInstanceRegistry.ts";
import { ProviderDriverError } from "./Errors.ts";
import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SecretResolver from "@cheche/secret-provider-core/server/SecretResolver";
import type { AnyProviderDriver, ProviderInstance } from "@cheche/provider-core/server/driver";

const layerTestHttpClient = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ version: "0.0.0" }))),
  ),
);

// The mock CLIs from makeTildeProviderFixtures are scripts Windows cannot execute.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const layerBackgroundPolicyAlwaysRun = Layer.effect(
  BackgroundPolicy.BackgroundPolicy,
  Effect.gen(function* () {
    const policy = yield* BackgroundPolicy.BackgroundPolicy;
    yield* policy.reportClientActivity(
      AuthSessionId.make("instance-registry-test"),
      RpcClientId.make(1),
      {
        clientId: "instance-registry-test",
        clientKind: "web",
        focused: true,
        visible: true,
        recentlyInteracted: true,
        scopes: [{ type: "server-config" }],
        ttlMs: 120_000,
        observedAt: TEST_EPOCH,
      },
    );
    return policy;
  }),
).pipe(
  Layer.provide(
    BackgroundPolicy.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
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

const makeCodexConfig = (overrides: Partial<CodexSettings>): CodexSettings => ({
  enabled: false,
  binaryPath: "codex",
  homePath: "",
  shadowHomePath: "",
  launchArgs: "",
  customModels: [],
  ...overrides,
});

const makeClaudeConfig = (overrides: Partial<ClaudeSettings>): ClaudeSettings => ({
  enabled: false,
  binaryPath: "claude",
  homePath: "",
  customModels: [],
  launchArgs: "",
  autoCompactWindow: "",
  idleCompaction: "default",
  ...overrides,
});

const makeTildeProviderFixtures = Effect.fn(
  "ProviderInstanceRegistry.test.makeTildeProviderFixtures",
)(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homePath = yield* HostProcess.HomeDirectory;
  const fixtureDir = yield* fileSystem.makeTempDirectoryScoped({
    directory: homePath,
    prefix: ".che-provider-path-test-",
  });
  yield* fileSystem.writeFileString(
    path.join(fixtureDir, "package.json"),
    JSON.stringify({ type: "commonjs" }),
  );
  const codexPath = path.join(fixtureDir, "codex");
  const claudePath = path.join(fixtureDir, "claude.mjs");
  const claudeHomePath = path.join(fixtureDir, "claude-home");
  const codexScriptPath = path.join(fixtureDir, "codex-script.json");
  const codexFixtureDir = path.join(import.meta.dirname, "testFixtures");

  yield* fileSystem.copyFile(path.join(codexFixtureDir, "codexCollabMockPeer.sh"), codexPath);
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexCollabMockPeer.mjs"),
    path.join(fixtureDir, "codexCollabMockPeer.mjs"),
  );
  yield* fileSystem.copyFile(
    path.join(codexFixtureDir, "codexMultiAgentWire.json"),
    path.join(fixtureDir, "codexMultiAgentWire.json"),
  );
  yield* fileSystem.writeFileString(
    codexScriptPath,
    JSON.stringify({ rootThreadId: "probe-thread", notifications: [] }),
  );
  yield* fileSystem.chmod(codexPath, 0o755);

  yield* fileSystem.copyFile(
    yield* path.fromFileUrl(
      new URL("./testing/ProviderInstanceRegistryLive.fixture.mjs", import.meta.url),
    ),
    claudePath,
  );
  yield* fileSystem.chmod(claudePath, 0o755);
  yield* fileSystem.makeDirectory(claudeHomePath);

  const asTildePath = (filePath: string) => `~/${path.relative(homePath, filePath)}`;
  return {
    codexBinaryPath: asTildePath(codexPath),
    claudeBinaryPath: asTildePath(claudePath),
    claudeHomePath,
    codexScriptPath,
  };
});

describe("ProviderInstanceRegistry — multi-instance codex slice", () => {
  const layerBaseDeps = Layer.mergeAll(
    CodexManagedTokenBroker.layer,
    CodexInstallation.CodexInstallation.layer,
    Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (refs) => Effect.succeed(refs.map(() => undefined)),
      invalidate: () => Effect.void,
    }),
    layerBackgroundPolicyAlwaysRun,
    McpProviderSessions.layer,
    ProviderInstallationGate.layer,
    ResetCreditCoordinator.layerTest,
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    // Spread real cache state so lookups never spawn `npm view` past temp-dir teardown.
    Layer.effect(
      ProviderLatestVersions.ProviderLatestVersions,
      Effect.map(ProviderLatestVersions.make(), (versions) => ({
        ...versions,
        cached: (key, _lookup, options) => versions.cached(key, Effect.succeed(null), options),
      })),
    ),
  ).pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "provider-instance-registry-test" }),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(
            EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
          ),
        }),
        ServerSettings.layerTest(),
        layerTestHttpClient,
        ModelManifest.layerTest,
      ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    ),
  );
  const layerBase = ProviderHostLive.layer.pipe(Layer.provideMerge(layerBaseDeps));
  const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
    Layer.provide(SqlitePersistence.layerMemory),
    Layer.provideMerge(PortScanner.layerTest),
    Layer.provideMerge(layerBase),
  );

  it.effect.each(["replacement", "removal", "creation failure"] as const)(
    "detaches retired provider scopes after repeated %s",
    (scenario) =>
      Effect.gen(function* () {
        const parent = yield* Scope.make();
        const fileSystem = yield* FileSystem.FileSystem;
        const homePath = yield* fileSystem.makeTempDirectoryScoped();
        let creates = 0;
        let closes = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: Effect.fn("ProviderInstanceRegistry.test.create")(function* (
            input: Parameters<typeof CodexDriver.create>[0],
          ) {
            creates++;
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closes++;
              }),
            );
            if (input.config.binaryPath === "creation-failure") {
              return yield* new ProviderDriverError({
                driver: CodexDriver.driverKind,
                instanceId: input.instanceId,
                detail: "fixture creation failed",
              });
            }
            return yield* CodexDriver.create(input);
          }),
        };
        const siblingId = ProviderInstanceId.make("sibling");
        const retiredId = ProviderInstanceId.make("retired");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          config: makeCodexConfig({ homePath }),
        };
        yield* Effect.gen(function* () {
          const { registry, mutator } = yield* makeProviderInstanceRegistry({
            drivers: [driver],
            configMap: { [siblingId]: entry },
          });
          const sibling = yield* registry.getInstance(siblingId);
          const finalizerCount = () => {
            const state = parent.state;
            return state._tag === "Open" ? (state.finalizers?.size ?? 1) : 0;
          };
          const baseline = finalizerCount();
          for (let index = 0; index < 20; index++) {
            yield* mutator.reconcile({
              [siblingId]: entry,
              [retiredId]: {
                ...entry,
                config: makeCodexConfig({
                  homePath,
                  binaryPath: scenario === "creation failure" ? "creation-failure" : "unused-codex",
                  customModels: [`revision-${index}`],
                }),
              },
            });
            if (scenario === "removal") yield* mutator.reconcile({ [siblingId]: entry });
          }
          yield* mutator.reconcile({ [siblingId]: entry });
          expect(yield* registry.getInstance(siblingId)).toBe(sibling);
          expect(closes).toBe(creates - 1);
          expect(parent.state._tag).toBe("Open");
          expect(finalizerCount()).toBe(baseline);
        }).pipe(
          Effect.provideService(Scope.Scope, parent),
          Effect.ensuring(Scope.close(parent, Exit.void)),
        );
        expect(closes).toBe(creates);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "keeps the live instance on displayName edits and retires the adapter on runtime changes",
    () =>
      Effect.gen(function* () {
        let closed = 0;
        const driver: typeof CodexDriver = {
          ...CodexDriver,
          create: (input) =>
            Effect.gen(function* () {
              const instance = yield* CodexDriver.create(input);
              yield* Effect.addFinalizer(() => Effect.sync(() => closed++));
              return instance;
            }),
        };
        const instanceId = ProviderInstanceId.make("account-a");
        const entry = {
          driver: CodexDriver.driverKind,
          enabled: false,
          displayName: "Account A",
          config: makeCodexConfig({}),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [driver],
          configMap: { [instanceId]: entry },
        });
        const instance = yield* registry.getInstance(instanceId);
        const retiredFiber = yield* instance!.orchestrationAdapter.retired!.pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        const changes = yield* registry.subscribeChanges;
        yield* mutator.reconcile({ [instanceId]: { ...entry, displayName: "Renamed" } });
        expect(closed).toBe(0);
        expect(yield* registry.getInstance(instanceId)).toBe(instance);
        expect(retiredFiber.pollUnsafe()).toBeUndefined();
        yield* PubSub.take(changes);
        expect(yield* instance!.snapshot.getSnapshot).toMatchObject({ displayName: "Renamed" });

        yield* mutator.reconcile({
          [instanceId]: { ...entry, config: makeCodexConfig({ customModels: ["next"] }) },
        });
        yield* Fiber.join(retiredFiber);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("lists a blocked driver's instances as unavailable without running them", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("codex");
      const reason = "Example Corp's policy does not allow the Codex provider.";
      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [CodexDriver],
        configMap: { [instanceId]: { driver: ProviderDriverKind.make("codex") } },
        blockedReason: (driver) => (driver === "codex" ? reason : undefined),
      });

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.availability).toBe("unavailable");
      expect(unavailable?.unavailableReason).toBe(reason);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("scopes Claude's one-probe fallback to the logged-in organization", () =>
    Effect.gen(function* () {
      if (yield* HostProcess.isWindows) return;

      const fixtures = yield* makeTildeProviderFixtures();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const accountConfigPath = path.join(fixtures.claudeHomePath, ".claude.json");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-a" } }),
      );
      const claudeId = ProviderInstanceId.make("claude_probe_recovery");
      const statePath = path.join(fixtures.claudeHomePath, "probe-state.json");
      const probeScriptPath = path.join(fixtures.claudeHomePath, "claude-probe.mjs");
      const writeProbeState = (failProbe: boolean) =>
        fs.readFileString(statePath).pipe(
          Effect.flatMap((raw) => {
            const current = JSON.parse(raw) as {
              probeCount: number;
              successfulProbeCount: number;
              failProbe: boolean;
            };
            return fs.writeFileString(statePath, JSON.stringify({ ...current, failProbe }));
          }),
        );
      const readProbeCount = fs
        .readFileString(statePath)
        .pipe(Effect.map((raw) => (JSON.parse(raw) as { probeCount: number }).probeCount));
      yield* fs.writeFileString(
        statePath,
        JSON.stringify({ probeCount: 0, successfulProbeCount: 0, failProbe: false }),
      );
      yield* fs.writeFileString(
        probeScriptPath,
        `#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("claude 2.1.219\\n");
  process.exit(0);
}
const statePath = ${JSON.stringify(statePath)};
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type !== "control_request") return;
  if (message.request?.subtype === "get_usage") {
    process.stdout.write(JSON.stringify({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response: {
          session: {},
          rate_limits_available: true,
          rate_limits: { five_hour: { utilization: 12, resets_at: "2026-07-18T14:39:00Z" } },
        },
      },
    }) + "\\n");
    return;
  }
  if (message.request?.subtype !== "initialize") return;
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  state.probeCount += 1;
  if (state.failProbe) {
    fs.writeFileSync(statePath, JSON.stringify(state));
    process.stdout.write(JSON.stringify({
      type: "control_response",
      response: { subtype: "error", request_id: message.request_id, error: "initialization failed" },
    }) + "\\n");
    return;
  }
  state.successfulProbeCount += 1;
  fs.writeFileSync(statePath, JSON.stringify(state));
  process.stdout.write(JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: message.request_id,
      response: {
        commands: [{
          name: state.successfulProbeCount === 1 ? "last-good" : "recovered",
          description: "",
          argumentHint: "",
        }],
        agents: [],
        models: [],
        output_style: "default",
        available_output_styles: ["default"],
        account: {
          email: state.successfulProbeCount === 1 ? "account-a@example.com" : "account-b@example.com",
          subscriptionType: "pro",
          tokenSource: "oauth",
        },
      },
    },
  }) + "\\n");
});
const keepAlive = setInterval(() => {}, 1_000);
lines.on("close", () => {
  clearInterval(keepAlive);
  process.exit(0);
});
`,
      );
      yield* fs.chmod(probeScriptPath, 0o755);

      const { registry } = yield* makeProviderInstanceRegistry<ClaudeDriverEnv>({
        drivers: [ClaudeDriver],
        configMap: {
          [claudeId]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            usageAccess: "allowed",
            config: makeClaudeConfig({
              enabled: true,
              binaryPath: probeScriptPath,
              homePath: fixtures.claudeHomePath,
            }),
          },
        },
      });
      const claude = yield* registry.getInstance(claudeId);
      expect(claude).toBeDefined();

      const first = yield* claude!.snapshot.refresh;
      expect(first).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-a@example.com", workspaceId: "org-a" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      });
      expect(first.usageLimits?.unavailable).toBeUndefined();
      expect(yield* readProbeCount).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* fs.writeFileString(
        accountConfigPath,
        JSON.stringify({ oauthAccount: { organizationUuid: "org-b" } }),
      );
      yield* claude!.invalidateCaches ?? Effect.void;
      yield* writeProbeState(true);
      const accountChangedFailure = yield* claude!.snapshot.refresh;

      expect(accountChangedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(accountChangedFailure.checkedAt).not.toBe(first.checkedAt);
      expect(accountChangedFailure.usageLimits).toBeUndefined();
      expect(accountChangedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "last-good" })]),
      );
      const failedProbeCount = yield* readProbeCount;
      expect(failedProbeCount).toBeGreaterThan(1);

      yield* writeProbeState(false);
      const recovered = yield* claude!.snapshot.refresh;
      expect(recovered).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(recovered.usageLimits?.unavailable).toBeUndefined();
      const recoveredProbeCount = yield* readProbeCount;
      expect(recoveredProbeCount).toBeGreaterThan(failedProbeCount);

      yield* TestClock.adjust("1 second");
      yield* claude!.invalidateCaches ?? Effect.void;
      yield* writeProbeState(true);
      const sameAccountFailure = yield* claude!.snapshot.refresh;
      expect(sameAccountFailure).toMatchObject({
        status: "ready",
        auth: { status: "authenticated", email: "account-b@example.com", workspaceId: "org-b" },
        slashCommands: expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      });
      expect(sameAccountFailure.usageLimits?.checkedAt).toBe(recovered.usageLimits?.checkedAt);
      expect(sameAccountFailure.usageLimits?.windows).toEqual(recovered.usageLimits?.windows);
      const sameAccountFailureProbeCount = yield* readProbeCount;
      expect(sameAccountFailureProbeCount).toBeGreaterThan(recoveredProbeCount);

      const repeatedFailure = yield* claude!.snapshot.refresh;
      expect(repeatedFailure).toMatchObject({
        status: "warning",
        auth: { status: "unknown" },
        message: "Claude Agent CLI failed while checking account status.",
      });
      expect(repeatedFailure.slashCommands).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "recovered" })]),
      );
      expect(yield* readProbeCount).toBeGreaterThan(sameAccountFailureProbeCount);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.skipIf(windowsHost)(
    "reads Claude's sign-in for its organization and reset credits only once usage access is allowed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fixtures = yield* makeTildeProviderFixtures();
        let usageReads = 0;
        yield* fs.writeFileString(
          path.join(fixtures.claudeHomePath, ".credentials.json"),
          '{"claudeAiOauth":{"accessToken":"fake-token"}}',
        );
        yield* fs.writeFileString(
          path.join(fixtures.claudeHomePath, ".claude.json"),
          '{"oauthAccount":{"organizationUuid":"fake-org"}}',
        );
        const client = HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              request.url.endsWith("/api/oauth/usage")
                ? ((usageReads += 1),
                  Response.json({
                    cedar_ember: {
                      eligible: true,
                      next_grant_id: "grant_a",
                      grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
                    },
                  }))
                : Response.json({ version: "0.0.0" }),
            ),
          ),
        );
        const instanceId = ProviderInstanceId.make("claude_reset");
        const entry: ProviderInstanceConfig = {
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          config: makeClaudeConfig({
            enabled: true,
            binaryPath: fixtures.claudeBinaryPath,
            homePath: fixtures.claudeHomePath,
          }),
        };
        const { registry, mutator } = yield* makeProviderInstanceRegistry({
          drivers: [ClaudeDriver],
          configMap: { [instanceId]: entry },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));
        const instance = yield* registry.getInstance(instanceId);
        const before = yield* instance!.snapshot.refresh;
        expect(before.usageLimits?.resetCredits).toBeUndefined();
        expect(before.auth.workspaceId).toBeUndefined();
        expect(usageReads).toBe(0);

        // The limits-only refresh waits for usage access too.
        yield* instance!.snapshot.refreshUsage!();
        const limitsOnly = yield* instance!.snapshot.getSnapshot;
        expect(limitsOnly.usageLimits?.resetCredits).toBeUndefined();
        expect(limitsOnly.auth.workspaceId).toBeUndefined();
        expect(usageReads).toBe(0);

        yield* mutator.reconcile({ [instanceId]: { ...entry, usageAccess: "allowed" } });
        // Granting access keeps the running instance, so its sessions survive.
        expect(yield* registry.getInstance(instanceId)).toBe(instance);
        const after = yield* instance!.snapshot.refresh;
        expect(after.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
        expect(after.auth.workspaceId).toBe("fake-org");
      }).pipe(Effect.provideService(HostProcess.Platform, "linux"), Effect.provide(layerTest)),
  );

  it.effect(
    "shadows instances whose driver is not registered in this build without failing boot",
    () =>
      Effect.gen(function* () {
        const codexId = ProviderInstanceId.make("codex_main");
        const ghostId = ProviderInstanceId.make("ghost_main");

        const configMap: ProviderInstanceConfigMap = {
          [codexId]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
            config: makeCodexConfig({}),
          },
          [ghostId]: {
            driver: ProviderDriverKind.make("ghostDriver"),
            displayName: "A fork-only driver we don't ship",
            enabled: false,
            config: { arbitrary: "payload", preserved: true },
          },
        };

        const { registry } = yield* makeProviderInstanceRegistry<CodexDriverEnv>({
          drivers: [CodexDriver],
          configMap,
        });

        const instances = yield* registry.listInstances;
        expect(instances).toHaveLength(1);
        expect(instances[0]!.instanceId).toBe(codexId);

        const unavailable = yield* registry.listUnavailable;
        expect(unavailable).toHaveLength(1);
        const ghost = unavailable[0]!;
        expect(ghost.instanceId).toBe(ghostId);
        expect(ghost.driver).toBe("ghostDriver");
        expect(ghost.availability).toBe("unavailable");
        expect(ghost.unavailableReason).toMatch(/ghostDriver/);
      }).pipe(Effect.provide(layerTest)),
  );
});

describe("ProviderInstanceRegistry secret environment", () => {
  const driverKind = ProviderDriverKind.make("fake");
  const instanceId = ProviderInstanceId.make("fake_main");
  const secret: SecretReference = {
    provider: SecretProviderId.make("personal"),
    reference: "op://Private/OpenAI/credential",
  };

  function setup(
    initial: Record<string, string>,
    configSchema: AnyProviderDriver["configSchema"] = Schema.Unknown,
    config: unknown = {},
  ) {
    const vault = new Map(Object.entries(initial));
    const reads: Array<ReadonlyArray<string>> = [];
    const invalidated: Array<ReadonlyArray<string>> = [];
    const created: Array<ResolvedProviderInstanceEnvironment> = [];
    const configs: Array<unknown> = [];
    const driver: AnyProviderDriver = {
      driverKind,
      metadata: { displayName: "Fake" },
      configSchema,
      defaultConfig: () => ({}),
      create: (input) =>
        Effect.sync(() => {
          created.push(input.environment);
          configs.push(input.config);
          return { instanceId: input.instanceId, enabled: input.enabled } as ProviderInstance;
        }),
    };
    const gate = Deferred.makeUnsafe<void>();
    const resolver = Layer.succeed(SecretResolver.SecretResolver, {
      label: (provider) => Effect.succeed(provider),
      read: (references) =>
        Deferred.await(gate).pipe(
          Effect.andThen(
            Effect.sync(() => {
              reads.push(references.map((reference) => reference.reference));
              return references.map((reference) => vault.get(reference.reference));
            }),
          ),
        ),
      invalidate: (references = []) =>
        Effect.sync(() => {
          invalidated.push(references.map((reference) => reference.reference));
        }),
    });
    const configMap: ProviderInstanceConfigMap = {
      [instanceId]: {
        driver: driverKind,
        config,
        environment: [
          { name: "OPENAI_API_KEY", value: secret, sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      },
    };
    const makeGated = makeProviderInstanceRegistry({ drivers: [driver], configMap }).pipe(
      Effect.provide(resolver),
    );
    // Secrets are read after startup, so wait for the change that applies them.
    const make = Effect.gen(function* () {
      const built = yield* makeGated;
      const changes = yield* built.registry.subscribeChanges;
      yield* Deferred.succeed(gate, undefined);
      yield* PubSub.take(changes);
      return built;
    });
    return { vault, reads, invalidated, created, configs, configMap, make, makeGated, gate };
  }

  it.effect("starts an instance with the secret its environment points at", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.make;

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(fixture.created).toEqual([
        [
          { name: "OPENAI_API_KEY", value: "sk-live", sensitive: true },
          { name: "BASE_URL", value: "https://example.test", sensitive: false },
        ],
      ]);
    });
  });

  // An empty secret must not let a driver fall back to a credential the server inherited.
  it.effect.each([
    ["missing", {}],
    ["empty", { [secret.reference]: " " }],
  ] as const)("marks an instance unavailable when its secret is %s", ([, initial]) => {
    const fixture = setup(initial);
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;
      const readsAtStartup = fixture.reads.length;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      expect(fixture.created).toEqual([]);
      const [unavailable] = yield* registry.listUnavailable;
      expect(unavailable?.instanceId).toBe(instanceId);
      expect(unavailable?.unavailableReason).toContain("OPENAI_API_KEY");

      // A settings save that leaves it alone does not read the vault again.
      yield* mutator.reconcile({ ...fixture.configMap });
      expect(fixture.reads).toHaveLength(readsAtStartup);
      expect(yield* registry.listUnavailable).toHaveLength(1);
    });
  });

  it.effect("re-reads secrets on reload and rebuilds only when they changed", () => {
    const fixture = setup({});
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.set(secret.reference, "sk-live");
      yield* mutator.reloadSecrets();
      expect(fixture.invalidated).toEqual([[secret.reference]]);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);

      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created).toHaveLength(1);

      fixture.vault.set(secret.reference, "sk-rotated");
      yield* mutator.reloadSecrets(instanceId);
      expect(fixture.created.map((environment) => environment[0]?.value)).toEqual([
        "sk-live",
        "sk-rotated",
      ]);
    });
  });

  it.effect("reads a config field typed SettingsSecretValue and rebuilds when it rotates", () => {
    const apiKey: SecretReference = { ...secret, reference: "op://Private/Gateway/key" };
    const fixture = setup(
      { [secret.reference]: "sk-live", [apiKey.reference]: "gw-live" },
      Schema.Struct({ apiKey: SettingsSecretValue, model: Schema.String }),
      { apiKey, model: "m" },
    );
    return Effect.gen(function* () {
      const { mutator } = yield* fixture.make;
      expect(fixture.reads.at(-1)).toEqual([secret.reference, apiKey.reference]);

      fixture.vault.set(apiKey.reference, "gw-rotated");
      yield* mutator.reloadSecrets();
      expect(fixture.configs).toEqual([
        { apiKey: "gw-live", model: "m" },
        { apiKey: "gw-rotated", model: "m" },
      ]);
    });
  });

  it.effect("keeps a working instance live when a reload cannot read its secret", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry, mutator } = yield* fixture.make;

      fixture.vault.delete(secret.reference);
      yield* mutator.reloadSecrets();

      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
      expect(fixture.created).toHaveLength(1);
    });
  });

  it.effect("starts without waiting for secrets to be read", () => {
    const fixture = setup({ [secret.reference]: "sk-live" });
    return Effect.gen(function* () {
      const { registry } = yield* fixture.makeGated;
      const changes = yield* registry.subscribeChanges;

      expect(yield* registry.getInstance(instanceId)).toBeUndefined();
      const [pending] = yield* registry.listUnavailable;
      expect(pending?.unavailableReason).toBe("Reading secrets…");

      yield* Deferred.succeed(fixture.gate, undefined);
      yield* PubSub.take(changes);
      expect(yield* registry.getInstance(instanceId)).toBeDefined();
      expect(yield* registry.listUnavailable).toEqual([]);
    });
  });

  it.effect("routes provider HttpClient calls through the instance's configured HTTP_PROXY", () =>
    Effect.gen(function* () {
      const proxiedRequests: Array<string> = [];
      const proxyServer = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const srv = NodeHttp.createServer((req, res) => {
                proxiedRequests.push(req.url ?? "");
                res.writeHead(200, { "content-type": "text/plain" });
                res.end("proxied-for-instance");
              });
              srv.listen(0, "127.0.0.1", () => resolve(srv));
            }),
        ),
        (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
      );
      const loopbackServer = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const srv = NodeHttp.createServer((_req, res) => {
                res.writeHead(200, { "content-type": "text/plain" });
                res.end("direct-loopback");
              });
              srv.listen(0, "127.0.0.1", () => resolve(srv));
            }),
        ),
        (srv) => Effect.promise(() => new Promise<void>((resolve) => srv.close(() => resolve()))),
      );
      const proxyPort = (proxyServer.address() as NodeNet.AddressInfo).port;
      const loopbackPort = (loopbackServer.address() as NodeNet.AddressInfo).port;
      const driverKind = ProviderDriverKind.make("fake-proxy");
      const proxiedInstanceId = ProviderInstanceId.make("fake-proxy-1");
      let capturedBody = "";
      let capturedLoopbackBody = "";

      const driver: AnyProviderDriver<HttpClient.HttpClient> = {
        driverKind,
        metadata: { displayName: "Fake Proxy" },
        configSchema: Schema.Struct({}),
        defaultConfig: () => ({}),
        create: (input) =>
          Effect.gen(function* () {
            const http = yield* HttpClient.HttpClient;
            return {
              instanceId: input.instanceId,
              enabled: input.enabled,
              refresh: Effect.gen(function* () {
                const response = yield* http.get("http://instance-target.invalid/oauth");
                capturedBody = yield* response.text;
                const local = yield* http.get(`http://127.0.0.1:${loopbackPort}/health`);
                capturedLoopbackBody = yield* local.text;
              }),
            } as unknown as ProviderInstance;
          }),
      };

      const resolver = Layer.succeed(SecretResolver.SecretResolver, {
        label: (provider) => Effect.succeed(provider),
        read: () => Effect.succeed([]),
        invalidate: () => Effect.void,
      });

      const { registry } = yield* makeProviderInstanceRegistry({
        drivers: [driver],
        configMap: {
          [proxiedInstanceId]: {
            driver: driverKind,
            config: {},
            environment: [
              {
                name: "HTTP_PROXY",
                value: `127.0.0.1:${proxyPort}`,
                sensitive: false,
              },
              {
                name: "NO_PROXY",
                value: "corp.local",
                sensitive: false,
              },
            ],
          },
        },
      }).pipe(Effect.provide(Layer.mergeAll(resolver, FetchHttpClient.layer)));

      const instance = yield* registry.getInstance(proxiedInstanceId);
      expect(instance).toBeDefined();
      yield* (instance as unknown as { refresh: Effect.Effect<void> }).refresh;
      expect(capturedBody).toBe("proxied-for-instance");
      expect(capturedLoopbackBody).toBe("direct-loopback");
      expect(proxiedRequests).toEqual(["http://instance-target.invalid/oauth"]);
    }),
  );
});
