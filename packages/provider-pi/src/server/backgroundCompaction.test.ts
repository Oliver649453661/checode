// @effect-diagnostics nodeBuiltinImport:off -- Runs the generated Pi extension against a temporary session.
import * as NodeFSP from "node:fs/promises";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  makePiBackgroundCompactionHook,
  piBackgroundCompactionTriggerTokens,
  readPiCompactionPoint,
  resolveAppendedCompactionLeafId,
  resolvePiCompactionPoint,
} from "./backgroundCompaction.ts";

describe("Pi background compaction", () => {
  it("keeps model overrides ahead of project defaults and honors disablement", () => {
    const modelKey = "maker/model";
    const model = (reserveTokens: number) => ({
      compaction: { modelOverrides: { [modelKey]: { reserveTokens } } },
    });
    const input = { contextWindow: 200_000, modelKey, globalSettings: model(40_000) };
    assert.equal(resolvePiCompactionPoint({ contextWindow: 200_000 }), 183_616);
    assert.isNull(resolvePiCompactionPoint({ contextWindow: 16_384 }));
    assert.equal(
      resolvePiCompactionPoint({
        ...input,
        projectSettings: { compaction: { reserveTokens: 70_000 } },
      }),
      160_000,
    );
    assert.equal(resolvePiCompactionPoint({ ...input, projectSettings: model(20_000) }), 180_000);
    assert.isNull(
      resolvePiCompactionPoint({ ...input, projectSettings: { compaction: { enabled: false } } }),
    );
    assert.equal(piBackgroundCompactionTriggerTokens(200_000), 130_000);
  });

  it.effect("reads settings only from the selected agent and a trusted project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const agentDir = path.join(cwd, "agent");
      yield* fs.makeDirectory(agentDir);
      yield* fs.makeDirectory(path.join(cwd, ".pi"));
      yield* fs.writeFileString(
        path.join(agentDir, "settings.json"),
        '{"compaction":{"enabled":false}}',
      );
      yield* fs.writeFileString(
        path.join(cwd, ".pi", "settings.json"),
        '{"compaction":{"enabled":true,"reserveTokens":4096}}',
      );
      const input = { cwd, agentDir, contextWindow: 100_000 };
      assert.isNull(yield* readPiCompactionPoint({ ...input, projectTrusted: false }));
      assert.equal(yield* readPiCompactionPoint({ ...input, projectTrusted: true }), 95_904);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it("recovers the original leaf and rejects cycles, malformed and ambiguous tails", () => {
    const tail = [
      '{"id":"a","type":"model_change","parentId":"leaf"}',
      '{"id":"b","type":"thinking_level_change","parentId":"a"}',
      '{"id":"c","type":"compaction","parentId":"b"}',
    ].join("\n");
    assert.equal(resolveAppendedCompactionLeafId(tail), "leaf");
    assert.isNull(resolveAppendedCompactionLeafId(tail.replace("leaf", "c")));
    assert.isNull(resolveAppendedCompactionLeafId(tail + "\n{"));
    assert.isNull(resolveAppendedCompactionLeafId(tail + "\n" + tail));
    assert.isNull(resolveAppendedCompactionLeafId(""));
  });

  it.effect("consumes a prepared summary only once on the matching branch and model", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const hook = yield* makePiBackgroundCompactionHook(root);
      const sessionFile = NodePath.join(root, "session.jsonl");
      const prepared = {
        sessionFile,
        modelProvider: "maker",
        modelId: "current",
        firstKeptEntryId: "keep",
        branchLeafId: "leaf",
        summary: "verified",
        tokensBefore: 120_000,
        estimatedTokensAfter: 35_000,
      };
      const source = (yield* fs.readFileString(hook.extensionPath))
        .replace(/^import .*;$/gm, "")
        .replace("export default function", "function");
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
      NodeVM.runInNewContext(source + "\nchePreparedCompaction(pi)", {
        fs: NodeFSP,
        path: NodePath,
        process: { platform: yield* HostProcess.Platform },
        pi: {
          on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) =>
            handlers.set(name, handler),
        },
      });
      const context = {
        sessionManager: { getSessionFile: () => sessionFile },
        model: { provider: "maker", id: "current", contextWindow: 200_000 },
      };
      const event = {
        branchEntries: [{ id: "keep" }, { id: "leaf" }],
        preparation: { tokensBefore: 130_000 },
      };
      const run = (e: unknown = event, ctx: unknown = context) =>
        Effect.promise(() => handlers.get("session_before_compact")!(e, ctx));
      yield* hook.publish(prepared);
      assert.isUndefined(
        yield* run(event, { ...context, sessionManager: { getSessionFile: () => "another" } }),
      );
      assert.deepEqual(yield* run(), {
        compaction: { summary: "verified", firstKeptEntryId: "keep", tokensBefore: 130_000 },
      });
      assert.isUndefined(yield* run());
      for (const stale of [
        { ...event, customInstructions: "keep my notes" },
        { ...event, branchEntries: [{ id: "keep" }] },
        { ...event, branchEntries: [...event.branchEntries, { type: "context_edit" }] },
        { ...event, preparation: { tokensBefore: 230_000 } },
      ]) {
        yield* hook.publish(prepared);
        assert.isUndefined(yield* run(stale));
        assert.isUndefined(yield* run());
      }
      yield* hook.publish({ ...prepared, modelId: "previous" });
      assert.isUndefined(yield* run());
      yield* hook.publish(prepared);
      yield* Effect.promise(() => handlers.get("session_shutdown")!(undefined, context));
      assert.isUndefined(yield* run());
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
