import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { readDeviceDetail, runDeviceAction } from "./DeviceActions.ts";
import type { DeviceHostReady } from "./DeviceHost.ts";

const makeReady = (respond: (args: readonly string[]) => string = () => "") => {
  const calls: Array<readonly string[]> = [];
  const unused = Effect.die("Device actions run host commands, never device operations");
  const ready: DeviceHostReady = {
    nodePath: process.execPath,
    hub: { origin: "http://127.0.0.1:1" },
    devices: {
      list: unused,
      boot: () => unused,
      attach: () => unused,
      shutdown: () => unused,
      screenshot: () => unused,
    },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run: (_, args) => {
      calls.push(args);
      return Effect.succeed({ stdout: respond(args), stderr: "", code: 0 });
    },
  };
  return { ready, calls };
};

it.live("preserves URL quotes and query separators through the Android shell", () =>
  Effect.gen(function* () {
    const url = "https://example.com/it's?a=1&b=2";
    if ((yield* HostProcess.Platform) === "win32") return;
    const { ready, calls } = makeReady();
    yield* runDeviceAction(ready, "android", {
      type: "openUrl",
      deviceId: "emulator-5554",
      url,
    });
    const args = calls[0]!;
    expect(args.slice(0, 3)).toEqual(["-s", "emulator-5554", "shell"]);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    // adb joins arguments verbatim before the Android shell parses them.
    const stdout = yield* spawner.string(
      ChildProcess.make("/bin/sh", [
        "-c",
        `am() { printf '%s\\0' "$@"; }\n${args.slice(3).join(" ")}`,
      ]),
    );
    expect(stdout.split("\0").slice(0, -1)).toEqual([
      "start",
      "-a",
      "android.intent.action.VIEW",
      "-d",
      url,
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("extracts the foreground package from Android window output", () =>
  Effect.gen(function* () {
    const { ready } = makeReady((args) =>
      args.join(" ").endsWith("dumpsys window")
        ? "  mFocusedApp=ActivityRecord{155579877 u0 com.example.app/.MainActivity t15}\n  mCurrentFocus=Window{1a2b u0 com.example.app/com.example.app.MainActivity}\n"
        : "",
    );
    const detail = yield* readDeviceDetail(ready, "android", "emulator-5554");
    expect(detail.foregroundApp).toEqual({ id: "com.example.app" });
  }),
);
