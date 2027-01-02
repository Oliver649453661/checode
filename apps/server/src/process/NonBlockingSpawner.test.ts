import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";

const hostPath = process.env.PATH;

const wrapped = NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer));

/** What a caller sees of a command: its output, or the error of a spawn that failed. */
const outcome = (command: ChildProcess.Command) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.string(command)).pipe(
    Effect.match({
      onSuccess: (output) => ({ output }),
      onFailure: (error) => ({ reason: error.reason._tag, message: error.message }),
    }),
    Effect.catchDefect((defect) =>
      Effect.succeed({
        defect: defect instanceof Error ? { ...defect, message: defect.message } : defect,
      }),
    ),
  );

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("NonBlockingSpawner", () => {
  it.live("gives callers what the native spawner gives them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      for (const [file, mode] of [
        ["stale/tool", 0o644],
        ["fresh/tool", 0o755],
      ] as const) {
        yield* fileSystem.makeDirectory(`${root}/${file.slice(0, file.lastIndexOf("/"))}`, {
          recursive: true,
        });
        yield* fileSystem.writeFileString(`${root}/${file}`, `#!/bin/sh\necho ${file} "$@"\n`);
        yield* fileSystem.chmod(`${root}/${file}`, mode);
      }
      const PATH = `${root}/stale:${root}/fresh`;
      const commands = {
        "enters the cwd": ChildProcess.make("pwd", ["-P"], { cwd: root }),
        "keeps argv": ChildProcess.make(
          "printf",
          ["%s\\n", "-n", "--", "a b", `it's "quoted"`, "$HOME", "; exit 3", "", "A=b"],
          { cwd: root },
        ),
        // dash would drop the exported function and add PWD and OLDPWD.
        "keeps the environment": ChildProcess.make("env", [], {
          cwd: root,
          env: { PATH: hostPath, A: "1", "BASH_FUNC_x%%": "() {  echo exported\n}" },
        }),
        "skips a non-executable PATH entry": ChildProcess.make("tool", [], { env: { PATH } }),
        "searches PATH relative to the cwd": ChildProcess.make("tool", [], {
          cwd: root,
          env: { PATH: "fresh" },
        }),
        "shell mode": ChildProcess.make('pwd -P; echo "$0" "a  b"', [], { cwd: root, shell: true }),
        "a pipeline": ChildProcess.make("printf", ["a\\nb\\n"], { cwd: root }).pipe(
          ChildProcess.pipeTo(ChildProcess.make("tail", ["-n", "1"])),
        ),
        "a missing command": ChildProcess.make("checode-missing-command", ["--version"]),
        "a non-executable command": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/stale` },
        }),
        "a missing cwd": ChildProcess.make("true", [], { cwd: `${root}/missing` }),
      };
      for (const [name, command] of Object.entries(commands)) {
        const native = yield* outcome(command).pipe(Effect.provide(NodeServices.layer));
        expect(yield* outcome(command).pipe(Effect.provide(wrapped)), name).toEqual(native);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
