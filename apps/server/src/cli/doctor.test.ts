import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NetService from "@cheche/shared/Net";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { doctorCommand } from "./doctor.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { makePersistedServerRuntimeState } from "../serverRuntimeState.ts";

// An empty home, so no boot service unit installed on this machine is read.
const layerHost = Layer.mergeAll(
  ProcessRunner.layer,
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ),
  Layer.succeed(HostProcess.Environment, {}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect(
  "doctor leaves data untouched on dry-run and refuses repairs while a server owns the home",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({
        prefix: "che-doctor-dry-run-",
        ...(isNonSystemWindowsDrivePath(import.meta.dirname)
          ? { directory: import.meta.dirname.slice(0, 3) }
          : {}),
      });
      const stateDir = path.join(baseDir, "userdata");
      const attachmentsDir = path.join(stateDir, "attachments");
      const upload = path.join(attachmentsDir, "upload.part");
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      yield* fs.writeFileString(upload, "partial upload");
      yield* fs.utimes(upload, 0, 0);
      yield* TestClock.setTime(2 * 60 * 60 * 1_000);
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap((sql) => sql`CREATE TABLE fixture (id INTEGER)`),
        Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "statev2.sqlite") })),
      );

      const run = (flags: string[]) =>
        Command.runWith(doctorCommand, { version: "0.0.0" })([
          "--base-dir",
          baseDir,
          "--fix",
          ...flags,
        ]).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  HOME: baseDir,
                  USERPROFILE: baseDir,
                  CHECODE_PORT: "3773",
                  CHECODE_TRACE_FILE: path.join(baseDir, "trace", "trace.ndjson"),
                },
              }),
            ),
          ),
        );
      yield* run(["--dry-run"]);
      assert.isTrue(yield* fs.exists(upload));
      assert.deepEqual(yield* fs.readDirectory(baseDir), ["userdata"]);
      assert.deepEqual((yield* fs.readDirectory(stateDir)).toSorted(), [
        "attachments",
        "statev2.sqlite",
      ]);
      const state = yield* makePersistedServerRuntimeState({
        config: { host: undefined, devUrl: undefined },
        port: 3773,
      });
      const owner = yield* acquireServerOwnership(path.join(stateDir, "server-runtime.json"));
      yield* owner.publish(state);
      const refused = yield* run([]).pipe(Effect.flip);
      assert.deepInclude(refused, { _tag: "DatabaseInUseError", pid: state.pid });
    }).pipe(Effect.provide(Layer.mergeAll(layerHost, NetService.layer))),
);
