// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@cheche/shared/HostProcess";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";
import { readWorkflowScript } from "./workflowScriptQuery.ts";

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "wf-script-" });
  const root = NodePath.join(home, ".claude", "projects", "test");
  yield* fs.makeDirectory(root, { recursive: true });
  const outside = NodePath.join(home, "outside.js");
  const read = (scriptPath: string) =>
    readWorkflowScript({ scriptPath }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
  return { root, outside, read };
});

it.layer(NodeFileSystem.layer)("workflow script containment", (it) => {
  it.effect("serves a real script under the projects root", () =>
    Effect.gen(function* () {
      const { root, read } = yield* fixture;
      const scriptPath = NodePath.join(root, "run.js");
      NodeFS.writeFileSync(scriptPath, "export const meta = {};\n");
      const result = yield* read(scriptPath);
      assert.include(result.contents, "export const meta");
      assert.equal(result.truncated, false);
    }),
  );

  it.effect("rejects paths outside the root", () =>
    Effect.gen(function* () {
      const { outside, read } = yield* fixture;
      NodeFS.writeFileSync(outside, "evil\n");
      const error = yield* Effect.flip(read(outside));
      assert.equal(error.reason, "outside-root");
    }),
  );

  it.effect.skipIf(!symlinksSupported)("rejects symlink escapes", () =>
    Effect.gen(function* () {
      const { root, outside, read } = yield* fixture;
      NodeFS.writeFileSync(outside, "evil\n");
      const link = NodePath.join(root, "sneaky.js");
      NodeFS.symlinkSync(outside, link);
      assert.isTrue(NodeFS.lstatSync(link).isSymbolicLink());
      const error = yield* Effect.flip(read(link));
      assert.equal(error.reason, "outside-root");
    }),
  );
});
