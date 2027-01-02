// @effect-diagnostics nodeBuiltinImport:off - checks native path semantics for Vite+.
import { describe, expect, it } from "vite-plus/test";
import * as NodePath from "node:path";

import { cachedTestTasks, uncachedTestFiles } from "./cached-tests.ts";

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

  it("tracks nested web sources when the compiler check is second in a mixed group", () => {
    const compiler =
      NodePath.sep === "\\"
        ? "src/reactcompilercoverage.test.ts"
        : "src/reactCompilerCoverage.test.ts";
    const files = [
      "apps/web/src/browserFaviconLogic.test.ts",
      `apps/web/${compiler}`,
      "apps/web/src/wslPaths.test.ts",
      "apps/mobile/src/reactCompilerCoverage.test.ts",
    ];
    const tasks = Object.values(
      cachedTestTasks(JSON.stringify({ run: "web-compiler", files, groupSize: 2 })),
    );
    const web = tasks.find((task) => task.cwd === "apps/web" && task.command.includes(compiler));
    expect(web?.command).toContain(`'src/browserFaviconLogic.test.ts' '${compiler}'`);
    expect(web?.cache).toMatchObject({
      input: [{ auto: true }, "!apps/web/node_modules/.vite", "!apps/web/node_modules/.vite/**"],
    });
    for (const cwd of ["apps/mobile", "apps/web"]) {
      expect(tasks.find((task) => task.cwd === cwd && task !== web)?.cache).toMatchObject({
        input: [{ auto: true }, "!**/node_modules/.vite/**", "!**/node_modules/.vitest-cache/**"],
      });
    }
  });
});
