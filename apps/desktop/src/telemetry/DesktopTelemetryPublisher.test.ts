import * as NodeServices from "@effect/platform-node/NodeServices";
import { type DesktopShellEnvironmentSnapshot } from "@cheche/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type * as Electron from "electron";
import * as NodeEvents from "node:events";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopTelemetryPublisher from "./DesktopTelemetryPublisher.ts";
import * as DesktopRendererHistory from "./DesktopRendererHistory.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";

const layerHistory = Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
  register: () => Effect.void,
  recordMetrics: () => Effect.void,
  shutdown: Effect.void,
});

function layerElectronApp(
  metrics: ReadonlyArray<Electron.ProcessMetric>,
  onMetricsRead: () => void = () => undefined,
) {
  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    name: Effect.succeed("CheCode"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: Effect.succeed(true),
    quit: Effect.void,
    exit: () => Effect.void,
    relaunch: () => Effect.void,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.sync(() => {
      onMetricsRead();
      return metrics;
    }),
    setAsDefaultProtocolClient: () => Effect.succeed(true),
    setDesktopName: () => Effect.void,
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: () => Effect.void,
    on: () => Effect.void,
  } satisfies ElectronApp.ElectronApp["Service"]);
}

describe("DesktopTelemetryPublisher", () => {
  it.effect(
    "forwards shell discovery while a telemetry sample is pending and stops on scope close",
    () =>
      Effect.gen(function* () {
        const pollStarted = yield* Deferred.make<void>();
        const blockPoll = yield* Deferred.make<void>();
        const layerPower = Layer.succeed(
          ElectronPowerMonitor.ElectronPowerMonitor,
          ElectronPowerMonitor.ElectronPowerMonitor.of({
            isOnBatteryPower: Effect.succeed(false),
            getSystemIdleTime: Deferred.succeed(pollStarted, undefined).pipe(
              Effect.andThen(Deferred.await(blockPoll)),
              Effect.as(0),
            ),
            getSystemIdleState: () => Effect.succeed("active"),
            getCurrentThermalState: Effect.succeed("nominal"),
            onSimpleEvent: () => Effect.void,
            onThermalStateChange: () => Effect.void,
            onSpeedLimitChange: () => Effect.void,
          }),
        );
        const layer = DesktopTelemetryPublisher.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerElectronApp([]),
              layerPower,
              layerHistory,
              Layer.succeed(DesktopShellEnvironment.DesktopShellEnvironment, {
                installIntoProcess: Effect.succeed(true),
                awaitDiscovery: Effect.succeed(true),
                awaitUserShellDiscovery: Effect.succeed(true),
                discoveryFinished: Effect.succeed(true),
                updates: Stream.make({
                  version: 1,
                  type: "shellEnvironment",
                  discovered: true,
                  platform: "darwin",
                  environment: { PATH: "/discovered/bin" },
                }),
              }),
            ),
          ),
        );
        const scope = yield* Scope.make();

        const context = yield* Layer.buildWithScope(layer, scope);
        const publisher = Context.get(context, DesktopTelemetryPublisher.DesktopTelemetryPublisher);
        const update = yield* publisher.encoded.pipe(
          Stream.filter((bytes) => new TextDecoder().decode(bytes).includes("shellEnvironment")),
          Stream.runHead,
        );
        assert.isTrue(Option.isSome(update));
        if (Option.isSome(update))
          assert.include(new TextDecoder().decode(update.value), "/discovered/bin");
        yield* TestClock.adjust(Duration.seconds(5));
        yield* Deferred.await(pollStarted);

        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(Effect.forkDetach);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.isDefined(closeFiber.pollUnsafe());
      }),
  );

  it.effect(
    "defers initial sample past cold boot, skips 30s getAppMetrics when idle, and samples on 3-min cadence or crash/demand",
    () => {
      const fakeMetric = {
        pid: 4242,
        type: "Tab",
        creationTime: 1_000,
        cpu: { percentCPUUsage: 1.5, idleWakeupsPerSecond: 2 },
        memory: { workingSetSize: 1024, peakWorkingSetSize: 2048 },
      } as unknown as Electron.ProcessMetric;
      let getAppMetricsCalls = 0;
      let recordedMetricBatches = 0;
      const appListeners = new Map<string, (...args: unknown[]) => void>();
      const layer = DesktopTelemetryPublisher.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ElectronApp.ElectronApp, {
              metadata: Effect.die("unused"),
              name: Effect.succeed("CheCode"),
              systemLocale: Effect.succeed("en-US"),
              preferredSystemLanguages: Effect.succeed(["en-US"]),
              whenReady: Effect.void,
              requestSingleInstanceLock: Effect.succeed(true),
              quit: Effect.void,
              exit: () => Effect.void,
              relaunch: () => Effect.void,
              setPath: () => Effect.void,
              setName: () => Effect.void,
              setAboutPanelOptions: () => Effect.void,
              setAppUserModelId: () => Effect.void,
              getAppMetrics: Effect.sync(() => {
                getAppMetricsCalls += 1;
                return [fakeMetric];
              }),
              setAsDefaultProtocolClient: () => Effect.succeed(true),
              setDesktopName: () => Effect.void,
              setDockIcon: () => Effect.void,
              appendCommandLineSwitch: () => Effect.void,
              removeCommandLineSwitch: () => Effect.void,
              onBeforeQuitForUpdate: () => Effect.void,
              on: (eventName, listener) =>
                Effect.sync(() => {
                  appListeners.set(eventName, listener as unknown as (...args: unknown[]) => void);
                }),
            } satisfies ElectronApp.ElectronApp["Service"]),
            Layer.succeed(ElectronPowerMonitor.ElectronPowerMonitor, {
              getSystemIdleTime: Effect.succeed(0),
              getSystemIdleState: () => Effect.succeed("active"),
              isOnBatteryPower: Effect.succeed(false),
              getCurrentThermalState: Effect.succeed("nominal"),
              onSimpleEvent: () => Effect.void,
              onThermalStateChange: () => Effect.void,
              onSpeedLimitChange: () => Effect.void,
            } satisfies ElectronPowerMonitor.ElectronPowerMonitor["Service"]),
            Layer.succeed(DesktopRendererHistory.DesktopRendererHistory, {
              register: () => Effect.void,
              recordMetrics: () =>
                Effect.sync(() => {
                  recordedMetricBatches += 1;
                }),
              shutdown: Effect.void,
            } satisfies DesktopRendererHistory.DesktopRendererHistory["Service"]),
            Layer.effect(
              DesktopShellEnvironment.DesktopShellEnvironment,
              Effect.gen(function* () {
                const discovered = yield* Ref.make(true);
                const updates = yield* PubSub.unbounded<DesktopShellEnvironmentSnapshot>();
                return {
                  installIntoProcess: Ref.get(discovered),
                  awaitDiscovery: Ref.get(discovered),
                  awaitUserShellDiscovery: Ref.get(discovered),
                  discoveryFinished: Ref.get(discovered),
                  updates: Stream.fromPubSub(updates),
                };
              }),
            ),
          ),
        ),
      );

      return Effect.gen(function* () {
        const publisher = yield* DesktopTelemetryPublisher.DesktopTelemetryPublisher;
        // Immediately after ready (t=0), initial sample is deferred by 5s.
        yield* Effect.yieldNow;
        assert.equal(getAppMetricsCalls, 0);
        assert.isTrue(Option.isNone(yield* publisher.latest));

        // At t=5s, initial baseline sample runs once.
        yield* TestClock.adjust(Duration.seconds(5));
        assert.equal(getAppMetricsCalls, 1);
        assert.equal(recordedMetricBatches, 1);
        const first = yield* publisher.latest;
        assert(Option.isSome(first));
        assert.equal(first.value.sequence, 1);

        // Over the next 2 minutes of 30s active intervals without diagnostics demand,
        // power snapshots still publish but getAppMetrics is skipped.
        yield* TestClock.adjust(Duration.seconds(30));
        yield* TestClock.adjust(Duration.seconds(30));
        yield* TestClock.adjust(Duration.seconds(30));
        assert.equal(getAppMetricsCalls, 1);
        const afterIdleTicks = yield* publisher.latest;
        assert(Option.isSome(afterIdleTicks));
        assert.isAbove(afterIdleTicks.value.sequence, 1);

        // At 180s after the first sample (another 90s), steady-state cadence runs getAppMetrics once.
        yield* TestClock.adjust(Duration.seconds(90));
        assert.equal(getAppMetricsCalls, 2);

        // A render-process-gone crash triggers getAppMetrics immediately even with demand off.
        appListeners.get("render-process-gone")?.();
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        assert.equal(getAppMetricsCalls, 3);

        // Enabling diagnostics demand samples getAppMetrics immediately and populates electronProcesses.
        yield* publisher.handleControlForSource("source-1", {
          version: 1,
          type: "setDiagnosticsDemand",
          enabled: true,
        });
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(1));
        assert.isAtLeast(getAppMetricsCalls, 4);
        const demanded = yield* publisher.latest;
        assert(Option.isSome(demanded));
        assert.equal(demanded.value.electronProcesses.length, 1);
      }).pipe(Effect.scoped, Effect.provide(layer));
    },
  );
});

describe("DesktopRendererHistory", () => {
  it.effect("rotates retained incident history within three 256 kib files", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "che-renderer-rotation-",
      });
      const filePath = `${directory}/renderer-history.ndjson`;
      const maxBytes = 256 * 1_024;
      const encodeSeed = Schema.encodeEffect(
        Schema.fromJsonString(Schema.Struct({ seed: Schema.String })),
      );
      for (const [suffix, seed] of [
        ["", "current"],
        [".1", "previous"],
        [".2", "expired"],
        [".3", "overflow"],
      ] as const) {
        const encodedSeed = yield* encodeSeed({ seed });
        yield* fileSystem.writeFileString(
          `${filePath}${suffix}`,
          `${encodedSeed.padEnd(maxBytes - 1, " ")}\n`,
        );
      }
      const written = yield* Deferred.make<void>();
      const layerFile = Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        writeFile: (target, bytes, options) =>
          fileSystem
            .writeFile(target, bytes, options)
            .pipe(Effect.tap(() => Deferred.succeed(written, undefined))),
      });
      const layer = DesktopRendererHistory.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(
              DesktopEnvironment.DesktopEnvironment,
              DesktopEnvironment.DesktopEnvironment.of({
                logDir: directory,
              } as DesktopEnvironment.DesktopEnvironment["Service"]),
            ),
            layerFile,
          ),
        ),
      );
      const renderer = Object.assign(new NodeEvents.EventEmitter(), {
        id: 7,
        getOSProcessId: () => 9_001,
        isDestroyed: () => false,
      });
      yield* Effect.gen(function* () {
        const history = yield* DesktopRendererHistory.DesktopRendererHistory;
        yield* history.register(renderer as unknown as Electron.WebContents, {
          surface: "preview",
          tabId: "t".repeat(1_000),
        });
        yield* Deferred.await(written);
      }).pipe(Effect.provide(layer));
      assert.deepEqual((yield* fileSystem.readDirectory(directory)).sort(), [
        "renderer-history.ndjson",
        "renderer-history.ndjson.1",
        "renderer-history.ndjson.2",
      ]);
      let totalBytes = 0;
      for (const suffix of ["", ".1", ".2"]) {
        const size = Number((yield* fileSystem.stat(`${filePath}${suffix}`)).size);
        assert.isAtMost(size, maxBytes);
        totalBytes += size;
      }
      assert.isAtMost(totalBytes, 3 * maxBytes);
      assert.include(yield* fileSystem.readFileString(`${filePath}.1`), '"seed":"current"');
      assert.include(yield* fileSystem.readFileString(`${filePath}.2`), '"seed":"previous"');
      const current = yield* fileSystem.readFileString(filePath);
      assert.include(current, `"tabId":"${"t".repeat(128)}"`);
      assert.notInclude(current, "t".repeat(129));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
