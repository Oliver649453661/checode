import { expect, it } from "@effect/vitest";
import type { DesktopHostTelemetrySnapshot, ResourceMonitorSnapshotEvent } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "../resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "../resourceTelemetry/ResourceAttribution.ts";
import * as ResourceTelemetry from "../resourceTelemetry/ResourceTelemetry.ts";
import * as ProcessDiagnostics from "./ProcessDiagnostics.ts";

const CHILD_PID = 2_000_000_000;

function makeNativeSnapshot(
  processes: ResourceMonitorSnapshotEvent["processes"],
): ResourceMonitorSnapshotEvent {
  return {
    version: 3,
    type: "snapshot",
    sequence: 1,
    sampledAtUnixMs: DateTime.toEpochMillis(DateTime.makeUnsafe("2026-05-05T10:00:00.000Z")),
    collectionDurationMicros: 250,
    scannedProcessCount: processes.length,
    retainedProcessCount: processes.length,
    inaccessibleProcessCount: 0,
    processes,
  };
}

function layerTelemetryFor(
  snapshot: ResourceMonitorSnapshotEvent,
  desktopSnapshot: DesktopHostTelemetrySnapshot,
) {
  const layerNative = NativeTelemetryClient.layerTest({
    sampleNow: Effect.succeed({ generation: 0, snapshot }),
    health: Effect.succeed({
      status: "healthy",
      hello: Option.none(),
      lastSampleAt: Option.some(DateTime.makeUnsafe(snapshot.sampledAtUnixMs)),
      lastError: Option.none(),
      restartCount: 0,
      sampleIntervalMs: 1_000,
    }),
  });
  const layerDesktop = DesktopTelemetryReceiver.layerTest({
    latest: Effect.succeedSome(desktopSnapshot),
    health: Effect.succeed({
      status: "healthy",
      lastSampleAt: Option.some(DateTime.makeUnsafe(desktopSnapshot.sampledAtUnixMs)),
      lastError: Option.none(),
    }),
  });
  return ResourceTelemetry.layer.pipe(
    Layer.provide(Layer.mergeAll(layerNative, layerDesktop, ResourceAttribution.layer)),
  );
}

it.effect("refuses a reused PID and excludes the desktop process from signal targets", () =>
  Effect.gen(function* () {
    const sampledAtUnixMs = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-05-05T10:00:00.000Z"));
    const snapshot = makeNativeSnapshot([
      {
        pid: CHILD_PID,
        ppid: 1,
        startTimeMs: 2_000,
        runTimeMs: 4_000,
        name: "electron",
        command: "electron",
        status: "Running",
        cpuPercent: 1.5,
        cpuTimeMs: 60,
        residentBytes: 2_048,
        virtualBytes: 4_096,
        ioReadBytes: 300,
        ioWriteBytes: 400,
        ioSemantics: "storage",
      },
    ]);
    const sampledAt = DateTime.makeUnsafe(sampledAtUnixMs);
    const layerTelemetry = layerTelemetryFor(snapshot, {
      version: 1,
      type: "desktopTelemetry",
      sequence: 1,
      sampledAtUnixMs,
      electronPid: CHILD_PID,
      power: {
        source: "electron-main",
        idle: "false",
        idleSeconds: 0,
        locked: "false",
        suspended: false,
        onBattery: "false",
        lowPowerMode: "unknown",
        thermalState: "nominal",
        stale: false,
        updatedAt: sampledAt,
      },
      speedLimitPercent: Option.none(),
      electronProcesses: [
        {
          pid: CHILD_PID,
          creationTimeMs: 2_000,
          type: "Browser",
          name: "electron",
          cpuPercent: 1.5,
          idleWakeupsPerSecond: 0,
          workingSetBytes: 2_048,
          peakWorkingSetBytes: 2_048,
        },
      ],
    });
    const layer = ProcessDiagnostics.layer.pipe(Layer.provide(layerTelemetry));
    yield* Effect.gen(function* () {
      const service = yield* ProcessDiagnostics.ProcessDiagnostics;
      const signal = (startTimeMs: number) =>
        service.signal({ pid: CHILD_PID, startTimeMs, signal: "SIGINT" });
      const stale = yield* signal(1000);
      expect(stale.signaled).toBe(false);
      expect(Option.getOrThrow(stale.message)).toContain("no longer matches");
      const desktop = yield* signal(2000);
      expect(desktop.signaled).toBe(false);
      expect(Option.getOrThrow(desktop.message)).toContain("not a signalable");
      expect((yield* service.read).processes).toEqual([]);
    }).pipe(Effect.provide(layer));
  }),
);
