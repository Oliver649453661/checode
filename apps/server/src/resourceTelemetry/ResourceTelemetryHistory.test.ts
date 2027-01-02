import type {
  DesktopHostTelemetrySnapshot,
  ResourceMonitorProcessSample,
  ResourceMonitorSnapshotEvent,
  ResourceTelemetryHealth,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { buildResourceTelemetryHistory } from "./ResourceTelemetryHistory.ts";

const SERVER_PID = 100;
const ELECTRON_PID = 200;
const CHILD_PID = 300;
const STARTED_AT_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-06-17T12:00:00.000Z"));

function processSample(
  input: Partial<ResourceMonitorProcessSample> &
    Pick<ResourceMonitorProcessSample, "pid" | "ppid" | "startTimeMs">,
): ResourceMonitorProcessSample {
  return {
    runTimeMs: 1_000,
    name: `process-${input.pid}`,
    command: `process-${input.pid}`,
    status: "Running",
    cpuPercent: 0,
    cpuTimeMs: 0,
    residentBytes: 1_024,
    virtualBytes: 2_048,
    ioReadBytes: 0,
    ioWriteBytes: 0,
    ioSemantics: "storage",
    ...input,
  };
}

function snapshot(
  sequence: number,
  sampledAtUnixMs: number,
  childCpuTimeMs: number,
  childWriteBytes: number,
  options?: {
    readonly externalProcesses?: ResourceMonitorSnapshotEvent["externalProcesses"];
  },
): ResourceMonitorSnapshotEvent {
  const processes = [
    processSample({ pid: SERVER_PID, ppid: 1, startTimeMs: 10 }),
    processSample({
      pid: ELECTRON_PID,
      ppid: 1,
      startTimeMs: 20,
      name: "electron",
      command: "electron",
    }),
    processSample({
      pid: CHILD_PID,
      ppid: SERVER_PID,
      startTimeMs: 30,
      name: "codex",
      command: "codex app-server --label example",
      cpuTimeMs: childCpuTimeMs,
      ioWriteBytes: childWriteBytes,
    }),
  ];
  const externalProcesses =
    options && "externalProcesses" in options ? options.externalProcesses : [];
  return {
    version: 3,
    type: "snapshot",
    sequence,
    sampledAtUnixMs,
    collectionDurationMicros: 100,
    scannedProcessCount: processes.length,
    retainedProcessCount: processes.length,
    inaccessibleProcessCount: 0,
    ...(externalProcesses === undefined ? {} : { externalProcesses }),
    processes,
  };
}

const health: ResourceTelemetryHealth = {
  native: {
    status: "healthy",
    lastSampleAt: Option.none(),
    lastError: Option.none(),
  },
  desktop: {
    status: "healthy",
    lastSampleAt: Option.none(),
    lastError: Option.none(),
  },
  sidecarVersion: Option.some("0.1.0"),
  sidecarPid: Option.some(400),
  restartCount: 0,
  collectionDurationMicros: 100,
  scannedProcessCount: 3,
  retainedProcessCount: 3,
  inaccessibleProcessCount: 0,
};

function desktopSnapshot(): DesktopHostTelemetrySnapshot {
  const sampledAt = DateTime.makeUnsafe(STARTED_AT_MS + 1_000);
  return {
    version: 1,
    type: "desktopTelemetry",
    sequence: 1,
    sampledAtUnixMs: STARTED_AT_MS + 1_000,
    electronPid: ELECTRON_PID,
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
        pid: ELECTRON_PID,
        creationTimeMs: 20,
        type: "Browser",
        cpuPercent: 999,
        idleWakeupsPerSecond: 999,
        workingSetBytes: 999_999,
        peakWorkingSetBytes: 999_999,
      },
    ],
  };
}

describe("buildResourceTelemetryHistory", () => {
  it("replays native snapshots on demand without applying current Electron metrics", () => {
    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 2_000),
      windowMs: 10_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.some(400),
      desktopSnapshot: Option.some(desktopSnapshot()),
      snapshots: [
        snapshot(1, STARTED_AT_MS, 100, 1_000, { externalProcesses: undefined }),
        snapshot(2, STARTED_AT_MS + 1_000, 350, 5_000, { externalProcesses: undefined }),
      ],
      health,
    });

    const child = history.topProcesses.find((process) => process.identity.pid === CHILD_PID);
    const electron = history.topProcesses.find((process) => process.identity.pid === ELECTRON_PID);
    expect(child?.sampleCount).toBe(2);
    expect(child).toMatchObject({ name: "codex", command: "codex" });
    expect(child?.cpuTimeMs).toBe(250);
    expect(child?.ioWriteBytes).toBe(4_000);
    expect(electron?.category).toBe("electron-main");
    expect(electron?.currentRssBytes).toBe(1_024);
    expect(history.buckets.reduce((total, bucket) => total + bucket.ioWriteBytes, 0)).toBe(4_000);
  });

  it("recomputes a prorated interior boundary bucket when a sample gap crosses windowStartMs", () => {
    const bucketMs = 10_000;
    const windowMs = 60_000;
    const firstReadAtMs = STARTED_AT_MS + 63_000;
    const secondReadAtMs = STARTED_AT_MS + 68_000;
    // Gap from 5s to 12s crosses the second read's windowStartMs (8s), prorating the [10s, 20s) delta.
    const snapshots = [
      snapshot(1, STARTED_AT_MS + 5_000, 100, 1_000),
      snapshot(2, STARTED_AT_MS + 12_000, 800, 8_000),
      snapshot(3, STARTED_AT_MS + 61_000, 1_000, 10_000),
      snapshot(4, STARTED_AT_MS + 66_000, 1_300, 13_000),
    ];

    const options = {
      windowMs,
      bucketMs,
      sampleIntervalMs: 1_000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      health,
      snapshots,
    };
    const first = buildResourceTelemetryHistory({
      ...options,
      readAt: DateTime.makeUnsafe(firstReadAtMs),
      snapshots: snapshots.slice(0, 3),
    });
    const next = { ...options, readAt: DateTime.makeUnsafe(secondReadAtMs) };
    const fullAtSecond = buildResourceTelemetryHistory(next);
    const delta = buildResourceTelemetryHistory({
      ...next,
      sinceTimestamp: DateTime.toEpochMillis(first.buckets.at(-1)!.startedAt),
    });

    expect(delta.incremental).toBe(true);
    // Leading [8s, 10s), prorated [10s, 20s), and trailing [60s, 68s].
    expect(delta.buckets).toEqual([
      fullAtSecond.buckets[0],
      fullAtSecond.buckets[1],
      fullAtSecond.buckets[fullAtSecond.buckets.length - 1],
    ]);
    // Prorated write delta in [10s, 20s) drops from 7_000 to 4_000.
    expect(first.buckets[1]!.ioWriteBytes).toBe(7_000);
    expect(delta.buckets[1]!.ioWriteBytes).toBe(4_000);
  });
  it("resets stale buckets after losing native history", () => {
    const history = buildResourceTelemetryHistory({
      readAt: DateTime.makeUnsafe(STARTED_AT_MS + 68_000),
      windowMs: 60_000,
      bucketMs: 10_000,
      sinceTimestamp: STARTED_AT_MS + 60_000,
      sampleIntervalMs: 1000,
      serverPid: SERVER_PID,
      sidecarPid: Option.none(),
      desktopSnapshot: Option.none(),
      snapshots: [],
      health,
    });
    expect(history.incremental).toBeUndefined();
    expect(history.buckets.every((bucket) => bucket.ioWriteBytes === 0)).toBe(true);
  });
});
