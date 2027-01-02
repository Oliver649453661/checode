import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  DEFAULT_SERVER_SETTINGS,
  AuthDiagnosticsReadScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageDay,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  UsageLimitSourceId,
  UsageTokenTotals,
  ServerConfig,
  type UsageSummary,
} from "@cheche/contracts";
import * as NetService from "@cheche/shared/Net";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestConsole from "effect/testing/TestConsole";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as Command from "effect/cli/Command";
import { cli } from "../binCli.ts";
import { layerFromPath } from "../persistence/Sqlite.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";

const encodeConfig = Schema.encodeSync(ServerConfig);
const decodeClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ scopes: Schema.Array(Schema.String), iat: Schema.Number, exp: Schema.Number }),
  ),
);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const requestSchema = Schema.Struct({
  _tag: Schema.String,
  tag: Schema.optional(Schema.String),
  id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  payload: Schema.optional(Schema.Unknown),
});
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(requestSchema));
const summary: UsageSummary = {
  contractVersion: 6,
  readAt: "2026-09-26T00:00:00Z",
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-09-26"),
  untilDay: UsageDay.make("2026-09-26"),
  sources: [],
  pricing: { status: "unavailable", source: "test", fetchedAt: null, knownModels: 0 },
  scanDurationMs: 1,
  buckets: [
    {
      day: UsageDay.make("2026-09-26"),
      provider: "codex",
      model: "test-model",
      totals: {
        uncachedInputTokens: 10,
        cachedInputTokens: 20,
        cacheCreationTokens: 5,
        outputTokens: 8,
        reasoningTokens: 3,
      },
      costUsd: 0,
      cacheSavingsUsd: 0,
      costSource: "unpriced",
      records: 1,
      unpricedRecords: 1,
      sessions: 1,
    },
  ],
};
const limits = {
  checkedAt: summary.readAt,
  windows: [
    {
      id: "session",
      kind: "session" as const,
      label: "Session",
      usedPercent: 80,
      resetsAt: "2026-09-26T05:00:00Z",
    },
  ],
  resetCredits: { availableCount: 2, nextCreditId: "test-credit" },
};
const config: ServerConfig = {
  environment: {
    environmentId: EnvironmentId.make("test"),
    label: "Test",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "test",
    capabilities: { repositoryIdentity: true, connectionProbe: true, usageLimitSources: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  cwd: "/tmp",
  keybindingsConfigPath: "/tmp/keybindings.json",
  keybindings: [],
  issues: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: {
    ...DEFAULT_SERVER_SETTINGS,
    usageLimitSources: {
      [UsageLimitSourceId.make("budget")]: {
        kind: "http",
        enabled: true,
        url: "http://localhost:9999/budget",
        managementKey: "",
      },
      [UsageLimitSourceId.make("hub")]: {
        kind: "cliproxy",
        enabled: true,
        url: "http://localhost:9999",
        managementKey: "",
      },
    },
  },
  providers: [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", email: "test@example.test" },
      checkedAt: summary.readAt,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: limits,
    },
  ],
};
const sources = [
  {
    id: UsageLimitSourceId.make("budget"),
    kind: "http",
    label: "Budget",
    checkedAt: summary.readAt,
    accounts: [],
    quotaAccounts: [{ id: "plan", label: "My plan", windows: limits.windows }],
  },
  {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "Test hub",
    checkedAt: summary.readAt,
    accounts: [
      { id: "duplicate", driver: "codex", email: "test@example.test", usageLimits: limits },
      { id: "hub-only", driver: "claude", usageLimits: limits },
    ],
  },
];

// The Windows data root must be off the system drive even when TEMP is on C:.
const testHome = {
  prefix: "che-usage-",
  ...(isNonSystemWindowsDrivePath(import.meta.dirname)
    ? { directory: import.meta.dirname.slice(0, 3) }
    : {}),
};

const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  );

// A local RPC fixture, not provider data. All CLI parsing, transport and auth storage are real.
const setupServer = Effect.fn(function* (
  streamConfig: boolean | "local" = false,
  ownership: { readonly ownerId?: string; readonly lock: boolean } = {
    ownerId: "fixture-owner",
    lock: true,
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped(testHome);
  const requests: Array<typeof requestSchema.Type> = [];
  const sessions: Array<ReturnType<typeof decodeClaims>> = [];
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeWS.WebSocketServer>((resolve) => {
          const server: NodeWS.WebSocketServer = new NodeWS.WebSocketServer(
            { port: 0, host: "127.0.0.1" },
            () => {
              resolve(server);
            },
          );
        }),
    ),
    (server) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of server.clients) client.terminate();
            server.close(() => resolve());
          }),
      ),
  );
  server.on("connection", (socket, request) => {
    assert.equal(
      new URL(request.url!, "http://localhost").searchParams.get(
        ORCHESTRATION_PROTOCOL_QUERY_PARAM,
      ),
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    const payload = request.headers.authorization?.slice("Bearer ".length).split(".")[0] ?? "";
    sessions.push(decodeClaims(Buffer.from(payload, "base64url").toString("utf8")));
    socket.on("message", (data) => {
      const request = decodeRequest(data.toString());
      requests.push(request);
      if (request._tag !== "Request") return;
      if (streamConfig) {
        const snapshot = {
          version: 1,
          type: "snapshot",
          config: encodeConfig(
            streamConfig === "local" ? { ...config, settings: DEFAULT_SERVER_SETTINGS } : config,
          ),
        };
        socket.send(
          encodeJson({
            _tag: "Chunk",
            requestId: request.id,
            values:
              streamConfig === "local"
                ? [snapshot]
                : [
                    snapshot,
                    { version: 1, type: "usageLimitSourcesUpdated", payload: { sources: [] } },
                    { version: 1, type: "usageLimitSourcesUpdated", payload: { sources } },
                  ],
          }),
        );
      } else {
        socket.send(
          encodeJson({
            _tag: "Exit",
            requestId: request.id,
            exit: { _tag: "Success", value: summary },
          }),
        );
      }
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const stateDir = path.join(baseDir, "userdata");
  const statePath = path.join(stateDir, "server-runtime.json");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  if (ownership.lock) {
    yield* Effect.void.pipe(
      Effect.provide(layerFromPath(path.join(stateDir, "statev2.sqlite"))),
      Effect.provideService(Logger.LogToStderr, true),
    );
    yield* holdServerOwnershipLock(statePath);
  } else if (ownership.ownerId) {
    yield* holdServerOwnershipLock(statePath).pipe(Effect.scoped);
  }
  yield* fs.writeFileString(
    statePath,
    encodeJson({
      version: 1,
      pid: process.pid,
      ownerId: ownership.ownerId,
      port: address.port,
      origin: `http://${streamConfig === "local" ? "localhost" : "127.0.0.1"}:${address.port}`,
      startedAt: summary.readAt,
    }),
  );
  return { baseDir, stateDir, requests, sessions };
});
const decodeLimits = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      accounts: Schema.Array(
        Schema.Struct({
          limits: Schema.Struct({
            windows: Schema.Array(Schema.Struct({ remainingPercent: Schema.Number })),
            resetCredits: Schema.Struct({ availableCount: Schema.Number }),
          }),
        }),
      ),
      quotaSources: Schema.Array(
        Schema.Struct({
          accounts: Schema.Array(
            Schema.Struct({
              windows: Schema.Array(Schema.Struct({ remainingPercent: Schema.Number })),
            }),
          ),
        }),
      ),
    }),
  ),
);

const decodeTokens = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      totalTokens: Schema.Number,
      partial: Schema.Boolean,
      totals: UsageTokenTotals,
      buckets: Schema.Array(Schema.Unknown),
    }),
  ),
);

const decodeCost = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      costUsd: Schema.Number,
      unpricedRecords: Schema.Number,
      costKind: Schema.String,
    }),
  ),
);

const testLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);

describe("che usage", () => {
  it.effect("returns local limits without waiting for nonexistent quota sources", () =>
    Effect.gen(function* () {
      const { baseDir } = yield* setupServer("local");
      yield* runCli(["usage", "limits", "--base-dir", baseDir]);
      const output = yield* decodeLimits((yield* TestConsole.logLines).join("\n"));
      assert.equal(output.accounts.length, 1);
      assert.deepEqual(output.quotaSources, []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rejects invalid runtime addresses before issuing a session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped(testHome);
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir);
      yield* holdServerOwnershipLock(path.join(stateDir, "server-runtime.json"));
      const lockFiles = yield* fs.readDirectory(stateDir);
      for (const origin of [
        "not-a-url",
        "file:///tmp",
        "http://user@localhost:1234",
        "http://localhost:4567",
        "http://localhost.example.invalid:1234",
        "http://[2001:db8::5]:1234",
      ]) {
        yield* fs.writeFileString(
          path.join(stateDir, "server-runtime.json"),
          encodeJson({
            version: 1,
            pid: process.pid,
            ownerId: "fixture-owner",
            port: 1234,
            origin,
            startedAt: summary.readAt,
          }),
        );
        const error = yield* runCli(["usage", "cost", "--base-dir", baseDir]).pipe(Effect.flip);
        assert.include(String(error), "Invalid local server address");
      }
      assert.deepEqual(
        (yield* fs.readDirectory(stateDir)).sort(),
        [...lockFiles, "server-runtime.json"].sort(),
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("does not mint a token for a stale loopback listener even if the PID is live", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped(testHome);
      const stateDir = path.join(baseDir, "userdata");
      const port = yield* NetService.make().reserveLoopbackPort();
      yield* fs.makeDirectory(stateDir);
      yield* holdServerOwnershipLock(path.join(stateDir, "server-runtime.json"));
      yield* fs.writeFileString(
        path.join(stateDir, "server-runtime.json"),
        encodeJson({
          version: 1,
          pid: process.pid,
          ownerId: "fixture-owner",
          port,
          origin: `http://127.0.0.1:${port}`,
          startedAt: summary.readAt,
        }),
      );
      const before = yield* fs.readDirectory(stateDir);
      const error = yield* runCli(["usage", "tokens", "--base-dir", baseDir]).pipe(Effect.flip);
      assert.include(String(error), "stale runtime record");
      assert.deepEqual(yield* fs.readDirectory(stateDir), before);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect.each([
    { reason: "a released lock", ownerId: "stale-owner", lock: false },
    { reason: "a missing owner ID despite a held lock", lock: true },
  ])("refuses to mint a token for a live listener with $reason", (ownership) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir, stateDir, sessions } = yield* setupServer(false, ownership);
      const before = yield* fs.readDirectory(stateDir);
      const error = yield* runCli(["usage", "cost", "--base-dir", baseDir]).pipe(Effect.flip);
      assert.include(String(error), "running CheCode server");
      assert.deepEqual(sessions, []);
      assert.deepEqual(yield* fs.readDirectory(stateDir), before);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("rejects a reversed date window before opening the environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped(testHome);
      const reversed = yield* Effect.result(
        runCli([
          "usage",
          "cost",
          "--base-dir",
          baseDir,
          "--since",
          "2026-09-26",
          "--until",
          "2026-09-01",
        ]),
      );
      assert.equal(reversed._tag, "Failure");
      if (reversed._tag === "Failure")
        assert.include(String(reversed.failure), "--since must not be after --until");
      assert.deepEqual(yield* fs.readDirectory(baseDir), []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect(
    "reads cached limits including hubs, deduplicates accounts and omits redemption actions",
    () =>
      Effect.gen(function* () {
        const { baseDir, sessions } = yield* setupServer(true);
        yield* runCli(["usage", "limits", "--base-dir", baseDir]);
        const text = (yield* TestConsole.logLines).join("\n");
        const output = yield* decodeLimits(text);
        assert.deepEqual(
          sessions.map((session) => session.scopes),
          [[AuthOrchestrationReadScope]],
        );
        assert.equal(output.quotaSources[0]?.accounts[0]?.windows[0]?.remainingPercent, 20);
        assert.equal(output.accounts.length, 2);
        assert.equal(output.accounts[0]?.limits.windows[0]?.remainingPercent, 20);
        assert.equal(output.accounts[0]?.limits.resetCredits.availableCount, 2);
        assert.notInclude(text, "redeem");
        assert.notInclude(text, "test-credit");
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("reads token totals over RPC without double-counting reasoning", () =>
    Effect.gen(function* () {
      const { baseDir, requests, sessions } = yield* setupServer();
      yield* runCli([
        "usage",
        "tokens",
        "--base-dir",
        baseDir,
        "--since",
        "2026-09-01",
        "--until",
        "2026-09-26",
      ]);
      const output = yield* decodeTokens((yield* TestConsole.logLines).join("\n"));
      assert.equal(output.totalTokens, 43);
      assert.isFalse(output.partial);
      assert.deepEqual(
        sessions.map((session) => session.scopes),
        [[AuthDiagnosticsReadScope]],
      );
      assert.equal(sessions[0]!.exp - sessions[0]!.iat, 60_000);
      assert.equal(output.totals.reasoningTokens, 3);
      assert.equal(output.buckets.length, 1);
      assert.deepEqual(requests.find((r) => r._tag === "Request")?.payload, {
        sinceDay: "2026-09-01",
        untilDay: "2026-09-26",
        timeZone: "UTC",
        awaitRefresh: true,
      });
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
  it.effect("reports unpriced records instead of presenting missing costs as complete", () =>
    Effect.gen(function* () {
      const { baseDir } = yield* setupServer();
      yield* runCli(["usage", "cost", "--base-dir", baseDir]);
      const output = yield* decodeCost((yield* TestConsole.logLines).join("\n"));
      assert.equal(output.costUsd, 0);
      assert.equal(output.unpricedRecords, 1);
      assert.equal(output.costKind, "api-equivalent");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
