// @effect-diagnostics nodeBuiltinImport:off - TCP control socket lets the test push real MSP notifications from fake Muse subprocesses.
import * as NodeNet from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@cheche/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@cheche/provider-core/server/ProviderLatestVersions";
import { writeFakeCli } from "@cheche/provider-testing/fakeCli";
import * as TestProviderHost from "@cheche/provider-testing/TestProviderHost";
import * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { MuseDriver } from "./driver.ts";

const layerTest = TestProviderHost.layer({
  runBackgroundWork: false,
  settings: { ...DEFAULT_SERVER_SETTINGS, enableProviderUpdateChecks: false },
}).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected HTTP request")),
    ),
  ),
);

const fakeMuseSource = (versionCounterPath: string, controlPort: number) => `
import { appendFileSync } from "node:fs";
import * as net from "node:net";
import * as readline from "node:readline";

if (process.argv.includes("--version")) {
  appendFileSync(${JSON.stringify(versionCounterPath)}, "1\\n");
  process.stdout.write("muse 1.0.3-R2198.1\\n");
  process.exit(0);
}

let activeSessionId = "command";
let control;
function ensureControl() {
  if (control) return;
  control = net.connect(${controlPort}, "127.0.0.1");
  control.unref();
  readline.createInterface({ input: control }).on("line", (line) => {
    const frame = JSON.parse(line);
    const params =
      frame.params && "sessionId" in frame.params
        ? { ...frame.params, sessionId: activeSessionId }
        : frame.params;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: frame.method, params }) + "\\n");
  });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (!("id" in frame)) return;
  let result = {};
  if (frame.method === "initialize") {
    result = { schema: { version: 1, fingerprint: "che-native-fixture" }, grantedCapabilities: [] };
  } else if (frame.method === "model/list") {
    result = {
      providerId: "meta",
      models: [
        {
          modelId: "muse-wonder-1.0",
          displayLabel: "Muse",
          providerId: "meta",
          isDefault: true,
        },
      ],
    };
  } else if (frame.method === "session/start" || frame.method === "session/resume") {
    activeSessionId = frame.params.sessionId;
    ensureControl();
    result = {
      session: { sessionId: activeSessionId, modelId: "muse-wonder-1.0", activeTurnId: null },
      history: { items: [] },
    };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }) + "\\n");
});
`;

const makeControlServer = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        port: number;
        server: NodeNet.Server;
        sockets: NodeNet.Socket[];
        nextClient: () => Promise<NodeNet.Socket>;
      }>((resolve) => {
        const sockets: NodeNet.Socket[] = [];
        const waiters: Array<(socket: NodeNet.Socket) => void> = [];
        const server = NodeNet.createServer((socket) => {
          sockets.push(socket);
          waiters.shift()?.(socket);
        });
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const port = typeof address === "object" && address !== null ? address.port : 0;
          let cursor = 0;
          const nextClient = () =>
            cursor < sockets.length
              ? Promise.resolve(sockets[cursor++]!)
              : new Promise<NodeNet.Socket>((done) => {
                  cursor += 1;
                  waiters.push(done);
                });
          resolve({ port, server, sockets, nextClient });
        });
      }),
  ),
  ({ server, sockets }) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resolve());
        }),
    ),
);

it.live(
  "keeps the newest complete account report across late reports and refresh without probing for usage",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "muse-driver-usage-",
      });
      const versionCounterPath = `${directory}/version-calls.log`;
      const control = yield* makeControlServer;
      const binaryPath = writeFakeCli({
        directory,
        name: "muse",
        source: fakeMuseSource(versionCounterPath, control.port),
      });
      const instanceId = ProviderInstanceId.make("muse-test");
      const instance = yield* MuseDriver.create({
        instanceId,
        displayName: "Muse test",
        enabled: true,
        environment: [],
        config: { ...MuseDriver.defaultConfig(), binaryPath },
      });
      yield* Stream.take(instance.snapshot.streamChanges, 1).pipe(Stream.runDrain);
      expect((yield* instance.snapshot.getSnapshot).status).toBe("ready");
      expect((yield* instance.snapshot.getSnapshot).usageLimits).toBeUndefined();
      const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: null,
      });
      const sessions = yield* Effect.forEach(
        ["one", "two"],
        Effect.fnUntraced(function* (id) {
          const socketPromise = control.nextClient();
          const runtime = yield* instance.orchestrationAdapter.openSession({
            threadId: ThreadId.make(id),
            providerSessionId: ProviderSessionId.make(id),
            modelSelection: { instanceId, model: "muse-wonder-1.0", options: [] },
            runtimePolicy: policy,
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          yield* runtime.ensureThread({
            threadId: ThreadId.make(id),
            modelSelection: { instanceId, model: "muse-wonder-1.0", options: [] },
            runtimePolicy: policy,
          });
          const socket = yield* Effect.promise(() => socketPromise);
          return {
            emit: (method: string, params: Record<string, unknown>) =>
              socket.write(`${JSON.stringify({ method, params })}\n`),
            events,
          };
        }),
      );
      const reading = (observedAtMs: number, usedPercent: number, tier: string) => ({
        window: { usedPercent, windowDurationMins: 300, resetsAtMs: 1791465557000 },
        weekly: { usedPercent: 50, resetsAtMs: 1791763200000 },
        observedAtMs,
        tier,
      });
      const publish = Effect.fnUntraced(function* (
        index: number,
        report: ReturnType<typeof reading>,
      ) {
        const session = sessions[index]!;
        session.emit("usage/changed", report);
        // The following context event acknowledges that this host has processed the report.
        session.emit("session/contextUsage", {
          sessionId: "command",
          usedTokens: report.observedAtMs,
        });
        yield* Queue.take(session.events).pipe(
          Effect.repeat({
            until: (event) =>
              event.type === "provider_thread.updated" &&
              event.providerThread.contextUsage?.usedTokens === report.observedAtMs,
          }),
        );
      });
      yield* publish(1, reading(1791447762610, 70, "tier-2"));
      const latest = yield* instance.snapshot.getSnapshot;
      expect(latest.usageLimits?.unavailable).toBeUndefined();
      expect(latest.usageLimits?.windows.map((window) => window.usedPercent)).toEqual([70, 50]);
      expect(latest.auth.label).toBe("tier-2");
      yield* publish(0, reading(1791447761610, 10, "tier-1"));
      expect((yield* instance.snapshot.getSnapshot).usageLimits).toEqual(latest.usageLimits);
      expect((yield* instance.snapshot.getSnapshot).auth.label).toBe("tier-2");
      const countVersionChecks = () =>
        fileSystem.readFileString(versionCounterPath).pipe(
          Effect.map((raw) => raw.split("\n").filter(Boolean).length),
          Effect.orElseSucceed(() => 0),
        );
      const callsBeforeUsageRefresh = yield* countVersionChecks();
      yield* instance.snapshot.refreshUsage!();
      expect(yield* countVersionChecks()).toBe(callsBeforeUsageRefresh);
      const refreshed = yield* instance.snapshot.refresh;
      expect(refreshed.usageLimits).toEqual(latest.usageLimits);
      expect(refreshed.auth.label).toBe("tier-2");
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
