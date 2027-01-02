import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Net from "@cheche/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";

// What the tunnel's remote command prints once ssh holds every forwarded port.
const FORWARDS_HELD = "che-device-forwards-held\n";

const makeMockHandle = (
  output: string,
  options: { readonly stderr?: string; readonly exitCode?: number; readonly alive?: boolean } = {},
) => {
  const code = ChildProcessSpawner.ExitCode(options.exitCode ?? 0);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.make(new TextEncoder().encode(output)),
    stderr: options.stderr ? Stream.make(new TextEncoder().encode(options.stderr)) : Stream.empty,
    all: Stream.empty,
    exitCode: options.alive ? Effect.never : Effect.succeed(code),
    exitStatus: options.alive ? Effect.never : Effect.succeed({ _tag: "Exited", code }),
    isRunning: Effect.succeed(options.alive ?? false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

const sshBasePayload = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    nodePath: "/node",
    platforms: [{ platform: "ios", available: true }],
    hubPort: 1234,
    hubToken: "hub-token",
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    ...extra,
  });

const makeTestSshHost = (
  home: string,
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  httpClient: HttpClient.HttpClient,
  authorize?: () => Effect.Effect<void, DeviceHost.DeviceHostError>,
  onStatus?: (status: string) => Effect.Effect<void>,
) =>
  SshDeviceHost.make(
    { kind: "ssh", id: "test", label: "Test", target: "test.example" },
    authorize,
    onStatus,
  ).pipe(
    Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

it.effect("preserves installed status after probes and cleans failed agent activation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const modes: string[] = [];
    const owners: string[] = [];
    const tunnelArgs: string[][] = [];
    const tunnelStdins: unknown[] = [];
    const commandArgs: string[][] = [];
    let forwards = 0;
    let failForward = true;
    let rejectConfig = true;
    const releases: Array<string | undefined> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        (forwarding ? tunnelArgs : commandArgs).push(command.args.map(String));
        if (forwarding) tunnelStdins.push(command.options.stdin);
        let output = "";
        let exitCode = 0;
        if (forwarding) {
          if (failForward) {
            failForward = false;
            return yield* PlatformError.systemError({
              _tag: "AlreadyExists",
              module: "ChildProcess",
              method: "spawn",
              description: "Port already bound",
            });
          }
          forwards++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              forwards--;
            }),
          );
          output = FORWARDS_HELD;
        } else {
          const stdin = command.options.stdin;
          if (
            !stdin ||
            typeof stdin !== "object" ||
            !("stream" in stdin) ||
            !Stream.isStream(stdin.stream)
          )
            return yield* Effect.die("Missing script");
          const script = yield* stdin.stream.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (a, b) => a + b,
            ),
          );
          const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
          modes.push(mode);
          owners.push(/const owner = "([^"]+)"/.exec(script)?.[1] ?? "");
          output = sshBasePayload(
            mode === "agent-start"
              ? { daemonPort: 1235, token: "fixture", entryPath: "/agent.mjs" }
              : {},
          );
          if (mode === "") {
            output = `${"verbose-prefix ".repeat(400)}PANIC: emulator SDK is broken\n`;
            exitCode = 1;
          }
        }
        return makeMockHandle(output, { exitCode, alive: forwarding });
      }),
    );
    const host = yield* makeTestSshHost(
      home,
      spawner,
      HttpClient.make((request) =>
        Effect.sync(() => {
          if (!request.url.endsWith("/rpc"))
            return HttpClientResponse.fromWeb(request, new Response("ok"));
          releases.push(request.headers.authorization);
          return HttpClientResponse.fromWeb(request, Response.json({ result: { ok: true } }));
        }),
      ),
      () =>
        rejectConfig
          ? Effect.fail(
              new DeviceHost.DeviceHostError({
                hostId: "test",
                step: "configuring agent access",
                cause: new Error("fixture failure"),
              }),
            )
          : Effect.void,
    );
    yield* host.ensureReady(() => Effect.void);
    yield* SshDeviceHost.probe({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    expect(new Set(owners).size).toBe(1);
    expect(owners[0]).toMatch(/^[a-f0-9]{24}$/);
    expect(forwards).toBe(1);
    expect(modes.filter((mode) => mode === "start")).toHaveLength(2);
    const ready = yield* host.current;
    expect(ready).not.toBeNull();
    if (ready) {
      const failed = yield* ready.run("emulator", ["-list-avds"]);
      expect(failed.code).toBe(1);
      expect(failed.stdout).toMatch(/^\[truncated\]/);
      expect(failed.stderr).toBe(failed.stdout.trim());
      expect(failed.stderr).toMatch(/PANIC: emulator SDK is broken$/);
    }
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).hubInstalled).toBe(true);
    const failed = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.result);
    expect(failed._tag).toBe("Failure");
    expect(forwards).toBe(0);
    expect(modes.at(-1)).toBe("stop-agent");
    expect(yield* host.current).toBeNull();
    rejectConfig = false;
    yield* host.ensureAgentReady(() => Effect.void);
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).agentDeviceInstalled).toBe(true);
    // Close releases agent sessions through the forwarded daemon.
    const agentReady = yield* host.current;
    yield* agentReady!.releaseAgentSession!("che-session", "device");
    expect(releases).toEqual(["Bearer fixture"]);
    yield* host.stopAgent;
    expect(forwards).toBe(1);
    const multiplexingOff = ["ControlMaster=no", "ControlPath=none", "ControlPersist=no"];
    // A user's ssh config must not be able to drop the forwards while ssh still prints its marker.
    const forwardsKept = [...multiplexingOff, "ClearAllForwardings=no"];
    expect(tunnelArgs.length).toBeGreaterThan(0);
    for (const args of tunnelArgs) {
      for (const option of forwardsKept) {
        const index = args.indexOf(option);
        expect(index).toBeGreaterThan(0);
        expect(args[index - 1]).toBe("-o");
      }
      // The tunnel lives only as long as the server holds the write end of its stdin.
      expect(args).not.toContain("-N");
      expect(args.slice(args.indexOf("test.example") + 1)).toEqual([
        "sh",
        "-c",
        "'echo che-device-forwards-held; exec cat >/dev/null'",
      ]);
    }
    expect(tunnelStdins).toEqual(tunnelArgs.map(() => "pipe"));
    expect(commandArgs.length).toBeGreaterThan(0);
    for (const args of commandArgs) {
      for (const option of multiplexingOff) expect(args).not.toContain(option);
    }
    yield* host.stop;
    expect(forwards).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("sends nothing to a forwarded port until ssh reports it holds the port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    // ssh exits without its marker when another account already listens on the local port.
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const forwarding = command._tag === "StandardCommand" && command.args.includes("-L");
        return makeMockHandle(forwarding ? "" : sshBasePayload(), {
          stderr: "Could not request local forwarding.\n",
          exitCode: forwarding ? 255 : 0,
        });
      }),
    );
    const requests: string[] = [];
    const host = yield* makeTestSshHost(
      home,
      spawner,
      // The other account's listener answers every request.
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push(request.url);
          return HttpClientResponse.fromWeb(request, new Response("ok"));
        }),
      ),
    );
    const result = yield* host.ensureReady(() => Effect.void).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(yield* host.current).toBeNull();
    expect(requests).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not go ready on a forward whose ssh exited after confirming it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    // ssh held the ports long enough to print its marker, then exited and freed them.
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const forwarding = command._tag === "StandardCommand" && command.args.includes("-L");
        return makeMockHandle(forwarding ? FORWARDS_HELD : sshBasePayload(), {
          exitCode: forwarding ? 255 : 0,
        });
      }),
    );
    const statuses: string[] = [];
    const host = yield* makeTestSshHost(
      home,
      spawner,
      // Whoever took the freed port answers the readiness probe.
      HttpClient.make((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))),
      ),
      undefined,
      (status) =>
        Effect.sync(() => {
          statuses.push(status);
        }),
    );
    const result = yield* host.ensureReady(() => Effect.void).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(statuses).not.toContain("ready");
    expect(yield* host.current).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "keeps the SSH forward through slow health probes and reconnects once the hub stays down",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      let forwardSpawns = 0;
      let hubAnswers = true;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const forwarding = command.args.includes("-L");
          // A fresh forward reaches a working hub again.
          if (forwarding && ++forwardSpawns > 1) hubAnswers = true;
          return makeMockHandle(forwarding ? FORWARDS_HELD : sshBasePayload(), {
            alive: forwarding,
          });
        }),
      );
      const host = yield* makeTestSshHost(
        home,
        spawner,
        HttpClient.make((request) =>
          hubAnswers
            ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
            : Effect.never,
        ),
      );
      yield* host.ensureReady(() => Effect.void);
      expect(forwardSpawns).toBe(1);

      // A loaded host can miss a probe or two without being gone; the forward stays up.
      hubAnswers = false;
      yield* TestClock.adjust("30 seconds");
      hubAnswers = true;
      yield* TestClock.adjust("2 minutes");
      expect(forwardSpawns).toBe(1);

      // A hub that keeps missing probes is still replaced.
      hubAnswers = false;
      // Recovery reset the miss count, so two new misses do not reconnect yet.
      yield* TestClock.adjust("30 seconds");
      expect(forwardSpawns).toBe(1);
      yield* TestClock.adjust("30 seconds");
      expect(forwardSpawns).toBe(2);
      yield* host.stop;
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestClock.layer())),
    ),
);

it.effect.each([
  {
    name: "an untrusted host key",
    stderr: "Host key verification failed.\r\n",
    connect: { reason: "host_key_unknown", detail: "Host key verification failed." },
  },
  {
    name: "a rejected login",
    stderr: "me@test.example: Permission denied (publickey).\n",
    connect: { reason: "auth", detail: "me@test.example: Permission denied (publickey)." },
  },
])("probe failure on $name keeps the SSH cause", ({ stderr, connect }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    let attempts = 0;
    const spawner = ChildProcessSpawner.make(() =>
      Effect.sync(() => {
        attempts++;
        return makeMockHandle("", { stderr, exitCode: 255 });
      }),
    );
    const failure = yield* SshDeviceHost.probe({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.flip,
    );
    expect(failure).toMatchObject({ _tag: "DeviceHostError", step: "probe" });
    expect(failure.cause).toMatchObject({
      _tag: "SshConnectError",
      ...connect,
      target: "test.example",
      cause: { _tag: "SshCommandError", exitCode: 255, stderr },
    });
    expect(attempts).toBe(1);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
