// @effect-diagnostics globalTimers:off -- The helper timeout and idle TTL run at a worker callback boundary outside any Effect fiber.
// @effect-diagnostics nodeBuiltinImport:off -- This desktop-only helper owns a Node worker.

import * as NodeWorkerThreads from "node:worker_threads";

import type * as Electron from "electron";

const FOCUS_TIMEOUT_MS = 1_000;
const DEFAULT_IDLE_TTL_MS = 60_000;

export type WindowsForegroundFocusTarget = {
  readonly windowId: number;
  readonly processId: number;
  readonly title: string;
  readonly bounds: Electron.Rectangle;
  readonly contentBounds: Electron.Rectangle;
};

export type WindowsForegroundFocusThread = {
  readonly prepare: (target: WindowsForegroundFocusTarget) => Promise<boolean>;
  readonly focus: (target: WindowsForegroundFocusTarget) => Promise<boolean>;
  readonly close: () => void;
};

type FocusRequest = {
  readonly type: "prepare" | "focus";
  readonly requestId: number;
  readonly target: WindowsForegroundFocusTarget;
};

type FocusResult = {
  readonly type: "result";
  readonly requestId: number;
  readonly focused: boolean;
};

export interface WindowsForegroundFocusWorkerHandle {
  readonly on: (event: "message", listener: (message: unknown) => void) => void;
  readonly once: (event: "error" | "exit", listener: () => void) => void;
  readonly postMessage: (message: unknown) => void;
  readonly terminate: () => Promise<number>;
  readonly unref?: () => void;
}

export function startWindowsForegroundFocusThread(
  workerPath: string,
  options?: {
    readonly idleTtlMs?: number;
    readonly timeoutMs?: number;
    readonly createWorker?: (workerPath: string) => WindowsForegroundFocusWorkerHandle;
  },
): WindowsForegroundFocusThread {
  const idleTtlMs = options?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS;
  const timeoutMs = options?.timeoutMs ?? FOCUS_TIMEOUT_MS;
  const createWorker =
    options?.createWorker ?? ((path: string) => new NodeWorkerThreads.Worker(path));

  let worker: WindowsForegroundFocusWorkerHandle | undefined;
  let ready = false;
  let closed = false;
  let nextRequestId = 1;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<
    number,
    {
      readonly request: FocusRequest;
      readonly resolve: (focused: boolean) => void;
      readonly timeout: ReturnType<typeof setTimeout>;
    }
  >();

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const retireIdleWorker = () => {
    idleTimer = undefined;
    if (closed || pending.size > 0 || !worker) return;
    const activeWorker = worker;
    worker = undefined;
    ready = false;
    void activeWorker.terminate();
  };
  const scheduleIdleExit = () => {
    clearIdleTimer();
    if (closed || !worker || pending.size > 0 || idleTtlMs <= 0) return;
    idleTimer = setTimeout(retireIdleWorker, idleTtlMs);
    idleTimer.unref();
  };

  const finish = (requestId: number, focused: boolean) => {
    const request = pending.get(requestId);
    if (!request) return;
    pending.delete(requestId);
    clearTimeout(request.timeout);
    request.resolve(focused);
    if (pending.size === 0) scheduleIdleExit();
  };
  const send = (request: FocusRequest, targetWorker: WindowsForegroundFocusWorkerHandle) => {
    if (!ready || closed || worker !== targetWorker) return;
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
      targetWorker.postMessage(request);
    } catch {
      finish(request.requestId, false);
    }
  };
  const start = (): boolean => {
    if (closed) return false;
    let nextWorker: WindowsForegroundFocusWorkerHandle;
    try {
      nextWorker = createWorker(workerPath);
      nextWorker.unref?.();
    } catch {
      return false;
    }

    worker = nextWorker;
    ready = false;
    const reset = () => {
      if (worker !== nextWorker) return;
      clearIdleTimer();
      worker = undefined;
      ready = false;
      for (const requestId of pending.keys()) finish(requestId, false);
    };
    nextWorker.on("message", (rawMessage) => {
      if (worker !== nextWorker) return;
      if (rawMessage === "ready") {
        ready = true;
        for (const request of pending.values()) send(request.request, nextWorker);
        if (pending.size === 0) scheduleIdleExit();
        return;
      }
      const message = rawMessage as FocusResult;
      if (message.type === "result") finish(message.requestId, message.focused);
    });
    nextWorker.once("error", reset);
    nextWorker.once("exit", reset);
    return true;
  };

  const restart = (timedOutWorker: WindowsForegroundFocusWorkerHandle | undefined) => {
    if (!timedOutWorker || worker !== timedOutWorker) return;
    clearIdleTimer();
    worker = undefined;
    ready = false;
    for (const requestId of pending.keys()) finish(requestId, false);
    void timedOutWorker.terminate();
  };
  const request = (type: FocusRequest["type"], target: WindowsForegroundFocusTarget) =>
    new Promise<boolean>((resolve) => {
      clearIdleTimer();
      if (closed || (!worker && !start())) {
        resolve(false);
        return;
      }
      const requestId = nextRequestId++;
      const focusRequest = { type, requestId, target } satisfies FocusRequest;
      const requestWorker = worker!;
      const timeout = setTimeout(() => {
        finish(requestId, false);
        restart(requestWorker);
      }, timeoutMs);
      timeout.unref();
      pending.set(requestId, { request: focusRequest, resolve, timeout });
      send(focusRequest, requestWorker);
    });

  return {
    prepare: (target) => request("prepare", target),
    focus: (target) => request("focus", target),
    close: () => {
      if (closed) return;
      closed = true;
      clearIdleTimer();
      const activeWorker = worker;
      worker = undefined;
      ready = false;
      for (const requestId of pending.keys()) finish(requestId, false);
      if (activeWorker) void activeWorker.terminate();
    },
  };
}
