// @effect-diagnostics-next-line nodeBuiltinImport:off - observes the children the launcher spawns with Node built-ins.
import type * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off - the free-space probe is a plain Promise callback.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off - models the service manager reading disk through the launcher's Promise callback.
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { afterEach, vi } from "vite-plus/test";

import { renderBootServiceTask, renderBootServiceUnit } from "./cloud/bootService.ts";
import {
  databaseBackupBlocker,
  Launcher,
  main,
  readServiceEnvironment,
  readServiceState,
  registerServiceTask,
  serviceLauncherIsRunning,
  serviceLauncherIsServing,
  serviceLauncherLockPath,
  stateDirOwned,
  writeServiceState,
} from "./serviceLauncher.ts";
import {
  decodeServiceUnit,
  disabledServiceTask,
  parseServiceState,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STOP_MARKER_FILE,
} from "./cloud/serviceProtocol.ts";

const spawnedChildren = vi.hoisted((): Array<NodeChildProcess.ChildProcess> => []);
const windowsFixtureRuntimes = vi.hoisted(() => new Map<string, string>());
afterEach(() => windowsFixtureRuntimes.clear());
const spawnHook = vi.hoisted(() => ({
  current: undefined as ((child: NodeChildProcess.ChildProcess) => void) | undefined,
}));

const slowRm = vi.hoisted(() => ({
  path: undefined as string | undefined,
  started: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  const rm: typeof actual.rm = async (path, options) => {
    if (path === slowRm.path) {
      slowRm.started?.();
      await slowRm.wait;
    }
    return actual.rm(path, options);
  };
  const rename: typeof actual.rename = async (oldPath, newPath) => {
    if (oldPath === slowRm.path) {
      slowRm.started?.();
      await slowRm.wait;
    }
    return actual.rename(oldPath, newPath);
  };
  return { ...actual, rm, rename };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const { promisify } = await import("node:util");
  const run = promisify(actual.execFile);
  const execFile = vi.fn(actual.execFile);
  Object.defineProperty(execFile, promisify.custom, {
    value: (command: string, args: string[], options: NodeChildProcess.ExecFileOptions) => {
      const script = windowsFixtureRuntimes.get(command);
      return script === undefined
        ? run(command, args, options)
        : run(process.execPath, [script, ...args], options);
    },
  });
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const script = windowsFixtureRuntimes.get(args[0].replaceAll("\\", "/"));
    const child =
      script === undefined
        ? actual.spawn(...args)
        : actual.spawn(process.execPath, [script, ...args[1]], args[2]);
    spawnedChildren.push(child);
    spawnHook.current?.(child);
    return child;
  };
  return { ...actual, spawn: spawn as typeof actual.spawn, execFile };
});

const writeSparseFile = (filePath: string, size: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(filePath, "");
    yield* fs.truncate(filePath, size);
  });

const unitPlan = (directory: string, version: string) => {
  const root = directory.replaceAll("\\", "/");
  return {
    program: [`${root}/runtime/versions/${version}/che`, "__service-launcher"],
    baseDir: root,
    logPath: `${root}/logs/boot-service.log`,
    unitPath: `${root}/unit/checode.service`,
  };
};

const writeFakeRuntime = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  versionDir: string,
  childSource: string,
) =>
  Effect.gen(function* () {
    const isWindows = (yield* HostProcess.Platform) === "win32";
    const entryPath = path.join(versionDir, isWindows ? "che.exe" : "che");
    yield* fs.makeDirectory(versionDir, { recursive: true });
    if (isWindows) {
      const script = path.join(
        versionDir,
        childSource.includes("import ") ? "child.mjs" : "child.cjs",
      );
      // Bridge the Windows IPC stop message to Unix fixtures' SIGTERM handlers.
      const shutdown = `
process.on("message", (message) => {
  if (message?.type === "stop" && !process.emit("SIGTERM", "SIGTERM")) process.exit(0);
});
if (process.listenerCount("message") === 1) process.channel?.unref();
`;
      yield* fs.writeFileString(script, childSource + shutdown);
      windowsFixtureRuntimes.set(entryPath.replaceAll("\\", "/"), script);
    }
    yield* fs.writeFileString(entryPath, `#!${process.execPath}\n${childSource}`);
    yield* fs.chmod(entryPath, 0o755);
    yield* fs.writeFileString(
      path.join(versionDir, ".install-complete"),
      `${path.basename(versionDir)}\n`,
    );
    return entryPath;
  });

const runLauncher = async (root: string) => {
  vi.stubEnv("CHECODE_HOME", root);
  try {
    await main();
  } finally {
    vi.unstubAllEnvs();
  }
};

const fakeServiceUnit = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  version: string,
) =>
  Effect.gen(function* () {
    const plan = unitPlan(root, version);
    yield* fs.makeDirectory(path.dirname(plan.unitPath), { recursive: true });
    const contents = renderBootServiceUnit(plan);
    yield* fs.writeFileString(plan.unitPath, contents);
    const unit = {
      path: plan.unitPath,
      reloads: 0,
      loadedContents: contents,
      failReload: false,
      reload: async () => {
        unit.reloads += 1;
        if (unit.failReload) throw new Error("daemon-reload failed");
        unit.loadedContents = await NodeFSP.readFile(unit.path, "utf8");
      },
    };
    return unit;
  });

const runAndStop = (launcher: Launcher) =>
  Effect.gen(function* () {
    const running = launcher.run();
    yield* Effect.promise(() => launcher.stop("SIGTERM"));
    yield* Effect.promise(() => running);
  });

const expectLauncherFailure = (launcher: Launcher) =>
  Effect.promise(() =>
    launcher.run().then(
      () => "launcher unexpectedly completed",
      (cause: unknown) => String(cause),
    ),
  );

const makeLauncherFixture = (options: {
  readonly prefix: string;
  readonly childSource?: string;
  readonly versions?: ReadonlyArray<string>;
  readonly dbFile?: string;
  readonly dbContents?: string;
  readonly update?: Parameters<typeof writeServiceState>[1]["update"];
  readonly writeState?: boolean;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: options.prefix });
    const statePath = path.join(root, "runtime", "service-state.json");
    const databasePath = path.join(root, "userdata", options.dbFile ?? "state.sqlite");
    if (options.dbContents !== undefined) {
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, options.dbContents);
    }
    if (options.childSource !== undefined) {
      for (const version of options.versions ?? ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          options.childSource,
        );
      }
    }
    if (options.writeState !== false) {
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          ...(options.update === undefined ? {} : { update: options.update }),
        }),
      );
    }
    const readState = () => Effect.promise(() => readServiceState(statePath));
    const createLauncher = (launcherOptions?: ConstructorParameters<typeof Launcher>[2]) =>
      readState().pipe(Effect.map((state) => new Launcher(root, state, launcherOptions)));
    return { fs, path, root, statePath, databasePath, readState, createLauncher };
  });

it("rejects contradictory service state", () => {
  const cases = [
    {
      id: "update-1",
      fromVersion: "0.0.30",
      targetVersion: "0.0.32",
      dbPath: "/tmp/state.sqlite",
      status: "pending",
    },
    { id: "update-3", fromVersion: "1.0.0", targetVersion: "1.1.0", status: "pending" },
    {
      id: "update-2",
      fromVersion: "1.0.0",
      targetVersion: "0.9.0",
      dbPath: "/tmp/state.sqlite",
      status: "pending",
    },
  ];
  for (const update of cases) {
    assert.isUndefined(
      parseServiceState(
        JSON.stringify({ protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0", update }),
      ),
    );
  }
});

it.layer(NodeServices.layer)("service state persistence", (it) => {
  it.effect.each(["startup", "home probe error", "update handoff", "trial exit", "stop"] as const)(
    "waits for disk recovery during %s without losing the update lifecycle",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-disk-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "statev2.sqlite");
        let backupPath = path.join(root, "runtime", "db-backup", "disk-update");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before trial");
        const childSource = `
const fs = require("node:fs");
const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  if (context.childVersion !== context.update.targetVersion) throw new Error("wrong trial version");
  if (fs.readFileSync(${JSON.stringify(path.dirname(backupPath))} + "/" + context.update.id + "/database", "utf8") !== "before trial") {
    throw new Error("missing original backup");
  }
  if (${JSON.stringify(scenario)} === "trial exit") {
    fs.writeFileSync(context.update.dbPath, "migrated");
    process.on("message", () => process.exit(1));
    process.send("migrated");
  } else {
    process.send({ type: "prepared", updateId: context.update.id });
    process.on("message", (message) => {
      if (message.type === "committed") process.send("ready");
    });
  }
} else if (${JSON.stringify(scenario)} === "update handoff" && context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-accepted") process.send("exiting");
    if (message === "exit") process.exit(0);
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
} else {
  process.send("ready");
}
setInterval(() => {}, 1_000);
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            ...(scenario === "trial exit"
              ? {
                  update: {
                    id: "disk-update",
                    fromVersion: "1.0.0",
                    targetVersion: "1.1.0",
                    dbPath: databasePath,
                    status: "pending" as const,
                  },
                }
              : {}),
          }),
        );
        let low = scenario === "startup" || scenario === "home probe error" || scenario === "stop";
        const blocked = Promise.withResolvers<void>();
        const ready = Promise.withResolvers<void>();
        const probing = Promise.withResolvers<void>();
        const capacityResult = Promise.withResolvers<void>();
        const stats = yield* Effect.promise(() => NodeFSP.statfs(root));
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            vi.useFakeTimers({
              toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
            });
            const capacity = vi.spyOn(NodeFSP, "statfs").mockImplementation(async (directory) => {
              if (scenario === "stop" && directory === root) {
                probing.resolve();
                await capacityResult.promise;
              }
              if (scenario === "home probe error" && directory === root) {
                throw new Error("statfs unavailable");
              }
              return { ...stats, bavail: low ? 0 : 1024 ** 4, bsize: 1 };
            });
            const log = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("Waiting for free space")) blocked.resolve();
              return true;
            });
            spawnHook.current = (child) =>
              child.on("message", (message) => {
                if (message === "ready") ready.resolve();
                if (message === "migrated" || message === "exiting") {
                  low = true;
                  child.send("exit");
                }
              });
            return { capacity, log };
          }),
          ({ capacity, log }) =>
            Effect.sync(() => {
              capacity.mockRestore();
              log.mockRestore();
              spawnHook.current = undefined;
              vi.useRealTimers();
            }),
        );
        const beforeSpawns = spawnedChildren.length;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        const running = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running;
          }),
        );
        if (scenario === "stop") {
          yield* Effect.promise(() => probing.promise);
          const stopping = launcher.stop("SIGTERM");
          capacityResult.resolve();
          yield* Effect.promise(() => stopping);
          yield* Effect.promise(() => running);
          assert.equal(spawnedChildren.length, beforeSpawns);
          assert.equal(vi.getTimerCount(), 0);
          return;
        }
        yield* Effect.promise(() => Promise.race([blocked.promise, ready.promise, running]));
        assert.equal(
          spawnedChildren.length - beforeSpawns,
          scenario === "trial exit" || scenario === "update handoff" ? 1 : 0,
        );
        if (scenario === "update handoff") {
          backupPath = path.join(
            root,
            "runtime",
            "db-backup",
            (yield* Effect.promise(() => readServiceState(statePath))).update!.id,
          );
        }
        assert.equal(yield* fs.exists(backupPath), scenario === "trial exit");
        if (scenario === "trial exit") {
          assert.equal(yield* fs.readFileString(databasePath), "migrated");
        }
        low = false;
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        yield* Effect.promise(() => Promise.race([ready.promise, running]));
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, scenario === "update handoff" ? "1.1.0" : "1.0.0");
        assert.equal(
          state.update?.status,
          scenario === "update handoff"
            ? "committed"
            : scenario === "trial exit"
              ? "rolled-back"
              : undefined,
        );
        assert.equal(yield* fs.readFileString(databasePath), "before trial");
        assert.isFalse(yield* fs.exists(backupPath));
        assert.equal(yield* fs.exists(`${backupPath}.retained`), scenario === "trial exit");
      }),
  );

  it.effect(
    "loads optional service.env literally without changing inherited or managed variables",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-env-" });
        const inherited = Object.freeze({
          PATH: "inherited-path",
          CHECODE_HOME: root,
          Che_BOOT_SERVICE_UNIT: "managed-unit",
          Che_SERVICE_LAUNCHER_CONTEXT: "managed-context",
          CHECODE_PORT: "ambient",
        });
        yield* fs.writeFileString(
          path.join(root, SERVICE_ENV_FILE),
          [
            "# service configuration",
            "export CHECODE_PORT=1234 # inline comment",
            'CHECODE_TOKEN="literal $HOME ${USER} $(whoami) # token"',
            'MULTILINE="first\nsecond"',
            "EMPTY=",
            "Path=/bad",
            "checode_home=/bad",
            "CHECODE_DATA_HOME=/bad",
            "CHE_HOME=/bad",
            "che_boot_service_unit=bad",
            "che_service_launcher_context=bad",
          ].join("\n"),
        );
        assert.deepEqual(yield* Effect.promise(() => readServiceEnvironment(root, inherited)), {
          ...inherited,
          CHECODE_PORT: "1234",
          CHECODE_TOKEN: "literal $HOME ${USER} $(whoami) # token",
          MULTILINE: "first\nsecond",
          EMPTY: "",
        });
      }),
  );

  it.effect("registers its task again without enabling one the CLI disabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-launcher-task-" });
      const unitPath = path.join(root, "checode-task.xml");
      const unit = renderBootServiceTask(unitPlan(root, "1.1.0"), {
        userId: "PC\\theo",
        homeDir: "C:\\Users\\theo",
        conhostPath: "conhost.exe",
      });
      yield* fs.writeFileString(unitPath, unit);
      let task = disabledServiceTask(unit.replace("1.1.0", "1.0.0"));
      const schtasks = async (...args: ReadonlyArray<string>) => {
        if (args[0] === "/Create") task = decodeServiceUnit(await NodeFSP.readFile(args[2] ?? ""));
        return { stdout: task };
      };
      yield* Effect.promise(() => registerServiceTask(unitPath, "checode-PC-theo", schtasks));
      assert.equal(task, disabledServiceTask(unit));
      assert.deepEqual(yield* fs.readDirectory(root), ["checode-task.xml"]);
      task = unit.replace("1.1.0", "1.0.0");
      yield* Effect.promise(() => registerServiceTask(unitPath, "checode-PC-theo", schtasks));
      assert.equal(task, unit);
    }),
  );

  it.effect("adopts a legacy install record without rewriting it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-launcher-migrate-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const activeVersion = "0.0.43-nightly.20260919.1962+build.1";
      const versionDir = path.join(root, "runtime", "versions", activeVersion);
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `import { writeFileSync } from "node:fs"; writeFileSync(new URL("./started", import.meta.url), ""); process.exit(0);`,
      );
      const legacyContents = `{ "protocol": 2, "activeVersion": "${activeVersion}" }`;
      yield* fs.writeFileString(statePath, legacyContents);
      const restartPending = path.join(root, "runtime", ".restart-pending");
      yield* fs.writeFileString(restartPending, `${activeVersion}\n`);

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );
      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
      assert.isFalse(yield* fs.exists(restartPending));
      assert.equal(yield* fs.readFileString(statePath), legacyContents);
    }),
  );

  it.effect("refuses invalid or incomplete legacy state without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-launcher-reject-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
      const childCount = spawnedChildren.length;
      const missingRuntime = '{ "protocol": 2, "activeVersion": "1.0.0" }';
      yield* fs.writeFileString(statePath, missingRuntime);
      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow(
          "Selected che@1.0.0 runtime is missing or incomplete.",
        ),
      );
      assert.equal(yield* fs.readFileString(statePath), missingRuntime);

      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);\n",
      );
      const legacy = { protocol: 2, activeVersion: "1.0.0" };
      for (const contents of [
        JSON.stringify({
          ...legacy,
          update: {
            id: "u",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: "/tmp/state.sqlite",
            status: "pending",
          },
        }),
        JSON.stringify({ ...legacy, extra: true }),
        JSON.stringify({ ...legacy, protocol: 1 }),
        "{ invalid JSON",
      ]) {
        yield* fs.writeFileString(statePath, contents);
        yield* Effect.promise(() =>
          expect(runLauncher(root)).rejects.toThrow("Service state is invalid or unsupported."),
        );
        assert.equal(yield* fs.readFileString(statePath), contents);
      }
      assert.equal(spawnedChildren.length, childCount);
    }),
  );

  it.effect("recovers a rolled-back update without overwriting another Che home's unit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-launcher-repoint-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: {
            id: "update-1",
            fromVersion: "1.1.0",
            targetVersion: "1.2.0",
            status: "rolled-back",
          },
        }),
      );
      const unit = yield* fakeServiceUnit(fs, path, root, "1.2.0");
      const expected = renderBootServiceUnit(unitPlan(root, "1.2.0"));
      const createLauncher = Effect.gen(function* () {
        return new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)), {
          serviceUnit: unit,
        });
      });
      yield* runAndStop(yield* createLauncher);
      assert.equal(yield* fs.readFileString(unit.path), expected);

      const staleLauncher = yield* createLauncher;
      const otherRoot = path.join(root, "other-home");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(otherRoot, "runtime", "versions", "1.0.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      const otherStatePath = path.join(otherRoot, "runtime", "service-state.json");
      yield* Effect.promise(() =>
        writeServiceState(otherStatePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const otherUnit = renderBootServiceUnit({
        ...unitPlan(otherRoot, "1.0.0"),
        unitPath: unit.path,
      });
      yield* fs.writeFileString(unit.path, otherUnit);
      yield* Effect.promise(() => unit.reload());
      const oldHomeState = yield* fs.readFileString(statePath);
      const otherState = yield* fs.readFileString(otherStatePath);

      yield* runAndStop(staleLauncher);
      assert.equal(yield* fs.readFileString(statePath), oldHomeState);
      assert.equal(yield* fs.readFileString(otherStatePath), otherState);
      assert.equal(yield* fs.readFileString(unit.path), otherUnit);
      assert.equal(unit.loadedContents, otherUnit);
    }),
  );

  it.effect("waits without exiting and restarts once the other owner releases the Che home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-reclaim-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
      yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        [
          `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
          `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
          `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
          'process.send("owner");',
          "setInterval(() => {}, 1_000);",
        ].join("\n"),
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
      otherOwner.exec("BEGIN EXCLUSIVE;");
      const refused = Promise.withResolvers<void>();
      const owned = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("owns this Che home")) refused.resolve();
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          spawnHook.current = (child) => child.once("message", () => owned.resolve());
        }),
        () =>
          Effect.sync(() => {
            spawnHook.current = undefined;
          }),
      );
      const spawnsBefore = spawnedChildren.length;
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { stateDirOwnerPollMs: 10 },
      );
      let completed = false;
      const running = launcher.run().finally(() => {
        completed = true;
      });
      yield* Effect.promise(() => refused.promise);
      assert.isFalse(completed);
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsServing(root)));
      otherOwner.close();
      yield* Effect.promise(() => owned.promise);
      assert.isTrue(yield* Effect.promise(() => serviceLauncherIsServing(root)));
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.strictEqual(spawnedChildren.length - spawnsBefore, 2);
    }),
  );

  it.effect(
    "keeps a pending update while owned and preserves owner writes after interrupted backup cleanup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-reclaim-update-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const backupDir = path.join(root, "runtime", "db-backup", "update-1");
        const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const startsPath = path.join(root, "starts.log");
        yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before update");
        yield* fs.writeFileString(`${databasePath}-wal`, "old WAL");
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            [
              `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
              `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
              `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
              "const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);",
              `require("node:fs").appendFileSync(${JSON.stringify(startsPath)}, context.childVersion + "\\n");`,
              'if (context.update?.status === "pending") {',
              `  require("node:fs").writeFileSync(${JSON.stringify(databasePath)}, "migrated by failed trial");`,
              "  process.exit(1);",
              "}",
              'process.send("active");',
              "setInterval(() => {}, 1_000);",
            ].join("\n"),
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );
        using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
        otherOwner.exec("BEGIN EXCLUSIVE;");
        const refused = Promise.withResolvers<void>();
        const active = Promise.withResolvers<void>();
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
              if (String(chunk).includes("owns this Che home")) refused.resolve();
              return true;
            }),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            spawnHook.current = (child) =>
              child.on("message", (message) => message === "active" && active.resolve());
          }),
          () =>
            Effect.sync(() => {
              spawnHook.current = undefined;
            }),
        );
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { stateDirOwnerPollMs: 10 },
        );
        const rm = NodeFSP.rm;
        using cleanup = vi.spyOn(NodeFSP, "rm").mockImplementation(async (target, options) => {
          if (options?.recursive && typeof target === "string" && target.startsWith(backupDir)) {
            const main = path.join(target, "database");
            if (NodeFS.existsSync(main)) {
              await rm(main);
              throw new Error("Interrupted backup cleanup");
            }
          }
          return rm(target, options);
        });
        const running = launcher.run();
        yield* Effect.promise(() => refused.promise);
        cleanup.mockRestore();
        const idle = yield* Effect.promise(() => readServiceState(statePath));
        assert.isFalse(yield* fs.exists(backupDir));
        assert.isTrue(yield* fs.exists(path.join(`${backupDir}.staging`, "database-wal")));

        yield* fs.writeFileString(databasePath, "written by the other owner");
        yield* fs.remove(`${databasePath}-wal`);
        otherOwner.close();
        yield* Effect.promise(() => active.promise);
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.strictEqual(idle.update?.status, "pending");
        assert.strictEqual(state.activeVersion, "1.0.0");
        assert.strictEqual(state.update?.status, "rolled-back");
        assert.strictEqual(yield* fs.readFileString(startsPath), "1.1.0\n1.0.0\n");
        assert.strictEqual(yield* fs.readFileString(databasePath), "written by the other owner");
        assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
      }),
  );

  it.effect("confirms a committed update before dropping its backup", () =>
    Effect.gen(function* () {
      const { fs, path, root, statePath, databasePath, createLauncher } =
        yield* makeLauncherFixture({
          prefix: "che-service-slow-discard-",
          dbContents: "before trial",
        });
      const backupPath = path.join(root, "runtime", "db-backup", "update-1");
      const childSource = `
import { existsSync } from "node:fs";
const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);
let answered = false;
process.on("message", (message) => {
  if (message.type !== "committed" || answered) return;
  answered = true;
  process.send({ type: "confirms", backupPresent: existsSync(${JSON.stringify(backupPath)}) });
});
process.send({ type: "prepared", updateId: context.update.id });
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* fs.makeDirectory(path.join(backupPath, "database"), { recursive: true });
      yield* fs.writeFileString(path.join(backupPath, "database", "state.sqlite"), "before trial");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      const discardStarted = Promise.withResolvers<void>();
      const releaseDiscard = Promise.withResolvers<void>();
      const confirmed = Promise.withResolvers<boolean | null>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          slowRm.path = backupPath;
          slowRm.started = () => discardStarted.resolve();
          slowRm.wait = releaseDiscard.promise;
          spawnHook.current = (child) =>
            child.on("message", (message) => {
              const confirms = message as { type?: unknown; backupPresent?: boolean | null };
              if (confirms.type === "confirms") confirmed.resolve(confirms.backupPresent ?? null);
            });
        }),
        () =>
          Effect.sync(() => {
            releaseDiscard.resolve();
            slowRm.path = undefined;
            slowRm.started = undefined;
            slowRm.wait = undefined;
            spawnHook.current = undefined;
          }),
      );
      const launcher = yield* createLauncher();
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          releaseDiscard.resolve();
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      yield* Effect.promise(() => discardStarted.promise);
      assert.isTrue(yield* Effect.promise(() => confirmed.promise));
      releaseDiscard.resolve();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.isFalse(yield* fs.exists(backupPath));
    }),
  );

  it.effect("treats the Che home as owned while the lock or a pre-lock server holds it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-owned-" });
      const stateDir = path.join(root, "userdata");
      const recordPath = path.join(stateDir, "server-runtime.json");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));

      using owner = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
      owner.exec("BEGIN EXCLUSIVE;");
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      owner.close();

      const record = { version: 1, pid: process.pid, port: 1, origin: "", startedAt: "" };
      yield* fs.writeFileString(recordPath, JSON.stringify(record));
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, ownerId: "lock-aware" }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(
        recordPath,
        JSON.stringify({ ...record, startedAt: "1970-01-01T00:00:00Z" }),
      );
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, pid: 2 ** 22 + 1 }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
    }),
  );

  it.effect(
    "commits after prepared, survives unit failure, and retries a failed reload on restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({
          prefix: path.sep === "\\" ? "che-service 100% & (test)-" : "che-service 100% & <test>-",
        });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const activatedPath = path.join(root, "activated");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before trial");
        const unit = yield* fakeServiceUnit(fs, path, root, "1.0.0");
        yield* fs.remove(unit.path);
        const childSource = `
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);
assert.equal(context.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
if (context.update?.status === "pending") {
  assert.equal(existsSync(${JSON.stringify(unit.path)}), false);
  process.on("message", (message) => {
    if (message.type === "committed") {
      const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update.status, "committed");
      writeFileSync(${JSON.stringify(activatedPath)}, message.updateId);
      process.exit(0);
    }
  });
  process.send({ type: "prepared", updateId: context.update.id });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({ protocol: 3, activeVersion: "1.0.0" }),
        );
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { serviceUnit: unit },
        );
        assert.include(
          yield* expectLauncherFailure(launcher),
          "Active child exited unexpectedly (0)",
        );
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, "1.1.0");
        assert.equal(state.update?.status, "committed");
        assert.equal(yield* fs.readFileString(activatedPath), state.update?.id);
        assert.equal(unit.reloads, 0);

        const original = renderBootServiceUnit(unitPlan(root, "1.0.0"));
        const expected = renderBootServiceUnit(unitPlan(root, "1.1.0"));
        yield* fs.writeFileString(unit.path, original);
        unit.failReload = true;
        const recover = () =>
          Effect.gen(function* () {
            yield* runAndStop(
              new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)), {
                serviceUnit: unit,
              }),
            );
          });
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, original);
        unit.failReload = false;
        yield* recover();
        assert.equal(unit.loadedContents, expected);
        assert.equal(unit.reloads, 2);
      }),
  );

  it.effect.each(["current", "stale"] as const)(
    "renews the prepared deadline only for this trial's migration reports (%s)",
    (report) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-migrating-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "statev2.sqlite");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "before trial");
        const childSource = `
const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);
const updateId = context.update?.id;
if (context.update?.status === "pending") {
  process.on("message", (message) => {
    if (message === "tick" || message === "stale") {
      process.send({ type: "migrating", updateId: message === "tick" ? updateId : "old" });
      process.send("ticked");
    }
    if (message === "finish") process.send({ type: "prepared", updateId });
    if (message.type === "committed") process.send("ready");
  });
  process.send("trial");
} else {
  process.send("rolled back");
}
setInterval(() => {}, 1_000);
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "slow-migration",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
          () => Effect.sync(() => vi.useRealTimers()),
        );
        let trial: NodeChildProcess.ChildProcess | undefined;
        let next = Promise.withResolvers<string>();
        spawnHook.current = (child) => {
          child.on("message", (message) => {
            if (message === "trial") trial = child;
            if (typeof message === "string") next.resolve(message);
          });
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            spawnHook.current = undefined;
          }),
        );
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { backupSpaceProbe: { readFreeBytes: () => Promise.resolve(1024 ** 4) } },
        );
        const running = launcher.run();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await launcher.stop("SIGTERM");
            await running;
          }),
        );
        const receive = async () => {
          const message = await next.promise;
          next = Promise.withResolvers<string>();
          return message;
        };
        assert.equal(yield* Effect.promise(receive), "trial");
        if (report === "stale") {
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20 * 60_000));
          trial!.send("stale");
          assert.equal(yield* Effect.promise(receive), "ticked");
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10 * 60_000));
          assert.equal(yield* Effect.promise(receive), "rolled back");
          const state = yield* Effect.promise(() => readServiceState(statePath));
          assert.equal(state.activeVersion, "1.0.0");
          assert.equal(state.update?.status, "rolled-back");
          return;
        }
        for (let round = 0; round < 3; round += 1) {
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20 * 60_000));
          trial!.send("tick");
          assert.equal(yield* Effect.promise(receive), "ticked");
        }
        trial!.send("finish");
        assert.equal(yield* Effect.promise(receive), "ready");
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, "1.1.0");
        assert.equal(state.update?.status, "committed");
      }),
  );

  it.effect("rolls back invalid trials with the startup environment", () =>
    Effect.gen(function* () {
      const { fs, path, root, databasePath, readState, createLauncher } =
        yield* makeLauncherFixture({
          prefix: "che-service-launcher-rollback-",
          dbContents: "before trial",
          writeState: true,
        });
      const observationsPath = path.join(root, "environment-observations.jsonl");
      const envPath = path.join(root, SERVICE_ENV_FILE);
      yield* fs.writeFileString(envPath, "CHECODE_TEST_SERVICE_TOKEN=initial\n");
      vi.stubEnv("CHECODE_HOME", root);
      vi.stubEnv("CHECODE_TEST_SERVICE_TOKEN", "inherited");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const childSource = `
import { appendFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);
appendFileSync(${JSON.stringify(observationsPath)}, JSON.stringify({
  token: process.env.CHECODE_TEST_SERVICE_TOKEN,
  update: context.update?.status ?? "active",
}) + "\\n");
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: "wrong-update" });
} else if (context.update === undefined) {
  writeFileSync(${JSON.stringify(envPath)}, "CHECODE_TEST_SERVICE_TOKEN=changed\\n");
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const unit = yield* fakeServiceUnit(fs, path, root, "0.9.0");
      const launcher = yield* createLauncher({
        serviceUnit: unit,
        environment: yield* Effect.promise(() => readServiceEnvironment(root)),
      });
      yield* expectLauncherFailure(launcher);

      const state = yield* readState();
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        state.update?.status === "rolled-back" ? state.update.reason : undefined,
        "invalid-prepared",
      );
      assert.equal(
        yield* fs.readFileString(unit.path),
        renderBootServiceUnit(unitPlan(root, "1.0.0")),
      );
      const observations = (yield* fs.readFileString(observationsPath))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(observations, [
        { token: "initial", update: "active" },
        { token: "initial", update: "pending" },
        { token: "initial", update: "rolled-back" },
      ]);
    }),
  );

  it.effect("preserves live files when an interrupted restore lacks the main backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-incomplete-restore-" });
      const dbPath = path.join(root, "statev2.sqlite");
      const backup = path.join(root, "runtime", "db-backup", "update-1");
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* fs.makeDirectory(backup, { recursive: true });
      yield* fs.writeFileString(path.join(backup, ".restore-pending"), "");
      yield* fs.writeFileString(path.join(backup, "database-wal"), "backup WAL");
      yield* fs.writeFileString(dbPath, "live database");
      yield* fs.writeFileString(`${dbPath}-wal`, "live WAL");
      yield* fs.writeFileString(`${dbPath}-shm`, "live SHM");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath,
            status: "pending",
          },
        }),
      );
      const state = yield* Effect.promise(() => readServiceState(statePath));
      yield* Effect.promise(() => expect(new Launcher(root, state).run()).rejects.toThrow(backup));
      assert.equal(yield* fs.readFileString(dbPath), "live database");
      assert.equal(yield* fs.readFileString(`${dbPath}-wal`), "live WAL");
      assert.equal(yield* fs.readFileString(`${dbPath}-shm`), "live SHM");
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
    }),
  );

  it.effect.each(["file", "dangling symlink"] as const)(
    "restores the database when a migrating trial exits (%s)",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-launcher-db-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const databaseFile =
          kind === "file" ? databasePath : path.join(root, "data", "original.sqlite");
        const linkTarget = path.join("..", "original.sqlite");
        const original = "database before migration";
        yield* fs.makeDirectory(path.dirname(databaseFile), { recursive: true });
        if (kind === "dangling symlink") {
          yield* fs.makeDirectory(path.join(root, "data", "sub"));
          yield* fs.symlink(path.join(root, "data", "sub"), path.dirname(databasePath));
        } else {
          yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        }
        yield* fs.writeFileString(databaseFile, original);
        if (kind !== "file") yield* fs.symlink(linkTarget, databasePath);
        const childSource = `
import { realpathSync, unlinkSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "database after migration");
  writeFileSync(context.update.dbPath + "-wal", "trial wal");
  writeFileSync(context.update.dbPath + "-shm", "trial shm");
  ${kind === "dangling symlink" ? "unlinkSync(realpathSync(context.update.dbPath));" : ""}
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* expectLauncherFailure(launcher);

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, "1.0.0");
        assert.equal(state.update?.status, "rolled-back");
        assert.equal(yield* fs.readFileString(databaseFile), original);
        if (kind !== "file") assert.equal(yield* fs.readLink(databasePath), linkTarget);
        assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
        assert.isFalse(yield* fs.exists(`${databasePath}-shm`));
        const updateId = state.update?.id;
        assert.isDefined(updateId);
        const snapshot = path.join(
          root,
          "runtime",
          "db-backup",
          `${updateId}.retained`,
          "database",
        );
        assert.equal(yield* fs.readFileString(snapshot), original);
        if (kind === "file") {
          yield* fs.rename(
            path.dirname(snapshot),
            path.join(root, "runtime", "db-backup", updateId),
          );
          yield* expectLauncherFailure(new Launcher(root, state));
          assert.equal(yield* fs.readFileString(snapshot), original);
        }
      }),
  );

  it.effect.each(["wal", "delete", "wal-crash", "wal-bad-header"] as const)(
    "backs up a %s database and restores its final state",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const journalMode = scenario === "delete" ? "delete" : "wal";
        const crash = scenario === "wal-crash";
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-launcher-online-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const observationsPath = path.join(root, "observations.json");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.symlink("actual.sqlite", databasePath);
        const seed = new NodeSqlite.DatabaseSync(databasePath);
        seed.exec(`
          PRAGMA journal_mode = ${journalMode};
          CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL);
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
          INSERT INTO orchestration_events (payload) SELECT 'before the update ' || i FROM n;
        `);
        seed.close();

        const encoded = JSON.stringify({
          root,
          databasePath,
          observationsPath,
          journalMode,
          crash,
          damageHeader: scenario === "wal-bad-header",
        });
        const childSource = `
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
const paths = ${encoded};
const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.observationsPath + ".trial", JSON.stringify(
    readdirSync(paths.root + "/runtime/db-backup/" + context.update.id).sort(),
  ));
  const trial = new DatabaseSync(context.update.dbPath);
  trial.exec("PRAGMA journal_mode = " + paths.journalMode + "; INSERT INTO orchestration_events (payload) VALUES ('trial');");
  trial.close();
  process.exit(1);
} else if (context.update === undefined) {
  const db = new DatabaseSync(paths.databasePath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = " + paths.journalMode + ";");
  const insert = db.prepare("INSERT INTO orchestration_events (payload) VALUES (?)");
  if (paths.damageHeader) {
    insert.run("written while serving");
    insert.run("last write before stopping");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  const writer = setInterval(() => { if (!paths.damageHeader) insert.run("written while serving"); }, 1);
  const stop = () => {
    clearInterval(writer);
    if (!paths.damageHeader) insert.run("last write before stopping");
    const backupRoot = paths.root + "/runtime/db-backup";
    if (paths.damageHeader) {
      const staged = backupRoot + "/" + readdirSync(backupRoot)[0] + "/database";
      writeFileSync(staged, Buffer.alloc(statSync(staged).size));
    }
    writeFileSync(paths.observationsPath, JSON.stringify({
      backupsAtStop: readdirSync(backupRoot).map((entry) => readdirSync(backupRoot + "/" + entry)),
      rows: db.prepare("SELECT count(*) AS n FROM orchestration_events").get().n,
    }));
    if (!paths.crash) db.close();
    process.exit(paths.crash ? 1 : 0);
  };
  process.once("SIGTERM", stop);
  if (paths.crash) {
    process.on("message", (message) => {
      if (message.type === "update-accepted") stop();
    });
  }
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          { backupSpaceProbe: { canClone: async () => false } },
        );
        yield* expectLauncherFailure(launcher);

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.update?.status, "rolled-back");
        const observed = JSON.parse(yield* fs.readFileString(observationsPath));
        assert.deepEqual(
          observed.backupsAtStop,
          journalMode === "wal" && !crash ? [["database"]] : [],
        );
        assert.isAbove(observed.rows, crash ? 500 : 501);
        if (scenario === "wal" || scenario === "delete") {
          assert.deepEqual(
            JSON.parse(yield* fs.readFileString(`${observationsPath}.trial`)),
            journalMode !== "wal"
              ? ["database"]
              : path.sep === "\\"
                ? [".wal-beside-link", "database", "database-wal"]
                : ["database", "database-wal"],
          );
        }
        const restored = new NodeSqlite.DatabaseSync(databasePath);
        try {
          assert.equal(restored.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
          assert.equal(
            restored.prepare("SELECT count(*) AS n FROM orchestration_events").get()?.n,
            observed.rows,
          );
          assert.equal(
            restored
              .prepare("SELECT count(*) AS n FROM orchestration_events WHERE payload = 'trial'")
              .get()?.n,
            0,
          );
          assert.equal(
            restored
              .prepare(
                "SELECT count(*) AS n FROM orchestration_events WHERE payload = 'last write before stopping'",
              )
              .get()?.n,
            1,
          );
        } finally {
          restored.close();
        }
      }),
  );

  it.effect("refuses a backup that cannot fit and leaves the server running", () =>
    Effect.gen(function* () {
      const { fs, path, root, databasePath, readState, createLauncher } =
        yield* makeLauncherFixture({
          prefix: "che-service-launcher-space-",
          dbContents: "database",
        });
      const replyPath = path.join(root, "rejection.txt");
      const trialMarker = path.join(root, "trial-started");
      const childSource = `
import { writeFileSync } from "node:fs";
const context = JSON.parse(process.env.Che_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(${JSON.stringify(trialMarker)}, "started");
  process.exit(1);
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-rejected") {
      writeFileSync(${JSON.stringify(replyPath)}, message.reason);
      process.exit(0);
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const launcher = yield* createLauncher({
        backupSpaceProbe: {
          readFreeBytes: () => Promise.resolve(0),
          canClone: () => Promise.resolve(true),
        },
      });
      yield* expectLauncherFailure(launcher);
      assert.include(yield* fs.readFileString(replyPath), "Not enough free disk space");
      assert.isFalse(yield* fs.exists(trialMarker));
      const state = yield* readState();
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("holds its lock while it serves and stops the server over IPC, marker set", () =>
    Effect.gen(function* () {
      const { fs, path, root, databasePath, createLauncher } = yield* makeLauncherFixture({
        prefix: "che-service-control-",
        dbContents: "database",
      });
      const reportPath = path.join(root, "stopped-with-marker");
      const childSource = `
const fs = require("node:fs");
process.on("message", (message) => {
  if (message.type !== "stop") return;
  fs.writeFileSync(${JSON.stringify(reportPath)}, String(fs.existsSync(${JSON.stringify(path.join(root, "runtime", SERVICE_STOP_MARKER_FILE))})));
  process.exit(0);
});
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const lockPath = serviceLauncherLockPath(root);
      const serving = Promise.withResolvers<void>();
      const launcher = yield* createLauncher({
        lockPath,
        stopChildOverIpc: true,
        backupSpaceProbe: {
          readFreeBytes: () => {
            serving.resolve();
            return Promise.resolve(0);
          },
          canClone: () => Promise.resolve(false),
        },
      });
      const running = launcher.run();
      yield* Effect.promise(() => Promise.race([serving.promise, running]));
      assert.isTrue(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.equal(yield* fs.readFileString(reportPath), "true");
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
    }),
  );

  it.effect("leaves a pending update alone when stopped during startup or backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-backup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          "setInterval(() => {}, 1000);\n",
        );
      }
      const dbPath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      yield* fs.writeFileString(dbPath, "database");
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const lockPath = serviceLauncherLockPath(root);
      const childCount = spawnedChildren.length;
      yield* runAndStop(new Launcher(root, pending, { lockPath }));
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      assert.deepEqual(spawnedChildren.slice(childCount), []);
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
      const backupDir = path.join(root, "runtime", "db-backup", "update-1");
      assert.isFalse(yield* fs.exists(backupDir));
      assert.isFalse(yield* fs.exists(`${backupDir}.staging`));
    }),
  );

  it.effect("reclaims partial backups left by killed updates before checking space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-launcher-orphan-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const backupRoot = path.join(root, "runtime", "db-backup");
      const orphan = path.join(backupRoot, "earlier-update.staging");
      const completed = path.join(backupRoot, "completed-update");
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* fs.writeFileString(path.join(orphan, "database"), "partial copy");
      yield* fs.makeDirectory(completed);
      yield* fs.writeFileString(path.join(completed, "database"), "complete copy");

      const blocker = yield* Effect.promise(() =>
        databaseBackupBlocker(root, databasePath, {
          readFreeBytes: () => Promise.resolve((NodeFS.existsSync(orphan) ? 8 : 11) * 1024 ** 3),
          canClone: () => Promise.resolve(false),
        }),
      );
      assert.isUndefined(blocker);
      assert.isFalse(yield* fs.exists(orphan));
      assert.isTrue(yield* fs.exists(path.join(completed, "database")));
    }),
  );

  it.effect("checks database backup space against clone or full-copy needs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-service-launcher-blocker-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const check = (free: number, cloneable: boolean) =>
        Effect.promise(() =>
          databaseBackupBlocker(root, databasePath, {
            readFreeBytes: () => Promise.resolve(free),
            canClone: () => Promise.resolve(cloneable),
          }),
        );
      assert.isUndefined(yield* check(11 * 1024 ** 3, false));
      assert.isUndefined(yield* check(1.5 * 1024 ** 3, true));
      assert.include((yield* check(0.5 * 1024 ** 3, true)) ?? "", "1.0 GB needed, 0.5 GB free");
      assert.include((yield* check(8 * 1024 ** 3, false)) ?? "", "10.8 GB needed, 8.0 GB free");
    }),
  );
});
