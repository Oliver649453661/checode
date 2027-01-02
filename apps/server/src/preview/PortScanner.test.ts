import * as NodeNet from "node:net";

import { it as effectIt } from "@effect/vitest";
import {
  AuthSessionId,
  RpcClientId,
  ThreadId,
  type DiscoveredLocalServer,
} from "@cheche/contracts";
import * as ProcessGroup from "@cheche/provider-core/server/processGroup";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";
import { FetchHttpClient } from "effect/http";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WindowsProcessEnvironment from "../process/windowsProcessEnvironment.ts";
import * as WindowsProcessNames from "../process/windowsProcessNames.ts";
import * as WindowsTcpListeners from "../process/windowsTcpListeners.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PortScanner from "./PortScanner.ts";

const processProbeFailure: ProcessRunner.ProcessRunner["Service"]["run"] = (input) =>
  Effect.fail(
    new ProcessRunner.ProcessSpawnError({
      command: input.command,
      argumentCount: input.args.length,
      cwd: input.cwd,
      cause: PlatformError.systemError({
        _tag: "NotFound",
        module: "ChildProcess",
        method: "spawn",
        description: "PowerShell is not installed in the test environment",
      }),
    }),
  );

const layerNoProc = FileSystem.layerNoop({});

const layerForeground = Layer.effect(
  BackgroundPolicy.BackgroundPolicy,
  Effect.gen(function* () {
    const policy = yield* BackgroundPolicy.BackgroundPolicy;
    yield* policy.reportClientActivity(AuthSessionId.make("scanner-test"), RpcClientId.make(1), {
      clientId: "scanner-test",
      clientKind: "web",
      focused: true,
      visible: true,
      recentlyInteracted: true,
      scopes: [{ type: "server-config" }],
      ttlMs: 120_000,
      observedAt: DateTime.makeUnsafe(0),
    });
    return policy;
  }),
).pipe(
  Layer.provide(
    BackgroundPolicy.layer.pipe(
      Layer.provide(ServerSettings.layerTest()),
      Layer.provide(
        Layer.effect(
          HostPowerMonitor.HostPowerMonitor,
          HostPowerMonitor.make({
            source: "unknown",
            idle: "unknown",
            idleSeconds: null,
            locked: "unknown",
            suspended: false,
            onBattery: "unknown",
            lowPowerMode: "unknown",
            thermalState: "unknown",
            stale: true,
            updatedAt: DateTime.makeUnsafe(0),
          }),
        ),
      ),
    ),
  ),
);

const layerScanner = PortScanner.layer.pipe(Layer.provide(layerForeground));

const layerProbeFailure = (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  fetch: typeof globalThis.fetch = globalThis.fetch,
  fileSystem: Layer.Layer<FileSystem.FileSystem> = layerNoProc,
) =>
  layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        fileSystem,
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
        Layer.succeed(HostProcess.Platform, "linux"),
        FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetch))),
      ),
    ),
  );

const LSOF_TEST_PORT = 43_123;

const processOutput = (stdout: string): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(0),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

const ownedScanner = (processIds: ReadonlyArray<number> = [1234]) =>
  Effect.tap(PortScanner.PortDiscovery, (scanner) =>
    scanner.registerTerminalProcesses({
      threadId: "scanner-thread",
      terminalId: "scanner-terminal",
      processIds,
    }),
  );

const layerLsofScanner = (input: {
  readonly pid: () => number;
  readonly fetch: typeof globalThis.fetch;
  readonly stdout?: () => string;
}) =>
  layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.succeed(
              processOutput(input.stdout?.() ?? `p${input.pid()}\ncnode\nn*:${LSOF_TEST_PORT}\n`),
            ),
        }),
        Layer.succeed(HostProcess.Platform, "linux"),
        FetchHttpClient.layer.pipe(
          Layer.provide(Layer.succeed(FetchHttpClient.Fetch, input.fetch)),
        ),
      ),
    ),
  );

effectIt.effect("projects configured paths independently for simultaneous subscribers", () => {
  const docsUrl = `http://localhost:${LSOF_TEST_PORT}/docs`;
  const adminUrl = `http://localhost:${LSOF_TEST_PORT}/admin`;
  let ready = true;
  const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = String(input);
    return Promise.resolve(
      ready && (url === docsUrl || url === adminUrl)
        ? new Response("app", { headers: { "content-type": "text/html" } })
        : new Response("not found", { status: 404 }),
    );
  }) as typeof globalThis.fetch;
  const layer = layerLsofScanner({ pid: () => 1234, fetch: fetchFn });

  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    const docsSnapshots: ReadonlyArray<DiscoveredLocalServer>[] = [];
    const adminSnapshots: ReadonlyArray<DiscoveredLocalServer>[] = [];
    yield* scanner.subscribe({ configuredUrls: [docsUrl], initialSnapshot: [] }, (servers) =>
      Effect.sync(() => docsSnapshots.push(servers)),
    );
    yield* scanner.subscribe({ configuredUrls: [adminUrl], initialSnapshot: [] }, (servers) =>
      Effect.sync(() => adminSnapshots.push(servers)),
    );
    yield* scanner.retain;

    expect(docsSnapshots.at(-1)?.[0]?.url).toBe(docsUrl);
    expect(adminSnapshots.at(-1)?.[0]?.url).toBe(adminUrl);

    ready = false;
    yield* TestClock.adjust(Duration.seconds(15));
    expect(docsSnapshots.at(-1)?.[0]?.url).toBe(docsUrl);
    expect(adminSnapshots.at(-1)?.[0]?.url).toBe(adminUrl);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

effectIt.effect("discovers owned listeners without sending HTTP or TLS probes", () => {
  const owned = `p1234\ncnode\nn[::1]:${LSOF_TEST_PORT}\n`;
  const unowned = `p5678\ncrpc\nn127.0.0.1:${LSOF_TEST_PORT}\n`;
  let stdout = unowned;
  const requests: string[] = [];
  const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
    requests.push(String(input));
    return Promise.resolve(new Response("app", { headers: { "content-type": "text/html" } }));
  }) as typeof globalThis.fetch;
  const layer = layerLsofScanner({ pid: () => 1234, fetch: fetchFn, stdout: () => stdout });

  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    expect(yield* scanner.scan()).toHaveLength(0);
    stdout = `${owned}${unowned}`;
    expect(yield* scanner.scan()).toHaveLength(0);

    stdout = owned;
    expect(yield* scanner.scan()).toHaveLength(1);

    yield* scanner.unregisterTerminal({
      threadId: "scanner-thread",
      terminalId: "scanner-terminal",
    });
    expect(yield* scanner.scan()).toHaveLength(0);
    expect(requests).toEqual([]);
  }).pipe(Effect.provide(layer));
});

effectIt.effect(
  "excludes configured URLs answering with HTTP errors, non-navigation responses, or non-documents",
  () => {
    let pid = 1;
    let makeResponse = () =>
      new Response("not found", { status: 404, headers: { "content-type": "text/html" } });
    const fetchFn = ((_input: Parameters<typeof globalThis.fetch>[0]) =>
      Promise.resolve(makeResponse())) as typeof globalThis.fetch;
    const layer = layerLsofScanner({ pid: () => pid, fetch: fetchFn });
    const configuredUrl = `http://localhost:${LSOF_TEST_PORT}/`;

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      const scan = () => scanner.scan([configuredUrl]);
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () => new Response(null, { status: 304, headers: { location: "/cached" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response(null, { status: 204, headers: { "content-type": "text/html" } });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () => new Response(null, { status: 302 });
      expect(yield* scan()).toHaveLength(0);

      pid += 1;
      makeResponse = () =>
        new Response("<html />", {
          status: 200,
          headers: { "content-type": "application/xhtml+xml; charset=utf-8" },
        });
      expect(yield* scan()).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  },
);

const PROC_NET_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:223D 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5001 1 0000000000000000 100 0 0 10 0
   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 5002 1 0000000000000000 100 0 0 10 0
   2: 0100007F:223D 0100007F:C350 01 00000000:00000000 00:00000000 00000000  1000        0 5003 1 0000000000000000 20 4 30 10 -1
   3: 0A00000F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5005 1 0000000000000000 100 0 0 10 0
`;
const PROC_NET_TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000000000000:0BB9 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5004 1 0000000000000000 100 0 0 10 0
`;

effectIt.effect(
  "prefers Linux /proc over installed lsof, and bounds repeated socket owner lookups",
  () => {
    let lsofSpawns = 0;
    const fdWalks: string[] = [];
    const procFiles: Record<string, string> = {
      "/proc/net/tcp":
        PROC_NET_TCP +
        PROC_NET_TCP.split("\n")[1]!
          .replace("0100007F:223D", "0101007F:1388")
          .replace("5001", "5007"),
      "/proc/net/tcp6": PROC_NET_TCP6,
      "/proc/4242/comm": "python3\n",
    };
    const procFds: Record<string, Record<string, string>> = {
      "4242": {
        "0": "/dev/null",
        "3": "socket:[5001]",
        "4": "socket:[5004]",
        "5": "socket:[5007]",
      },
      "77": { "5": "socket:[9999]" },
    };
    const missing = FileSystem.makeNoop({});
    const fileSystem = FileSystem.layerNoop({
      readFileString: (path) => {
        const content = procFiles[path];
        return content === undefined ? missing.readFileString(path) : Effect.succeed(content);
      },
      readDirectory: (path) => {
        if (path === "/proc") return Effect.succeed(["self", "77", "4242"]);
        const pid = /^\/proc\/(\d+)\/fd$/.exec(path)?.[1];
        const fds = pid === undefined ? undefined : procFds[pid];
        if (pid === undefined || fds === undefined) return missing.readDirectory(path);
        fdWalks.push(pid);
        return Effect.succeed(Object.keys(fds));
      },
      readLink: (path) => {
        const [, pid, fd] = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(path) ?? [];
        const target = pid && fd ? procFds[pid]?.[fd] : undefined;
        return target === undefined ? missing.readLink(path) : Effect.succeed(target);
      },
    });
    const requests: string[] = [];
    const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
      requests.push(String(input));
      return Promise.resolve(new Response("hello", { headers: { "content-type": "text/html" } }));
    }) as typeof globalThis.fetch;
    const layer = layerProbeFailure(
      () => {
        lsofSpawns += 1;
        return Effect.succeed(processOutput("p4242\ncpython3\nn*:3001\nn*:8765\n"));
      },
      fetchFn,
      fileSystem,
    );

    return Effect.gen(function* () {
      const scanner = yield* ownedScanner([4242]);
      const first = yield* scanner.scan();
      expect(
        first.map(({ port, pid, processName, url }) => ({ port, pid, processName, url })),
      ).toEqual([
        { port: 3001, pid: 4242, processName: "python3", url: "http://localhost:3001" },
        { port: 8765, pid: 4242, processName: "python3", url: "http://localhost:8765" },
      ]);
      yield* scanner.scan();
      expect(lsofSpawns).toBe(0);
      expect(fdWalks).toEqual(["77", "4242", "77", "4242"]);
      yield* scanner.scan();
      yield* scanner.scan();
      expect(fdWalks).toEqual(["77", "4242", "77", "4242", "77", "4242"]);
      procFds["77"]!["6"] = "socket:[5006]";
      procFiles["/proc/net/tcp6"] =
        PROC_NET_TCP6 + PROC_NET_TCP.split("\n")[1]!.replace("5001", "5006");
      expect((yield* scanner.scan()).map(({ port }) => port)).toEqual([3001]);
      const walksAfterCollision = fdWalks.length;
      procFiles["/proc/net/tcp"] = PROC_NET_TCP.split("\n")[0]!;
      procFiles["/proc/net/tcp6"] = PROC_NET_TCP6.split("\n")[0]!;
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofSpawns).toBe(0);
      expect(fdWalks).toHaveLength(walksAfterCollision);
      expect(requests).toEqual([]);

      procFiles["/proc/net/tcp"] = PROC_NET_TCP;
      procFiles["/proc/net/tcp6"] = PROC_NET_TCP6;
      expect((yield* scanner.scan()).map(({ pid }) => pid)).toEqual([4242, 4242]);
      yield* scanner.retain.pipe(Effect.scoped);
      procFds["77"] = procFds["4242"]!;
      delete procFds["4242"];
      procFiles["/proc/77/comm"] = "python3\n";
      yield* scanner.registerTerminalProcesses({
        threadId: "scanner-thread",
        terminalId: "scanner-terminal",
        processIds: [77],
      });
      expect((yield* scanner.scan()).map(({ port, pid }) => ({ port, pid }))).toEqual([
        { port: 3001, pid: 77 },
        { port: 8765, pid: 77 },
      ]);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect.each([
  { mode: "missing", fallback: true },
  { mode: "invalid", fallback: true },
  { mode: "fd-unavailable", fallback: true },
  { mode: "fd-budget", fallback: true },
  { mode: "fd-budget-no-lsof", fallback: true },
  { mode: "ipv6-denied", fallback: true },
  { mode: "ipv6-absent", fallback: false },
  { mode: "darwin", fallback: true },
] as const)("uses lsof only if Linux /proc is unusable: $mode", ({ mode, fallback }) => {
  let lsofSpawns = 0;
  let procWalks = 0;
  const missing = FileSystem.makeNoop({});
  const layer = layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        FileSystem.layerNoop({
          readFileString: (path) => {
            if (!path.startsWith("/proc/net/tcp") || mode === "missing") {
              return missing.readFileString(path);
            }
            if (mode === "ipv6-denied" && path.endsWith("tcp6")) {
              return Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "readFileString",
                }),
              );
            }
            if (mode === "ipv6-absent" && path.endsWith("tcp6")) {
              return missing.readFileString(path);
            }
            if (mode === "invalid") return Effect.succeed("unusable table");
            return Effect.succeed(
              mode === "fd-unavailable" || mode.startsWith("fd-budget")
                ? PROC_NET_TCP
                : PROC_NET_TCP.split("\n")[0]!,
            );
          },
          readDirectory: (path) => {
            if (!mode.startsWith("fd-budget")) return missing.readDirectory(path);
            if (path === "/proc") procWalks += 1;
            if (mode === "fd-budget-no-lsof") {
              if (path === "/proc") return Effect.succeed(["1234", "9999"]);
              if (path === "/proc/1234/fd") return Effect.succeed(["3"]);
            }
            return Effect.succeed(
              path === "/proc"
                ? ["1", "1234"]
                : Array.from({ length: 50_000 }, (_, i) => String(i)),
            );
          },
          readLink: (path) =>
            mode === "fd-budget-no-lsof" && path === "/proc/1234/fd/3"
              ? Effect.succeed("socket:[5001]")
              : mode.startsWith("fd-budget")
                ? Effect.succeed("/dev/null")
                : missing.readLink(path),
        }),
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: (input) => {
            lsofSpawns += 1;
            if (mode === "fd-budget-no-lsof") return processProbeFailure(input);
            return Effect.succeed(processOutput(`p1234\ncnode\nn*:${LSOF_TEST_PORT}\n`));
          },
        }),
        Layer.succeed(HostProcess.Platform, mode === "darwin" ? "darwin" : "linux"),
        FetchHttpClient.layer,
      ),
    ),
  );
  return Effect.gen(function* () {
    const scanner = yield* ownedScanner();
    expect((yield* scanner.scan()).map(({ port }) => port)).toEqual(
      mode === "fd-budget-no-lsof" ? [8765] : fallback ? [LSOF_TEST_PORT] : [],
    );
    if (mode === "fd-budget-no-lsof") {
      for (let i = 0; i < 3; i += 1) {
        expect((yield* scanner.scan()).map(({ port }) => port)).toEqual([8765]);
      }
      expect(procWalks).toBe(4);
    }
    expect(lsofSpawns).toBe(fallback ? 1 : 0);
  }).pipe(Effect.provide(layer));
});

effectIt.effect(
  "ignores a partial Windows netstat snapshot when the IPv4 query exits nonzero",
  () => {
    let ipv4Fails = true;
    let nameQueries = 0;
    const requests: string[] = [];
    const fetchFn = ((input: Parameters<typeof globalThis.fetch>[0]) => {
      requests.push(String(input));
      return Promise.resolve(new Response("hello", { headers: { "content-type": "text/html" } }));
    }) as typeof globalThis.fetch;
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (input.command === String.raw`C:\Windows\System32\tasklist.exe`) {
                nameQueries++;
                expect(input.args).toEqual(["/FO", "CSV", "/NH"]);
                return Effect.succeed(
                  processOutput(
                    '"node.exe","1234","Console","1","50,000 K"\r\n"python.exe","2345","Console","1","80,000 K"\r\n',
                  ),
                );
              }
              const isIpv6 = input.args.includes("tcpv6");
              return Effect.succeed({
                stdout: isIpv6
                  ? "  TCP    [::1]:5173             [::]:0                 LISTENING       1234\r\n"
                  : "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       1234\r\n  TCP    127.0.0.1:8080         0.0.0.0:0              LISTENING       2345\r\n",
                stderr: "",
                code: !isIpv6 && ipv4Fails ? ChildProcessSpawner.ExitCode(1) : null,
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              });
            },
          }),
          Layer.succeed(HostProcess.Platform, "win32"),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchFn))),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      yield* scanner.registerTerminalProcesses({
        threadId: "scanner-thread",
        terminalId: "scanner-terminal",
        processIds: [1234, 2345],
      });
      expect(yield* scanner.scan()).toEqual([]);
      ipv4Fails = false;
      expect(yield* scanner.scan()).toMatchObject([
        { port: 5173, pid: 1234, processName: "node", url: "http://localhost:5173" },
        { port: 8080, pid: 2345, processName: "python", url: "http://localhost:8080" },
      ]);
      expect(nameQueries).toBe(1);
      expect(requests).toEqual([]);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(WindowsTcpListeners.NativeBinding, null),
      Effect.provideService(WindowsProcessNames.NativeBinding, null),
      Effect.provideService(WindowsProcessEnvironment.NativeBinding, null),
    );
  },
);

effectIt.effect(
  "reads Windows IPv4 and IPv6 TCP listeners natively via FFI without spawning netstat",
  () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "win32") return;
      const bindServer = (host: string) =>
        Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<{ readonly server: NodeNet.Server; readonly port: number }>(
                (resolve, reject) => {
                  const server = NodeNet.createServer();
                  server.once("error", reject);
                  server.listen(0, host, () => {
                    const address = server.address();
                    if (address === null || typeof address === "string") {
                      server.close();
                      reject(new Error(`Unexpected socket address for ${host}`));
                      return;
                    }
                    resolve({ server, port: address.port });
                  });
                },
              ),
          ),
          ({ server }) =>
            Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
        );
      const v4 = yield* bindServer("127.0.0.1");
      const v6 = yield* bindServer("::1");
      let spawnCalls = 0;
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: () =>
          Effect.sync(() => {
            spawnCalls += 1;
            throw new Error("should not spawn netstat when native FFI is available");
          }),
      };
      const listeners = yield* WindowsTcpListeners.queryWindowsTcpListeners(runner, "netstat.exe");
      expect(spawnCalls).toBe(0);
      expect(listeners).not.toBeNull();
      expect(listeners).toContainEqual({ port: v4.port, pid: process.pid });
      expect(listeners).toContainEqual({ port: v6.port, pid: process.pid });
    }).pipe(Effect.scoped),
);

const layerWindowsScanner = (run: ProcessRunner.ProcessRunner["Service"]["run"]) =>
  layerScanner.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoProc,
        Layer.succeed(ProcessRunner.ProcessRunner, { run }),
        Layer.succeed(HostProcess.Platform, "win32"),
        Layer.succeed(HostProcess.Environment, {}),
        FetchHttpClient.layer,
      ),
    ),
  );

const provideNoWindowsNative = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(WindowsTcpListeners.NativeBinding, null),
    Effect.provideService(WindowsProcessNames.NativeBinding, null),
    Effect.provideService(WindowsProcessEnvironment.NativeBinding, null),
  );

effectIt.effect("discovers Windows agent dev servers during scan()", () => {
  const threadId = ThreadId.make("thread-win-dev");
  const layer = layerWindowsScanner((input) => {
    if (input.command.endsWith("netstat.exe")) {
      return Effect.succeed(
        processOutput(
          input.args.includes("tcpv6")
            ? ""
            : "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242\r\n",
        ),
      );
    }
    if (input.command.endsWith("powershell.exe")) {
      return Effect.succeed(processOutput(`4242\t1\t1\t${threadId}\tnode vite.js\r\n`));
    }
    if (input.command.endsWith("tasklist.exe")) {
      return Effect.succeed(processOutput('"node.exe","4242","Console","1","40,000 K"\r\n'));
    }
    return processProbeFailure(input);
  });

  return Effect.gen(function* () {
    const scanner = yield* PortScanner.PortDiscovery;
    const discovered = yield* scanner.scan();
    expect(discovered).toMatchObject([
      {
        port: 5173,
        pid: 4242,
        processName: "node",
        agent: { threadId },
      },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer), provideNoWindowsNative);
});

effectIt.effect(
  "caches unreadable Windows listener PIDs after a successful lookup but retries after lookup failure",
  () => {
    const threadId = ThreadId.make("thread-win-cache");
    let envLookupFails = true;
    const envQueries: Array<string> = [];
    const layer = layerWindowsScanner((input) => {
      if (input.command.endsWith("netstat.exe")) {
        return Effect.succeed(
          processOutput(
            input.args.includes("tcpv6")
              ? ""
              : "  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4\r\n" +
                  "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242\r\n",
          ),
        );
      }
      if (input.command.endsWith("powershell.exe")) {
        envQueries.push(input.stdin ?? "");
        if (envLookupFails) {
          return Effect.succeed({ ...processOutput(""), code: ChildProcessSpawner.ExitCode(1) });
        }
        // SYSTEM PID 4 is unreadable and omitted; only user PID 4242 is returned.
        return Effect.succeed(processOutput(`4242\t1\t1\t${threadId}\tnode vite.js\r\n`));
      }
      if (input.command.endsWith("tasklist.exe")) {
        return Effect.succeed(processOutput('"node.exe","4242","Console","1","40,000 K"\r\n'));
      }
      return processProbeFailure(input);
    });

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      // Failed lookup leaves both PIDs uncached so the next scan retries.
      expect(yield* scanner.scan()).toEqual([]);
      expect(envQueries).toEqual(["4,4242"]);

      envLookupFails = false;
      expect(yield* scanner.scan()).toMatchObject([{ port: 5173, pid: 4242, agent: { threadId } }]);
      expect(envQueries).toEqual(["4,4242", "4,4242"]);

      // Subsequent scan keeps unreadable PID 4 cached as null without re-querying environments.
      expect(yield* scanner.scan()).toMatchObject([{ port: 5173, pid: 4242, agent: { threadId } }]);
      expect(envQueries).toEqual(["4,4242", "4,4242"]);
    }).pipe(Effect.scoped, Effect.provide(layer), provideNoWindowsNative);
  },
);

effectIt.effect(
  "drops unreadable Windows PIDs once idle so reused PIDs are discovered, while caching them during an active agent",
  () => {
    const threadId = ThreadId.make("thread-win-reuse");
    let netstatStdout =
      "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242\r\n";
    let agentOwns4242 = false;
    const envQueries: Array<string> = [];
    const layer = layerWindowsScanner((input) => {
      if (input.command.endsWith("netstat.exe")) {
        return Effect.succeed(processOutput(input.args.includes("tcpv6") ? "" : netstatStdout));
      }
      if (input.command.endsWith("powershell.exe")) {
        envQueries.push(input.stdin ?? "");
        return Effect.succeed(
          processOutput(agentOwns4242 ? `4242\t1\t1\t${threadId}\tnode vite.js\r\n` : ""),
        );
      }
      if (input.command.endsWith("tasklist.exe")) {
        return Effect.succeed(processOutput('"node.exe","4242","Console","1","40,000 K"\r\n'));
      }
      return processProbeFailure(input);
    });

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      // Idle startup scan sees unreadable PID 4242 with no agent running and must not retain it.
      expect(yield* scanner.scan()).toEqual([]);
      expect(envQueries).toEqual(["4242"]);

      // An agent starts and reuses PID 4242; the new dev server must be discovered.
      const release = scanner.trackAgent();
      agentOwns4242 = true;
      netstatStdout =
        "  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4\r\n" +
        "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242\r\n";
      expect(yield* scanner.scan()).toMatchObject([{ port: 5173, pid: 4242, agent: { threadId } }]);
      expect(envQueries).toEqual(["4242", "4,4242"]);

      // While an agent is still running (even with no live agent servers), unreadable PIDs stay cached.
      agentOwns4242 = false;
      netstatStdout =
        "  TCP    0.0.0.0:445            0.0.0.0:0              LISTENING       4\r\n" +
        "  TCP    0.0.0.0:446            0.0.0.0:0              LISTENING       8\r\n";
      expect(yield* scanner.scan()).toEqual([]);
      expect(envQueries).toEqual(["4242", "4,4242", "8"]);
      expect(yield* scanner.scan()).toEqual([]);
      expect(envQueries).toEqual(["4242", "4,4242", "8"]);
      release();
    }).pipe(Effect.scoped, Effect.provide(layer), provideNoWindowsNative);
  },
);

effectIt.effect(
  "restores agentScanPending when an initial scan is interrupted while reading agent threads",
  () => {
    const threadId = ThreadId.make("thread-interrupted");
    return Effect.gen(function* () {
      const readStarted = yield* Deferred.make<void>();
      let firstEnvRead = true;
      const layer = layerWindowsScanner((input) => {
        if (input.command.endsWith("netstat.exe")) {
          return Effect.succeed(
            processOutput(
              input.args.includes("tcpv6")
                ? ""
                : "  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       4242\r\n",
            ),
          );
        }
        if (input.command.endsWith("powershell.exe")) {
          if (firstEnvRead) {
            firstEnvRead = false;
            return Deferred.succeed(readStarted, undefined).pipe(Effect.andThen(Effect.never));
          }
          return Effect.succeed(processOutput(`4242\t1\t1\t${threadId}\tnode vite.js\r\n`));
        }
        if (input.command.endsWith("tasklist.exe")) {
          return Effect.succeed(processOutput('"node.exe","4242","Console","1","40,000 K"\r\n'));
        }
        return processProbeFailure(input);
      });

      yield* Effect.gen(function* () {
        const scanner = yield* PortScanner.PortDiscovery;
        const firstScan = yield* Effect.forkChild(scanner.scan());
        yield* Deferred.await(readStarted);
        yield* Fiber.interrupt(firstScan);

        expect(yield* scanner.scan()).toMatchObject([
          { port: 5173, pid: 4242, agent: { threadId } },
        ]);
      }).pipe(Effect.scoped, Effect.provide(layer), provideNoWindowsNative);
    });
  },
);

effectIt.effect("rechecks the socket owner before stopping a Linux server without lsof", () => {
  let holder = "4242";
  const missing = FileSystem.makeNoop({});
  const layer = layerProbeFailure(
    (input) =>
      input.command === "lsof"
        ? processProbeFailure(input)
        : Effect.succeed(processOutput("4242 1 4300\n5000 1 5300\n")),
    () => Promise.resolve(new Response("app", { headers: { "content-type": "text/html" } })),
    FileSystem.layerNoop({
      readFileString: (path) => {
        if (path === "/proc/net/tcp") {
          return Effect.succeed(PROC_NET_TCP.split("\n").slice(0, 2).join("\n"));
        }
        if (/^\/proc\/(4242|5000)\/comm$/.test(path)) return Effect.succeed("node\n");
        if (/^\/proc\/(4242|5000)\/environ$/.test(path)) {
          return Effect.succeed(`${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`);
        }
        return missing.readFileString(path);
      },
      readDirectory: (path) => {
        if (path === "/proc") return Effect.succeed(["4242", "5000"]);
        if (/^\/proc\/(4242|5000)\/fd$/.test(path)) {
          return Effect.succeed(path === `/proc/${holder}/fd` ? ["3"] : []);
        }
        return missing.readDirectory(path);
      },
      readLink: (path) =>
        path === `/proc/${holder}/fd/3` ? Effect.succeed("socket:[5001]") : missing.readLink(path),
    }),
  );

  return Effect.gen(function* () {
    const signal = vi.spyOn(ProcessGroup, "signalProcessGroup").mockImplementation(() => {
      throw Object.assign(new Error("No such process"), { code: "ESRCH" });
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => signal.mockRestore()));
    const scanner = yield* PortScanner.PortDiscovery;
    expect(yield* scanner.scan()).toMatchObject([{ pid: 4242, port: 8765 }]);

    // The socket outlives its original holder. Its old pid now belongs to another agent job.
    holder = "5000";
    const result = yield* scanner
      .stopServer({ pid: 4242, port: 8765 })
      .pipe(Effect.match({ onFailure: (error) => error.reason, onSuccess: () => null }));
    expect(signal).not.toHaveBeenCalled();
    expect(result).toBe("not-found");
    expect(yield* scanner.scan()).toMatchObject([{ pid: 5000, port: 8765 }]);
    yield* scanner.stopServer({ pid: 5000, port: 8765 });
    expect(signal).toHaveBeenCalledExactlyOnceWith(5300, "SIGTERM");
  }).pipe(Effect.provide(layer));
});

effectIt.effect.each(["linux", "darwin"] as const)(
  "attributes listeners to the agent thread in their environment on %s, after the agent exits",
  (platform) => {
    const agentPort = 43_124;
    const otherPort = 43_125;
    // The agent CLI has the thread in its environment too; its own port is not a server.
    const agentListener = `p4242\ncnode\nn127.0.0.1:${agentPort}\np4300\ncagy\nn127.0.0.1:43126\n`;
    const otherListener = `p5000\ncpostgres\nn127.0.0.1:${otherPort}\n`;
    let lsofStdout = otherListener;
    let lsofFails = false;
    let environmentFails = false;
    let lsofCalls = 0;
    let environmentReads = 0;
    const requests: string[] = [];
    const missing = FileSystem.makeNoop({});
    const procEnviron: Record<string, string> = {
      "/proc/4242/environ": `PATH=/usr/bin\0${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/5000/environ": "PATH=/usr/bin\0",
    };
    const procAgent: Record<string, string> = {
      "/proc/4242/stat": "4242 (node) S 4300 4300 4300 0",
      "/proc/4300/environ": `${PortScanner.AGENT_THREAD_ENV}=thread-agent\0`,
      "/proc/4300/stat": `4300 (agy acp) S ${process.pid} 4300 4300 0`,
    };
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readFileString: (path) => {
              const agent = procAgent[path];
              if (agent !== undefined) return Effect.succeed(agent);
              const content = procEnviron[path];
              if (content === undefined) return missing.readFileString(path);
              environmentReads += 1;
              return Effect.succeed(content);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (input.command === "lsof") {
                lsofCalls += 1;
                return lsofFails
                  ? Effect.fail(
                      new ProcessRunner.ProcessTimeoutError({
                        command: input.command,
                        argumentCount: input.args.length,
                        cwd: input.cwd,
                        timeoutMs: 5_000,
                      }),
                    )
                  : Effect.succeed(processOutput(lsofStdout));
              }
              // In its agent CLI's process group, so stop refuses it without signaling anything.
              if (input.args[0] === "-A") {
                return Effect.succeed(processOutput(`4242 4300 4300\n4300 ${process.pid} 4300\n`));
              }
              if (environmentFails) {
                return Effect.fail(
                  new ProcessRunner.ProcessTimeoutError({
                    command: input.command,
                    argumentCount: input.args.length,
                    timeoutMs: 5_000,
                  }),
                );
              }
              environmentReads += 1;
              return Effect.succeed(
                processOutput(
                  `  4242 4300 node server.js PATH=/usr/bin ${PortScanner.AGENT_THREAD_ENV}=thread-agent HOME=/Users/dev\n` +
                    `  4300 ${process.pid} agy acp ${PortScanner.AGENT_THREAD_ENV}=thread-agent\n` +
                    "  5000     1 postgres -D /data PATH=/usr/bin\n",
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          FetchHttpClient.layer.pipe(
            Layer.provide(
              Layer.succeed(FetchHttpClient.Fetch, (input) => {
                requests.push(String(input));
                return Promise.resolve(
                  new Response("app", { headers: { "content-type": "text/html" } }),
                );
              }),
            ),
          ),
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      // Startup reads listeners once. With none marked, later scans stay idle.
      expect(yield* scanner.scan()).toEqual([]);
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofCalls).toBe(1);

      // The agent exits before any client looks, and the first read fails; its server is still
      // found.
      lsofStdout = `${agentListener}${otherListener}`;
      scanner.trackAgent()();
      lsofFails = true;
      expect(yield* scanner.scan()).toEqual([]);
      lsofFails = false;
      if (platform === "darwin") {
        environmentFails = true;
        expect(yield* scanner.scan()).toEqual([]);
        environmentFails = false;
      }
      expect(yield* scanner.scan()).toMatchObject([
        { port: agentPort, pid: 4242, terminal: null, agent: { threadId: "thread-agent" } },
      ]);
      expect(requests).toEqual([]);

      // Linux reads /proc per PID and clears idle non-agent PIDs, so PID 5000 is re-read once after idle.
      const readsAfterDiscovery = platform === "linux" ? 3 : 2;
      expect(yield* scanner.scan()).toHaveLength(1);
      expect(environmentReads).toBe(readsAfterDiscovery);

      // Stop reads its target's environment again rather than trust the cache, and still finds it.
      const stop = yield* Effect.flip(scanner.stopServer({ pid: 4242, port: agentPort }));
      expect(stop.reason).toBe("shared-group");
      expect(environmentReads).toBe(readsAfterDiscovery + 1);

      lsofStdout = otherListener;
      expect(yield* scanner.scan()).toEqual([]);
      const lsofCallsAfterExit = lsofCalls;
      expect(yield* scanner.scan()).toEqual([]);
      expect(lsofCalls).toBe(lsofCallsAfterExit);
    }).pipe(Effect.provide(layer));
  },
);

effectIt.effect("stops only a job's own process group", () =>
  Effect.sync(() => {
    const serverPid = 100;
    const launcherPid = 150;
    const rows = [
      { pid: 10, ppid: 1, pgid: 10 }, // `vp run dev`, whose job holds this server
      { pid: 20, ppid: 10, pgid: 10 }, // the web dev server in the same job
      { pid: serverPid, ppid: 10, pgid: 10 },
      { pid: launcherPid, ppid: serverPid, pgid: 10 }, // Linux ProcessLauncher worker
      { pid: 200, ppid: serverPid, pgid: 200 }, // direct agent CLI
      { pid: 210, ppid: 200, pgid: 200 }, // a server it spawned without a group of its own
      { pid: 250, ppid: launcherPid, pgid: 250 }, // launcher-spawned agent CLI (e.g. agy acp)
      { pid: 260, ppid: 250, pgid: 250 }, // a server in the launcher-spawned agent CLI's group
      { pid: 270, ppid: 250, pgid: 270 }, // a job started by the launcher-spawned agent CLI
      { pid: 300, ppid: 200, pgid: 300 }, // agent tool shell
      { pid: 400, ppid: 300, pgid: 400 }, // `npm run dev &`
      { pid: 401, ppid: 400, pgid: 400 },
      { pid: 500, ppid: serverPid, pgid: 500 }, // terminal shell
      { pid: 600, ppid: 500, pgid: 600 }, // terminal job
    ];
    const table = new Map(rows.map((row) => [row.pid, row]));
    expect(PortScanner.stoppableProcessGroup(table, 401, serverPid, launcherPid)).toBe(400);
    expect(PortScanner.stoppableProcessGroup(table, 600, serverPid, launcherPid)).toBe(600);
    expect(PortScanner.stoppableProcessGroup(table, 270, serverPid, launcherPid)).toBe(270);
    for (const pid of [20, 150, 210, 250, 260, 500, 999]) {
      expect(PortScanner.stoppableProcessGroup(table, pid, serverPid, launcherPid)).toBeNull();
    }
    // The tool shell is the command; its `npm run dev &` job only inherited the name.
    const variables = new Map([
      [200, new Map<string, string>()],
      [300, new Map([["COMMAND", "a"]])],
      [400, new Map([["COMMAND", "a"]])],
    ]);
    expect([...PortScanner.agentCommandsInGroup(variables, table.get(300)!)]).toEqual([
      ["COMMAND", "a"],
    ]);
    expect(PortScanner.agentCommandsInGroup(variables, table.get(400)!).size).toBe(0);
    expect(PortScanner.agentCommandsInGroup(variables, table.get(600)!).size).toBe(0);
  }),
);

effectIt.effect(
  "on macOS, a stop names the command in the leader's environment, not its parent's arguments",
  () => {
    const leader = { command: "node server.js", env: "COMMAND=cmd-a" };
    const parent = {
      command: "/bin/bash -c set -m; COMMAND=cmd-a node server.js & wait",
      env: "",
    };
    const port = 43_127;
    // macOS `ps -E` prints the environment after the arguments; plain `ps` prints only the arguments.
    const command = (row: { command: string; env: string }, withEnvironment: boolean) =>
      withEnvironment
        ? `${row.command} PATH=/usr/bin ${PortScanner.AGENT_THREAD_ENV}=thread-a ${row.env}`.trim()
        : row.command;
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerNoProc,
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (input.command === "lsof") {
                return Effect.succeed(processOutput(`p4242\ncnode\nn127.0.0.1:${port}\n`));
              }
              if (input.args[0] === "-A") {
                return Effect.succeed(
                  processOutput(`4242 4300 4242\n4300 4200 4300\n4200 ${process.pid} 4200\n`),
                );
              }
              const withEnvironment = input.args.includes("-E");
              const withParent = input.args.includes("pid=,ppid=,command=");
              return Effect.succeed(
                processOutput(
                  `  4242${withParent ? " 4300" : ""} ${command(leader, withEnvironment)}\n` +
                    `  4300${withParent ? " 4200" : ""} ${command(parent, withEnvironment)}\n`,
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, "darwin"),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const signal = vi.spyOn(ProcessGroup, "signalProcessGroup").mockImplementation(() => {
        throw Object.assign(new Error("No such process"), { code: "ESRCH" });
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => signal.mockRestore()));
      const scanner = yield* PortScanner.PortDiscovery;
      scanner.trackAgent();
      const stops: string[] = [];
      yield* scanner.watchAgentCommandStops({
        variable: "COMMAND",
        onStop: (stopped) => Effect.sync(() => stops.push(stopped)),
        onStopAbandoned: () => Effect.void,
      });
      expect(yield* scanner.scan()).toMatchObject([{ pid: 4242, agent: { threadId: "thread-a" } }]);
      yield* scanner.stopServer({ pid: 4242, port });
      expect(signal).toHaveBeenCalledExactlyOnceWith(4242, "SIGTERM");
      expect(stops).toEqual(["cmd-a"]);
    }).pipe(Effect.scoped, Effect.provide(layer));
  },
);

effectIt.effect.each(["linux-proc", "linux-lsof", "darwin", "win32"] as const)(
  "detects per-PID agent servers on %s even across shared ports and refreshes reused PIDs while retained",
  (mode) => {
    const platform = mode === "darwin" || mode === "win32" ? mode : "linux";
    const missing = FileSystem.makeNoop({});
    const threadA = ThreadId.make("thread-agent-a");
    const threadB = ThreadId.make("thread-agent-b");
    const cliThread = ThreadId.make("thread-cli");
    const terminalThread = ThreadId.make("thread-terminal");
    let reused = false;
    // Ports: 43130 = A87A (shared by threadA, threadB, and unowned PID 4500),
    // 43131 = A87B (agent CLI), 43132 = A87C (terminal).
    const procTcp = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:A87A 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5001",
      "   1: 00000000:A87A 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5003",
      "   2: 0100007F:A87B 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5004",
      "   3: 0100007F:A87C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5005",
    ].join("\n");
    const procTcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000001000000:A87A 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5002",
    ].join("\n");
    const procInodesByPid: Record<string, string> = {
      "4242": "5001",
      "4243": "5002",
      "4500": "5003",
      "4300": "5004",
      "4400": "5005",
    };
    const layer = layerScanner.pipe(
      Layer.provide(
        Layer.mergeAll(
          FileSystem.layerNoop({
            readDirectory: (path) => {
              if (mode !== "linux-proc") return missing.readDirectory(path);
              if (path === "/proc") return Effect.succeed(Object.keys(procInodesByPid));
              const match = /^\/proc\/(\d+)\/fd$/.exec(path);
              if (match && procInodesByPid[match[1]!]) return Effect.succeed(["3"]);
              return missing.readDirectory(path);
            },
            readLink: (path) => {
              if (mode !== "linux-proc") return missing.readLink(path);
              const match = /^\/proc\/(\d+)\/fd\/3$/.exec(path);
              const inode = match ? procInodesByPid[match[1]!] : undefined;
              return inode ? Effect.succeed(`socket:[${inode}]`) : missing.readLink(path);
            },
            readFileString: (path) => {
              if (mode === "linux-proc") {
                if (path === "/proc/net/tcp") return Effect.succeed(procTcp);
                if (path === "/proc/net/tcp6") return Effect.succeed(procTcp6);
                if (/^\/proc\/\d+\/comm$/.test(path)) return Effect.succeed("node\n");
              }
              if (path === "/proc/4242/environ") {
                return Effect.succeed(
                  reused ? "PATH=/usr/bin\0" : `${PortScanner.AGENT_THREAD_ENV}=${threadA}\0`,
                );
              }
              if (path === "/proc/4242/stat") return Effect.succeed("4242 (node) S 1 4242 4242 0");
              if (path === "/proc/4242/cmdline") return Effect.succeed("node\0dev-a.js\0");
              if (path === "/proc/4243/environ") {
                return Effect.succeed(`${PortScanner.AGENT_THREAD_ENV}=${threadB}\0`);
              }
              if (path === "/proc/4243/stat") return Effect.succeed("4243 (node) S 1 4243 4243 0");
              if (path === "/proc/4243/cmdline") return Effect.succeed("node\0dev-b.js\0");
              if (path === "/proc/4500/environ") return Effect.succeed("PATH=/usr/bin\0");
              if (path === "/proc/4500/stat") return Effect.succeed("4500 (nginx) S 1 4500 4500 0");
              if (path === "/proc/4500/cmdline") return Effect.succeed("nginx\0");
              if (path === "/proc/4300/environ") {
                return Effect.succeed(`${PortScanner.AGENT_THREAD_ENV}=${cliThread}\0`);
              }
              if (path === "/proc/4300/stat") {
                return Effect.succeed(`4300 (claude) S ${process.pid} 4300 4300 0`);
              }
              if (path === "/proc/4300/cmdline") return Effect.succeed("claude\0");
              if (path === "/proc/4400/environ") {
                return Effect.succeed(`${PortScanner.AGENT_THREAD_ENV}=${terminalThread}\0`);
              }
              if (path === "/proc/4400/stat") {
                return Effect.succeed("4400 (vite) S 4399 4400 4400 0");
              }
              if (path === "/proc/4400/cmdline") return Effect.succeed("vite\0");
              return missing.readFileString(path);
            },
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, {
            run: (input) => {
              if (mode === "linux-proc") {
                return processProbeFailure(input);
              }
              if (input.command.endsWith("netstat.exe")) {
                return Effect.succeed(
                  processOutput(
                    input.args.includes("tcpv6")
                      ? "  TCP    [::1]:43130            [::]:0                 LISTENING       4243\r\n"
                      : "  TCP    127.0.0.1:43130        0.0.0.0:0              LISTENING       4242\r\n" +
                          "  TCP    0.0.0.0:43130          0.0.0.0:0              LISTENING       4500\r\n" +
                          "  TCP    127.0.0.1:43131        0.0.0.0:0              LISTENING       4300\r\n" +
                          "  TCP    127.0.0.1:43132        0.0.0.0:0              LISTENING       4400\r\n",
                  ),
                );
              }
              if (input.command.endsWith("powershell.exe")) {
                const rows: Record<string, string> = {
                  "4242": reused
                    ? "4242\t1\t0\t\tnode dev-a.js"
                    : `4242\t1\t1\t${threadA}\tnode dev-a.js`,
                  "4243": `4243\t1\t1\t${threadB}\tnode dev-b.js`,
                  "4500": "4500\t1\t0\t\tnginx",
                  "4300": `4300\t${process.pid}\t1\t${cliThread}\tclaude`,
                };
                const requested = (input.stdin ?? "").split(",");
                return Effect.succeed(
                  processOutput(
                    requested.flatMap((pid) => (rows[pid] ? [rows[pid]] : [])).join("\r\n"),
                  ),
                );
              }
              if (input.command === "lsof") {
                return Effect.succeed(
                  processOutput(
                    "p4242\ncnode\nn127.0.0.1:43130\n" +
                      "p4243\ncnode\nn[::1]:43130\n" +
                      "p4500\ncnginx\nn*:43130\n" +
                      "p4300\ncclaude\nn127.0.0.1:43131\n" +
                      "p4400\ncvite\nn127.0.0.1:43132\n",
                  ),
                );
              }
              return Effect.succeed(
                processOutput(
                  `  4242 1 node dev-a.js ${reused ? "PATH=/usr/bin" : `${PortScanner.AGENT_THREAD_ENV}=${threadA}`}\n` +
                    `  4243 1 node dev-b.js ${PortScanner.AGENT_THREAD_ENV}=${threadB}\n` +
                    "  4500 1 nginx PATH=/usr/bin\n" +
                    `  4300 ${process.pid} claude ${PortScanner.AGENT_THREAD_ENV}=${cliThread}\n` +
                    `  4400 4399 vite ${PortScanner.AGENT_THREAD_ENV}=${terminalThread}\n`,
                ),
              );
            },
          }),
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.Environment, {}),
          FetchHttpClient.layer,
        ),
      ),
    );

    return Effect.gen(function* () {
      const scanner = yield* PortScanner.PortDiscovery;
      yield* scanner.registerTerminalProcesses({
        threadId: terminalThread,
        terminalId: "term-1",
        processIds: [4400],
      });

      // Both threads sharing port 43130 with an unowned listener are still detected.
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(true);
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadB]))).toBe(true);
      // Agent CLI and terminal-owned servers remain excluded.
      expect(yield* scanner.hasAgentServerForThreads(new Set([cliThread]))).toBe(false);
      expect(yield* scanner.hasAgentServerForThreads(new Set([terminalThread]))).toBe(false);

      // Even while retained, lifecycle checks re-read ownership so a reused PID cannot pin a session.
      yield* scanner.retain;
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(true);
      reused = true;
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadA]))).toBe(false);
      expect(yield* scanner.hasAgentServerForThreads(new Set([threadB]))).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(layer),
      Effect.provideService(WindowsProcessEnvironment.NativeBinding, null),
      Effect.provideService(WindowsTcpListeners.NativeBinding, null),
    );
  },
);
