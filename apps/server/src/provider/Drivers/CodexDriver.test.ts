// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodePath from "node:path";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ProviderSessionId, ThreadId } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@cheche/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import {
  createProviderVersionAdvisory,
  resolveLatestProviderVersion,
} from "@cheche/provider-core/server/maintenanceResolver";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as CodexAdapterV2 from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import { codexAppServerArgs } from "../codexLaunchArgs.ts";
import * as CodexManagedTokenBroker from "../CodexManagedTokenBroker.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderCredentialStore from "../ProviderCredentialStore.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import { CodexDriver } from "./CodexDriver.ts";
import { shouldRefreshCodexProviderOnInterval } from "./CodexManagedProvider.ts";

const backgroundPolicyLayer = BackgroundPolicy.layer.pipe(
  Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
);
const baseServices = ServerConfig.layerTest(process.cwd(), {
  prefix: "che-codex-driver-test-",
}).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      ServerSettings.layerTest(),
      ModelManifest.layerTest,
      ResetCreditCoordinator.layerTest,
      IdAllocator.layer,
      McpProviderSessions.layer,
      PortScanner.layerTest,
      ProviderLatestVersions.layer,
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(
          EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
        ),
      }),
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() =>
          Effect.die(new Error("Disabled Codex must not make an HTTP request")),
        ),
      ),
    ),
  ),
);
const codexInstallationLayer = Layer.effect(
  CodexInstallation.CodexInstallation,
  ServerConfig.ServerConfig.pipe(
    Effect.flatMap((config) =>
      CodexInstallation.makeCodexInstallation({
        baseDir: config.baseDir,
        releaseAsset: null,
      }),
    ),
  ),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(CodexAdapterV2.layerAppServerClientFactory),
  Layer.provideMerge(CodexManagedTokenBroker.layer),
  Layer.provideMerge(codexInstallationLayer),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(backgroundPolicyLayer),
  Layer.provideMerge(baseServices),
);

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die(new Error("Disabled Codex must not spawn a process")),
);
const encodeCredentials = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const fromTimer = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.delay("1 millis"), Effect.forkChild);

it.layer(layerTest)("CodexDriver", (it) => {
  // regression: a sign-in replacing the account mid-probe must not label the old catalog with the new identity.
  it.effect.each(["unchanged", "during-probe"] as const)(
    "managed catalog keeps its account label and token together: %s",
    (replacementTiming) => {
      const catalogTokens: Array<string | undefined> = [];
      return Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`restored-managed-account-${replacementTiming}`);
        const probeEntered = yield* Deferred.make<void>();
        const resumeProbe = yield* Deferred.make<void>();
        const store = yield* ProviderCredentialStore.make("codex-chatgpt", instanceId);
        const encode = (subject: string, email: string, token: string, clientId: string) =>
          encodeCredentials({
            clientId,
            accessToken: token,
            refreshToken: `${token}-refresh`,
            expiresAt: Number.MAX_SAFE_INTEGER,
            earliestRefreshAt: null,
            scopes: ["chatgpt.tokens.use.direct"],
            subject,
            email,
          }).pipe(Effect.map((json) => new TextEncoder().encode(json)));
        yield* store.set(
          yield* encode("test-user", "account@example.test", "dummy-owned-access", "oaiapp_test"),
        );
        const replacement = yield* encode(
          "replacement-user",
          "replacement@example.test",
          "replacement-access",
          "oaiapp_replacement",
        );

        const executable = {
          executablePath: "/user/bin/codex",
          managedVersionDirectory: null,
          source: "local" as const,
          version: "0.156.1",
        };
        const installation = yield* CodexInstallation.CodexInstallation;
        const serverConfig = yield* ServerConfig.ServerConfig;
        const sharedHome = NodePath.join(
          serverConfig.stateDir,
          `shared-codex-home-${replacementTiming}`,
        );
        const launches: Array<
          Parameters<CodexAdapterV2.CodexAppServerClientFactoryShape["open"]>[0]
        > = [];

        let interruptedChecks = 0;
        let failAcquire = false;
        const startupChecksInterrupted = yield* Deferred.make<void>();
        const acquire = () =>
          Effect.suspend(() => {
            if (failAcquire) {
              return Effect.fail(
                new CodexInstallation.CodexInstallationError({
                  operation: "acquire",
                  detail: "The fixture runtime is unavailable",
                }),
              );
            }
            if (interruptedChecks === 3) return Effect.succeed(executable);
            interruptedChecks += 1;
            return (
              interruptedChecks === 3
                ? Deferred.succeed(startupChecksInterrupted, undefined)
                : Effect.void
            ).pipe(Effect.andThen(Effect.interrupt));
          });

        const instance = yield* CodexDriver.create({
          instanceId,
          displayName: "Restored account",
          enabled: true,
          environment: [{ name: "OPENAI_API_KEY", value: "ambient-key", sensitive: true }],
          config: { ...CodexDriver.defaultConfig(), setupMode: "managed", homePath: sharedHome },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(
                CodexAdapterV2.CodexAppServerClientFactory,
                CodexAdapterV2.CodexAppServerClientFactory.of({
                  open: (launch) =>
                    Effect.sync(() => void launches.push(launch)).pipe(
                      Effect.andThen(Effect.die(new Error("Stop after recording launch"))),
                    ),
                }),
              ),
              Layer.succeed(
                CodexInstallation.CodexInstallation,
                CodexInstallation.CodexInstallation.of({
                  ...installation,
                  managedDirectory: "unused-managed-installation",
                  resolve: () => Effect.succeed(executable),
                  acquire,
                }),
              ),
              Layer.succeed(
                ChildProcessSpawner.ChildProcessSpawner,
                ChildProcessSpawner.make(() =>
                  Effect.gen(function* () {
                    if (replacementTiming === "during-probe") {
                      yield* Deferred.succeed(probeEntered, undefined);
                      yield* Deferred.await(resumeProbe);
                    }
                    return yield* PlatformError.badArgument({
                      module: "ChildProcessSpawner",
                      method: "spawn",
                      description: "The fixture app-server is unavailable",
                    });
                  }),
                ),
              ),
            ),
          ),
        );

        const observedAccount = yield* Deferred.make<void>();
        const disconnected = yield* instance.snapshot.streamChanges.pipe(
          Stream.tap((provider) =>
            provider.auth.status === "authenticated"
              ? Deferred.succeed(observedAccount, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Stream.filter((provider) => provider.auth.status === "unauthenticated"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* Deferred.await(startupChecksInterrupted);
        expect((yield* instance.snapshot.getSnapshot).auth).toMatchObject({
          status: "unknown",
          subscriptionSharing: true,
        });

        const refresh = yield* instance.snapshot.refresh.pipe(Effect.forkChild);
        if (replacementTiming === "during-probe") {
          yield* Deferred.await(probeEntered);
          yield* store.set(replacement).pipe(Effect.orDie);
          yield* Deferred.succeed(resumeProbe, undefined);
        }
        const restored = yield* Fiber.join(refresh);
        if (replacementTiming === "during-probe") {
          expect(catalogTokens).toEqual([]);
          expect(restored.models).toEqual([]);
          expect(restored.auth.email).toBe("replacement@example.test");
          expect(restored.auth.profileId).toBe("oaiapp_replacement");
          return;
        }
        expect(catalogTokens).toEqual(["Bearer dummy-owned-access"]);
        expect(restored.auth.email).toBe("account@example.test");
        expect(
          shouldRefreshCodexProviderOnInterval({ ...restored, installed: true, status: "ready" }),
        ).toBe(false);
        expect(shouldRefreshCodexProviderOnInterval({ ...restored, status: "error" })).toBe(true);
        failAcquire = true;
        expect(
          Exit.isFailure(yield* instance.snapshotForCwd!(serverConfig.stateDir).pipe(Effect.exit)),
        ).toBe(true);
        failAcquire = false;
        yield* Deferred.await(observedAccount);

        yield* instance.orchestrationAdapter
          .openSession({
            threadId: ThreadId.make("managed-account-thread"),
            providerSessionId: ProviderSessionId.make("managed-account-session"),
            modelSelection: { instanceId, model: "gpt-5.4" },
            runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "full-access",
              interactionMode: "default",
              cwd: serverConfig.stateDir,
            }),
          })
          .pipe(Effect.scoped, Effect.exit);
        expect(launches).toHaveLength(1);
        const launch = launches[0]!;
        expect(launch.settings.launchArgs).toContain("openai_token_sharing");
        expect(launch.settings.launchArgs).toContain("__managed-chatgpt-token");
        expect(launch.settings.launchArgs).not.toContain("dummy-owned-access");
        expect(launch.environment.OPENAI_API_KEY).toBeUndefined();
        expect(launch.environment.ACCESS_TOKEN).toBeUndefined();
        expect(launch.environment.CODEX_SQLITE_HOME).toBe(sharedHome);

        yield* instance.auth!.logout(Effect.void);
        const after = Option.getOrThrow(yield* Fiber.join(disconnected));
        expect(after.auth.status).toBe("unauthenticated");
        expect(after.auth.email).toBeUndefined();
        expect(after.models).toEqual([]);
        expect(Option.isNone(yield* store.get)).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              expect([
                "https://auth.openai.com/.well-known/openid-configuration",
                "https://auth.openai.com/revoke",
                "https://api.openai.com/v1/models",
              ]).toContain(request.url);
              if (request.url.endsWith("/models")) {
                catalogTokens.push(request.headers.authorization);
                return HttpClientResponse.fromWeb(request, Response.json({ models: [] }));
              }
              return HttpClientResponse.fromWeb(
                request,
                request.url.endsWith("/revoke")
                  ? new Response(null, { status: 200 })
                  : Response.json({
                      issuer: "https://auth.openai.com",
                      authorization_endpoint: "https://auth.openai.com/api/accounts/authorize",
                      token_endpoint: "https://auth.openai.com/api/accounts/oauth/token",
                      jwks_uri: "https://auth.openai.com/jwks",
                      revocation_endpoint: "https://auth.openai.com/revoke",
                    }),
              );
            }),
          ),
        ),
      );
    },
  );

  it.effect.skipIf(windowsHost)(
    "runs the standalone updater against the shared home, not shadow",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "che-codex-driver-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const sharedHome = NodePath.join(tempDir, "codex-home");
        const binaryPath = NodePath.join(sharedHome, "packages", "standalone", "bin", "codex");
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "#!/bin/sh\n");
        yield* fs.chmod(binaryPath, 0o755);

        const instance = yield* CodexDriver.create({
          instanceId: ProviderInstanceId.make("codex-shadow"),
          displayName: "Codex test",
          enabled: false,
          environment: [],
          config: {
            ...CodexDriver.defaultConfig(),
            binaryPath,
            homePath: sharedHome,
            shadowHomePath: NodePath.join(tempDir, "codex-shadow"),
          },
        });
        expect((yield* instance.snapshot.resolveMaintenance()).update).toMatchObject({
          executable: binaryPath,
          args: ["update"],
          lockKey: "codex-native",
          env: { CODEX_HOME: sharedHome },
        });
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect("points a shadow home's bundled marketplace at the shadow CODEX_HOME", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-codex-driver-" });
      const sharedHome = NodePath.join(tempDir, "codex home");
      const shadowHome = NodePath.join(tempDir, "codex shadow");
      const launches: Array<
        Parameters<CodexAdapterV2.CodexAppServerClientFactoryShape["open"]>[0]
      > = [];
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-shadow"),
        displayName: "Codex test",
        enabled: false,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), shadowHomePath: shadowHome },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(HostProcess.Platform, "win32"),
            Layer.succeed(HostProcess.Environment, {
              Codex_Home: sharedHome,
              checode_codex_launch_args: "-c model_auto_compact_token_limit=250000",
            }),
            Layer.succeed(
              CodexAdapterV2.CodexAppServerClientFactory,
              CodexAdapterV2.CodexAppServerClientFactory.of({
                open: (launch) =>
                  Effect.sync(() => void launches.push(launch)).pipe(
                    Effect.andThen(Effect.die(new Error("Stop after recording launch"))),
                  ),
              }),
            ),
          ),
        ),
      );
      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("shadow-home-thread"),
          providerSessionId: ProviderSessionId.make("shadow-home-session"),
          modelSelection: { instanceId: instance.instanceId, model: "gpt-5.4" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: tempDir,
          }),
        })
        .pipe(Effect.scoped, Effect.exit);
      expect(launches).toHaveLength(1);
      expect(launches[0]!.environment.CODEX_HOME).toBe(shadowHome);
      expect(launches[0]!.environment.CODEX_SQLITE_HOME).toBe(sharedHome);
      expect(launches[0]!.environment).not.toHaveProperty("checode_codex_launch_args");
      expect(codexAppServerArgs(launches[0]!.settings.launchArgs)).toEqual([
        "app-server",
        "-c",
        "thread_unload_delay_secs=0",
        "-c",
        `marketplaces.openai-bundled.source=${JSON.stringify(NodePath.join(shadowHome, ".tmp", "bundled-marketplaces", "openai-bundled"))}`,
        "-c",
        'cli_auth_credentials_store="file"',
        "-c",
        "model_auto_compact_token_limit=250000",
      ]);
    }).pipe(Effect.scoped, Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  it.effect(
    "uses each instance's environment CODEX_HOME and auto-isolates secondary existing accounts",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-codex-driver-" });
        for (const [index, account] of ["work", "work "].entries()) {
          const codexHome = NodePath.join(tempDir, account);
          const instance = yield* CodexDriver.create({
            instanceId: ProviderInstanceId.make(`account-${index}`),
            displayName: account,
            enabled: false,
            environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
            config: CodexDriver.defaultConfig(),
          });
          expect(instance.continuationIdentity.continuationKey).toBe(`codex:home:${codexHome}`);
        }

        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("codex_plus");
        const secondary = yield* CodexDriver.create({
          instanceId,
          displayName: "plus",
          enabled: false,
          environment: [],
          config: { ...CodexDriver.defaultConfig(), setupMode: "existing" },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(HostProcess.HomeDirectory, tempDir),
              Layer.succeed(HostProcess.Environment, {}),
            ),
          ),
        );
        const expectedShadow = NodePath.join(
          config.stateDir,
          "providers",
          "codex",
          instanceId,
          "shadow",
        );
        expect((yield* secondary.snapshot.getSnapshot).runtimePaths).toEqual({
          homePath: NodePath.join(tempDir, ".codex"),
          shadowHomePath: expectedShadow,
        });
        expect(secondary.auth?.credentialBinding).toEqual({
          key: `codex:home:${expectedShadow}`,
          owner: "che",
        });
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
  );

  for (const fixture of [
    {
      name: "mise npm-backend",
      installSegments: ["mise", "installs", "npm-openai-codex", "0.110.0"],
      npmOwned: false,
    },
    {
      name: "mise Node global",
      installSegments: ["mise", "installs", "node", "24.0.0"],
      npmOwned: true,
    },
    { name: "ordinary npm global", installSegments: ["npm-global"], npmOwned: true },
  ] as const) {
    it.effect.skipIf(windowsHost)(
      `resolves npm update ownership for ${fixture.name} installations`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs
            .makeTempDirectoryScoped({ prefix: "che-codex-installer-" })
            .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
          const installPath = NodePath.join(tempDir, ...fixture.installSegments);
          const realBinaryPath = NodePath.join(
            installPath,
            "lib",
            "node_modules",
            "@openai",
            "codex",
            "bin",
            "codex.js",
          );
          const binaryPath = NodePath.join(tempDir, "bin", "codex");
          yield* fs.makeDirectory(NodePath.dirname(realBinaryPath), { recursive: true });
          yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
          yield* fs.writeFileString(realBinaryPath, "#!/bin/sh\n");
          yield* fs.chmod(realBinaryPath, 0o755);
          yield* fs.symlink(realBinaryPath, binaryPath);

          const instance = yield* CodexDriver.create({
            instanceId: ProviderInstanceId.make("codex-installer"),
            displayName: "Codex installer test",
            enabled: false,
            environment: [],
            config: {
              ...CodexDriver.defaultConfig(),
              binaryPath,
              homePath: NodePath.join(tempDir, "codex-home"),
            },
          });
          const update = (yield* instance.snapshot.resolveMaintenance()).update;
          if (fixture.npmOwned) {
            expect(update).toMatchObject({
              executable: "npm",
              args: [
                "install",
                "-g",
                "--prefix",
                installPath,
                "--allow-scripts=@openai/codex",
                "@openai/codex@latest",
              ],
            });
          } else {
            expect(update).toBeNull();
          }
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawn)),
    );
  }

  it.effect.skipIf(windowsHost)("does not mistake Homebrew mise for Codex's installer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "che-codex-mise-shim-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const brewPrefix = NodePath.join(tempDir, "homebrew");
      const brewPath = NodePath.join(brewPrefix, "bin", "brew");
      const misePath = NodePath.join(brewPrefix, "Cellar", "mise", "2026.9.1", "bin", "mise");
      const shimDir = NodePath.join(tempDir, "mise", "shims");
      const npmPrefix = NodePath.join(tempDir, "mise", "installs", "node", "24.13.0");
      const npmBin = NodePath.join(npmPrefix, "bin");
      const npmPath = NodePath.join(npmBin, "npm");
      const npmEntry = NodePath.join(
        npmPrefix,
        "lib",
        "node_modules",
        "@openai",
        "codex",
        "bin",
        "codex.js",
      );
      for (const file of [brewPath, misePath, npmPath, npmEntry]) {
        yield* fs.makeDirectory(NodePath.dirname(file), { recursive: true });
        yield* fs.writeFileString(file, "#!/bin/sh\n");
        yield* fs.chmod(file, 0o755);
      }
      yield* fs.makeDirectory(shimDir, { recursive: true });
      yield* fs.symlink(misePath, NodePath.join(shimDir, "codex"));
      yield* fs.symlink(npmEntry, NodePath.join(npmBin, "codex"));

      const probes: Array<ReadonlyArray<string>> = [];
      const metadataSpawner = ChildProcessSpawner.make((command) => {
        const isNpmOutdated =
          ChildProcess.isStandardCommand(command) &&
          command.command === npmPath &&
          command.args[0] === "outdated";
        if (
          !ChildProcess.isStandardCommand(command) ||
          (command.command !== brewPath && !isNpmOutdated)
        ) {
          return Effect.die(
            new Error("Provider resolution must not execute a provider or updater"),
          );
        }
        if (!isNpmOutdated) probes.push(command.args.map(String));
        const stdout = isNpmOutdated
          ? JSON.stringify({ "@openai/codex": { latest: "0.153.4" } })
          : JSON.stringify({ formulae: [{ versions: { stable: "2026.9.1" } }] });
        return Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        );
      });
      const instance = yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-mise-shim"),
        displayName: "Codex shim test",
        enabled: false,
        environment: [
          {
            name: "PATH",
            value: [shimDir, npmBin, NodePath.dirname(brewPath)].join(NodePath.delimiter),
            sensitive: false,
          },
        ],
        config: {
          ...CodexDriver.defaultConfig(),
          binaryPath: "codex",
          homePath: NodePath.join(tempDir, "codex-home"),
        },
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, metadataSpawner));

      const capabilities = yield* instance.snapshot
        .resolveMaintenance()
        .pipe(Effect.provideService(HostProcess.Environment, { PATH: "" }));
      const latestVersion = yield* resolveLatestProviderVersion(capabilities).pipe(
        Effect.provideServiceEffect(
          ProviderLatestVersions.ProviderLatestVersions,
          ProviderLatestVersions.make([["@openai/codex", "0.153.4"]]),
        ),
      );
      expect(probes).toEqual([]);
      expect(latestVersion).toBe("0.153.4");
      expect(
        createProviderVersionAdvisory({
          driver: CodexDriver.driverKind,
          currentVersion: "0.153.4",
          latestVersion,
          maintenanceCapabilities: capabilities,
        }),
      ).toMatchObject({ status: "current", latestVersion: "0.153.4", canUpdate: false });
      expect(capabilities.update).toBeNull();
    }),
  );

  it.effect("probes again when auth.json in the Codex home changes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: "che-codex-auth-watch-" });
      const watchedPath = yield* Deferred.make<string>();
      const homeEvents = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const probes = yield* Queue.unbounded<void>();
      yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-auth-watch"),
        displayName: "Codex auth watch",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              watch: (path) =>
                Stream.unwrap(
                  Deferred.succeed(watchedPath, path).pipe(Effect.as(Stream.fromQueue(homeEvents))),
                ),
            }),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) =>
                (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
                  ? Queue.offer(probes, undefined)
                  : Effect.void
                ).pipe(
                  Effect.andThen(
                    PlatformError.badArgument({
                      module: "ChildProcessSpawner",
                      method: "spawn",
                      description: "No Codex executable",
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      expect(yield* Deferred.await(watchedPath)).toBe(codexHome);
      yield* Queue.take(probes);
      yield* fromTimer(Queue.offer(homeEvents, { _tag: "Update", path: "auth.json" }));
      yield* TestClock.adjust("251 millis");
      yield* Queue.take(probes);
    }),
  );

  it.effect("probes again once a missing Codex home is created and watched", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "che-codex-missing-home-" });
      const codexHome = NodePath.join(parent, "fresh");
      const homeChecks = yield* Queue.unbounded<boolean>();
      const watchedPath = yield* Deferred.make<string>();
      const watchRegistered = yield* Deferred.make<void>();
      let registered = false;
      const probes = yield* Queue.unbounded<boolean>();
      yield* CodexDriver.create({
        instanceId: ProviderInstanceId.make("codex-missing-home"),
        displayName: "Codex missing home",
        enabled: true,
        environment: [],
        config: { ...CodexDriver.defaultConfig(), homePath: codexHome },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, {
              ...fs,
              exists: (path) =>
                path === codexHome
                  ? fs.exists(path).pipe(Effect.tap((exists) => Queue.offer(homeChecks, exists)))
                  : fs.exists(path),
              watch: (path, options) =>
                Stream.unwrap(
                  fs.exists(path).pipe(
                    Effect.flatMap((exists) =>
                      exists
                        ? Deferred.await(watchRegistered).pipe(
                            Effect.andThen(
                              Effect.sync(() => {
                                registered = true;
                                options?.onReady?.();
                              }),
                            ),
                            Effect.forkDetach,
                            Effect.andThen(Deferred.succeed(watchedPath, path)),
                            Effect.as(Stream.never),
                          )
                        : Effect.succeed(
                            Stream.fail(
                              PlatformError.systemError({
                                _tag: "NotFound",
                                module: "FileSystem",
                                method: "watch",
                                pathOrDescriptor: path,
                              }),
                            ),
                          ),
                    ),
                  ),
                ),
            }),
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make((command) =>
                (ChildProcess.isStandardCommand(command) && command.args.includes("app-server")
                  ? Queue.offer(probes, registered)
                  : Effect.void
                ).pipe(
                  Effect.andThen(
                    PlatformError.badArgument({
                      module: "ChildProcessSpawner",
                      method: "spawn",
                      description: "No Codex executable",
                    }),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      expect(yield* Queue.take(probes)).toBe(false);
      expect(yield* Queue.take(homeChecks)).toBe(false);

      yield* fs.makeDirectory(codexHome);
      yield* TestClock.adjust("1 second");
      expect(yield* Deferred.await(watchedPath)).toBe(codexHome);
      yield* TestClock.adjust("250 millis");

      yield* Deferred.succeed(watchRegistered, undefined);
      yield* TestClock.adjust("250 millis");
      expect(yield* Queue.take(probes)).toBe(true);
    }),
  );
});
