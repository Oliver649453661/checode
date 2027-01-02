import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { describe } from "vite-plus/test";

import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "../OpenCodeServerLedger.ts";
import * as OpenCode2Client from "./OpenCode2Client.ts";
import * as OpenCode2Server from "./OpenCode2Server.ts";

// Shapes and content types observed on `opencode serve` 2.0.18 (pid and port replaced). 1.x
// answers /api/info with its web UI: 200 text/html.
const UNAUTHORIZED_BODY = '{"_tag":"UnauthorizedError","message":"Authentication required"}';
const SPA_BODY = "<!doctype html><html><head><title>OpenCode</title></head></html>";

const layerServerReplying = (reply: {
  readonly status: number;
  readonly contentType?: string;
  readonly body: string;
}) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          new Response(reply.body, {
            status: reply.status,
            headers: reply.contentType === undefined ? {} : { "content-type": reply.contentType },
          }),
        ),
      ),
    ),
  );

describe("OpenCode2Server error details", () => {
  const serverUrl = "http://user:url-secret@127.0.0.1:1/?token=query-secret";
  const detailFor = (httpClient: Layer.Layer<HttpClient.HttpClient>) =>
    Effect.gen(function* () {
      const server = yield* OpenCode2Server.make({
        binaryPath: "opencode",
        serverUrl,
        serverPassword: "secret",
        directory: "/project",
        environment: {},
      });
      const error = yield* server.withConnection(() => Effect.void).pipe(Effect.flip);
      return error.detail;
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          OpenCode2Client.layer.pipe(Layer.provide(httpClient)),
          OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    );

  it.effect("never include the server URL", () =>
    Effect.gen(function* () {
      const layerHanging = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.never),
      );
      const timedOut = yield* detailFor(layerHanging).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const details = [
        yield* detailFor(FetchHttpClient.layer),
        yield* detailFor(layerServerReplying({ status: 401, body: "" })),
        yield* detailFor(layerServerReplying({ status: 502, contentType: "text/plain", body: "" })),
        yield* detailFor(
          layerServerReplying({ status: 200, contentType: "text/html", body: SPA_BODY }),
        ),
        yield* Fiber.join(timedOut),
      ];
      assert.deepStrictEqual(details, [
        "Could not reach the OpenCode server.",
        "The OpenCode server rejected the server password.",
        "The OpenCode server returned HTTP 502.",
        "The server is not an OpenCode 2 server.",
        "Timed out waiting for the OpenCode server.",
      ]);
      for (const detail of details) {
        assert.notInclude(detail, "url-secret");
        assert.notInclude(detail, "query-secret");
        assert.notInclude(detail, "127.0.0.1");
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

const FAKE_SERVER = `import { createServer } from "node:http";
const expected = "Basic " + Buffer.from("opencode:" + process.env.OPENCODE_PASSWORD).toString("base64");
const server = createServer((request, response) => {
  if (request.headers.authorization !== expected) {
    response.writeHead(401, { "content-type": "application/json", "www-authenticate": "Basic" });
    response.end(${JSON.stringify(UNAUTHORIZED_BODY)});
    return;
  }
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ version: "2.0.18", pid: process.pid, urls: [], paths: { tmp: "/tmp" } }));
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write("server listening on http://127.0.0.1:" + server.address().port + "\\n");
  process.stdout.write("server password not-the-che-password\\n");
});
`;

describe("OpenCode2Server spawned server", () => {
  it.live("is ready once /api/info accepts the generated password", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-opencode2-fake-" });
      const isWindows = platform === "win32";
      const binaryPath = path.join(directory, isWindows ? "opencode.cmd" : "opencode");
      const scriptPath = path.join(directory, "opencode.mjs");
      yield* fs.writeFileString(scriptPath, FAKE_SERVER);
      yield* fs.writeFileString(
        binaryPath,
        isWindows
          ? `@echo off\r\n"${yield* HostProcess.ExecutablePath}" "${scriptPath}" %*\r\n`
          : `#!/bin/sh\nexec "${yield* HostProcess.ExecutablePath}" "${scriptPath}" "$@"\n`,
      );
      if (!isWindows) yield* fs.chmod(binaryPath, 0o755);

      const server = yield* OpenCode2Server.make({
        binaryPath,
        serverUrl: "",
        serverPassword: "",
        directory,
        environment: { ...(yield* HostProcess.Environment), OPENCODE_SERVER_PASSWORD: "ambient" },
      });
      const passive = server.withRunningConnection((connection) => Effect.succeed(connection));
      assert.isUndefined(yield* passive);
      const first = yield* server.withConnection((connection) => Effect.succeed(connection));
      assert.strictEqual((yield* passive)?.client, first.client);
      const second = yield* server.withConnection((connection) => Effect.succeed(connection));
      assert.strictEqual(first.version, "2.0.18");
      assert.strictEqual(first.external, false);
      assert.strictEqual(second.client, first.client);
      if (first.processExit === undefined)
        return yield* Effect.die("Missing owned process lifetime");
      yield* server.closeIdle;
      assert.isUndefined(yield* passive);
      return first.processExit;
    }).pipe(
      Effect.scoped,
      Effect.flatten,
      Effect.provide(
        Layer.mergeAll(
          OpenCode2Client.layer,
          OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
          ),
        ),
      ),
    ),
  );

  const managedInfoLayer = OpenCode2Client.layer.pipe(
    Layer.provide(
      layerServerReplying({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          version: "2.2.5",
          pid: 1234,
          urls: [],
          paths: { tmp: "/tmp" },
        }),
      }),
    ),
  );

  const makeFakeManagedRuntime = (
    onStart?: (input: { readonly environment?: NodeJS.ProcessEnv }, index: number) => void,
  ) =>
    ({
      startOpenCodeServerProcess: (input: {
        readonly environment?: NodeJS.ProcessEnv;
        readonly verify?: (
          url: string,
        ) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
      }) => {
        const index = ++fakeStartCount;
        onStart?.(input, index);
        const url = `http://127.0.0.1:${4096 + index}`;
        return (input.verify ? input.verify(url) : Effect.succeed("2.2.5")).pipe(
          Effect.map((version) => ({
            url,
            version,
            isRunning: Effect.succeed(true),
            exitCode: Effect.never,
          })),
        );
      },
    }) as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

  let fakeStartCount = 0;

  it.effect("keeps reusing an active managed server after forget", () => {
    fakeStartCount = 0;
    const fakeRuntime = makeFakeManagedRuntime();
    return Effect.gen(function* () {
      const server = yield* OpenCode2Server.make({
        binaryPath: "opencode",
        serverUrl: "",
        serverPassword: "",
        directory: "/project",
        environment: {},
      });
      const borrowed = yield* Deferred.make<OpenCode2Server.OpenCode2Connection>();
      const release = yield* Deferred.make<void>();
      const holder = yield* server
        .withConnection((connection) =>
          Deferred.succeed(borrowed, connection).pipe(Effect.andThen(Deferred.await(release))),
        )
        .pipe(Effect.forkChild);

      const first = yield* Deferred.await(borrowed);
      // Auth/cache invalidation runs forget while sessions still borrow the managed server.
      yield* server.forget;
      const second = yield* server.withConnection((connection) => Effect.succeed(connection));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);

      assert.strictEqual(fakeStartCount, 1);
      assert.strictEqual(second.url, first.url);
      assert.strictEqual(second.client, first.client);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          managedInfoLayer,
          Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, fakeRuntime),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    );
  });

  it.effect("strips conflicting password variable casings on win32", () => {
    let launchedEnv: NodeJS.ProcessEnv | undefined;
    const fakeRuntime = makeFakeManagedRuntime(({ environment }) => {
      launchedEnv = environment;
    });
    return Effect.gen(function* () {
      const server = yield* OpenCode2Server.make({
        binaryPath: "opencode",
        serverUrl: "",
        serverPassword: "",
        directory: "/project",
        environment: {
          opencode_server_password: "legacy-lowercase",
          OpenCode_Password: "conflicting-case",
          KEEP_ME: "yes",
        },
      });
      let connectionEnv: Readonly<Record<string, string>> | undefined;
      yield* server.withConnection((connection) =>
        Effect.sync(() => {
          connectionEnv = connection.environment;
        }),
      );
      const passwordKeys = Object.keys(launchedEnv ?? {}).filter(
        (key) =>
          key.toLowerCase() === "opencode_password" ||
          key.toLowerCase() === "opencode_server_password",
      );
      assert.deepStrictEqual(passwordKeys, ["OPENCODE_PASSWORD"]);
      assert.notStrictEqual(launchedEnv?.OPENCODE_PASSWORD, "conflicting-case");
      assert.strictEqual(launchedEnv?.KEEP_ME, "yes");
      // The connection's shell base environment preserves host vars without leaking server secrets.
      assert.deepStrictEqual(connectionEnv, { KEEP_ME: "yes" });
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, "win32"),
          managedInfoLayer,
          Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, fakeRuntime),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    );
  });
});
