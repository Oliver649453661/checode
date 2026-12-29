#!/usr/bin/env node
// Fails when a committed GT catalog drifts from the source: `gt generate --check` would write a
// different en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const APPS = ["apps/web", "apps/mobile", "apps/desktop"] as const;

const checkAppCatalog = Effect.fn("i18nCheck.checkAppCatalog")(function* (
  root: string,
  app: string,
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(
          process.execPath,
          ["node_modules/gt/bin/main.js", "generate", "--check"],
          {
            cwd: path.join(root, app),
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        ),
      );
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(child.stdout)),
          Stream.mkString(Stream.decodeText(child.stderr)),
          child.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      );
      return { app, exitCode, stdout, stderr } as const;
    }),
  );
});

export const checkI18nCatalogs = Effect.fn("i18nCheck.checkI18nCatalogs")(function* () {
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const results = yield* Effect.forEach(APPS, (app) => checkAppCatalog(root, app), {
    concurrency: APPS.length,
  });

  const failures = results.filter((result) => result.exitCode !== 0);
  if (failures.length > 0) {
    for (const failure of failures) {
      yield* Console.error(
        `${failure.app}: catalogs are out of date\n${failure.stdout}${failure.stderr}`,
      );
    }
    yield* Console.error(
      "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog.",
    );
    yield* Effect.sync(() => {
      process.exitCode = 1;
    });
    return;
  }

  yield* Console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
});

const command = Command.make("i18n-check", {}, () => checkI18nCatalogs()).pipe(
  Command.withDescription("Verify committed GT i18n catalogs match the source across all apps."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
