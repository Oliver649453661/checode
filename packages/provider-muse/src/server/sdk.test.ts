import * as NodeServices from "@effect/platform-node/NodeServices";
import { spawnMspConnection, type MspHandshake, type SpawnedMspConnection } from "@muse-code/sdk";
import { it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import { SpawnExecutableResolution } from "@cheche/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect, onTestFinished } from "vite-plus/test";
import {
  createMuseSdkHost,
  createMuseSdkHostEffect,
  makeMuseEnvironment,
  museApprovalMode,
  museLaunch,
  museWorkspaceRoot,
  type MuseSdkHost,
  type MuseSdkHostOptions,
} from "./sdk.ts";

function pending<A>() {
  let resolve = (_value: A) => {};
  let reject = (_error: unknown) => {};
  const promise = new Promise<A>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeFakeSpawn() {
  const startup = pending<SpawnedMspConnection>();
  const shutdown = pending<{ code: number; signal: null }>();
  const calls: Array<Parameters<typeof spawnMspConnection>[0]> = [];
  let closeCalls = 0;
  const handshake = {
    initialize: () => startup.promise,
    close: () => {
      closeCalls += 1;
      return shutdown.promise;
    },
  } as unknown as MspHandshake;
  const spawn: typeof spawnMspConnection = (options) => {
    calls.push(options);
    return handshake;
  };
  const ready = {
    connection: {},
    initializeResult: { grantedCapabilities: [], schema: { version: 1 } },
    exited: shutdown.promise,
    fingerprintWarning: { warning: "additive optional" },
  } as unknown as SpawnedMspConnection;
  return { spawn, calls, startup, shutdown, closeCalls: () => closeCalls, ready };
}

describe("Muse SDK host", () => {
  it("excludes META_API_KEY without reading its value or mutating the supplied environment", () => {
    const source: NodeJS.ProcessEnv = { PATH: "/bin", MUSE_TEST: "yes" };
    let reads = 0;
    Object.defineProperty(source, "META_API_KEY", {
      enumerable: true,
      get: () => {
        reads += 1;
        throw new Error("The API override must not be read.");
      },
    });
    expect(makeMuseEnvironment(source)).toEqual({
      PATH: "/bin",
      MUSE_TEST: "yes",
      MUSE_NO_AUTO_UPDATE: "1",
    });
    expect(reads).toBe(0);
    expect(Object.keys(source)).toContain("META_API_KEY");
  });

  it("selects full access explicitly and keeps other runtime modes sandboxed", async () => {
    for (const mode of ["approval-required", "auto", "full-access"] as const) {
      const fake = makeFakeSpawn();
      const running = createMuseSdkHost(
        {
          binaryPath: "/custom/muse",
          cwd: "/workspace",
          runtimeMode: mode,
          environment: { PATH: "/bin" },
        },
        fake.spawn,
      );
      expect(fake.calls.at(-1)).toMatchObject({
        command: "/custom/muse",
        cwd: "/workspace",
        args:
          mode === "full-access"
            ? ["serve", "--trust-workspace", "--disable-sandbox"]
            : ["serve", "--trust-workspace"],
      });
      expect(museApprovalMode(mode)).toBe(mode === "full-access" ? "allowAll" : "promptUnmatched");
      fake.startup.resolve(fake.ready);
      const host = await running;
      fake.shutdown.resolve({ code: 0, signal: null });
      await host.close();
      await host.close();
      expect(fake.closeCalls()).toBe(1);
    }
  });

  it.effect(
    "observes native host exit while the SDK still waits for a detached stdout holder",
    () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        yield* Effect.promise(async () => {
          const processExited = pending<{ code: number | null; signal: NodeJS.Signals | null }>();
          const holderSource = `process.send("ready", () => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      });`;
          const fixture = `
        const { spawn } = require("node:child_process");
        require("node:readline").createInterface({ input: process.stdin }).on("line", async line => {
          const frame = JSON.parse(line);
          if (!("id" in frame)) return;
          let result = { schema: { version: 1, fingerprint: "che-native-fixture" }, grantedCapabilities: [] };
          if (frame.method === "fixture/exit") {
            const holder = spawn(process.execPath, ["-e", ${JSON.stringify(holderSource)}], {
              detached: true, stdio: ["ignore", 1, 2, "ipc"]
            });
            await new Promise(resolve => holder.once("message", resolve));
            result = { pid: holder.pid };
          }
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\\n",
            () => { if (frame.method === "fixture/exit") process.exit(7); });
        });
      `;
          let holderPid: number | undefined;
          let host: MuseSdkHost | undefined;
          const reap = () => {
            if (holderPid !== undefined) {
              try {
                process.kill(holderPid, "SIGKILL");
              } catch {
                /* Already reaped. */
              }
              holderPid = undefined;
            }
          };
          onTestFinished(async () => {
            reap();
            await host?.close();
          });
          try {
            host = await createMuseSdkHost(
              {
                binaryPath: process.execPath,
                launch: { command: process.execPath, args: ["-e", fixture] },
                onProcessExit: processExited.resolve,
              },
              spawnMspConnection,
            );
            let sdkExited = false;
            let connectionClosed = false;
            void host.exited.then(() => {
              sdkExited = true;
            });
            void host.connection.closed.then(() => {
              connectionClosed = true;
            });
            const response = await host.connection.request("fixture/exit", {});
            expect(response).toMatchObject({ pid: expect.any(Number) });
            holderPid = Number((response as { pid: number }).pid);
            expect(await processExited.promise).toEqual({ code: 7, signal: null });
            expect(sdkExited).toBe(false);
            expect(connectionClosed).toBe(false);
            reap();
            expect(await host.exited).toEqual({ code: 7, signal: null });
            await host.close();
            expect(connectionClosed).toBe(true);
          } finally {
            reap();
            await host?.close();
          }
        });
      }),
  );
});

describe("Muse launch", () => {
  const CMD = "C:\\Windows\\system32\\cmd.exe";
  const onWindows = (resolved: string | undefined, env: NodeJS.ProcessEnv = { ComSpec: CMD }) =>
    museLaunch("muse", env).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(SpawnExecutableResolution, async () => resolved),
    );

  it.effect("runs an exe directly and a launcher script under cmd.exe on Windows", () =>
    Effect.gen(function* () {
      expect(yield* onWindows("C:\\Muse\\muse.exe")).toEqual({
        command: "C:\\Muse\\muse.exe",
        args: [],
      });
      const spaced = "C:\\Users\\Jane Doe\\AppData\\Local\\Programs\\muse\\muse.cmd";
      expect(yield* onWindows(spaced)).toEqual({ command: CMD, args: ["/d", "/c", "@", spaced] });
      const spacedAmpersand = "C:\\Users\\R&D Team\\AppData\\Local\\Programs\\muse\\muse.cmd";
      expect(yield* onWindows(spacedAmpersand)).toEqual({
        command: CMD,
        args: ["/d", "/c", "@", spacedAmpersand],
      });
      expect(yield* onWindows("C:\\Users\\R&D(1)\\muse.cmd")).toEqual({
        command: CMD,
        args: ["/d", "/c", "C:\\Users\\R^&D^(1^)\\muse.cmd"],
      });
      expect((yield* onWindows("C:\\Muse\\muse.bat", { SYSTEMROOT: "C:\\Windows" })).command).toBe(
        "C:\\Windows\\System32\\cmd.exe",
      );
      expect(yield* onWindows(undefined)).toEqual({ command: "muse", args: [] });
    }),
  );

  // The SDK spawns natively: libuv would wait on a hung mount under the cwd or PATH.
  it.effect("launches through env on Linux, which enters the cwd and searches PATH", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const launched = (options: Parameters<typeof createMuseSdkHostEffect>[0]) =>
        Effect.gen(function* () {
          let captured: MuseSdkHostOptions | undefined;
          yield* createMuseSdkHostEffect(options, async (received) => {
            captured = received;
            return {} as MuseSdkHost;
          });
          return captured;
        });
      const throughEnv = yield* launched({ binaryPath: "muse", cwd: "/work space" });
      expect(throughEnv).toMatchObject({
        launch: { command: "/usr/bin/env", args: ["-C", "/work space", "--", "muse"] },
      });
      expect(throughEnv).not.toHaveProperty("cwd");
      // env would read this path as an assignment.
      expect(yield* launched({ binaryPath: "/opt/a=b/muse", cwd: "/work" })).toMatchObject({
        launch: { command: "/opt/a=b/muse", args: [] },
        cwd: "/work",
      });
    }),
  );
});

describe("Muse workspace root", () => {
  it.effect("resolves the native real path off Windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "muse-root-" });
      const target = path.join(dir, "eevee");
      const alias = path.join(dir, "EEVEE-link");
      yield* fs.makeDirectory(target);
      yield* fs.symlink(target, alias);
      const expected = yield* fs.realPath(target);
      expect(yield* museWorkspaceRoot(alias)).toBe(expected);
    }).pipe(
      Effect.provide(NodeServices.layer),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect("keeps a Windows root it cannot resolve, in verbatim form", () =>
    Effect.gen(function* () {
      expect(yield* museWorkspaceRoot("C:\\definitely-missing\\repo")).toBe(
        "\\\\?\\C:\\definitely-missing\\repo",
      );
      expect(yield* museWorkspaceRoot("C:/definitely-missing/repo")).toBe(
        "\\\\?\\C:\\definitely-missing\\repo",
      );
      expect(yield* museWorkspaceRoot("//server/share/missing")).toBe(
        "\\\\?\\UNC\\server\\share\\missing",
      );
    }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
  );
});
