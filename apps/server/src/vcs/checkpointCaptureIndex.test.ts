import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { ChildProcessSpawner } from "effect/process";

import * as CheckpointCaptureIndex from "./checkpointCaptureIndex.ts";
import type * as VcsDriver from "./VcsDriver.ts";

const noopExecute: VcsDriver.VcsDriver["Service"]["execute"] = () =>
  Effect.succeed({
    exitCode: ChildProcessSpawner.ExitCode(0),
    stdout: "",
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
  });

describe("checkpointCaptureIndex", () => {
  it.effect(
    "never evicts actively leased capture index directories and retains up to 64 idle indexes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-capture-index-" });
        const gitCommonDir = path.join(tempDir, ".git");
        yield* fs.makeDirectory(gitCommonDir, { recursive: true });

        const indexes = CheckpointCaptureIndex.make(noopExecute, fs, path);
        const root = CheckpointCaptureIndex.storeRoot(path, gitCommonDir);

        const seed = Effect.fnUntraced(function* (name: string, treeChar: string, ordinal: number) {
          const location = indexes.locate({
            gitCommonDir,
            checkpointRef: `refs/che/checkpoints/${name}-${ordinal}/0`,
            cwd: path.join(tempDir, `wt-${name}-${ordinal}`),
          });
          const scratch = path.join(tempDir, `seed-${name}-${ordinal}.idx`);
          yield* fs.writeFileString(scratch, `${name}-${ordinal}`);
          yield* indexes.save({
            location,
            indexFile: scratch,
            tree: `${ordinal}`.padStart(40, treeChar),
            fingerprint: "fp",
          });
          return location;
        });

        const activeScopes: Array<{ readonly scope: Scope.Closeable; readonly directory: string }> =
          [];
        for (let index = 0; index < 40; index += 1) {
          const location = yield* seed("active", "a", index);
          const captureScope = yield* Scope.make();
          yield* indexes
            .claim({
              location,
              fingerprint: "fp",
              topLevel: tempDir,
              prefix: "",
              excludePaths: [],
              head: "0".repeat(40),
              indexFile: path.join(tempDir, `claimed-active-${index}.idx`),
              env: {},
              indexConfig: [],
            })
            .pipe(Scope.provide(captureScope));
          activeScopes.push({ scope: captureScope, directory: location.directory });
        }

        const idleDirectories: Array<string> = [];
        for (let index = 0; index < 70; index += 1) {
          idleDirectories.push((yield* seed("idle", "b", index)).directory);
        }

        for (const active of activeScopes) {
          assert.isTrue(
            yield* fs.exists(active.directory),
            `evicted active index directory ${active.directory}`,
          );
        }
        const survivingIdle = (yield* Effect.forEach(idleDirectories, (dir) =>
          fs.exists(dir),
        )).filter(Boolean);
        assert.equal(survivingIdle.length, 64);

        // Once leases close, normal idle pruning caps the store root at 64 entries.
        yield* Effect.forEach(activeScopes, ({ scope }) => Scope.close(scope, Exit.void), {
          discard: true,
        });
        yield* seed("final", "f", 0);
        assert.equal((yield* fs.readDirectory(root)).length, 64);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
