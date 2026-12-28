// @effect-diagnostics nodeBuiltinImport:off - Vite loads this before dependency installation and service initialization.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface CachedTestTask {
  command: string;
  cwd?: string;
  dependsOn?: Array<string>;
  cache:
    | false
    | {
        input: Array<string | { auto: true }>;
        output: Array<string>;
        untrackedEnv: Array<string>;
      };
}

interface TaskRunSummary {
  tasks: Array<{
    task_name: string;
    command: string;
    result: { CacheHit?: { source: string; saved_duration_ms: number } };
  }>;
}

// Vite Task records every directory Vitest's `include` globs list as an input, so a new file anywhere
// would miss every cached task; generated commands set this marker to include only the named files.
// Inspect with `vp run -vv` (each cached run's inputs) or `vp run --dry-run --json` (would it hit).
const includeMarker = "Che_CACHED_TEST_INCLUDE";

/** The literal `test.include` for a generated cached test command, or undefined for any other run. */
export async function cachedTestInclude(
  env = process.env,
  argv = process.argv,
  cwd = process.cwd(),
) {
  if (env[includeMarker] !== "1") return undefined;
  const { cliTestFiles } = await import("./cli-test-files.ts");
  const files = await cliTestFiles(argv, cwd);
  const root = NodePath.resolve(import.meta.dirname, "../..");
  return files?.map((file) =>
    // A Windows test on a different drive is already absolute after path.relative.
    NodePath.relative(cwd, NodePath.resolve(root, file))
      .replaceAll("\\", "/")
      .replace(/[\\*?[\]{}()!+@|]/g, "\\$&"),
  );
}

// vp keeps one last-summary.json per cache, rewritten by every `vp run`, so a run is
// recognized by an uncached task that every test depends on and that carries its id.
const runTask = "test-cache:run";
const runCommand = (run: string) => `node -e "" ${run}`;

export function readRunSummary(cacheRoot: string, run: string): TaskRunSummary | undefined {
  try {
    for (const entry of NodeFS.readdirSync(cacheRoot)) {
      try {
        const summary: TaskRunSummary = JSON.parse(
          NodeFS.readFileSync(NodePath.join(cacheRoot, entry, "last-summary.json"), "utf8"),
        );
        if (summary.tasks.some((task) => task.command === runCommand(run))) return summary;
      } catch {
        continue;
      }
    }
  } catch {
    return undefined;
  }
}

// Git and Vitest use forward slashes. Directory filters, sharded files and
// exclusions must have the same spelling before selecting or hashing a group.
export function relativeTestPath(from: string, to: string): string {
  return NodePath.relative(from, to).split(NodePath.sep).join("/");
}

export function matchesTestPath(file: string, filters: Array<string>) {
  return (
    filters.length === 0 ||
    filters.some((filter) => filter === "" || file === filter || file.startsWith(`${filter}/`))
  );
}

// Cached tasks have no declared outputs. A replay cannot regenerate benchmark reports.
export function uncachedTestFiles(
  files: readonly string[],
  requested: readonly string[],
  env: NodeJS.ProcessEnv,
): string[] {
  const key = (file: string) => (NodePath.sep === "\\" ? file.toLowerCase() : file);
  const excluded = new Set(requested.map(key));
  if (
    env.CHECODE_CLIENT_WIRE_BENCHMARK_REPORT_PATH ||
    env.CHECODE_CLIENT_WIRE_BENCHMARK_RESULT_PATH
  ) {
    excluded.add(key("packages/client-runtime/src/state/wireEfficiency.test.ts"));
  }
  if (env.CHECODE_WIRE_BENCHMARK_REPORT_PATH || env.CHECODE_WIRE_BENCHMARK_RESULT_PATH) {
    excluded.add(key("apps/server/integration/wireTransferBenchmark.integration.test.ts"));
  }
  if (
    env.CHECODE_TRANSFER_BUDGET_REPORT_PATH ||
    env.CHECODE_TRANSFER_BUDGET_RESULT_PATH ||
    env.CHECODE_TRANSFER_BUDGET_SCENARIOS_PATH
  ) {
    excluded.add(key("apps/server/integration/transferBudgetV2.integration.test.ts"));
  }
  return files.filter((file) => excluded.has(key(file)));
}

export function cachedTestTasks(
  raw: string | undefined,
  root = NodePath.resolve(import.meta.dirname, "../.."),
): Record<string, CachedTestTask> {
  if (!raw) return {};
  const request: unknown = JSON.parse(raw);
  if (
    typeof request !== "object" ||
    request === null ||
    !("files" in request) ||
    !Array.isArray(request.files) ||
    !("groupSize" in request) ||
    typeof request.groupSize !== "number" ||
    !Number.isSafeInteger(request.groupSize) ||
    request.groupSize < 1 ||
    !("run" in request) ||
    typeof request.run !== "string" ||
    !/^[\w-]+$/.test(request.run)
  ) {
    throw new Error("Invalid cached test request");
  }
  const uncached = "uncached" in request ? request.uncached : [];
  if (!Array.isArray(uncached) || !uncached.every((file) => typeof file === "string")) {
    throw new Error("Invalid uncached test files");
  }
  const files: Array<string> = [];
  for (const file of request.files) {
    if (
      typeof file !== "string" ||
      NodePath.isAbsolute(file) ||
      file.split(/[\\/]/).includes("..") ||
      !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(file)
    ) {
      throw new Error("Cached tests must be test files inside the checkout");
    }
    files.push(file);
  }
  const tasks: Record<string, CachedTestTask> = {};
  const webCompiler = NodePath.join(root, "apps/web/src/reactCompilerCoverage.test.ts");
  const sorted = [...new Set(files)].sort();
  const packages = new Map<string, Array<string>>();
  for (const file of sorted) {
    let directory = NodePath.dirname(NodePath.join(root, file));
    while (directory !== root && !NodeFS.existsSync(NodePath.join(directory, "package.json"))) {
      directory = NodePath.dirname(directory);
    }
    const entries = packages.get(directory) ?? [];
    entries.push(file);
    packages.set(directory, entries);
  }
  for (const [directory, entries] of packages) {
    const manifest: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(directory, "package.json"), "utf8"),
    );
    const command =
      directory !== root &&
      typeof manifest === "object" &&
      manifest !== null &&
      "scripts" in manifest &&
      typeof manifest.scripts === "object" &&
      manifest.scripts !== null &&
      "test" in manifest.scripts &&
      typeof manifest.scripts.test === "string"
        ? manifest.scripts.test
        : "vp test run";
    const packagePath = (file: string) => relativeTestPath(directory, NodePath.join(root, file));
    const cwd = relativeTestPath(root, directory);
    // A package can name its single node:test file in the script. Do not pass
    // that file twice or use Vitest's include override for the Node runner.
    const nodeTest =
      command === "node --test" ||
      (entries.length === 1 && command === `node --test ${packagePath(entries[0]!)}`);
    if (!nodeTest && !command.startsWith("vp test run")) {
      throw new Error(`Unsupported test command in ${directory}`);
    }
    const cacheable = entries.filter((file) => !uncached.includes(file));
    const groups: Array<Array<string>> = [];
    for (let index = 0; index < cacheable.length; index += request.groupSize) {
      groups.push(cacheable.slice(index, index + request.groupSize));
    }
    groups.push(...entries.filter((file) => uncached.includes(file)).map((file) => [file]));
    for (const group of groups) {
      const key = NodeCrypto.createHash("sha256").update(group.join("\0")).digest("hex");
      const cached = !uncached.includes(group[0]!);
      // The compiler walks all of src. Exclude the browser optimizer's real cache,
      // keeping nested source directories with the same names in the fingerprint.
      const scansWebSources = group.some(
        (file) => NodePath.relative(webCompiler, NodePath.join(root, file)) === "",
      );
      const runner = nodeTest
        ? "node --test --"
        : `${cached ? `${includeMarker}=1 ` : ""}${command}`;
      const args = group.map((file) => `'${packagePath(file).replaceAll("'", "'\"'\"'")}'`);
      tasks[`test-cache:${key}`] = {
        dependsOn: [runTask],
        command: `${runner} ${args.join(" ")}`,
        ...(directory === root ? {} : { cwd }),
        cache: cached
          ? {
              input: scansWebSources
                ? [
                    { auto: true },
                    "!apps/web/node_modules/.vite",
                    "!apps/web/node_modules/.vite/**",
                  ]
                : [
                    { auto: true },
                    "!**/node_modules/.vite/**",
                    "!**/node_modules/.vitest-cache/**",
                  ],
              output: [],
              // Vite+ withholds GITHUB_* from cached tasks; Vitest needs these for CI annotations
              // and the job summary.
              untrackedEnv: ["GITHUB_ACTIONS", "GITHUB_STEP_SUMMARY"],
            }
          : false,
      };
    }
  }
  return {
    ...tasks,
    [runTask]: { command: runCommand(request.run), cache: false },
    "test-cache": { command: 'node -e ""', dependsOn: Object.keys(tasks), cache: false },
  };
}
