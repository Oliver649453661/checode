import { assert, describe, it, vi } from "vite-plus/test";

import { makeRegionSnapShotPool, type RegionSnapShotProcess } from "./RegionSnapShot.ts";
import {
  makeSnapShotAccessibilityProcessPool,
  type AccessibilityProcess,
} from "./SnapShotAccessibilityProcess.ts";
import type { SnapShotAccessibilityRequest } from "./SnapShotAccessibility.ts";

const sampleAccessibilityRequest: SnapShotAccessibilityRequest = {
  active: {
    title: "Editor",
    bounds: { x: 0, y: 0, width: 100, height: 100 },
    owner: { processId: 1234 },
  },
  platform: "win32",
  sourceTitle: "Editor",
  imageSize: { width: 100, height: 100 },
};

describe("SnapShot process pools lazy spawn and idle TTL", () => {
  it("lazily spawns SnapShotAccessibilityProcessPool on read and retires standby after idle TTL", async () => {
    vi.useFakeTimers();
    try {
      const spawned: Array<{ closed: boolean }> = [];
      const pool = makeSnapShotAccessibilityProcessPool("fake-a11y.cjs", {
        idleTtlMs: 60_000,
        start: (): AccessibilityProcess => {
          const state = { closed: false };
          spawned.push(state);
          return {
            get alive() {
              return !state.closed;
            },
            read: () => ({
              started: Promise.resolve(),
              result: Promise.resolve(undefined),
            }),
            close: () => {
              state.closed = true;
            },
          };
        },
      });

      // Zero child processes spawned at construction.
      assert.equal(spawned.length, 0);

      // First read spawns worker[0] for request and warms standby worker[1].
      await pool.read(sampleAccessibilityRequest).result;
      assert.equal(spawned.length, 2);
      assert.isFalse(spawned[1]!.closed);

      // After 60s idle TTL, standby worker[1] exits cleanly.
      await vi.advanceTimersByTimeAsync(60_000);
      assert.isTrue(spawned[1]!.closed);

      // Next read spawns lazily again.
      await pool.read(sampleAccessibilityRequest).result;
      assert.equal(spawned.length, 4);
      pool.close();
      assert.isTrue(spawned[3]!.closed);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lazily spawns RegionSnapShotPool on capture and retires standby after idle TTL", async () => {
    vi.useFakeTimers();
    try {
      const spawned: Array<{ closed: boolean }> = [];
      const pool = makeRegionSnapShotPool(
        "fake-region.cjs",
        (): RegionSnapShotProcess => {
          const state = { closed: false };
          spawned.push(state);
          return {
            get alive() {
              return !state.closed;
            },
            capture: async () => {
              state.closed = true;
              return { width: 10, height: 10, png: Buffer.from([1]) };
            },
            close: () => {
              state.closed = true;
            },
          };
        },
        { idleTtlMs: 60_000 },
      );

      // Zero child processes spawned at construction.
      assert.equal(spawned.length, 0);

      // First capture uses worker[0] and warms standby worker[1].
      const result = await pool.capture({ x: 0, y: 0, width: 10, height: 10 });
      assert.equal(result.width, 10);
      assert.equal(spawned.length, 2);
      assert.isFalse(spawned[1]!.closed);

      // After 60s idle TTL, standby worker[1] is closed.
      await vi.advanceTimersByTimeAsync(60_000);
      assert.isTrue(spawned[1]!.closed);

      // Next capture spawns fresh worker lazily.
      await pool.capture({ x: 0, y: 0, width: 10, height: 10 });
      assert.equal(spawned.length, 4);
      pool.close();
      assert.isTrue(spawned[3]!.closed);
    } finally {
      vi.useRealTimers();
    }
  });
});
