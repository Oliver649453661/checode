import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as HostResources from "./HostResources.ts";
import * as NativeTelemetryClient from "./NativeTelemetryClient.ts";
const GiB = 1024 ** 3;
describe("host mount parsers", () => {
  it("parses Linux mountinfo, filtering pseudo/boot/loop mounts and deduplicating bind, btrfs, and WSL mounts", () => {
    const mountInfo = [
      "34 48 0:30 / /run rw,nosuid - tmpfs tmpfs rw",
      "48 1 252:0 / / rw,relatime - ext4 /dev/mapper/ubuntu--vg-root rw",
      "54 48 259:2 / /boot rw,relatime - ext4 /dev/nvme0n1p2 rw",
      "60 48 7:0 / /snap/core/1 ro,nodev - squashfs /dev/loop0 ro",
      "62 48 8:16 / /mnt/readonly ro,relatime - ext4 /dev/sdb1 ro",
      "67 48 252:4 / /work rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "395 48 252:4 /.che /home/theo/.che rw,noatime - xfs /dev/mapper/ubuntu--vg-work rw",
      "410 48 0:45 / /run/media/theo/My\\040Drive rw,relatime - exfat /dev/sdc1 rw",
      "420 48 0:51 /@ /mnt/btrfs rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "421 48 0:52 /@home /mnt/btrfs/home rw,relatime - btrfs /dev/nvme1n1p1 rw",
      "430 48 0:60 / /tank/projects rw,noatime - zfs tank/projects rw",
      "440 48 0:70 / /mnt/c rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
      "441 48 0:70 /Users /mnt/win-users rw,noatime - 9p drvfs rw,aname=drvfs;path=C:\\;symlinkroot=/mnt/",
    ].join("\n");

    expect(
      HostResources.parseLinuxMounts(mountInfo, ["/home/theo/.che", "/home/theo/.che/worktrees"]),
    ).toEqual([
      { mount: "/", isCheStorage: false },
      { mount: "/work", isCheStorage: true },
      { mount: "/run/media/theo/My Drive", isCheStorage: false },
      { mount: "/mnt/btrfs", isCheStorage: false },
      { mount: "/mnt/c", isCheStorage: false },
    ]);
  });

  it("parses macOS mount output, collapsing APFS containers and ignoring nobrowse/network mounts", () => {
    const mountOutput = [
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "devfs on /dev (devfs, local, nobrowse)",
      "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect, root data)",
      "/dev/disk3s7 on /Volumes/SharedPool (apfs, local, journaled)",
      "/dev/disk5s1 on /Volumes/Samsung T7 (apfs, local, nodev, nosuid, journaled)",
      "/dev/disk7s1 on /Volumes/Firefox (apfs, local, nodev, nosuid, read-only, noowners)",
      "//user@nas/share on /Volumes/NAS (smbfs, nodev, nosuid, mounted by user)",
    ].join("\n");

    expect(
      HostResources.parseDarwinMounts(mountOutput, [
        "/System/Volumes/Data/Users/theo/.che",
        "/Volumes/Samsung T7/worktrees",
      ]),
    ).toEqual([
      { mount: "/", isCheStorage: true },
      { mount: "/Volumes/Samsung T7", label: "Samsung T7", isCheStorage: true },
    ]);
  });
});

const quiet: HostResources.PressureSample = {
  memorySome: 0,
  memoryFull: 0,
  agentsMemoryFull: 0,
  memoryAvailableShare: 0.6,
  darwinMemoryLevel: null,
  cpuSome: 0,
  ioFull: 0,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: 500 * GiB,
  diskTotalBytes: 1000 * GiB,
};
const unread: HostResources.PressureSample = {
  memorySome: null,
  memoryFull: null,
  agentsMemoryFull: null,
  memoryAvailableShare: null,
  darwinMemoryLevel: null,
  cpuSome: null,
  ioFull: null,
  loadPerCpu: null,
  cpuIdle: null,
  diskFreeBytes: null,
  diskTotalBytes: null,
};
const levels = (overrides: Partial<HostResources.PressureLevels>) => ({
  ...HostResources.CALM,
  ...overrides,
});

describe("pressure levels", () => {
  it.each([
    {
      name: "throttled agents, as in the 4 h freeze",
      previous: {},
      sample: { ...quiet, memorySome: 30, memoryFull: 3, agentsMemoryFull: 85 },
      expected: { memory: "severe" },
    },
    {
      name: "a load average three times the CPUs, without PSI",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.02 },
      expected: { cpu: "severe" },
    },
    {
      name: "a load average three times the CPUs while they sit mostly idle",
      previous: {},
      sample: { ...unread, loadPerCpu: 3.2, cpuIdle: 0.85 },
      expected: {},
    },
    {
      name: "a sample where nothing could be read",
      previous: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
      sample: unread,
      expected: { memory: "severe", cpu: "elevated", io: "elevated", disk: "severe" },
    },
  ] as const)("reads $name", ({ previous, sample, expected }) => {
    expect(HostResources.nextPressureLevels(levels(previous), sample)).toEqual(levels(expected));
  });

  it("does not say memory is slowing agents while only a job outside Che stalls at its own limit", () => {
    // Host-wide `full` tracks one cgroup throttled at its own limit while the agents never wait.
    const sample = { ...quiet, memorySome: 35, memoryFull: 33, agentsMemoryFull: 0 };
    expect(HostResources.nextPressureLevels(levels({}), sample).memory).not.toBe("severe");
  });

  it("does not call the CPU overloaded while only a job outside Che waits on its own cpu.max", () => {
    // Host CPU PSI counts tasks held back by one cgroup's quota while most cores sit idle.
    const capped = { ...quiet, cpuSome: 59.5, cpuIdle: 0.78 };
    expect(HostResources.nextPressureLevels(levels({}), capped).cpu).toBe("none");
    expect(HostResources.nextPressureLevels(levels({ cpu: "severe" }), capped).cpu).toBe("none");
  });
});

const makeCpuLayer = (stats: string, cgroup?: ReadonlyArray<number>) => {
  let [si, ci] = [0, 0];
  const files: Record<string, () => string> = {
    "/proc/self/status": () => "Cpus_allowed_list:\t0-1\n",
    "/proc/meminfo": () => "MemAvailable: 2048 kB\n",
    "/proc/stat": () => {
      const [b, i] = (stats.split(" ")[si++] ?? "40/20").split("/");
      return `cpu0 ${b} 0 0 ${i} 0 0 0 0\ncpu1 ${b} 0 0 ${i} 0 0 0 0\n`;
    },
    ...(cgroup && {
      "/proc/self/cgroup": () => "0::/server\n",
      "/sys/fs/cgroup/server/cpu.max": () => "100000 100000\n",
      "/sys/fs/cgroup/server/cpu.stat": () => `usage_usec ${cgroup[ci++] ?? cgroup.at(-1)!}\n`,
    }),
  };
  const cfg = ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "che-host-res-" });
  const deps = Layer.mergeAll(
    NodeServices.layer,
    FileSystem.layerNoop({ readFileString: (p) => Effect.succeed(files[p]?.() ?? "") }),
    Layer.succeed(HostProcess.Platform, "linux"),
    cfg.pipe(Layer.provide(NodeServices.layer)),
    NativeTelemetryClient.layerTest(),
  );
  return { layer: HostResources.layer.pipe(Layer.provide(deps)), reads: () => si };
};

it.effect("reuses CPU in [200ms, 30s] and falls back to 200ms on cold/stale/reset/cgroup", () =>
  Effect.gen(function* () {
    const read = HostResources.HostResources.use((h) => h.read);
    const slow = Effect.gen(function* () {
      const f = yield* read.pipe(Effect.forkChild({ startImmediately: true }));
      expect(f.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("200 millis");
      return yield* Fiber.join(f);
    });
    const host = makeCpuLayer("100/300 150/350 225/375 500/500 520/580 10/10 40/20");
    yield* Effect.gen(function* () {
      expect((yield* slow).cpuUtilization).toBeCloseTo(0.5);
      yield* TestClock.adjust("6 seconds");
      expect([yield* read, host.reads()]).toMatchObject([
        { sampledAt: 6200, cpuUtilization: 0.75 },
        3,
      ]);
      yield* TestClock.adjust("31 seconds");
      expect((yield* slow).cpuUtilization).toBeCloseTo(0.2);
      yield* TestClock.adjust("6 seconds");
      expect([(yield* slow).cpuUtilization, host.reads()]).toEqual([0.75, 7]);
    }).pipe(Effect.provide(host.layer));
    const u = [1e6, 1.1e6, 2.6e6, 5e5, 6e5];
    const cg = makeCpuLayer("100/900 110/990 200/1900 210/1990 220/2080", u);
    yield* Effect.gen(function* () {
      expect(yield* slow).toMatchObject({ cpuCount: 1, cpuUtilization: 0.5 });
      yield* TestClock.adjust("6 seconds");
      expect([(yield* read).cpuUtilization, cg.reads()]).toEqual([0.25, 3]);
      yield* TestClock.adjust("6 seconds");
      expect([(yield* slow).cpuUtilization, cg.reads()]).toEqual([0.5, 5]);
    }).pipe(Effect.provide(cg.layer));
  }),
);
