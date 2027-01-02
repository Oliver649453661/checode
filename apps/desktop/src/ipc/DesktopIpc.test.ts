import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

vi.mock("electron", () => ({}));

import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopIpc from "./DesktopIpc.ts";

const makeIpc = (mainFrame: unknown) =>
  Effect.gen(function* () {
    const invoke = new Map<string, DesktopIpc.DesktopIpcHandleListener>();
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    yield* electronWindow.setMain({
      isDestroyed: () => false,
      webContents: { id: 1, mainFrame },
    } as unknown as Electron.BrowserWindow);
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layer({
          removeHandler: (channel) => void invoke.delete(channel),
          handle: (channel, listener) => void invoke.set(channel, listener),
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }),
      ),
    );
    yield* ipc.handle(
      DesktopIpc.makeIpcMethod({
        channel: "token",
        payload: Schema.Void,
        result: Schema.String,
        handler: () => Effect.succeed("secret"),
      }),
    );
    yield* ipc.handleSync({ channel: "token-sync", handler: () => Effect.succeed("secret") });
    const call = (sender: DesktopIpc.DesktopIpcInvokeEvent) =>
      Effect.gen(function* () {
        const event = { ...sender, returnValue: "unset" as unknown };
        sync.get("token-sync")!(event);
        const invokeResult = yield* Effect.promise(() =>
          Promise.resolve(invoke.get("token")!(sender, undefined)).catch(() => "rejected"),
        );
        return [invokeResult, event.returnValue] as const;
      });
    return { call };
  }).pipe(
    Effect.provide(
      ElectronWindow.layer.pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "linux"))),
    ),
  );

it.effect("answers only the main window's non-null top frame", () =>
  Effect.gen(function* () {
    const mainFrame = {};
    const { call } = yield* makeIpc(mainFrame);
    assert.deepEqual(
      {
        app: yield* call({ sender: { id: 1 }, senderFrame: mainFrame }),
        appSubframe: yield* call({ sender: { id: 1 }, senderFrame: {} }),
        previewGuest: yield* call({ sender: { id: 2 }, senderFrame: {} }),
      },
      {
        app: ["secret", "secret"],
        appSubframe: ["rejected", undefined],
        previewGuest: ["rejected", undefined],
      },
    );

    const nullFrameIpc = yield* makeIpc(null);
    assert.deepEqual(yield* nullFrameIpc.call({ sender: { id: 1 }, senderFrame: null }), [
      "rejected",
      undefined,
    ]);
  }),
);

it.effect("returns undefined without throwing when a sync IPC handler fails or dies", () =>
  Effect.gen(function* () {
    const sync = new Map<string, DesktopIpc.DesktopIpcSyncListener>();
    const ipc = yield* DesktopIpc.DesktopIpc.pipe(
      Effect.provide(
        DesktopIpc.layerTest({
          removeHandler: () => undefined,
          handle: () => undefined,
          removeAllListeners: (channel) => void sync.delete(channel),
          on: (channel, listener) => void sync.set(channel, listener),
        }),
      ),
    );
    yield* ipc.handleSync({ channel: "fail-sync", handler: () => Effect.fail("boom") });
    yield* ipc.handleSync({ channel: "die-sync", handler: () => Effect.die(new Error("crash")) });

    const failEvent = { sender: { id: 1 }, returnValue: "unset" as unknown };
    const dieEvent = { sender: { id: 1 }, returnValue: "unset" as unknown };
    sync.get("fail-sync")!(failEvent);
    sync.get("die-sync")!(dieEvent);

    assert.strictEqual(failEvent.returnValue, undefined);
    assert.strictEqual(dieEvent.returnValue, undefined);
  }),
);
