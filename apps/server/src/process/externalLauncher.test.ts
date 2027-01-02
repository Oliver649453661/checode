import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";
import * as ExternalLauncher from "./externalLauncher.ts";

it.effect.each(["C:\\workspace\\file.ts\ncalc.exe", 'C:\\workspace\\file.ts" & calc.exe & "'])(
  "rejects unsafe editor targets before starting a Windows command shim: %j",
  (cwd) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const bin = yield* fs.makeTempDirectoryScoped({ prefix: "che-editors-" });
      const shim = path.join(bin, "code.CMD");
      yield* fs.writeFileString(shim, "@echo off\r\n");
      const launcher = yield* ExternalLauncher.make.pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() => Effect.die("unsafe target reached the spawner")),
        ),
      );
      const error = yield* launcher.launchEditor({ editor: "vscode", cwd }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(SpawnExecutableResolution, (command) =>
          command === "code" ? shim : command,
        ),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { PATH: bin, PATHEXT: ".COM;.EXE;.BAT;.CMD" } }),
          ),
        ),
        Effect.flip,
      );
      assert.instanceOf(error, ExternalLauncher.ExternalLauncherUnsupportedTargetError);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
