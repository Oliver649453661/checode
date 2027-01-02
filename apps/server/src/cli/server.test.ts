import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NetService from "@cheche/shared/Net";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { startCommand } from "./server.ts";

it.layer(NodeServices.layer)("cli server command", (it) => {
  it.effect(
    "rejects a nonexistent POSIX trailing-whitespace cwd without creating directories on disk",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-cli-server-trailing-" });
        const baseDir = path.join(root, "home");
        const trailingCwd = path.join(root, "workspace ");

        const error = yield* Command.runWith(startCommand, { version: "0.0.0" })([
          trailingCwd,
          "--base-dir",
          baseDir,
          "--port",
          "8788",
        ]).pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              NetService.layer,
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            ),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.flip,
        );

        expect(CliError.isCliError(error) && error._tag === "UserError").toBe(true);
        expect(String(error)).toContain("Project paths cannot end in whitespace");
        expect(yield* fs.exists(trailingCwd)).toBe(false);
        expect(yield* fs.exists(trailingCwd.trimEnd())).toBe(false);
        expect(yield* fs.exists(baseDir)).toBe(false);
        expect(yield* fs.readDirectory(root)).toEqual([]);
      }),
  );
});
