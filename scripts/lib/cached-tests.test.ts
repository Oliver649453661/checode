// @effect-diagnostics nodeBuiltinImport:off - verifies native task caching in isolated subprocesses.
import { describe, expect, it } from "vite-plus/test";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  cachedTestTasks,
  matchesTestPath,
  readRunSummary,
  relativeTestPath,
  uncachedTestFiles,
} from "./cached-tests.ts";

describe("cachedTestTasks", () => {
  it("runs only selected benchmarks with requested outputs outside the cache", () => {
    const client = "packages/client-runtime/src/state/wireEfficiency.test.ts";
    const wire = "apps/server/integration/wireTransferBenchmark.integration.test.ts";
    const budget = "apps/server/integration/transferBudgetV2.integration.test.ts";
    const files = [client, wire, budget];
    for (const [variable, file] of [
      ["CHECODE_CLIENT_WIRE_BENCHMARK_REPORT_PATH", client],
      ["CHECODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH", client],
      ["CHECODE_WIRE_BENCHMARK_REPORT_PATH", wire],
      ["CHECODE_WIRE_BENCHMARK_RESULT_PATH", wire],
      ["CHECODE_TRANSFER_BUDGET_REPORT_PATH", budget],
      ["CHECODE_TRANSFER_BUDGET_RESULT_PATH", budget],
      ["CHECODE_TRANSFER_BUDGET_SCENARIOS_PATH", budget],
    ] as const) {
      expect(uncachedTestFiles(files, [], { [variable]: "output" }), variable).toEqual([file]);
    }
    const uncached = uncachedTestFiles(files, [], {
      CHECODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH: "client.json",
      CHECODE_TRANSFER_BUDGET_SCENARIOS_PATH: "scenarios.json",
    });
    const tasks = Object.values(
      cachedTestTasks(JSON.stringify({ run: "reports", files, groupSize: 3, uncached })),
    );
    const task = (file: string) => tasks.find((t) => t.command.includes(NodePath.basename(file)));
    expect(task(client)?.cache).toBe(false);
    expect(task(budget)?.cache).toBe(false);
    expect(task(wire)?.cache).toBeTypeOf("object");
    expect(
      uncachedTestFiles([client], [], { CHECODE_WIRE_BENCHMARK_REPORT_PATH: "wire.md" }),
    ).toEqual([]);
    expect(uncachedTestFiles(files, [wire.toUpperCase()], {})).toEqual(
      NodePath.sep === "\\" ? [wire] : [],
    );
  });

  it("keeps compiler inputs and explicit node:test entries in mixed package runs", () => {
    const compiler =
      NodePath.sep === "\\"
        ? "src/reactcompilercoverage.test.ts"
        : "src/reactCompilerCoverage.test.ts";
    const files = [
      "apps/web/src/bootstrap.test.ts",
      `apps/web/${compiler}`,
      "apps/web/src/wslPaths.test.ts",
      "apps/mobile/src/reactCompilerCoverage.test.ts",
      "packages/provider-setup/src/setup.test.ts",
      "packages/shared/src/DataHome.test.ts",
    ];
    const tasks = Object.values(
      cachedTestTasks(JSON.stringify({ run: "mixed", files, groupSize: 2 })),
    );
    const native = tasks.filter((task) => task.cwd === "packages/provider-setup");
    expect(native.map((task) => task.command)).toEqual(["node --test -- 'src/setup.test.ts'"]);
    expect(tasks.find((task) => task.cwd === "packages/shared")?.command).toContain(
      "Che_CACHED_TEST_INCLUDE=1 vp test run",
    );
    const web = tasks.find((task) => task.cwd === "apps/web" && task.command.includes(compiler));
    expect(web?.command).toContain(`'src/bootstrap.test.ts' '${compiler}'`);
    expect(web?.cache).toMatchObject({
      input: [{ auto: true }, "!apps/web/node_modules/.vite", "!apps/web/node_modules/.vite/**"],
    });
    for (const cwd of ["apps/mobile", "apps/web", "packages/shared"]) {
      expect(tasks.find((task) => task.cwd === cwd && task !== web)?.cache).toMatchObject({
        input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
      });
    }
  });

  it("matches a native file or directory argument against a Git path", () => {
    const root = NodePath.resolve(import.meta.dirname, "../..");
    const file = relativeTestPath(root, NodePath.join(root, "apps", "web", "src", "a.test.ts"));
    const directory = relativeTestPath(root, NodePath.join(root, "apps", "web"));
    expect(file).toBe("apps/web/src/a.test.ts");
    expect(matchesTestPath("apps/web/src/a.test.ts", [file])).toBe(true);
    expect(matchesTestPath(file, [directory])).toBe(true);
    expect(matchesTestPath("apps/web-other/src/a.test.ts", [directory])).toBe(false);
  });

  it("reuses individual results across unrelated directories, invalidates filesystem inputs, and never caches failures", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "cached-tests-"));
    const root = NodePath.resolve(import.meta.dirname, "../..");
    let runId = 0;
    const run = (files = ["a.test.ts", "b.test.ts"], uncached: Array<string> = []) =>
      new Promise<number | null>((resolve, reject) => {
        runId += 1;
        const child = NodeChildProcess.spawn(
          process.execPath,
          [NodePath.join(root, "node_modules/vite-plus/dist/bin.js"), "run", "test-cache"],
          {
            cwd: directory,
            env: {
              ...process.env,
              NODE_OPTIONS: "",
              VP_REMOTE_CACHE: "off",
              Che_CACHED_TESTS: JSON.stringify({
                run: String(runId),
                files,
                groupSize: 1,
                uncached,
              }),
              VITE_CACHE_PATH: NodePath.join(directory, "cache"),
              PATH: `${NodePath.join(root, "node_modules/.bin")}${NodePath.delimiter}${process.env.PATH}`,
            },
            stdio: "ignore",
          },
        );
        child.once("error", reject);
        child.once("close", resolve);
      });
    const summary = async () =>
      readRunSummary(NodePath.join(directory, "cache"), String(runId))!.tasks.filter(
        (task) => task.result.CacheHit,
      ).length;
    try {
      await NodeFSP.mkdir(NodePath.join(directory, "node_modules"));
      await NodeFSP.symlink(
        NodePath.join(root, "node_modules/vite-plus"),
        NodePath.join(directory, "node_modules/vite-plus"),
        "dir",
      );
      await NodeFSP.writeFile(NodePath.join(directory, "package.json"), '{"type":"module"}');
      await NodeFSP.writeFile(
        NodePath.join(directory, "vite.config.ts"),
        `import {cachedTestInclude, cachedTestTasks} from ${JSON.stringify(NodeURL.pathToFileURL(NodePath.join(root, "scripts/lib/cached-tests.ts")).href)}; export default {run:{tasks:cachedTestTasks(process.env.Che_CACHED_TESTS, import.meta.dirname)},test:{include:(await cachedTestInclude()) ?? ["**/*.test.ts"]}};`,
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "a.test.ts"),
        'import {test,expect} from "vite-plus/test"; import {readFileSync} from "node:fs"; test("fixture",()=>expect(readFileSync("fixture.txt","utf8")).toMatch(/^hello/));',
      );
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test,expect} from "vite-plus/test"; test("independent",()=>expect(1).toBe(1));',
      );
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello");
      await NodeFSP.mkdir(NodePath.join(directory, "other"));
      expect(await run()).toBe(0);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(directory, "other/unrelated.ts"), "export {};");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      expect(await run(["b.test.ts"])).toBe(0);
      expect(await summary()).toBe(1);
      expect(await run()).toBe(0);
      expect(await summary()).toBe(2);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello changed");
      expect(await run()).toBe(0);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "broken");
      expect(await run()).toBe(1);
      expect(await run()).toBe(1);
      expect(await summary()).toBe(1);
      await NodeFSP.writeFile(NodePath.join(directory, "fixture.txt"), "hello again");
      await NodeFSP.writeFile(
        NodePath.join(directory, "b.test.ts"),
        'import {test} from "vite-plus/test";import {writeFileSync} from "node:fs";test("report",()=>writeFileSync("report.json","{}"));',
      );
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      await NodeFSP.unlink(NodePath.join(directory, "report.json"));
      expect(await run(undefined, ["b.test.ts"])).toBe(0);
      expect(await NodeFSP.readFile(NodePath.join(directory, "report.json"), "utf8")).toBe("{}");
    } finally {
      await NodeFSP.rm(directory, { recursive: true, force: true });
    }
  });
});
