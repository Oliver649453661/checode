export interface WindowsForegroundApi {
  readonly getCurrentThreadId: () => number;
  readonly getForegroundWindow: () => bigint;
  readonly getWindowClassName: (windowHandle: bigint) => string;
  readonly getWindowThreadId: (windowHandle: bigint) => number;
  readonly getWindowThreadAndProcessId: (windowHandle: bigint) => {
    readonly threadId: number;
    readonly processId: number;
  };
  readonly getWindowText: (windowHandle: bigint) => string;
  readonly getWindowRect: (
    windowHandle: bigint,
  ) =>
    | { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
    | undefined;
  readonly getProcessImagePath: (processId: number) => string;
  readonly isKeyDown: (virtualKey: number) => boolean;
  readonly attachThreadInput: (
    sourceThreadId: number,
    targetThreadId: number,
    attach: boolean,
  ) => boolean;
  readonly setForegroundWindow: (windowHandle: bigint) => boolean;
}

const WINDOWS_SHELL_HOSTED_WINDOW_CLASSES = new Set(["ApplicationFrameWindow"]);

function nativeWindowHandle(buffer: Buffer): bigint {
  if (buffer.length === 8) return buffer.readBigUInt64LE();
  if (buffer.length === 4) return BigInt(buffer.readUInt32LE());
  throw new Error(`Unsupported Windows window handle size: ${String(buffer.length)} bytes.`);
}

export function activateWindowsForegroundWithApi(
  handleBuffer: Buffer,
  api: WindowsForegroundApi,
): boolean {
  const targetWindow = nativeWindowHandle(handleBuffer);
  const foregroundWindow = api.getForegroundWindow();
  if (targetWindow === foregroundWindow) return true;

  const currentThreadId = api.getCurrentThreadId();
  const foregroundThreadId = foregroundWindow === 0n ? 0 : api.getWindowThreadId(foregroundWindow);
  const shouldAttach =
    currentThreadId !== 0 && foregroundThreadId !== 0 && currentThreadId !== foregroundThreadId;
  const attached = shouldAttach && api.attachThreadInput(currentThreadId, foregroundThreadId, true);

  try {
    return api.setForegroundWindow(targetWindow);
  } finally {
    if (attached) {
      api.attachThreadInput(currentThreadId, foregroundThreadId, false);
    }
  }
}

function isWindowsShellHostedForegroundWithApi(api: WindowsForegroundApi): boolean {
  const foregroundWindow = api.getForegroundWindow();
  return (
    foregroundWindow !== 0n &&
    WINDOWS_SHELL_HOSTED_WINDOW_CLASSES.has(api.getWindowClassName(foregroundWindow))
  );
}

let windowsForegroundApiPromise: Promise<WindowsForegroundApi> | undefined;

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

export function loadWindowsForegroundApi(): Promise<WindowsForegroundApi> {
  if (windowsForegroundApiPromise) return windowsForegroundApiPromise;
  const promise = import("koffi").then((koffi) => {
    const kernel32 = koffi.load("kernel32.dll");
    const user32 = koffi.load("user32.dll");

    const getCurrentThreadId = kernel32.func("__stdcall", "GetCurrentThreadId", "uint32", []);
    const getForegroundWindow = user32.func("__stdcall", "GetForegroundWindow", "uintptr_t", []);
    const getClassNameW = user32.func("__stdcall", "GetClassNameW", "int32", [
      "uintptr_t",
      "void *",
      "int32",
    ]);
    const getWindowThreadProcessId = user32.func(
      "__stdcall",
      "GetWindowThreadProcessId",
      "uint32",
      ["uintptr_t", "void *"],
    );
    const getWindowTextW = user32.func("__stdcall", "GetWindowTextW", "int32", [
      "uintptr_t",
      "void *",
      "int32",
    ]);
    const getWindowRect = user32.func("__stdcall", "GetWindowRect", "int32", [
      "uintptr_t",
      "void *",
    ]);
    const openProcess = kernel32.func("__stdcall", "OpenProcess", "uintptr_t", [
      "uint32",
      "int32",
      "uint32",
    ]);
    const queryFullProcessImageNameW = kernel32.func(
      "__stdcall",
      "QueryFullProcessImageNameW",
      "int32",
      ["uintptr_t", "uint32", "void *", "void *"],
    );
    const closeHandle = kernel32.func("__stdcall", "CloseHandle", "int32", ["uintptr_t"]);
    const getAsyncKeyState = user32.func("__stdcall", "GetAsyncKeyState", "int16", ["int32"]);
    const attachThreadInput = user32.func("__stdcall", "AttachThreadInput", "int32", [
      "uint32",
      "uint32",
      "int32",
    ]);
    const setForegroundWindow = user32.func("__stdcall", "SetForegroundWindow", "int32", [
      "uintptr_t",
    ]);

    // Reuse scratch buffers across synchronous Win32 queries to avoid 64 KB per-call allocations.
    const classNameBuffer = Buffer.alloc(512);
    const pidBuffer = Buffer.alloc(4);
    const windowTextBuffer = Buffer.alloc(2 * 1024);
    const windowRectBuffer = Buffer.alloc(16);
    const processImagePathBuffer = Buffer.alloc(2 * 32_768);
    const processImagePathSize = Buffer.alloc(4);

    return {
      getCurrentThreadId: () => Number(getCurrentThreadId()),
      getForegroundWindow: () => BigInt(getForegroundWindow()),
      getWindowClassName: (windowHandle) => {
        const length = Number(
          getClassNameW(windowHandle, classNameBuffer, classNameBuffer.byteLength / 2),
        );
        return length > 0 ? classNameBuffer.subarray(0, length * 2).toString("utf16le") : "";
      },
      getWindowThreadId: (windowHandle) => Number(getWindowThreadProcessId(windowHandle, null)),
      getWindowThreadAndProcessId: (windowHandle) => {
        pidBuffer.writeUInt32LE(0, 0);
        const threadId = Number(getWindowThreadProcessId(windowHandle, pidBuffer));
        return { threadId, processId: pidBuffer.readUInt32LE(0) };
      },
      getWindowText: (windowHandle) => {
        const length = Number(
          getWindowTextW(windowHandle, windowTextBuffer, windowTextBuffer.byteLength / 2),
        );
        return length > 0 ? windowTextBuffer.subarray(0, length * 2).toString("utf16le") : "";
      },
      getWindowRect: (windowHandle) => {
        const ok = Number(getWindowRect(windowHandle, windowRectBuffer)) !== 0;
        if (!ok) return undefined;
        const left = windowRectBuffer.readInt32LE(0);
        const top = windowRectBuffer.readInt32LE(4);
        return {
          x: left,
          y: top,
          width: Math.max(0, windowRectBuffer.readInt32LE(8) - left),
          height: Math.max(0, windowRectBuffer.readInt32LE(12) - top),
        };
      },
      getProcessImagePath: (processId) => {
        const handle = BigInt(openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, processId));
        if (handle === 0n) return "";
        try {
          processImagePathSize.writeUInt32LE(processImagePathBuffer.byteLength / 2, 0);
          const ok =
            Number(
              queryFullProcessImageNameW(handle, 0, processImagePathBuffer, processImagePathSize),
            ) !== 0;
          return ok
            ? processImagePathBuffer
                .subarray(0, processImagePathSize.readUInt32LE(0) * 2)
                .toString("utf16le")
            : "";
        } finally {
          closeHandle(handle);
        }
      },
      isKeyDown: (virtualKey) => (Number(getAsyncKeyState(virtualKey)) & 0x8000) !== 0,
      attachThreadInput: (sourceThreadId, targetThreadId, attach) =>
        Number(attachThreadInput(sourceThreadId, targetThreadId, attach ? 1 : 0)) !== 0,
      setForegroundWindow: (windowHandle) => Number(setForegroundWindow(windowHandle)) !== 0,
    } satisfies WindowsForegroundApi;
  });
  const cached = promise.catch((error: unknown) => {
    if (windowsForegroundApiPromise === cached) windowsForegroundApiPromise = undefined;
    throw error;
  });
  windowsForegroundApiPromise = cached;
  return cached;
}

export async function activateWindowsForeground(handleBuffer: Buffer): Promise<void> {
  const api = await loadWindowsForegroundApi();
  if (activateWindowsForegroundWithApi(handleBuffer, api)) return;
  throw new Error("Windows refused to activate the CheCode window.");
}

export async function isWindowsShellHostedForeground(): Promise<boolean> {
  return isWindowsShellHostedForegroundWithApi(await loadWindowsForegroundApi());
}
