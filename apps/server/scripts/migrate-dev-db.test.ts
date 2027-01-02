import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import * as HostProcess from "@cheche/shared/HostProcess";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { dropResumableFamilies, runMigrateDevDb } from "./migrate-dev-db.ts";

it.effect("refuses to rebuild shared state or drop threads through a database alias", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const os = yield* HostProcess.Platform;
    const sharedHome = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-shared-" });
    const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "migrate-link-" });
    const source = path.join(sharedHome, "userdata", "statev2.sqlite");
    yield* fs.makeDirectory(path.dirname(source));
    yield* fs.writeFileString(source, "untouched");
    const links = [path.join(elsewhere, "copy.sqlite")];
    yield* fs.link(source, links[0]!);
    if (symlinksSupported) {
      links.push(path.join(elsewhere, "alias.sqlite"));
      yield* fs.symlink(source, links[1]!);
    }
    const input = { baseDir: sharedHome, source, projects: 5, threadsPerProject: 10 };
    const check = (env: NodeJS.ProcessEnv, options?: { sharedHome?: string }) =>
      Effect.gen(function* () {
        const err = yield* runMigrateDevDb(input, options).pipe(Effect.flip);
        assert.equal(err._tag, "MigrateDevDbSharedHomeError");
        for (const link of links) {
          const refused = yield* dropResumableFamilies(link, options).pipe(Effect.flip);
          assert.equal(refused._tag, "MigrateDevDbSharedHomeError", link);
        }
      }).pipe(Effect.provideService(HostProcess.Environment, env));
    const isolated = Effect.provideService(HostProcess.HomeDirectory, elsewhere);
    yield* check({}, { sharedHome }).pipe(isolated);
    if (os !== "win32" || isNonSystemWindowsDrivePath(sharedHome))
      yield* check({ CHECODE_DATA_HOME: sharedHome }).pipe(isolated);
    assert.equal(yield* fs.readFileString(source), "untouched");
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))),
);
