import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";
import * as DesktopNetworkInterfaces from "./DesktopNetworkInterfaces.ts";
import * as DesktopServerExposure from "./DesktopServerExposure.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";

const encoder = new TextEncoder();
const emptyInterfaces: DesktopNetworkInterfaces.NetworkInterfaces = {};
const lanInterfaces: DesktopNetworkInterfaces.NetworkInterfaces = {
  en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
};
const tailnetInterfaces: DesktopNetworkInterfaces.NetworkInterfaces = {
  tailscale0: [{ address: "100.90.1.2", family: "IPv4", internal: false }],
};

const layerMockSpawner = (statusJson: string | (() => string) = "{}", onSpawn?: () => void) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        onSpawn?.();
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(
            encoder.encode(typeof statusJson === "string" ? statusJson : statusJson()),
          ),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );

const withHarness = <A, E, R>(
  networkInterfaces: DesktopNetworkInterfaces.NetworkInterfaces,
  effect: Effect.Effect<
    A,
    E,
    | R
    | DesktopEnvironment.DesktopEnvironment
    | FileSystem.FileSystem
    | DesktopServerExposure.DesktopServerExposure
    | DesktopAppSettings.DesktopAppSettings
  >,
  options?: {
    readonly spawnerLayer?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
    readonly managedPolicyLayer?: Layer.Layer<DesktopManagedPolicy.DesktopManagedPolicy>;
  },
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "che-desktop-server-exposure-test-",
      ...(isNonSystemWindowsDrivePath(import.meta.dirname)
        ? { directory: import.meta.dirname }
        : {}),
    });
    const env = { CHECODE_HOME: baseDir };
    const layerEnvironment = DesktopEnvironment.layer({
      dirname: "/repo/apps/desktop/src",
      homeDirectory: baseDir,
      platform: "darwin",
      processArch: "x64",
      appVersion: "1.2.3",
      appPath: "/repo",
      isPackaged: true,
      resourcesPath: "/missing/resources",
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, DesktopConfig.layerTest(env)),
      ),
    );

    return yield* effect.pipe(
      Effect.provide(
        DesktopServerExposure.layer.pipe(
          Layer.provideMerge(DesktopAppSettings.layer),
          Layer.provideMerge(options?.managedPolicyLayer ?? DesktopManagedPolicy.layerTest()),
          Layer.provideMerge(NodeFileSystem.layer),
          Layer.provideMerge(FetchHttpClient.layer),
          Layer.provideMerge(options?.spawnerLayer ?? layerMockSpawner()),
          Layer.provideMerge(
            Layer.succeed(DesktopNetworkInterfaces.DesktopNetworkInterfaces, {
              read: Effect.succeed(networkInterfaces),
            }),
          ),
          Layer.provideMerge(DesktopConfig.layerTest(env)),
          Layer.provideMerge(layerEnvironment),
        ),
      ),
    );
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)), Effect.scoped);

describe("DesktopServerExposure", () => {
  it.effect("keeps managed policy local-only with Serve off without overwriting saved prefs", () =>
    withHarness(
      lanInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.setServerExposureMode("network-accessible");
        yield* settings.setTailscaleServe({ enabled: true, port: Option.none() });

        const state = yield* serverExposure.configureFromSettings({ port: 4173 });
        assert.equal(state.mode, "local-only");
        assert.equal((yield* serverExposure.backendConfig).bindHost, "127.0.0.1");
        assert.isFalse((yield* serverExposure.backendConfig).tailscaleServeEnabled);
        yield* serverExposure.setMode("network-accessible");
        yield* serverExposure.setTailscaleServeEnabled({ enabled: true });
        assert.equal((yield* serverExposure.backendConfig).bindHost, "127.0.0.1");
        assert.isFalse((yield* serverExposure.backendConfig).tailscaleServeEnabled);
        const saved = yield* settings.get;
        assert.equal(saved.serverExposureMode, "network-accessible");
        assert.isTrue(saved.tailscaleServeEnabled);
      }),
      {
        managedPolicyLayer: DesktopManagedPolicy.layerTest({
          schemaVersion: 1,
          organization: "Example Corp",
          limits: { clients: ["desktop"] },
        }),
      },
    ),
  );

  it.effect("persists network-accessible mode and binds 0.0.0.0 with loopback local URL", () =>
    withHarness(
      lanInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.load;
        yield* serverExposure.configureFromSettings({ port: 4173 });
        const change = yield* serverExposure.setMode("network-accessible");
        assert.isTrue(change.requiresRelaunch);
        assert.deepEqual(change.state, {
          mode: "network-accessible",
          endpointUrl: "http://192.168.1.20:4173",
          advertisedHost: "192.168.1.20",
          tailscaleServeEnabled: false,
          tailscaleServePort: 443,
        });
        const backendConfig = yield* serverExposure.backendConfig;
        assert.equal(backendConfig.bindHost, "0.0.0.0");
        assert.equal(backendConfig.httpBaseUrl.href, "http://127.0.0.1:4173/");
        assert.equal((yield* settings.get).serverExposureMode, "network-accessible");
      }),
    ),
  );

  it.effect.each([
    {
      label: "Hyper-V external switch over Default Switch and WSL",
      interfaces: {
        "vEthernet (WSL)": [{ address: "172.24.48.1", family: "IPv4", internal: false }],
        "vEthernet (Default Switch)": [{ address: "172.25.80.1", family: "IPv4", internal: false }],
        "vEthernet (External Switch)": [
          { address: "192.168.1.147", family: "IPv4", internal: false },
        ],
      },
      expectedHost: "192.168.1.147",
    },
    {
      label: "physical NIC ahead of bridges and tunnels",
      interfaces: {
        bridge0: [{ address: "192.168.2.1", family: "IPv4", internal: false }],
        utun4: [{ address: "10.8.0.2", family: "IPv4", internal: false }],
        en0: [{ address: "192.168.1.20", family: "IPv4", internal: false }],
      },
      expectedHost: "192.168.1.20",
    },
    {
      label: "br-* host bridge fallback when no other LAN address exists",
      interfaces: {
        "br-3f2a1b4c5d6e": [{ address: "172.18.0.1", family: "IPv4", internal: false }],
        "br-lan": [{ address: "192.168.10.20", family: "IPv4", internal: false }],
      },
      expectedHost: "192.168.10.20",
    },
    {
      label: "skips RFC 2544 198.18.0.0/15 TUN adapters",
      interfaces: {
        Mihomo: [{ address: "198.18.0.1", family: "IPv4", internal: false }],
        FlClash: [{ address: "198.19.255.1", family: "IPv4", internal: false }],
        Tailscale: [{ address: "100.111.91.102", family: "IPv4", internal: false }],
        Ethernet: [{ address: "192.168.1.3", family: "IPv4", internal: false }],
      },
      expectedHost: "192.168.1.3",
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly interfaces: DesktopNetworkInterfaces.NetworkInterfaces;
    readonly expectedHost: string;
  }>)("selects $label", ({ interfaces, expectedHost }) =>
    withHarness(
      interfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* serverExposure.configureFromSettings({ port: 4173 });
        assert.equal(
          (yield* serverExposure.setMode("network-accessible")).state.advertisedHost,
          expectedHost,
        );
      }),
    ),
  );

  it.effect("serves networks that attach or change after launch without restart", () => {
    const interfaces: Record<string, DesktopNetworkInterfaces.NetworkInterfaces[string]> = {};
    return withHarness(
      interfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.setServerExposureMode("network-accessible");
        yield* serverExposure.configureFromSettings({ port: 4173 });
        assert.equal((yield* serverExposure.backendConfig).bindHost, "0.0.0.0");

        interfaces.en0 = [{ address: "10.0.0.5", family: "IPv4", internal: false }];
        const state = yield* serverExposure.getState;
        assert.equal(state.advertisedHost, "10.0.0.5");
        assert.deepEqual(
          (yield* serverExposure.getAdvertisedEndpoints).map((endpoint) => endpoint.httpBaseUrl),
          ["http://127.0.0.1:4173/", "http://10.0.0.5:4173/"],
        );
      }),
    );
  });

  it.effect("persists tailscale serve preferences and retries repeated enables", () =>
    withHarness(
      emptyInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.load;
        yield* serverExposure.configureFromSettings({ port: 4173 });
        assert.isFalse(
          (yield* serverExposure.setTailscaleServeEnabled({ enabled: false })).requiresRelaunch,
        );
        const changed = yield* serverExposure.setTailscaleServeEnabled({
          enabled: true,
          port: 8443,
        });
        assert.isTrue(changed.requiresRelaunch);
        assert.isTrue(
          (yield* serverExposure.setTailscaleServeEnabled({ enabled: true, port: 8443 }))
            .requiresRelaunch,
        );
        const persisted = yield* settings.get;
        assert.isTrue(persisted.tailscaleServeEnabled);
        assert.equal(persisted.tailscaleServePort, 8443);
      }),
    ),
  );

  it.effect("keeps Tailscale-only hosts network-accessible", () =>
    withHarness(
      tailnetInterfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        const settings = yield* DesktopAppSettings.DesktopAppSettings;
        yield* settings.setServerExposureMode("network-accessible");
        const state = yield* serverExposure.configureFromSettings({ port: 4173 });
        assert.equal(state.mode, "network-accessible");
        assert.isNull(state.advertisedHost);
        assert.equal((yield* serverExposure.backendConfig).bindHost, "0.0.0.0");
        assert.deepEqual(
          (yield* serverExposure.getAdvertisedEndpoints).map((e) => [
            e.reachability,
            e.httpBaseUrl,
          ]),
          [
            ["loopback", "http://127.0.0.1:4173/"],
            ["private-network", "http://100.90.1.2:4173/"],
          ],
        );
      }),
    ),
  );

  it.effect("refreshes Tailscale status on address changes and caches unchanged reads", () => {
    const interfaces: Record<string, DesktopNetworkInterfaces.NetworkInterfaces[string]> = {
      ...lanInterfaces,
    };
    let statusJson = "{}";
    let statusReads = 0;
    return withHarness(
      interfaces,
      Effect.gen(function* () {
        const serverExposure = yield* DesktopServerExposure.DesktopServerExposure;
        yield* serverExposure.configureFromSettings({ port: 4173 });
        yield* serverExposure.setMode("network-accessible");
        yield* serverExposure.getAdvertisedEndpoints;
        assert.equal(statusReads, 1);

        interfaces.vpn0 = [{ address: "100.90.1.2", family: "IPv4", internal: false }];
        statusJson = JSON.stringify({
          Self: { DNSName: "desktop.tail.ts.net.", TailscaleIPs: ["100.90.1.2"] },
        });
        const endpoints = yield* serverExposure.getAdvertisedEndpoints;
        assert.deepEqual(
          endpoints.map((endpoint) => endpoint.httpBaseUrl),
          [
            "http://127.0.0.1:4173/",
            "http://192.168.1.20:4173/",
            "http://100.90.1.2:4173/",
            "https://desktop.tail.ts.net/",
          ],
        );
        assert.equal(statusReads, 2);
        assert.deepEqual(yield* serverExposure.getAdvertisedEndpoints, endpoints);
        assert.equal(statusReads, 2);
      }),
      {
        spawnerLayer: layerMockSpawner(
          () => statusJson,
          () => {
            statusReads += 1;
          },
        ),
      },
    );
  });
});
