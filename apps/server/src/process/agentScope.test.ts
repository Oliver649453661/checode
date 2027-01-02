// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import { posixFixtureServices } from "@cheche/shared/testing/posixFixture";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { getWindowsJobPids, make, ownedAgentSlice } from "./agentScope.ts";

interface FakeUnit {
  activeState: string;
  result: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
  }) => Effect.Effect<A, E>,
  { leftovers = false, liveOwner = false }: { leftovers?: boolean; liveOwner?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const bin = yield* fileSystem.makeTempDirectoryScoped({ prefix: "che-agent-scope-" });
    for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
      yield* fileSystem.writeFileString(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ args }) =>
        Effect.sync(() => {
          const [, verb, unit = ""] = args;
          if (verb === "stop") units.delete(args.at(-1)!);
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=stop\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }),
    });
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const cgroupPath = (name: string) =>
      name.replaceAll("\\", "/").replace("/sys/fs/cgroup", cgroupRoot);
    const acquire = make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, { PATH: bin, XDG_RUNTIME_DIR: "/run/user/1" }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        exists: (path) => (path === "/bin/sh" ? Effect.succeed(true) : fileSystem.exists(path)),
        readFileString: (path, encoding) => fileSystem.readFileString(cgroupPath(path), encoding),
        readDirectory: (path, options) => fileSystem.readDirectory(cgroupPath(path), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(cgroupPath(path), data, options),
      }),
    );
    const scope = yield* acquire;
    return yield* body({ scope, units, stateDir, cgroupRoot });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "che-agent-scope-" }).pipe(
        Layer.provideMerge(posixFixtureServices),
      ),
    ),
  );

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  populated: boolean,
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  NodeFS.writeFileSync(NodePath.join(cgroupRoot, controlGroup, "memory.events"), "oom_kill 0\n");
  units.set(unit, { activeState: "active", result: "success", controlGroup });
};

describe("AgentScope service", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "keeps shared agents and surviving terminals independent of a stopped Windows job",
    () =>
      Effect.gen(function* () {
        const service = yield* make.pipe(
          Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
        );
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const command = {
          name: "test",
          command: process.execPath,
          args: ["-e", "setTimeout(() => process.exit(0), 30000)"],
        };
        const owned = yield* service.wrap({ ...command, threadId: "first" });
        const shared = yield* service.wrap({ ...command, shared: true, threadId: "second" });
        const terminal = yield* service.wrap({ ...command, survivesRestart: true });
        assert.isUndefined(terminal.unit);
        assert.isDefined(owned.unit);
        assert.isDefined(shared.unit);
        assert.notEqual(owned.unit, shared.unit);
        const spawn = (launch: typeof owned) =>
          spawner.spawn(ChildProcess.make(launch.command, launch.args, { windowsHide: true }));
        const first = yield* spawn(owned);
        const second = yield* spawn(shared);
        yield* service.hold(owned.unit!, first.pid);
        yield* service.hold(owned.unit!, second.pid);
        yield* service.hold(shared.unit!, second.pid);
        const windowsJobPids = getWindowsJobPids(service);
        assert.isDefined(windowsJobPids);
        expect(windowsJobPids!(owned.unit!)).toContain(first.pid);
        expect(windowsJobPids!(shared.unit!)).toContain(second.pid);
        expect(yield* service.kill("second")).toBe(false);
        yield* service.clear("second");
        expect(yield* service.kill("first")).toBe(true);
        expect(yield* service.kill("first")).toBe(false);
        expect(windowsJobPids!(owned.unit!)).toEqual([]);
        yield* service.stop(owned.unit!);
        yield* first.exitCode;
        const cleared = yield* service.wrap({ ...command, threadId: "third" });
        const third = yield* spawn(cleared);
        yield* service.hold(cleared.unit!, third.pid);
        expect(windowsJobPids!(cleared.unit!)).toContain(third.pid);
        yield* service.clear("third");
        expect(windowsJobPids!(cleared.unit!)).toEqual([]);
        yield* third.exitCode;
        expect(yield* second.isRunning).toBe(true);
        yield* service.stop(shared.unit!);
        yield* second.exitCode;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.merge(
            ServerConfig.layerTest(process.cwd(), { prefix: "che-win-job-" }),
            ProcessRunner.layer,
          ).pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
  );

  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect("force stop kills only the thread's own scope, never a shared agent", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const command = { command: "agent", args: [], name: "t" };
        const agent = yield* scope.wrap({ ...command, threadId: "a" });
        const shared = yield* scope.wrap({ ...command, threadId: "b", shared: true });
        for (const launch of [agent, shared]) exitedAgent(units, cgroupRoot, unitOf(launch), true);
        expect(yield* scope.kill("a")).toBe(true);
        expect(
          NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
        ).toBe("1");
        expect(yield* scope.kill("b")).toBe(false);
        expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(shared), "cgroup.kill"))).toBe(
          false,
        );
        expect(yield* scope.oomKilled("b")).toBe(false);
      }),
    ),
  );
  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, units, stateDir }) =>
        Effect.gen(function* () {
          expect(units.has(ownedAgentSlice(stateDir))).toBe(false);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-checode-agents.slice");
        }),
      { leftovers: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(
      ({ units, stateDir }) =>
        Effect.sync(() => expect(units.has(ownedAgentSlice(stateDir))).toBe(true)),
      {
        leftovers: true,
        liveOwner: true,
      },
    ),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        exitedAgent(units, cgroupRoot, "session-2.scope", true);
        yield* scope.stop("session-2.scope");
        expect(units.has("session-2.scope")).toBe(true);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, true);
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(units.has(unit)).toBe(true);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(units.has(unit)).toBe(false);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );
});
