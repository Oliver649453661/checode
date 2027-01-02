import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { currentDesktopBootstrapToken } from "@cheche/shared/desktopBootstrapToken";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import {
  DESKTOP_READINESS_CHALLENGE_PARAM,
  DESKTOP_READINESS_PROOF_PATH,
  desktopReadinessProof,
} from "@cheche/shared/desktopReadinessProof";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendConfiguration from "./DesktopBackendConfiguration.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWslEnvironment from "../wsl/DesktopWslEnvironment.ts";
import * as DesktopWslServerTree from "../wsl/DesktopWslServerTree.ts";

const layerShellEnvironment = (prepared = true) =>
  Layer.succeed(DesktopShellEnvironment.DesktopShellEnvironment, {
    installIntoProcess: Effect.succeed(prepared),
    awaitDiscovery: Effect.succeed(prepared),
    awaitUserShellDiscovery: Effect.succeed(prepared),
    discoveryFinished: Effect.succeed(true),
    awaitDiscoveryFinished: Effect.void,
    updates: Stream.empty,
  });

const layerBackendConfiguration = DesktopBackendConfiguration.layer.pipe(
  Layer.provide(layerShellEnvironment()),
  Layer.provide(DesktopState.layer),
);

const layerServerExposure = Layer.succeed(DesktopServerExposure.DesktopServerExposure, {
  getState: Effect.die("unexpected getState"),
  backendConfig: Effect.succeed({
    port: 4888,
    bindHost: "0.0.0.0",
    httpBaseUrl: new URL("http://127.0.0.1:4888"),
    tailscaleServeEnabled: true,
    tailscaleServePort: 8443,
  }),
  configureFromSettings: () => Effect.die("unexpected configureFromSettings"),
  setMode: () => Effect.die("unexpected setMode"),
  setTailscaleServeEnabled: () => Effect.die("unexpected setTailscaleServeEnabled"),
  getAdvertisedEndpoints: Effect.succeed([]),
} satisfies DesktopServerExposure.DesktopServerExposure["Service"]);

const layerEnvironment = (
  baseDir: string,
  options?: {
    readonly appPath?: string;
    readonly platform?: NodeJS.Platform;
    readonly resourcesPath?: string;
  },
) =>
  DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: options?.platform ?? "darwin",
    processArch: "x64",
    appVersion: "1.2.3",
    appPath: options?.appPath ?? "/repo",
    isPackaged: true,
    resourcesPath: options?.resourcesPath ?? "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        DesktopConfig.layerTest({
          CHECODE_HOME: baseDir,
          CHECODE_PORT: "9999",
          CHECODE_MODE: "desktop",
          CHECODE_DESKTOP_LAN_HOST: "192.168.1.50",
        }),
      ),
    ),
  );

const testHome = {
  prefix: "che-desktop-backend-config-test-",
  ...(isNonSystemWindowsDrivePath(import.meta.dirname)
    ? { directory: import.meta.dirname.slice(0, 3) }
    : {}),
};

const runWithConfigLayer = <A, E, R>(
  effect: Effect.Effect<
    A,
    E,
    | R
    | DesktopEnvironment.DesktopEnvironment
    | FileSystem.FileSystem
    | Path.Path
    | DesktopBackendConfiguration.DesktopBackendConfiguration
  >,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly hostEnv?: Record<string, string | undefined>;
    readonly wsl?: DesktopWslEnvironment.DesktopWslEnvironmentTestStub;
    readonly serverTree?: Layer.Layer<DesktopWslServerTree.DesktopWslServerTree>;
    readonly packagedAtBaseDir?: boolean;
  },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped(testHome);
    const provided = effect.pipe(
      Effect.provide(
        layerBackendConfiguration.pipe(
          Layer.provideMerge(layerServerExposure),
          Layer.provideMerge(DesktopAppSettings.layerTest()),
          Layer.provideMerge(options?.serverTree ?? DesktopWslServerTree.layerTest()),
          Layer.provideMerge(DesktopWslEnvironment.layerTest(options?.wsl)),
          Layer.provideMerge(
            layerEnvironment(baseDir, {
              ...(options?.platform ? { platform: options.platform } : {}),
              ...(options?.packagedAtBaseDir ? { appPath: baseDir, resourcesPath: baseDir } : {}),
            }),
          ),
        ),
      ),
    );
    return yield* options?.hostEnv
      ? provided.pipe(
          Effect.provideService(HostProcess.Environment, options.hostEnv),
          Effect.provideService(HostProcess.Platform, options.platform ?? "win32"),
        )
      : provided;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const withPackagedWsl = <A, E, R>(
  input: {
    readonly archiveHash: string;
    readonly wsl: DesktopWslEnvironment.DesktopWslEnvironmentTestStub;
    readonly forbidFallback?: string;
  },
  effect: (context: {
    readonly baseDir: string;
    readonly archivePath: string;
    readonly hashPath: string;
    readonly mountedAppRoot: string;
    readonly mountedEntryPath: string;
  }) => Effect.Effect<
    A,
    E,
    R | FileSystem.FileSystem | Path.Path | DesktopBackendConfiguration.DesktopBackendConfiguration
  >,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped(testHome);
    const archivePath = path.join(baseDir, "wsl-runtime.tar.gz");
    const hashPath = `${archivePath}.sha256`;
    const mountedAppRoot = "/mnt/c/app.asar.unpacked";
    const mountedEntryPath = path.join(baseDir, "app.asar.unpacked/apps/server/dist/bin.mjs");
    yield* fileSystem.makeDirectory(path.dirname(mountedEntryPath), { recursive: true });
    yield* fileSystem.writeFileString(mountedEntryPath, "");
    yield* fileSystem.writeFileString(archivePath, "archive");
    yield* fileSystem.writeFileString(hashPath, `${input.archiveHash}\n`);
    const serverTree = input.forbidFallback
      ? DesktopWslServerTree.layerTest({
          result: { ok: false, reason: input.forbidFallback, fatal: true },
        })
      : DesktopWslServerTree.layerTest({
          result: { ok: true, root: path.join(baseDir, "app.asar.unpacked") },
        });

    return yield* effect({ baseDir, archivePath, hashPath, mountedAppRoot, mountedEntryPath }).pipe(
      Effect.provide(
        layerBackendConfiguration.pipe(
          Layer.provideMerge(layerServerExposure),
          Layer.provideMerge(DesktopAppSettings.layerTest()),
          Layer.provideMerge(serverTree),
          Layer.provideMerge(
            DesktopWslEnvironment.layerTest({
              isAvailable: true,
              distros: [{ name: "Ubuntu", isDefault: true, version: 2 }],
              windowsToWslPath: () => Option.some(mountedAppRoot),
              getDistroIp: () => Option.some("172.27.0.99"),
              ...input.wsl,
            }),
          ),
          Layer.provideMerge(
            layerEnvironment(baseDir, {
              appPath: baseDir,
              platform: "win32",
              resourcesPath: baseDir,
            }),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const win32WslStub: DesktopWslEnvironment.DesktopWslEnvironmentTestStub = {
  isAvailable: true,
  windowsToWslPath: () => Option.some("/mnt/c/repo/apps/server/src/index.ts"),
  getDistroIp: () => Option.some("172.27.0.99"),
};

describe("DesktopBackendConfiguration", () => {
  it.effect(
    "resolvePrimary produces a stable scoped bootstrap token and scrubs host overrides",
    () =>
      runWithConfigLayer(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const first = yield* configuration.resolvePrimary;
          const second = yield* configuration.resolvePrimary;

          assert.equal(first.executablePath, process.execPath);
          assert.deepEqual(first.args.slice(0, 3), [
            "--require",
            environment.compileCachePath,
            environment.backendEntryPath,
          ]);
          assert.equal(first.env.ELECTRON_RUN_AS_NODE, "1");
          assert.equal(first.env.CHECODE_DESKTOP_SHELL_DISCOVERY_PENDING, "1");
          assert.isUndefined(first.env.CHECODE_PORT);
          assert.isUndefined(first.env.CHECODE_MODE);
          assert.isUndefined(first.env.CHECODE_DESKTOP_LAN_HOST);
          assert.equal(first.bootstrap.port, 4888);
          assert.equal(first.bootstrap.host, "0.0.0.0");
          assert.equal(first.bootstrap.cheHome, environment.baseDir);
          assert.match(first.bootstrap.desktopBootstrapSecret ?? "", /^[0-9a-f]{64}$/i);
          assert.equal(
            second.bootstrap.desktopBootstrapSecret,
            first.bootstrap.desktopBootstrapSecret,
          );
          assert.equal(
            first.bootstrap.desktopBootstrapToken,
            yield* currentDesktopBootstrapToken(
              first.bootstrap.desktopBootstrapSecret ?? "",
              yield* Clock.currentTimeMillis,
            ).pipe(Effect.provide(NodeCrypto.layerMac)),
          );
          assert.equal(
            yield* configuration.currentBootstrapToken,
            first.bootstrap.desktopBootstrapToken,
          );
        }),
      ),
  );

  it.effect("resolvePrimary keeps the app's Windows health detector out of the backend", () =>
    runWithConfigLayer(
      Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        const config = yield* configuration.resolvePrimary;
        const backendEnv: Record<string, string | undefined> = {
          ...(config.extendEnv ? { __COMPAT_LAYER: "DetectorsAppHealth" } : {}),
          ...config.env,
        };
        assert.isUndefined(backendEnv.__COMPAT_LAYER);
      }),
      { platform: "win32", hostEnv: { __COMPAT_LAYER: "DetectorsAppHealth" } },
    ),
  );

  it.effect("resolveWsl pins a default-tracking run to the concrete default distro", () => {
    const observedDistros: Array<string | null> = [];
    return runWithConfigLayer(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const entryPath = path.join(environment.baseDir, "apps/server/dist/bin.mjs");
        yield* fileSystem.makeDirectory(path.dirname(entryPath), { recursive: true });
        yield* fileSystem.writeFileString(entryPath, "");

        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        const config = yield* configuration.resolveWsl({ port: 5000, distro: null });
        assert.equal(config.runningDistro, "Ubuntu");
        assert.deepEqual(config.args.slice(0, 5), ["-d", "Ubuntu", "--cd", "~", "--exec"]);
        assert.deepEqual(observedDistros, ["Ubuntu", "Ubuntu", "Ubuntu"]);
        assert.isTrue(Option.isNone(config.preflightFailure));
      }),
      {
        platform: "win32",
        packagedAtBaseDir: true,
        wsl: {
          isAvailable: false,
          recheckAvailability: () => true,
          distros: [
            { name: "Debian", isDefault: false, version: 2 },
            { name: "Ubuntu", isDefault: true, version: 2 },
          ],
          windowsToWslPath: (distro) => {
            observedDistros.push(distro);
            return Option.some("/repo");
          },
          ensureNodePty: (distro) => {
            observedDistros.push(distro);
            return {
              ok: true,
              nodePath: "/usr/bin/node",
              resolvedPath: "/usr/bin:/bin",
              cheHome: null,
            };
          },
          getDistroIp: (distro) => {
            observedDistros.push(distro);
            return Option.some("172.27.0.99");
          },
        },
      },
    );
  });

  it.effect("resolveWsl launches a packaged backend from the WSL-local runtime cache", () => {
    const archiveHash = "a".repeat(64);
    const cheHome = "/home/test/.config/che";
    const linuxAppRoot = `${cheHome}/wsl-runtime/1.2.3-x64`;
    const resolvedPath = "/home/test/.local/bin:/usr/bin:/bin";
    const observedArchives: Array<{
      windowsArchivePath: string;
      runtimeId: string;
      sha256: string;
      cheHome: string | null;
    }> = [];
    return withPackagedWsl(
      {
        archiveHash,
        forbidFallback: "A valid WSL archive must not extract the Windows fallback",
        wsl: {
          prepareRuntime: (_distro, archive, archiveCheHome) => {
            observedArchives.push({
              windowsArchivePath: archive.windowsPath,
              runtimeId: archive.runtimeId,
              sha256: archive.sha256,
              cheHome: archiveCheHome,
            });
            return { ok: true, linuxAppRoot };
          },
          probeRuntime: () => ({ ok: true, resolvedPath, cheHome }),
          ensureNodePty: () => {
            throw new Error("the staged runtime must not probe for node-pty");
          },
        },
      },
      ({ archivePath }) =>
        Effect.gen(function* () {
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const config = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });
          assert.deepEqual(observedArchives, [
            {
              windowsArchivePath: archivePath,
              runtimeId: `sha256-${archiveHash}`,
              sha256: archiveHash,
              cheHome,
            },
          ]);
          assert.deepEqual(config.args, [
            "-d",
            "Ubuntu",
            "--cd",
            "~",
            "--exec",
            "env",
            "-u",
            "SHELL",
            `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${resolvedPath}`,
            `CHECODE_HOME=${cheHome}`,
            `${linuxAppRoot}/che`,
            "--bootstrap-fd",
            "0",
          ]);
          assert.equal(config.wslRuntimeId, `sha256-${archiveHash}`);
          assert.equal(config.wslCheHome, cheHome);
          assert.isTrue(Option.isNone(config.preflightFailure));
        }),
    );
  });

  it.effect(
    "resolveWsl tracks archive digest changes and falls back when invalid or staging fails",
    () => {
      const firstHash = "a".repeat(64);
      const secondHash = "b".repeat(64);
      let failStage = false;
      return withPackagedWsl(
        {
          archiveHash: firstHash,
          wsl: {
            prepareRuntime: (_distro, archive) =>
              failStage
                ? { ok: false, reason: "archive is corrupt" }
                : { ok: true, linuxAppRoot: `/runtime/${archive.runtimeId}` },
            ensureNodePty: () => ({
              ok: true,
              nodePath: "/usr/bin/node",
              resolvedPath: "/usr/bin:/bin",
              cheHome: null,
            }),
          },
        },
        ({ hashPath, mountedAppRoot, mountedEntryPath }) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
            const first = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });
            yield* fileSystem.writeFileString(hashPath, secondHash);
            const second = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });
            failStage = true;
            const failedStage = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });
            failStage = false;
            yield* fileSystem.writeFileString(hashPath, "not-a-sha256");
            const invalidHash = yield* configuration.resolveWsl({ port: 5000, distro: "Ubuntu" });

            assert.equal(first.wslRuntimeId, `sha256-${firstHash}`);
            assert.equal(second.wslRuntimeId, `sha256-${secondHash}`);
            for (const fallback of [failedStage, invalidHash]) {
              assert.isUndefined(fallback.wslRuntimeId);
              assert.equal(fallback.entryPath, mountedEntryPath);
              assert.include(fallback.args, "/usr/bin/node");
              assert.include(fallback.args, `${mountedAppRoot}/apps/server/dist/bin.mjs`);
              assert.isTrue(Option.isNone(fallback.preflightFailure));
            }
          }),
      );
    },
  );

  it.effect("resolvePrimary and resolveWsl share one token under concurrent resolution", () =>
    runWithConfigLayer(
      Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        const [primary, wsl] = yield* Effect.all(
          [configuration.resolvePrimary, configuration.resolveWsl({ port: 5000, distro: null })],
          { concurrency: "unbounded" },
        );
        assert.equal(wsl.bootstrap.desktopBootstrapToken, primary.bootstrap.desktopBootstrapToken);
      }),
    ),
  );

  it.effect("resolveWsl gives each launch a readiness probe only its own backend passes", () =>
    runWithConfigLayer(
      Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        const primary = yield* configuration.resolvePrimary;
        const first = yield* configuration.resolveWsl({ port: 5000, distro: null });
        const second = yield* configuration.resolveWsl({ port: 5000, distro: null });
        const firstSecret = first.bootstrap.desktopReadinessSecret;
        const secondSecret = second.bootstrap.desktopReadinessSecret;
        assert.isDefined(firstSecret);
        assert.isDefined(secondSecret);
        assert.notEqual(firstSecret, secondSecret);
        assert.notEqual(firstSecret, first.bootstrap.desktopBootstrapSecret);
        assert.isUndefined(first.bootstrap.desktopTelemetryControlFd);
        assert.isUndefined(primary.readinessProbe);

        const probe = yield* first.readinessProbe!;
        const laterProbe = yield* first.readinessProbe!;
        assert.notEqual(probe.path, laterProbe.path);
        const url = new URL(probe.path, first.httpBaseUrl);
        assert.equal(url.pathname, DESKTOP_READINESS_PROOF_PATH);
        const challenge = url.searchParams.get(DESKTOP_READINESS_CHALLENGE_PARAM)!;
        const answerWith = (secret: string) =>
          desktopReadinessProof(secret, challenge).pipe(Effect.provide(NodeCrypto.layerMac));

        assert.isTrue(yield* probe.accept(yield* answerWith(firstSecret!)));
        assert.isFalse(yield* probe.accept(yield* answerWith(secondSecret!)));
        assert.isFalse(
          yield* probe.accept(yield* answerWith(first.bootstrap.desktopBootstrapSecret!)),
        );
        assert.isFalse(yield* laterProbe.accept(yield* answerWith(firstSecret!)));
        assert.isFalse(yield* probe.accept("{}"));
      }),
    ),
  );

  it.effect("gives Windows and WSL one host scope that survives a restart", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped(testHome);
      const launch = Effect.gen(function* () {
        const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
        const primary = yield* configuration.resolvePrimary;
        const wsl = yield* configuration.resolveWsl({ port: 5050, distro: null });
        assert.equal(wsl.env.CHECODE_DESKTOP_HOST_SCOPE, primary.env.CHECODE_DESKTOP_HOST_SCOPE);
        assert.include((wsl.env.WSLENV ?? "").split(":"), "CHECODE_DESKTOP_HOST_SCOPE");
        return primary.env.CHECODE_DESKTOP_HOST_SCOPE;
      }).pipe(
        Effect.provide(
          layerBackendConfiguration.pipe(
            Layer.provideMerge(layerServerExposure),
            Layer.provideMerge(DesktopAppSettings.layerTest()),
            Layer.provideMerge(DesktopWslServerTree.layerTest()),
            Layer.provideMerge(DesktopWslEnvironment.layerTest(win32WslStub)),
            Layer.provideMerge(layerEnvironment(baseDir, { platform: "win32" })),
          ),
        ),
      );
      const first = yield* launch;
      assert.match(first ?? "", /^[0-9a-f]{32}$/);
      assert.equal(yield* launch, first);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "resolveWsl preserves WSLENV, strips cased Che home vars, and dedupes mixed-case WslEnv",
    () =>
      runWithConfigLayer(
        Effect.gen(function* () {
          const configuration = yield* DesktopBackendConfiguration.DesktopBackendConfiguration;
          const config = yield* configuration.resolveWsl({ port: 5050, distro: null });
          assert.equal(config.executablePath, "wsl.exe");
          assert.equal(config.bootstrap.host, "0.0.0.0");
          assert.equal(config.bootstrap.tailscaleServeEnabled, false);
          assert.equal(config.httpBaseUrl.href, "http://172.27.0.99:5050/");
          assert.notProperty(config.env, "checode_home");
          assert.notProperty(config.env, "CheCode_Data_Home");
          assert.notProperty(config.env, "che_home");
          assert.notProperty(config.env, "WslEnv");
          assert.deepEqual(
            Object.keys(config.env).filter((key) => key.toUpperCase() === "WSLENV"),
            ["WSLENV"],
          );
          assert.equal(
            config.env.WSLENV,
            "GOPATH/p:openai_api_key/u:EMPTY::AZURE_DEVOPS_EXT_PAT/u:CHECODE_DESKTOP_HOST_SCOPE:ANTHROPIC_API_KEY:CHECODE_OTLP_HEADERS:CHECODE_OTLP_PROTOCOL",
          );
        }),
        {
          platform: "win32",
          wsl: win32WslStub,
          hostEnv: {
            checode_home: "C:\\Users\\test\\.che",
            CheCode_Data_Home: "D:\\CheData",
            che_home: "D:\\CheHome",
            WslEnv: "GOPATH/p:openai_api_key/u:EMPTY::AZURE_DEVOPS_EXT_PAT/u",
            OPENAI_API_KEY: "openai-key",
            ANTHROPIC_API_KEY: "anthropic-key",
            CHECODE_OTLP_HEADERS: 'authorization="Bearer%20my-token"',
            CHECODE_OTLP_PROTOCOL: "http/protobuf",
          },
        },
      ),
  );
});
