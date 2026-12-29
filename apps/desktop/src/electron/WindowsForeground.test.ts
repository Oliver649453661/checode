import * as HostProcess from "@cheche/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import {
  activateWindowsForegroundWithApi,
  loadWindowsForegroundApi,
  type WindowsForegroundApi,
} from "./WindowsForeground.ts";
import {
  startWindowsForegroundFocusThread,
  type WindowsForegroundFocusTarget,
  type WindowsForegroundFocusWorkerHandle,
} from "./WindowsForegroundFocusThread.ts";

function nativeHandle(value: bigint, bytes = 8): Buffer {
  const handle = Buffer.alloc(bytes);
  if (bytes === 8) handle.writeBigUInt64LE(value);
  else handle.writeUInt32LE(Number(value));
  return handle;
}

function makeApi(input: {
  readonly foregroundWindow?: bigint;
  readonly currentThreadId?: number;
  readonly foregroundThreadId?: number;
  readonly attached?: boolean;
  readonly activated?: boolean;
}) {
  return {
    getCurrentThreadId: vi.fn(() => input.currentThreadId ?? 10),
    getForegroundWindow: vi.fn(() => input.foregroundWindow ?? 99n),
    getWindowClassName: vi.fn(() => "Chrome_WidgetWin_1"),
    getWindowThreadId: vi.fn(() => input.foregroundThreadId ?? 20),
    getWindowThreadAndProcessId: vi.fn(() => ({
      threadId: input.foregroundThreadId ?? 20,
      processId: 500,
    })),
    getWindowText: vi.fn(() => ""),
    getWindowRect: vi.fn(() => undefined),
    getProcessImagePath: vi.fn(() => ""),
    isKeyDown: vi.fn(() => false),
    attachThreadInput: vi.fn((_source, _target, attach) =>
      attach ? (input.attached ?? true) : true,
    ),
    setForegroundWindow: vi.fn(() => input.activated ?? true),
  } satisfies WindowsForegroundApi;
}

describe("Windows foreground activation", () => {
  it.each([8])("activates a %i-byte native window handle", (bytes) => {
    const api = makeApi({});
    const handle = nativeHandle(41n, bytes);

    assert.isTrue(activateWindowsForegroundWithApi(handle, api));

    assert.deepEqual(api.attachThreadInput.mock.calls, [
      [10, 20, true],
      [10, 20, false],
    ]);
    assert.deepEqual(api.setForegroundWindow.mock.calls, [[41n]]);
  });
});

const sampleTarget: WindowsForegroundFocusTarget = {
  windowId: 1,
  processId: process.pid,
  title: "CheCode",
  bounds: { x: 0, y: 0, width: 800, height: 600 },
  contentBounds: { x: 0, y: 0, width: 800, height: 600 },
};

describe("WindowsForeground (koffi)", () => {
  if (HostProcess.Platform.defaultValue() === "win32") {
    it("loads Win32 foreground bindings via koffi and reuses scratch buffers across calls", async () => {
      const api = await loadWindowsForegroundApi();
      assert.isAbove(api.getCurrentThreadId(), 0);
      assert.equal(typeof api.getForegroundWindow(), "bigint");
      assert.equal(typeof api.isKeyDown(0x10), "boolean");

      const firstPath = api.getProcessImagePath(process.pid);
      const secondPath = api.getProcessImagePath(process.pid);
      assert.isTrue(firstPath.length > 0);
      assert.equal(secondPath, firstPath);
      assert.equal(api.getProcessImagePath(0), "");
    });
  }
});

describe("WindowsForegroundFocusThread lazy spawn, idle TTL, and timeout recovery", () => {
  it("spawns lazily on demand, retires idle worker after TTL, and respawns cleanly", async () => {
    vi.useFakeTimers();
    try {
      const created: Array<{
        readonly emitMessage: (message: unknown) => void;
        readonly terminate: ReturnType<typeof vi.fn>;
        readonly postMessage: ReturnType<typeof vi.fn>;
      }> = [];

      const thread = startWindowsForegroundFocusThread("fake-worker.cjs", {
        idleTtlMs: 60_000,
        timeoutMs: 1_000,
        createWorker: () => {
          let onMessage: ((message: unknown) => void) | undefined;
          const terminate = vi.fn(async () => 0);
          const postMessage = vi.fn((raw: unknown) => {
            const msg = raw as { readonly type: string; readonly requestId?: number };
            if (msg.type === "prepare" || msg.type === "focus") {
              onMessage?.({ type: "result", requestId: msg.requestId, focused: true });
            }
          });
          const handle: WindowsForegroundFocusWorkerHandle = {
            on: (_event, listener) => {
              onMessage = listener;
            },
            once: () => undefined,
            postMessage,
            terminate,
            unref: () => undefined,
          };
          created.push({
            emitMessage: (message) => onMessage?.(message),
            terminate,
            postMessage,
          });
          return handle;
        },
      });

      // Zero worker spawned before first call.
      assert.equal(created.length, 0);

      const firstPromise = thread.prepare(sampleTarget);
      assert.equal(created.length, 1);
      created[0]!.emitMessage("ready");
      assert.isTrue(await firstPromise);
      assert.equal(created[0]!.terminate.mock.calls.length, 0);

      // Retires after 60s idle TTL.
      await vi.advanceTimersByTimeAsync(60_000);
      assert.equal(created[0]!.terminate.mock.calls.length, 1);

      // Respawns cleanly on next call.
      const secondPromise = thread.focus(sampleTarget);
      assert.equal(created.length, 2);
      created[1]!.emitMessage("ready");
      assert.isTrue(await secondPromise);

      thread.close();
      assert.equal(created[1]!.terminate.mock.calls.length, 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates and replaces a hung worker on timeout", async () => {
    vi.useFakeTimers();
    try {
      const terminates: Array<ReturnType<typeof vi.fn>> = [];
      const thread = startWindowsForegroundFocusThread("fake-worker.cjs", {
        idleTtlMs: 60_000,
        timeoutMs: 1_000,
        createWorker: () => {
          const terminate = vi.fn(async () => 0);
          terminates.push(terminate);
          return {
            on: () => undefined,
            once: () => undefined,
            postMessage: () => undefined,
            terminate,
            unref: () => undefined,
          };
        },
      });

      const hung = thread.focus(sampleTarget);
      await vi.advanceTimersByTimeAsync(1_000);
      assert.isFalse(await hung);
      assert.equal(terminates[0]!.mock.calls.length, 1);
      thread.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
