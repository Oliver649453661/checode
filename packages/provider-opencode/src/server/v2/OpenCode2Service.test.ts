// @effect-diagnostics-next-line nodeBuiltinImport:off - Real local HTTP registration servers avoid mocking @opencode/client/effect/service.
import * as NodeHttp from "node:http";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Spawns a real fake service process for Service.discover/stop/ensure.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { describe, expect } from "vite-plus/test";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import { replaceOutdatedService } from "./OpenCode2Service.ts";

const runtimeWithBinaryVersion = (stdout: string) =>
  ({
    runOpenCodeCommand: () => Effect.succeed({ stdout, stderr: "", code: 0 }),
  }) as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

const startInfoServer = (version: string) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly server: NodeHttp.Server;
          readonly url: string;
          readonly paths: string[];
        }>((resolve) => {
          const paths: string[] = [];
          const server = NodeHttp.createServer((request, response) => {
            paths.push(new URL(request.url ?? "/", "http://127.0.0.1").pathname);
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ version, pid: process.pid }));
          });
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              throw new Error("Expected TCP server address");
            }
            resolve({ server, url: `http://127.0.0.1:${address.port}`, paths });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );

const FAKE_SERVICE_SCRIPT = `import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

const [version, recordPath, ...serviceArgs] = process.argv.slice(2);
const stateHome = process.env.XDG_STATE_HOME?.trim() || path.join(process.env.HOME, ".local", "state");
const serviceFile = path.join(stateHome, "opencode", "service.json");
const logPath = recordPath + ".requests";
const requests = [];

const server = http.createServer((request, response) => {
  const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
  requests.push(pathname);
  fs.writeFileSync(logPath, JSON.stringify(requests));
  response.writeHead(200, { "content-type": "application/json" });
  if (pathname === "/api/experimental/persistent-pty/handoff") {
    response.end(JSON.stringify({ handoff: null }));
    return;
  }
  response.end(JSON.stringify({ version, pid: process.pid }));
});

const shutdown = () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  const url = "http://127.0.0.1:" + address.port;
  fs.mkdirSync(path.dirname(serviceFile), { recursive: true });
  fs.writeFileSync(
    recordPath,
    JSON.stringify({
      url,
      pid: process.pid,
      args: serviceArgs,
      env: {
        PATH: process.env.PATH,
        OPENCODE_CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR,
        XDG_STATE_HOME: process.env.XDG_STATE_HOME,
        hasElectronRunAsNode: "ELECTRON_RUN_AS_NODE" in process.env,
      },
    }),
  );
  fs.writeFileSync(serviceFile, JSON.stringify({ version, url, pid: process.pid }));
  process.stdout.write("ready\\n");
});
`;

const pidAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("replaceOutdatedService", () => {
  it.live("looks up the Windows instance's registration instead of an inherited HOME", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-win-service-" });
      const host = path.join(root, "host");
      const profile = path.join(root, "instance");
      const hostServer = yield* startInfoServer("2.2.5");
      const profileServer = yield* startInfoServer("2.2.5");
      for (const [home, url] of [
        [host, hostServer.url],
        [profile, profileServer.url],
      ] as const) {
        const serviceFile = path.join(home, ".local", "state", "opencode", "service.json");
        yield* fileSystem.makeDirectory(path.dirname(serviceFile), { recursive: true });
        yield* fileSystem.writeFileString(
          serviceFile,
          JSON.stringify({ version: "2.2.5", url, pid: process.pid }),
        );
      }

      yield* replaceOutdatedService({
        binaryPath: "opencode",
        // Deliberately mismatched port so replaceOutdatedService stops right after discovery.
        serverUrl: "http://127.0.0.1:1",
        environment: { HOME: host, UserProfile: profile, xDg_State_Home: " " },
      }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          OpenCodeRuntime.OpenCodeRuntime,
          runtimeWithBinaryVersion("opencode v2.2.5"),
        ),
      );

      expect(profileServer.paths).toEqual(["/api/info"]);
      expect(hostServer.paths).toEqual([]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "replaces only this install's 2.x service, keeping its configured env",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "opencode-service-" });
        const binDirectory = path.join(home, "bin");
        const scriptPath = path.join(home, "fake-service.mjs");
        const oldRecord = path.join(home, "old.json");
        const newRecord = path.join(home, "new.json");
        const file = path.join(home, ".local", "state", "opencode", "service.json");
        yield* fileSystem.makeDirectory(binDirectory, { recursive: true });
        yield* fileSystem.writeFileString(scriptPath, FAKE_SERVICE_SCRIPT);
        yield* fileSystem.writeFileString(
          path.join(binDirectory, "opencode"),
          `#!/bin/sh\nexec "${yield* HostProcess.ExecutablePath}" "${scriptPath}" "2.2.5" "${newRecord}" "$@"\n`,
        );
        yield* fileSystem.chmod(path.join(binDirectory, "opencode"), 0o755);

        const environment = {
          HOME: home,
          PATH: binDirectory,
          OPENCODE_CONFIG_DIR: home,
          ELECTRON_RUN_AS_NODE: "1",
        };
        yield* fileSystem.writeFileString(
          path.join(home, "service.json"),
          JSON.stringify({ env: { PATH: "/nowhere", XDG_STATE_HOME: "/elsewhere" } }),
        );

        const killIfAlive = (pid: number) =>
          Effect.sync(() => {
            try {
              process.kill(pid, "SIGTERM");
            } catch {
              // Already exited during replacement.
            }
          });
        const oldReady = yield* Deferred.make<void>();
        const oldExited = yield* Deferred.make<void>();
        const oldProcess = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const child = NodeChildProcess.spawn(
              process.execPath,
              [scriptPath, "2.2.4", oldRecord],
              {
                env: { ...process.env, HOME: home },
                stdio: ["ignore", "pipe", "ignore"],
              },
            );
            child.stdout.on("data", (chunk: Buffer) => {
              if (chunk.toString("utf8").includes("ready")) {
                Deferred.doneUnsafe(oldReady, Effect.void);
              }
            });
            child.once("exit", (code, signal) => {
              Deferred.doneUnsafe(
                oldReady,
                Effect.die(new Error(`Fake service exited before ready (${code}, ${signal})`)),
              );
              Deferred.doneUnsafe(oldExited, Effect.void);
            });
            return child;
          }),
          (child) => (child.pid === undefined ? Effect.void : killIfAlive(child.pid)),
        );
        yield* Effect.addFinalizer(() =>
          fileSystem.readFileString(newRecord).pipe(
            Effect.map((raw) => (JSON.parse(raw) as { pid: number }).pid),
            Effect.flatMap(killIfAlive),
            Effect.ignore,
          ),
        );

        yield* Deferred.await(oldReady);
        const oldInfo = JSON.parse(yield* fileSystem.readFileString(oldRecord)) as {
          url: string;
          pid: number;
        };
        const oldPort = new URL(oldInfo.url).port;

        const run = (binary: string, serverUrl = oldInfo.url) =>
          replaceOutdatedService({ binaryPath: "opencode", serverUrl, environment }).pipe(
            Effect.provideService(
              OpenCodeRuntime.OpenCodeRuntime,
              runtimeWithBinaryVersion(binary),
            ),
          );
        const oldRequests = () =>
          fileSystem.readFileString(`${oldRecord}.requests`).pipe(
            Effect.map((raw) => JSON.parse(raw) as string[]),
            Effect.orElseSucceed(() => [] as string[]),
          );

        yield* run("opencode v1.18.32");
        expect(yield* oldRequests()).toEqual([]);

        for (const elsewhere of [
          `http://192.168.1.5:${oldPort}`,
          `http://127.0.0.1:${Number(oldPort) + 1}`,
          `http://[::1]:${oldPort}`,
          `http://localhost:${oldPort}`,
          `https://127.0.0.1:${oldPort}`,
        ]) {
          yield* run("opencode v2.2.5", elsewhere);
        }
        expect(yield* oldRequests()).toContain("/api/info");
        expect(yield* fileSystem.exists(newRecord)).toBe(false);

        yield* run("opencode v2.2.4");
        expect(yield* fileSystem.exists(newRecord)).toBe(false);

        const savedRegistration = yield* fileSystem.readFileString(file);
        yield* fileSystem.remove(file);
        yield* run("opencode v2.2.5");
        expect(yield* fileSystem.exists(newRecord)).toBe(false);
        yield* fileSystem.writeFileString(file, savedRegistration);

        yield* run("opencode v2.2.5");
        yield* Deferred.await(oldExited);
        expect(oldProcess.pid !== undefined && pidAlive(oldProcess.pid)).toBe(false);
        expect(yield* oldRequests()).toContain("/api/experimental/persistent-pty/handoff");

        const replacement = JSON.parse(yield* fileSystem.readFileString(newRecord)) as {
          args: string[];
          env: {
            PATH: string;
            OPENCODE_CONFIG_DIR: string;
            XDG_STATE_HOME?: string;
            hasElectronRunAsNode: boolean;
          };
        };
        expect(replacement.args).toEqual(["serve", "--service"]);
        expect(replacement.env).toStrictEqual({
          PATH: "/nowhere",
          OPENCODE_CONFIG_DIR: home,
          hasElectronRunAsNode: false,
        });
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
