// @effect-diagnostics nodeBuiltinImport:off - Runs the generated runner in a real shell.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@cheche/shared/HostProcess";
import * as NetService from "@cheche/shared/Net";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientError, HttpClientResponse } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as SshAuth from "./auth.ts";
import { remoteStateKey } from "./command.ts";
import { SshCommandError, SshPasswordPromptError, SshReadinessError } from "./errors.ts";
import { captureLauncher, captureLauncherFor, runLauncher } from "./launcherTestHarness.ts";
import * as SshTunnel from "./tunnel.ts";

const isSshCommandError = Schema.is(SshCommandError);
const isSshReadinessError = Schema.is(SshReadinessError);
const ARCHIVE = { archiveVersion: "1.2.3-preview.20260911.4" } as const;
const TARGET = { alias: "devbox", hostname: "devbox", username: null, port: null } as const;
const okHttp = HttpClient.make((req) =>
  Effect.succeed(HttpClientResponse.fromWeb(req, new Response("", { status: 200 }))),
);
const netService = NetService.NetService.of({
  canListenOnHost: () => Effect.succeed(true),
  probeListenOnHost: () => Effect.succeed(true),
  isPortAvailableOnLoopback: () => Effect.succeed(true),
  hasListenerOnHost: () => Effect.succeed(true),
  reserveLoopbackPort: () => Effect.succeed(41_773),
  findAvailablePort: (p) => Effect.succeed(p),
});
const cmdArgs = (c: ChildProcess.Command) =>
  c._tag === "StandardCommand" ? c.args.map(String) : [];
const okProc = (stdout: string) => {
  const s = Stream.make(new TextEncoder().encode(stdout));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: s,
    stderr: Stream.empty,
    all: s,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};
const liveProc = (onKill: () => void = () => undefined) => {
  let finish: ((code: ChildProcessSpawner.ExitCode) => void) | null = null;
  const exitCode = Effect.callback<ChildProcessSpawner.ExitCode>((resume) => {
    finish = (c) => resume(Effect.succeed(c));
    return Effect.sync(() => {
      finish = null;
    });
  });
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: Stream.empty,
    stderr: Stream.empty,
    all: Stream.empty,
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(true),
    kill: () =>
      Effect.sync(() => {
        onKill();
        finish?.(ChildProcessSpawner.ExitCode(143));
      }),
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};
const mgrLayer = (
  spawner: ChildProcessSpawner.ChildProcessSpawner["Service"],
  opts?: {
    readonly http?: HttpClient.HttpClient;
    readonly net?: NetService.NetService["Service"];
    readonly prompt?: SshAuth.SshPasswordPrompt["Service"];
  },
) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Layer.succeed(HttpClient.HttpClient, opts?.http ?? okHttp),
    Layer.succeed(NetService.NetService, opts?.net ?? netService),
    opts?.prompt
      ? Layer.succeed(SshAuth.SshPasswordPrompt, opts.prompt)
      : SshAuth.SshPasswordPrompt.disabledLayer,
    SshTunnel.SshEnvironmentManager.layer({ resolveCliRunner: Effect.succeed(ARCHIVE) }),
  );
const runFixture = (root: string, action: string) =>
  NodeChildProcess.spawnSync(
    "sh",
    ["-c", 'export PATH="$PWD/bin:$PATH"; . ./run-che.sh', "run-che.sh", action],
    {
      cwd: root,
      encoding: "utf8",
      env: { HOME: NodePath.join(root, "home"), PATH: process.env.PATH ?? "" },
    },
  );

describe("ssh tunnel scripts and manager", () => {
  it("validates archive versions, redacts mirror credentials, and reuses only exact host che version", () => {
    for (const v of [
      "../other",
      "1.2.3/evil",
      "1.2.3\\evil",
      "1.2.3 x",
      "1.2.3\nrm -rf /",
      "v1.2.3",
    ]) {
      assert.throws(
        () => SshTunnel.buildRemoteCheRunnerScript({ archiveVersion: v }),
        SshTunnel.SshInvalidArchiveVersionError,
      );
    }
    assert.include(
      SshTunnel.buildRemoteCheRunnerScript(ARCHIVE),
      `Che_ARCHIVE_VERSION='${ARCHIVE.archiveVersion}'`,
    );

    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "che-ssh-runner-"));
    try {
      const bin = NodePath.join(root, "bin");
      NodeFS.mkdirSync(bin);
      NodeFS.mkdirSync(NodePath.join(root, "home"));
      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n',
        { mode: 0o755 },
      );
      NodeFS.writeFileSync(NodePath.join(bin, "curl"), "#!/bin/sh\nexit 22\n", { mode: 0o755 });
      NodeFS.writeFileSync(
        NodePath.join(root, "run-che.sh"),
        SshTunnel.buildRemoteCheRunnerScript({
          ...ARCHIVE,
          releaseBaseUrl: "https://u:mirror-secret@mirror.example/che",
        }),
      );
      const fail = runFixture(root, "--version");
      assert.notEqual(fail.status, 0);
      assert.include(fail.stderr, "mirror.example/che");
      assert.notInclude(fail.stderr, "mirror-secret");

      NodeFS.writeFileSync(
        NodePath.join(bin, "uname"),
        '#!/bin/sh\ncase "$1" in -s) echo Darwin ;; -m) echo x86_64 ;; esac\n',
        { mode: 0o755 },
      );

      for (const [installed, reuses] of [
        [ARCHIVE.archiveVersion, true],
        ["9.9.9", false],
      ] as const) {
        NodeFS.writeFileSync(
          NodePath.join(bin, "che"),
          `#!/bin/sh\ncase "$1" in --version) echo "che v${installed}" ;; *) echo "host che $*" ;; esac\n`,
          { mode: 0o755 },
        );
        const r = runFixture(root, "serve");
        assert.equal(r.status === 0, reuses);
        if (reuses) assert.equal(r.stdout, "host che serve\n");
      }
    } finally {
      NodeFS.rmSync(root, { recursive: true, force: true });
    }
  });

  it.effect("accepts launch JSON after shell noise and waits for slow ssh forward startup", () =>
    Effect.gen(function* () {
      const noisy = yield* SshTunnel.launchOrReuseRemoteServer(
        { alias: "d", hostname: "d", username: "u", port: 2222 },
        undefined,
        ARCHIVE,
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() =>
                Effect.succeed(okProc('loaded nvm\n{"remotePort":3774}\n')),
              ),
            ),
          ),
        ),
      );
      assert.equal(noisy.remotePort, 3774);

      const PORT = 41_773;
      let listensAt = Number.POSITIVE_INFINITY;
      const spawned = yield* Deferred.make<void>();
      const up = Clock.currentTimeMillis.pipe(Effect.map((now) => now >= listensAt));
      const spawner = ChildProcessSpawner.make((c) =>
        cmdArgs(c).includes("-N")
          ? Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) => {
                listensAt = now + 25_000;
                return Deferred.succeed(spawned, undefined);
              }),
              Effect.as(liveProc()),
            )
          : Effect.succeed(okProc('{"remotePort":3773}\n')),
      );
      const http = HttpClient.make((req) =>
        up.pipe(
          Effect.flatMap((ok) =>
            ok
              ? Effect.succeed(HttpClientResponse.fromWeb(req, new Response("", { status: 200 })))
              : Effect.fail(
                  new HttpClientError.HttpClientError({
                    reason: new HttpClientError.TransportError({
                      request: req,
                      description: `connect ECONNREFUSED 127.0.0.1:${PORT}`,
                    }),
                  }),
                ),
          ),
        ),
      );
      const net = NetService.NetService.of({
        ...netService,
        canListenOnHost: () => up.pipe(Effect.map((o) => !o)),
        isPortAvailableOnLoopback: () => up.pipe(Effect.map((o) => !o)),
        hasListenerOnHost: () => up,
      });
      yield* Effect.gen(function* () {
        const f = yield* Effect.forkChild(
          (yield* SshTunnel.SshEnvironmentManager).ensureEnvironment(TARGET),
        );
        yield* Deferred.await(spawned);
        yield* TestClock.adjust(Duration.seconds(60));
        assert.equal((yield* Fiber.join(f)).httpBaseUrl, `http://127.0.0.1:${PORT}/`);
      }).pipe(Effect.provide(mgrLayer(spawner, { http, net })), Effect.scoped);
    }),
  );

  it.effect.each([
    { condition: "slow", ms: 2_500, gone: false, taken: false },
    { condition: "gone", ms: 0, gone: true, taken: false },
    { condition: "gone+taken", ms: 0, gone: true, taken: true },
  ])("reuses or replaces forward when $condition", ({ ms, gone, taken }) =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const probed = yield* Deferred.make<void>();
      const replaced = yield* Deferred.make<void>();
      let forwards = 0,
        res = 0,
        connected = false;
      const ports: string[] = [];
      const spawner = ChildProcessSpawner.make((c) =>
        cmdArgs(c).includes("-N")
          ? Effect.sync(() => {
              ports.push(cmdArgs(c)[cmdArgs(c).indexOf("-L") + 1]!);
              return ++forwards;
            }).pipe(
              Effect.flatMap((n) => Deferred.succeed(n === 1 ? spawned : replaced, undefined)),
              Effect.as(liveProc()),
            )
          : Effect.succeed(okProc('{"remotePort":3773}\n')),
      );
      const http = HttpClient.make((req) =>
        Effect.gen(function* () {
          if (connected) yield* Deferred.succeed(probed, undefined);
          yield* Effect.sleep(Duration.millis(connected ? ms : 2_500));
          if (connected && gone && forwards === 1)
            return yield* new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request: req, description: "hang up" }),
            });
          return HttpClientResponse.fromWeb(req, new Response("", { status: 200 }));
        }),
      );
      const net = NetService.NetService.of({
        ...netService,
        reserveLoopbackPort: () => Effect.sync(() => 41_773 + res++),
        canListenOnHost: () => Effect.succeed(!taken),
      });
      yield* Effect.gen(function* () {
        const mgr = yield* SshTunnel.SshEnvironmentManager;
        const f1 = yield* Effect.forkChild(mgr.ensureEnvironment(TARGET));
        yield* Deferred.await(spawned);
        yield* TestClock.adjust(Duration.seconds(60));
        const added = yield* Fiber.join(f1);
        connected = true;
        const f2 = yield* Effect.forkChild(mgr.ensureEnvironment(added.target));
        yield* Deferred.await(probed);
        yield* TestClock.adjust(Duration.seconds(60));
        if (gone) {
          yield* Deferred.await(replaced);
          assert.deepEqual(ports, [
            "41773:127.0.0.1:3773",
            `${taken ? 41774 : 41773}:127.0.0.1:3773`,
          ]);
          yield* TestClock.adjust(Duration.seconds(60));
          assert.equal(
            (yield* Fiber.join(f2)).httpBaseUrl,
            `http://127.0.0.1:${taken ? 41774 : 41773}/`,
          );
        } else {
          assert.equal((yield* Fiber.join(f2)).httpBaseUrl, added.httpBaseUrl);
        }
      }).pipe(Effect.provide(mgrLayer(spawner, { http, net })), Effect.scoped);
    }),
  );

  it.effect(
    "replaces exited forward without stale probe, releases failed claim, drains teardown, and fails on readiness timeout",
    () =>
      Effect.gen(function* () {
        let forwards = 0,
          alive = true,
          stale = 0;
        const deadSpawner = ChildProcessSpawner.make((c) =>
          Effect.sync(() => {
            if (!cmdArgs(c).includes("-N")) return okProc('{"remotePort":3773}\n');
            const first = ++forwards === 1;
            return {
              ...liveProc(),
              exitCode: Effect.never,
              exitStatus: Effect.never,
              isRunning: Effect.sync(() => !first || alive),
            };
          }),
        );
        const staleHttp = HttpClient.make((r) =>
          Effect.sync(() => {
            if (!alive && forwards === 1) stale++;
            return HttpClientResponse.fromWeb(r, new Response("", { status: 200 }));
          }),
        );
        yield* Effect.gen(function* () {
          const m = yield* SshTunnel.SshEnvironmentManager;
          const a = yield* m.ensureEnvironment(TARGET);
          alive = false;
          yield* m.ensureEnvironment(a.target);
          assert.equal(forwards, 2);
          assert.equal(stale, 0);
        }).pipe(Effect.provide(mgrLayer(deadSpawner, { http: staleHttp })), Effect.scoped);

        const killed: number[] = [];
        const claimSpawner = ChildProcessSpawner.make((c) => {
          const a = cmdArgs(c);
          if (a.includes("-G"))
            return Effect.succeed(okProc("hostname 127.0.0.1\nuser dev\nport 22\n"));
          if (a.includes("-N")) {
            const p = Number(a[a.indexOf("-p") + 1]);
            return Effect.succeed(liveProc(() => killed.push(p)));
          }
          return Effect.succeed(okProc('{"remotePort":3773}\n'));
        });
        yield* Effect.gen(function* () {
          const m = yield* SshTunnel.SshEnvironmentManager;
          const c1 = yield* m.ensureEnvironment(TARGET, { claimTunnel: true });
          yield* m.finishTunnelClaim(c1.tunnelClaim!, true);
          const c2 = yield* m.ensureEnvironment({ ...TARGET, port: 2222 }, { claimTunnel: true });
          yield* m.finishTunnelClaim(c2.tunnelClaim!, false);
          assert.deepStrictEqual(killed, [2222]);
        }).pipe(Effect.provide(mgrLayer(claimSpawner)), Effect.scoped);

        let closed = 0;
        const drainSpawner = ChildProcessSpawner.make((c) =>
          Effect.gen(function* () {
            const a = cmdArgs(c);
            if (a.includes("-G")) return okProc("");
            if (!a.includes("-N")) return okProc('{"remotePort":3773}\n');
            const down = yield* Deferred.make<void>();
            const oDone = yield* Deferred.make<void>();
            const eDone = yield* Deferred.make<void>();
            const pipe = (d: Deferred.Deferred<void>) =>
              Stream.fromEffect(Deferred.await(down).pipe(Effect.as(new Uint8Array(1024)))).pipe(
                Stream.concat(Stream.fromEffectDrain(Deferred.succeed(d, undefined))),
              );
            return {
              ...liveProc(),
              stdout: pipe(oDone),
              stderr: pipe(eDone),
              kill: () =>
                Deferred.succeed(down, undefined).pipe(
                  Effect.andThen(Deferred.await(oDone)),
                  Effect.andThen(Deferred.await(eDone)),
                  Effect.andThen(
                    Effect.sync(() => {
                      closed++;
                    }),
                  ),
                ),
            };
          }),
        );
        yield* Effect.gen(function* () {
          const m = yield* SshTunnel.SshEnvironmentManager;
          const o = yield* m.ensureEnvironment(TARGET, { claimTunnel: true });
          yield* m.finishTunnelClaim(o.tunnelClaim!, false);
          assert.strictEqual(closed, 1);
        }).pipe(Effect.provide(mgrLayer(drainSpawner)), Effect.scoped);

        const spawned = yield* Deferred.make<void>();
        let tKilled = false;
        yield* Effect.gen(function* () {
          const f = yield* Effect.forkChild(
            Effect.result((yield* SshTunnel.SshEnvironmentManager).ensureEnvironment(TARGET)),
          );
          yield* Deferred.await(spawned);
          yield* TestClock.adjust(Duration.minutes(2));
          const r = yield* Fiber.join(f);
          assert.isTrue(Result.isFailure(r) && isSshReadinessError(r.failure));
          assert.isTrue(tKilled);
        }).pipe(
          Effect.provide(
            mgrLayer(
              ChildProcessSpawner.make((c) =>
                cmdArgs(c).includes("-N")
                  ? Deferred.succeed(spawned, undefined).pipe(
                      Effect.as(
                        liveProc(() => {
                          tKilled = true;
                        }),
                      ),
                    )
                  : Effect.succeed(okProc('{"remotePort":3773}\n')),
              ),
              {
                http: HttpClient.make(() => Effect.never),
                net: NetService.NetService.of({
                  ...netService,
                  hasListenerOnHost: () => Effect.succeed(false),
                }),
              },
            ),
          ),
          Effect.scoped,
        );
      }),
  );

  it.effect.each([
    { stderr: "Host key verification failed.\r\n", prompts: [] },
    { stderr: "julius@devbox: Permission denied (publickey,password).\r\n", prompts: [1] },
  ])("password prompt policy for $stderr", ({ stderr, prompts }) =>
    Effect.gen(function* () {
      const attempts: number[] = [];
      const spawner = ChildProcessSpawner.make((c) =>
        Effect.succeed(
          cmdArgs(c).includes("-G")
            ? okProc("")
            : {
                ...okProc(""),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                stderr: Stream.make(new TextEncoder().encode(stderr)),
              },
        ),
      );
      const r = yield* Effect.result(
        Effect.flatMap(SshTunnel.SshEnvironmentManager, (m) => m.ensureEnvironment(TARGET)),
      ).pipe(
        Effect.provide(
          mgrLayer(spawner, {
            prompt: SshAuth.SshPasswordPrompt.of({
              isAvailable: true,
              request: (req) =>
                Effect.sync(() => {
                  attempts.push(req.attempt);
                  return null;
                }),
            }),
          }),
        ),
        Effect.scoped,
      );
      assert.isTrue(Result.isFailure(r));
      assert.deepEqual(attempts, prompts);
      if (Result.isFailure(r)) {
        if (prompts.length === 0)
          assert.isTrue(isSshCommandError(r.failure) && r.failure.stderr === stderr);
        else assert.instanceOf(r.failure, SshPasswordPromptError);
      }
    }),
  );

  it.effect(
    "serializes reconnect behind shutdown and rides a live ControlMaster when direct login fails",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const reconn = yield* Deferred.make<void>();
        let res = 0,
          launches = 0,
          tunnels = 0;
        const sSpawner = ChildProcessSpawner.make((c) =>
          Effect.gen(function* () {
            const a = cmdArgs(c);
            if (a.includes("-G")) {
              if (a.includes("devbox") && ++res >= 2) yield* Deferred.succeed(reconn, undefined);
              return okProc("");
            }
            if (a.includes("-N")) {
              const t = liveProc();
              return a.includes("devbox") && ++tunnels === 1
                ? {
                    ...t,
                    kill: (o) =>
                      Deferred.succeed(started, undefined).pipe(
                        Effect.andThen(Deferred.await(release)),
                        Effect.andThen(t.kill(o)),
                      ),
                  }
                : t;
            }
            if (a.includes("-c")) {
              if (a.includes("devbox")) launches++;
              return okProc('{"remotePort":3773}\n');
            }
            return okProc('{"stopped":true}\n');
          }),
        );
        yield* Effect.gen(function* () {
          const m = yield* SshTunnel.SshEnvironmentManager;
          yield* m.ensureEnvironment(TARGET);
          const dc = yield* Effect.forkChild(m.disconnectEnvironment(TARGET));
          yield* Deferred.await(started);
          const r1 = yield* Effect.forkChild(m.ensureEnvironment(TARGET));
          yield* Deferred.await(reconn);
          yield* TestClock.adjust(Duration.zero);
          assert.equal(launches, 1);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(dc);
          yield* Fiber.join(r1);
          assert.equal(launches, 2);
        }).pipe(
          Effect.ensuring(Deferred.succeed(release, undefined)),
          Effect.provide(mgrLayer(sSpawner)),
          Effect.scoped,
        );

        const opened: Array<string | undefined> = [];
        const cancelled: Array<string | undefined> = [];
        const muxSpawner = ChildProcessSpawner.make((c) =>
          Effect.sync(() => {
            const a = cmdArgs(c);
            const fwd = a.includes("-L") ? a[a.indexOf("-L") + 1] : undefined;
            const mux = a.includes("-O") ? a[a.indexOf("-O") + 1] : undefined;
            if (a.includes("-G")) return okProc("hostname devbox\ncontrolpath /tmp/che-cm\n");
            if (mux === "check") return okProc("");
            if (mux === "cancel") {
              cancelled.push(fwd);
              return okProc("");
            }
            if (fwd !== undefined) {
              if (a.includes("ControlPath=none"))
                return {
                  ...okProc(""),
                  exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(255)),
                  stderr: Stream.make(
                    new TextEncoder().encode(
                      "julius@devbox: Permission denied (publickey,keyboard-interactive).\n",
                    ),
                  ),
                };
              opened.push(fwd);
              return mux === "forward" ? okProc("") : liveProc();
            }
            return okProc('{"remotePort":3773}\n');
          }),
        );
        yield* Effect.gen(function* () {
          const m = yield* SshTunnel.SshEnvironmentManager;
          yield* m.ensureEnvironment(TARGET);
          assert.lengthOf(opened, 1);
          yield* m.disconnectEnvironment(TARGET);
          assert.deepEqual(cancelled, opened);
        }).pipe(
          Effect.provide(
            mgrLayer(muxSpawner, {
              http: HttpClient.make((r) => (opened.length > 0 ? okHttp.execute(r) : Effect.never)),
            }),
          ),
          Effect.scoped,
        );
      }),
  );
});

describe("SSH launcher security and recovery invariants", () => {
  it.effect(
    "enforces runtime record ownership, zombie rejection, recovery locks, and archive reuse",
    () =>
      Effect.gen(function* () {
        const archScript = yield* captureLauncherFor({ archiveVersion: "1.2.3" });
        const archRes = runLauncher(archScript, {
          archive: true,
          marker: { startedAt: 0, expiresAt: 60_000 },
          readyAt: 2_000,
        });
        assert.deepEqual(archRes.output, { remotePort: 4888, serverKind: "external" });
        assert.equal(archRes.now, 2_000);

        const script = yield* captureLauncher;
        assert.deepEqual(
          runLauncher(script, {
            marker: { startedAt: 0, expiresAt: 60_000 },
            recordedKind: "managed",
          }).output,
          { remotePort: 5999, serverKind: "managed" },
        );
        assert.isTrue(
          runLauncher(script, { recordedKind: "external" }).events.some((e) =>
            e.startsWith("start "),
          ),
        );
        assert.isTrue(
          runLauncher(script, {
            recordedKind: "external",
            initialPort: 5999,
            recordedServer: { stat: "Z" },
          }).events.some((e) => e.startsWith("start ")),
        );
        assert.isTrue(
          runLauncher(script, {
            recordedKind: "external",
            initialPort: 5999,
            recordedServer: { uid: 4_242_424 },
          }).events.some((e) => e.startsWith("start ")),
        );
        assert.isTrue(
          runLauncher(script, {
            recordedKind: "managed",
            recordedServer: { uid: 4_242_424 },
          }).events.some((e) => e.startsWith("start ")),
        );
        assert.isTrue(
          runLauncher(script, {
            recordedKind: "managed",
            recordedServer: { ruid: 4_242_424 },
          }).events.some((e) => e.startsWith("start ")),
        );
        assert.deepEqual(
          runLauncher(script, { recordedKind: "external", initialPort: 5999 }).output,
          { remotePort: 5999, serverKind: "external" },
        );
        assert.deepEqual(
          runLauncher(script, { lockWritesFailUntil: 5_000, allowFailure: true }).output,
          { remotePort: 5999, serverKind: "managed" },
        );
        for (const [breakLock, expectedNow] of [
          ["99999999\n", 0],
          ["", 4_000],
        ] as const) {
          const lockFail = runLauncher(script, {
            launchLocks: { lock: "99999999\n", breakLock },
            allowFailure: true,
          });
          assert.equal(lockFail.status, 1);
          assert.equal(lockFail.now, expectedNow);
          assert.isTrue(lockFail.breakLockExists);
        }
        assert.equal(
          runLauncher(script, {
            launchLocks: { lock: "99999999\n", breakLock: `${process.pid}\n`, releaseAt: 2_000 },
          }).now,
          2_000,
        );
      }),
  );
});

describe.runIf(HostProcess.Platform.defaultValue() === "linux")(
  "linux stale pid and zombie stop safety",
  () => {
    it.live(
      "does not signal unrelated process or thread and stops stuck/zombie server safely",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-stale-pid-" });
          const home = `${root}/home`;
          const fake = `${root}/fake-che.cjs`;
          yield* fs.makeDirectory(home, { recursive: true });
          yield* fs.writeFileString(
            fake,
            `const http=require("node:http"),fs=require("node:fs"),p=require("node:path");const a=process.argv.slice(2),f=(n)=>a[a.indexOf(n)+1];const s=http.createServer((q,r)=>{if(q.url==="/stop"){s.close();process.on("SIGTERM",()=>{});setInterval(()=>{},1<<30);r.setHeader("connection","close");}r.end("ok");});s.listen(0,"127.0.0.1",()=>{const port=s.address().port,b=f("--base-dir");if(b){fs.mkdirSync(p.join(b,"userdata"),{recursive:true});fs.writeFileSync(p.join(b,"userdata","server-runtime.json"),JSON.stringify({version:1,pid:process.pid,port,origin:"http://127.0.0.1:"+port}));}console.log(port);});`,
          );
          const sshLocal = ChildProcessSpawner.make((cmd) => {
            if (cmd._tag !== "StandardCommand" || cmd.command !== "ssh")
              return realSpawner.spawn(cmd);
            if (cmd.args.includes("-G")) return Effect.succeed(okProc(""));
            const key = /exec sh -s -- ([^"]+)"/u.exec(cmdArgs(cmd).join(" "))?.[1];
            const remoteArgs = key
              ? ["sh", "-s", "--", ...key.split(" ")]
              : cmd.args.slice(cmd.args.indexOf("--") + 2);
            return realSpawner.spawn(
              ChildProcess.make("setsid", ["-w", ...remoteArgs], {
                ...cmd.options,
                env: { PATH: process.env.PATH ?? "", HOME: home },
                extendEnv: false,
              }),
            );
          });
          const stateDir = `${home}/.che/ssh-launch/${yield* remoteStateKey(TARGET)}`;
          const holder = yield* realSpawner.spawn(ChildProcess.make("node", [fake]));
          yield* holder.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.runHead);
          const tid = Number(
            (yield* fs.readDirectory(`/proc/${holder.pid}/task`)).find(
              (t) => t !== `${holder.pid}`,
            ),
          );
          for (const stale of [holder.pid, tid]) {
            yield* fs.makeDirectory(stateDir, { recursive: true });
            yield* fs.writeFileString(`${stateDir}/pid`, `${stale}\n`);
            yield* fs.writeFileString(`${stateDir}/managed`, "managed\n");
            yield* Effect.flatMap(SshTunnel.SshEnvironmentManager, (m) =>
              m.disconnectEnvironment(TARGET),
            ).pipe(Effect.provide(mgrLayer(sshLocal)));
            const stat = yield* fs.readFileString(`/proc/${holder.pid}/stat`);
            assert.isFalse(/^\d+ \(.*\) Z/u.test(stat));
          }
          const launch = (id: string) =>
            SshTunnel.launchOrReuseRemoteServer(
              TARGET,
              undefined,
              { nodeScriptPath: fake },
              id,
            ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, sshLocal));
          const first = yield* launch("a".repeat(32));
          const pid1 = Number((yield* fs.readFileString(`${stateDir}/pid`)).trim());
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              try {
                process.kill(pid1, "SIGKILL");
              } catch {}
            }),
          );
          assert.equal((yield* launch("b".repeat(32))).remoteServerKind, "external");
          yield* HttpClient.get(`http://127.0.0.1:${first.remotePort}/stop`).pipe(
            Effect.flatMap((r) => r.text),
            Effect.provide(FetchHttpClient.layer),
          );
          const second = yield* launch("a".repeat(32));
          const pid2 = Number((yield* fs.readFileString(`${stateDir}/pid`)).trim());
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              try {
                process.kill(pid2, "SIGKILL");
              } catch {}
            }),
          );
          assert.notEqual(second.remotePort, 0);
          assert.notEqual(pid2, pid1);
        }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    );
  },
);
