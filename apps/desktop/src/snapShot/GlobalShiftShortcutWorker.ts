// @effect-diagnostics globalTimers:off -- A plain Node child; shutdown watchdog runs outside Effect fibers.
// @effect-diagnostics nodeBuiltinImport:off -- Uses a dedicated worker thread for blocking Win32 GetMessageW affinity.
import * as NodeWorkerThreads from "node:worker_threads";

import { SNAP_SHOT_MODIFIERS, type SnapShotModifier } from "@cheche/contracts";

import { WINDOWS_MODIFIER_PAIR_VIRTUAL_KEYS } from "./snapShot.ts";

const MODIFIER_VIRTUAL_KEYS = new Set([
  0x10,
  0x11,
  0x12,
  0xff,
  ...Object.values(WINDOWS_MODIFIER_PAIR_VIRTUAL_KEYS).flat(),
]);

const HWND_MESSAGE = -3;
const RIDEV_INPUTSINK = 0x100;
const WM_QUIT = 0x0012;
const WM_INPUT = 0x00ff;
const RID_INPUT = 0x10000003;
const RIM_TYPEKEYBOARD = 1;
const RI_KEY_BREAK = 1;
const RI_KEY_E0 = 2;
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LSHIFT = 0xa0;
const VK_RSHIFT = 0xa1;
const VK_LCONTROL = 0xa2;
const VK_RCONTROL = 0xa3;
const VK_LMENU = 0xa4;
const VK_RMENU = 0xa5;
const SCANCODE_RSHIFT = 0x36;
// x64/arm64 layouts: MSG is 48 bytes (message at 8, lParam at 24), RAWINPUTHEADER is 24.
const MSG_SIZE = 48;
const RAW_INPUT_HEADER_SIZE = 24;

export interface RawKeyboardEvent {
  readonly virtualKey: number;
  readonly makeCode: number;
  readonly flags: number;
}

/** Resolves generic Win32 RAWKEYBOARD modifier virtual keys to left/right virtual key codes. */
export function resolveRawVirtualKey(event: RawKeyboardEvent): number {
  const isE0 = (event.flags & RI_KEY_E0) !== 0;
  if (event.virtualKey === VK_SHIFT) {
    return event.makeCode === SCANCODE_RSHIFT ? VK_RSHIFT : VK_LSHIFT;
  }
  if (event.virtualKey === VK_CONTROL) {
    return isE0 ? VK_RCONTROL : VK_LCONTROL;
  }
  if (event.virtualKey === VK_MENU) {
    return isE0 ? VK_RMENU : VK_LMENU;
  }
  return event.virtualKey;
}

/** Tracks left+right modifier pair presses from Raw Input without polling timers. */
export function createModifierPairTracker(
  modifier: SnapShotModifier,
  verifyKeyDown?: (virtualKey: number) => boolean,
): (event: RawKeyboardEvent) => boolean {
  const [left, right] = WINDOWS_MODIFIER_PAIR_VIRTUAL_KEYS[modifier];
  let leftDown = false;
  let rightDown = false;
  let active = false;
  // A key typed since the pair was last fully up means the overlap came from typing (rolled
  // Shifts for consecutive capitals), not a deliberate press, so it does not trigger.
  let typed = false;

  return (event) => {
    if (event.virtualKey === 0xff) return false;
    const resolved = resolveRawVirtualKey(event);
    const isUp = (event.flags & RI_KEY_BREAK) !== 0;
    if (resolved === left) {
      leftDown = !isUp;
    } else if (resolved === right) {
      rightDown = !isUp;
    } else if (!isUp && !MODIFIER_VIRTUAL_KEYS.has(resolved)) {
      typed = true;
    }

    let pressed = leftDown && rightDown;
    // Re-sync with OS state only on candidate chord fire to recover from UAC/lock-screen missed key-ups.
    if (pressed && !active && !typed && verifyKeyDown) {
      leftDown = verifyKeyDown(left);
      rightDown = verifyKeyDown(right);
      pressed = leftDown && rightDown;
    }
    const shouldTrigger = pressed && !active && !typed;
    active = pressed;
    if (!leftDown && !rightDown) typed = false;
    return shouldTrigger;
  };
}

type WorkerControlMessage =
  | { readonly type: "ready"; readonly threadId: number }
  | { readonly type: "trigger" }
  | { readonly type: "error"; readonly message: string };

async function runMessageLoopWorker(modifier: SnapShotModifier): Promise<void> {
  const parentPort = NodeWorkerThreads.parentPort;
  if (!parentPort) return;
  const koffi = await import("koffi");
  const kernel32 = koffi.load("kernel32.dll");
  const user32 = koffi.load("user32.dll");

  const getCurrentThreadId = kernel32.func("__stdcall", "GetCurrentThreadId", "uint32", []);
  const createWindowExW = user32.func("__stdcall", "CreateWindowExW", "uintptr_t", [
    "uint32",
    "str16",
    "void *",
    "uint32",
    "int32",
    "int32",
    "int32",
    "int32",
    "intptr_t",
    "void *",
    "void *",
    "void *",
  ]);
  const destroyWindow = user32.func("__stdcall", "DestroyWindow", "int32", ["uintptr_t"]);
  const registerRawInputDevices = user32.func("__stdcall", "RegisterRawInputDevices", "int32", [
    "void *",
    "uint32",
    "uint32",
  ]);
  const getMessageW = user32.func("__stdcall", "GetMessageW", "int32", [
    "void *",
    "uintptr_t",
    "uint32",
    "uint32",
  ]);
  const dispatchMessageW = user32.func("__stdcall", "DispatchMessageW", "intptr_t", ["void *"]);
  const getRawInputData = user32.func("__stdcall", "GetRawInputData", "uint32", [
    "uintptr_t",
    "uint32",
    "void *",
    "void *",
    "uint32",
  ]);
  const getAsyncKeyState = user32.func("__stdcall", "GetAsyncKeyState", "int16", ["int32"]);

  const threadId = Number(getCurrentThreadId());
  const window = BigInt(
    createWindowExW(0, "STATIC", null, 0, 0, 0, 0, 0, HWND_MESSAGE, null, null, null),
  );
  if (window === 0n) throw new Error("CreateWindowExW failed");

  try {
    const device = Buffer.alloc(16);
    device.writeUInt16LE(0x01, 0);
    device.writeUInt16LE(0x06, 2);
    device.writeUInt32LE(RIDEV_INPUTSINK, 4);
    device.writeBigUInt64LE(window, 8);
    if (Number(registerRawInputDevices(device, 1, device.byteLength)) === 0) {
      throw new Error("RegisterRawInputDevices failed");
    }

    const onRawKey = createModifierPairTracker(
      modifier,
      (virtualKey) => (Number(getAsyncKeyState(virtualKey)) & 0x8000) !== 0,
    );
    const message = Buffer.alloc(MSG_SIZE);
    const input = Buffer.alloc(64);
    const inputSize = Buffer.alloc(4);

    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    parentPort.postMessage({ type: "ready", threadId } satisfies WorkerControlMessage);

    // Blocking kernel wait: 0 Hz wakeups while idle; wakes on WM_INPUT or PostThreadMessageW(WM_QUIT).
    while (Number(getMessageW(message, 0n, 0, 0)) > 0) {
      const messageId = message.readUInt32LE(8);
      if (messageId !== WM_INPUT) {
        dispatchMessageW(message);
        continue;
      }
      inputSize.writeUInt32LE(input.byteLength, 0);
      const read = Number(
        getRawInputData(
          message.readBigUInt64LE(24),
          RID_INPUT,
          input,
          inputSize,
          RAW_INPUT_HEADER_SIZE,
        ),
      );
      if (read === 0xffffffff || input.readUInt32LE(0) !== RIM_TYPEKEYBOARD) continue;
      const makeCode = input.readUInt16LE(RAW_INPUT_HEADER_SIZE);
      const flags = input.readUInt16LE(RAW_INPUT_HEADER_SIZE + 2);
      const virtualKey = input.readUInt16LE(RAW_INPUT_HEADER_SIZE + 6);
      if (onRawKey({ virtualKey, makeCode, flags })) {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
        parentPort.postMessage({ type: "trigger" } satisfies WorkerControlMessage);
      }
    }
  } finally {
    destroyWindow(window);
  }
}

async function runMainSupervisor(modifier: SnapShotModifier): Promise<void> {
  const koffi = await import("koffi");
  const user32 = koffi.load("user32.dll");
  const postThreadMessageW = user32.func("__stdcall", "PostThreadMessageW", "int32", [
    "uint32",
    "uint32",
    "uintptr_t",
    "intptr_t",
  ]);

  const workerPath = typeof __filename === "string" ? __filename : process.argv[1]!;
  const worker = new NodeWorkerThreads.Worker(workerPath, {
    workerData: { modifier },
  });

  let workerThreadId: number | undefined;
  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (workerThreadId !== undefined) {
      try {
        postThreadMessageW(workerThreadId, WM_QUIT, 0n, 0n);
      } catch {}
    }
    const forceExit = setTimeout(() => {
      void worker.terminate().finally(() => process.exit(0));
    }, 250);
    forceExit.unref?.();
    worker.once("exit", () => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  };

  worker.on("message", (rawMessage: WorkerControlMessage) => {
    if (shuttingDown) return;
    if (rawMessage.type === "ready") {
      workerThreadId = rawMessage.threadId;
      process.send?.("ready");
    } else if (rawMessage.type === "trigger") {
      try {
        process.send?.("trigger");
      } catch {}
    } else if (rawMessage.type === "error") {
      process.exit(1);
    }
  });
  worker.once("error", () => {
    if (!shuttingDown) process.exit(1);
  });
  worker.once("exit", (code) => {
    if (!shuttingDown) process.exit(code === 0 ? 0 : 1);
  });

  process.once("disconnect", shutdown);
  process.once("SIGTERM", shutdown);
}

if (!NodeWorkerThreads.isMainThread) {
  const data = NodeWorkerThreads.workerData as { readonly modifier?: string } | undefined;
  if (data?.modifier && (SNAP_SHOT_MODIFIERS as readonly string[]).includes(data.modifier)) {
    void runMessageLoopWorker(data.modifier as SnapShotModifier).catch((error: unknown) => {
      const parentPort = NodeWorkerThreads.parentPort;
      const errorMessage: WorkerControlMessage = {
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      };
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      parentPort?.postMessage(errorMessage);
      process.exit(1);
    });
  }
} else if (!process.env.VITEST) {
  const requested = process.argv[2];
  if (!(SNAP_SHOT_MODIFIERS as readonly string[]).includes(requested ?? "")) {
    process.exit(1);
  }
  void runMainSupervisor(requested as SnapShotModifier).catch(() => process.exit(1));
}
