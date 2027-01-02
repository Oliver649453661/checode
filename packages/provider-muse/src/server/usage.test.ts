import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@cheche/contracts";
import * as ProviderHost from "@cheche/provider-core/server/ProviderHost";
import { totalTokens } from "@cheche/provider-core/server/usage";
import { writeFakeCli } from "@cheche/provider-testing/fakeCli";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as HostProcess from "@cheche/shared/HostProcess";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import { MuseSettings } from "../settings.ts";
import * as MuseUsageHome from "./MuseUsageHome.ts";
import { museUsageFormat, museUsageReader } from "./usage.ts";

const entry = () => ({
  schema_version: 1,
  record_type: "event",
  payload_type: "runtime.session",
  payload_schema_version: 1,
  id: "envelope-1",
  recorded_at: 1_785_578_400_123_456,
  stream: { kind: "session", id: "session-1" },
  payload: {
    source_run_record_id: "inference-1",
    event: {
      kind: "model_completed",
      model: "muse-wonder-full-1.0",
      usage: {
        input_tokens: 100,
        cached_tokens: 60,
        cache_read_tokens: 60,
        cache_write_tokens: 10,
        output_tokens: 20,
        reasoning_tokens: 8,
      },
    },
  },
});
const decodeSettings = Schema.decodeSync(MuseSettings);
const parse = (value: unknown) => museUsageFormat.parseLine(JSON.stringify(value), undefined);

it("normalizes inclusive cache and reasoning counters without doubling the subsets", () => {
  const [record] = parse(entry());
  expect(record).toMatchObject({
    provider: "muse",
    timestampMs: Date.parse("2026-08-01T10:00:00.123Z"),
    sessionId: "session-1",
    model: "muse-wonder-full-1.0",
    reportedCostUsd: null,
    totals: {
      uncachedInputTokens: 30,
      cachedInputTokens: 60,
      cacheCreationTokens: 10,
      outputTokens: 20,
      reasoningTokens: 8,
    },
  });
  expect(totalTokens(record!.totals)).toBe(120);
  const value = entry();
  const { cache_read_tokens: _read, ...usage } = value.payload.event.usage;
  expect(
    parse({ ...value, payload: { ...value.payload, event: { ...value.payload.event, usage } } }),
  ).toEqual([record]);
});

it("keeps individual inference identity across copied parent/child envelopes", () => {
  const original = entry();
  const [first] = parse(original);
  const [copy] = parse({ ...original, id: "copy", stream: { kind: "session", id: "child" } });
  expect(copy?.dedupeKey).toBe(first?.dedupeKey);
  const next = entry();
  next.payload.source_run_record_id = "inference-2";
  expect(parse(next)[0]?.dedupeKey).not.toBe(first?.dedupeKey);
  const { source_run_record_id: _source, ...payload } = original.payload;
  const fallback = parse({ ...original, payload });
  expect(fallback[0]?.dedupeKey).toBe(JSON.stringify(["muse", original.id]));
});

const AWAIT_REFRESH = { awaitRefresh: true };
const HOST_PATH = process.env.PATH ?? "";
const onPath = Effect.provideService(SpawnExecutableResolution, (command: string) => command);

function fakeMuseCliSource(museHome: string, logPath: string) {
  return `
import { appendFileSync } from "node:fs";
import * as readline from "node:readline";

const methods = [];
const record = () => {
  appendFileSync(
    ${JSON.stringify(logPath)},
    JSON.stringify({ argv: process.argv.slice(2), env: process.env, methods }) + "\\n",
  );
};
record();
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (!("id" in frame)) return;
  methods.push(frame.method);
  const result =
    frame.method === "initialize"
      ? {
          schema: { version: 1, fingerprint: "che-native-fixture" },
          grantedCapabilities: [],
          museHome: ${JSON.stringify(museHome)},
        }
      : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\\n");
});
`;
}

const makeFakeMuseHomeCli = Effect.fnUntraced(function* (
  directory: string,
  name: string,
  museHome: string,
) {
  const path = yield* Path.Path;
  const logPath = path.join(directory, `${name}-invocations.jsonl`);
  const launcher = writeFakeCli({
    directory,
    name,
    source: fakeMuseCliSource(museHome, logPath),
  });
  const readInvocations = () =>
    FileSystem.FileSystem.pipe(
      Effect.flatMap((fs) => fs.readFileString(logPath)),
      Effect.map((raw) =>
        raw
          .split("\n")
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                argv: string[];
                env: Record<string, string | undefined>;
                methods: string[];
              },
          ),
      ),
      Effect.orElseSucceed(() => []),
    );
  return { launcher, readInvocations };
});

describe("Muse history discovery", () => {
  it.effect("uses the initialized home and closes without starting a session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homeDir = yield* fs.makeTempDirectoryScoped({ prefix: "muse-home-cli-" });
      const museHome = path.join(homeDir, "native-home");
      const binDir = path.join(homeDir, "bin");
      const cli = yield* makeFakeMuseHomeCli(binDir, "custom-muse", museHome);
      const relativeBinary = `~/bin/${path.basename(cli.launcher)}`;
      if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
      const directories = yield* museUsageReader
        .directories(
          {
            instanceId: ProviderInstanceId.make("muse-other"),
            configured: true,
            config: decodeSettings({ binaryPath: relativeBinary }),
            environment: { XDG_DATA_HOME: undefined, MUSE_NO_AUTO_UPDATE: "0" },
          },
          AWAIT_REFRESH,
        )
        .pipe(Effect.provideService(HostProcess.HomeDirectory, homeDir));
      expect(directories).toEqual([
        { dir: path.join(museHome, "sessions"), fileName: "session.jsonl" },
      ]);
      const invocations = yield* cli.readInvocations();
      expect(invocations).toHaveLength(1);
      expect(invocations[0]?.argv).toEqual([
        "serve",
        "--disable-shell",
        "--disable-write",
        "--no-session-log",
      ]);
      expect(invocations[0]?.env).toMatchObject({
        XDG_DATA_HOME: "/host/data",
        MUSE_NO_AUTO_UPDATE: "1",
        MISE_OFFLINE: "1",
      });
    }).pipe(
      Effect.provide([NodeServices.layer, MuseUsageHome.layer]),
      onPath,
      Effect.provideService(HostProcess.Environment, {
        PATH: HOST_PATH,
        XDG_DATA_HOME: "/host/data",
      }),
    ),
  );

  it.effect("uses the expanded HomeDirectory and falls back cleanly when CLI is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "muse-missing-" });
      const museHome = path.join(tempHome, "native-home");
      const cli = yield* makeFakeMuseHomeCli(tempHome, "muse", museHome);
      if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
      const directories = yield* museUsageReader.directories(
        {
          instanceId: ProviderInstanceId.make("muse"),
          configured: true,
          config: decodeSettings({ binaryPath: cli.launcher }),
          environment: {},
        },
        { awaitRefresh: false },
      );
      expect(directories).toEqual([]);
      expect(yield* cli.readInvocations()).toEqual([]);
    }).pipe(
      Effect.provide([NodeServices.layer, MuseUsageHome.layer]),
      Effect.provideService(SpawnExecutableResolution, async () => undefined),
    ),
  );

  it.effect(
    "reuses discovery across accounts, date scans, and equivalent effective environments",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "muse-reuse-" });
        const museHome = path.join(tempHome, "native-home");
        const cli = yield* makeFakeMuseHomeCli(path.join(tempHome, "bin"), "muse", museHome);
        const relativeBinary = `~/bin/${path.basename(cli.launcher)}`;
        if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
        const instance = {
          instanceId: ProviderInstanceId.make("disabled-muse"),
          configured: true,
          config: decodeSettings({ binaryPath: relativeBinary, enabled: false }),
          environment: { PATH: HOST_PATH, XDG_DATA_HOME: "/data" },
        };
        const first = yield* museUsageReader
          .directories(instance, AWAIT_REFRESH)
          .pipe(Effect.provideService(HostProcess.HomeDirectory, tempHome));
        const second = yield* museUsageReader
          .directories(
            {
              ...instance,
              instanceId: ProviderInstanceId.make("another-account"),
              config: decodeSettings({ binaryPath: cli.launcher, enabled: true }),
              environment: {
                XDG_DATA_HOME: "/data",
                PATH: HOST_PATH,
                UNUSED: undefined,
                META_API_KEY: "ignored",
              },
            },
            AWAIT_REFRESH,
          )
          .pipe(Effect.provideService(HostProcess.HomeDirectory, tempHome));
        expect(second).toEqual(first);
        expect(first).toEqual([
          { dir: path.join(museHome, "sessions"), fileName: "session.jsonl" },
        ]);
        expect(yield* cli.readInvocations()).toHaveLength(1);
      }).pipe(
        Effect.provide([NodeServices.layer, MuseUsageHome.layer]),
        onPath,
        Effect.provideService(HostProcess.Environment, {}),
      ),
  );

  it.effect("persists the discovered Muse home across restarts without respawning the CLI", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const museHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "muse-home-data-" });
      const cliDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "muse-home-bin-" });
      const cli = yield* makeFakeMuseHomeCli(cliDir, "muse", museHome);
      if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
      const instance = {
        instanceId: ProviderInstanceId.make("muse"),
        configured: true,
        config: decodeSettings({ binaryPath: cli.launcher }),
        environment: {},
      };

      const first = yield* museUsageReader
        .directories(instance, AWAIT_REFRESH)
        .pipe(Effect.provide(Layer.fresh(MuseUsageHome.layer)));
      expect(first).toEqual([{ dir: path.join(museHome, "sessions"), fileName: "session.jsonl" }]);
      expect(yield* cli.readInvocations()).toHaveLength(1);

      // Fresh MuseUsageHome instance loads from stateDir without spawning the Muse CLI.
      const second = yield* museUsageReader
        .directories(instance, { awaitRefresh: false })
        .pipe(Effect.provide(Layer.fresh(MuseUsageHome.layer)));
      expect(second).toEqual([{ dir: path.join(museHome, "sessions"), fileName: "session.jsonl" }]);
      expect(yield* cli.readInvocations()).toHaveLength(1);
    }).pipe(
      Effect.provide(
        TestProviderHost.layer().pipe(
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      onPath,
    ),
  );

  it.effect("falls back to the managed Muse binary when ProviderHost is available", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const platform = yield* HostProcess.Platform;
      const exeName = platform === "win32" ? "muse.exe" : "muse";
      const managedExe = path.join(
        host.paths.baseDir,
        "providers",
        "bin",
        "muse",
        "versions",
        "1.0.0",
        exeName,
      );
      yield* fileSystem.makeDirectory(path.dirname(managedExe), { recursive: true });
      yield* fileSystem.writeFileString(managedExe, "");
      yield* fileSystem.writeFileString(
        path.join(host.paths.baseDir, "providers", "setup.json"),
        JSON.stringify({ muse: { version: "1.0.0" } }),
      );
      const cliDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "muse-managed-cli-" });
      const museHome = path.join(cliDir, "native-home");
      const cli = yield* makeFakeMuseHomeCli(cliDir, "muse", museHome);
      const resolvedCommands: string[] = [];
      if (museUsageReader.kind !== "transcripts") throw new Error("Expected a transcript reader");
      const directories = yield* museUsageReader
        .directories(
          {
            instanceId: ProviderInstanceId.make("muse"),
            configured: true,
            config: decodeSettings({ binaryPath: "" }),
            environment: {},
          },
          AWAIT_REFRESH,
        )
        .pipe(
          Effect.provide(MuseUsageHome.layer),
          Effect.provideService(SpawnExecutableResolution, (command: string) => {
            resolvedCommands.push(command);
            return command === managedExe ? cli.launcher : undefined;
          }),
        );
      expect(directories).toEqual([
        { dir: path.join(museHome, "sessions"), fileName: "session.jsonl" },
      ]);
      expect(resolvedCommands).toContain(managedExe);
      expect(yield* cli.readInvocations()).toHaveLength(1);
    }).pipe(
      Effect.provide(
        TestProviderHost.layer().pipe(
          Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
      Effect.provideService(HostProcess.HomeDirectory, "/test-home"),
      Effect.provideService(HostProcess.Environment, { PATH: HOST_PATH }),
    ),
  );
});
