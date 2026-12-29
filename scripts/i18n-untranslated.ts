#!/usr/bin/env node
// Counts copy that `checode/no-untranslated-copy` flags, per directory.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@cheche/shared/HostProcess";

import { vitePlusCommand } from "./check-changed-command.ts";

const ROOTS = [
  "apps/web/src",
  "apps/mobile/src",
  "apps/mobile-nitro/src",
  "packages/client-runtime/src",
] as const;
const RULE = "no-untranslated-copy";
// Split these one level deeper; they hold most of each app.
const SPLIT = new Set([
  "apps/web/src/components",
  "apps/mobile/src/features",
  "apps/mobile-nitro/src/features",
]);

const LintReport = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.optional(Schema.String),
      filename: Schema.String,
    }),
  ),
});
const decodeLintReport = Schema.decodeUnknownEffect(Schema.fromJsonString(LintReport));

export const reportUntranslatedCopy = Effect.fn("i18nUntranslated.reportUntranslatedCopy")(
  function* () {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
    const [command, args] = vitePlusCommand(["lint", "--format=json", ...ROOTS], platform);

    const stdout = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(command, args, {
            cwd: root,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "inherit",
          }),
        );
        const [output] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
          { concurrency: 2 },
        );
        return output;
      }),
    );

    const report = yield* decodeLintReport(stdout);

    const bucket = (file: string) => {
      const relative = path.relative(root, path.resolve(root, file)).split(path.sep);
      const depth = SPLIT.has(relative.slice(0, 4).join("/")) ? 5 : 4;
      return relative.length > depth
        ? relative.slice(0, depth).join("/")
        : `${relative.slice(0, -1).join("/")}/*`;
    };

    const counts = new Map<string, number>();
    for (const diagnostic of report.diagnostics) {
      if (!diagnostic.code?.includes(RULE)) continue;
      const key = bucket(diagnostic.filename);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }

    const rows = [...counts].toSorted((left, right) => right[1] - left[1]);
    const width = Math.max(...rows.map(([key]) => key.length), 5);
    for (const [key, count] of rows) {
      yield* Console.log(`${String(count).padStart(6)}  ${key.padEnd(width)}`);
    }
    for (const scope of ROOTS) {
      const total = rows
        .filter(([key]) => key.startsWith(scope))
        .reduce((sum, [, count]) => sum + count, 0);
      yield* Console.log(`${String(total).padStart(6)}  ${scope} total`);
    }
    yield* Console.log(
      `${String(rows.reduce((sum, [, count]) => sum + count, 0)).padStart(6)}  all`,
    );
  },
);

const command = Command.make("i18n-untranslated", {}, () => reportUntranslatedCopy()).pipe(
  Command.withDescription("Count copy flagged by checode/no-untranslated-copy per directory."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
