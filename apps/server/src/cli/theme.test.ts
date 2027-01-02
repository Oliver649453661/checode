import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import * as NetService from "@cheche/shared/Net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";

import { cli } from "../binCli.ts";

it.effect("theme set preserves settings from newer builds", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({
      prefix: "che-theme-",
      ...(isNonSystemWindowsDrivePath(import.meta.dirname)
        ? { directory: import.meta.dirname.slice(0, 3) }
        : {}),
    });
    const settings = path.join(baseDir, "userdata", "settings.json");
    const previous = { enableProviderUpdateChecks: false, newerSetting: { nested: true } };
    yield* fs.makeDirectory(path.dirname(settings));
    yield* fs.writeFileString(settings, JSON.stringify(previous));
    yield* Command.runWith(cli, { version: "0.0.0" })([
      "theme",
      "set",
      "ocean",
      "--base-dir",
      baseDir,
    ]);
    assert.deepInclude(JSON.parse(yield* fs.readFileString(settings)), {
      ...previous,
      defaultTheme: "ocean",
    });
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))),
);
