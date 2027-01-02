import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { describe } from "vite-plus/test";

import {
  AuthOrchestrationOperateScope,
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_HEADER,
} from "@cheche/contracts";
import {
  DESKTOP_READINESS_PROOF_PATH,
  isValidDesktopReadinessProof,
} from "@cheche/shared/desktopReadinessProof";
import { FILE_PREVIEW_SCROLL_SCRIPT } from "@cheche/shared/htmlRender";
import {
  injectMcpAppCookieBootstrap,
  injectMcpAppCsp,
  injectMcpAppDocumentBootstrap,
  injectMcpAppThemeBootstrap,
  MCP_APP_MAX_HTML_BYTES,
} from "@cheche/shared/mcpApp";
import {
  layerOtlpSerialization,
  type TraceRecord,
  type TraceSink,
} from "@cheche/shared/observability";

import { openMediaFile } from "./assets/MediaFile.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import { assetFileResponse, assetResponseHeaders, downloadContentDisposition } from "./http.ts";
import * as ServerHttp from "./http.ts";
import * as BrowserTraceCollector from "./observability/BrowserTraceCollector.ts";

const layerFileResponse = Layer.mergeAll(
  NodeHttpPlatform.layer,
  NodeServices.layer,
  NodeCrypto.layerDigest,
);

const toWeb = (response: HttpServerResponse.HttpServerResponse) =>
  HttpServerResponse.toWeb(response);

const readBody = (response: Response) => Effect.promise(() => response.text());

const makeStaticRequest = Effect.fn("HttpTest.makeStaticRequest")(function* (staticDir: string) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const layerApp = Layer.merge(
    ServerHttp.layerStaticAndDevRoute,
    ServerHttp.layerHttpCompression,
  ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));
  // HttpRouter.serve prefers outer services; inject the test FileSystem between it and NodeHttpServer.layerTest.
  const services = yield* Layer.build(
    HttpRouter.serve(layerApp, { disableListenLog: true }).pipe(
      Layer.provideMerge(ServerConfig.layer({ ...config, staticDir })),
      Layer.provideMerge(Layer.succeed(FileSystem.FileSystem, fileSystem)),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const client = Context.get(services, HttpClient.HttpClient);
  return (resource: string, options?: HttpClientRequest.Options) =>
    client.execute(HttpClientRequest.make(options?.method ?? "GET")(resource, options));
});

const previewEtagFor = (content: string) =>
  Effect.flatMap(Digest.Digest, (digest) =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(content))
      .pipe(Effect.map((hash) => `W/"fp-${hash.slice(0, 32)}"`)),
  );

describe("MCP app and workspace preview responses", () => {
  it.effect("bootstraps and sandboxes MCP app snapshots only on explicit render intent", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-mcp-theme-" });
      const file = path.join(directory, "app.html");
      const html = injectMcpAppCsp(
        "<html><head><script>vendor()</script></head><body>ok</body></html>",
        undefined,
      );
      yield* fs.writeFileString(file, html);
      const proof = "document-proof";
      const asset = {
        path: file,
        mimeType: "text/html",
        renderIntent: "mcp-app" as const,
        mcpAppDocumentProof: proof,
      };
      const expected = injectMcpAppDocumentBootstrap(
        injectMcpAppCookieBootstrap(injectMcpAppThemeBootstrap(html)),
        proof,
      );

      for (const method of ["GET", "HEAD"] as const) {
        const response = toWeb(
          yield* assetFileResponse(asset, "bytes=0-1", undefined, method, true),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("content-length")).toBe(
          String(new TextEncoder().encode(expected).byteLength),
        );
        expect(response.headers.get("etag")).toBeNull();
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("referrer-policy")).toBe("no-referrer");
        expect(response.headers.get("content-security-policy")).toBe(
          "sandbox allow-scripts allow-forms allow-popups allow-downloads",
        );
        expect(yield* readBody(response)).toBe(method === "HEAD" ? "" : expected);
      }

      expect(yield* readBody(toWeb(yield* assetFileResponse(asset)))).not.toContain(proof);
      expect(yield* readBody(toWeb(yield* assetFileResponse({ ...asset, download: true })))).toBe(
        html,
      );
    }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect("appends the preview scroll script only to inline HTML previews", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-file-preview-" });
      const page = path.join(directory, "report.html");
      const style = path.join(directory, "report.css");
      const html = "<!doctype html><html><body>ok</body></html>";
      yield* fs.writeFileString(page, html);
      yield* fs.writeFileString(style, "body{}");
      const read = (asset: Parameters<typeof assetFileResponse>[0]) =>
        assetFileResponse(asset).pipe(Effect.flatMap((response) => readBody(toWeb(response))));

      expect(yield* read({ path: page, renderIntent: "file-preview" })).toBe(
        html + FILE_PREVIEW_SCROLL_SCRIPT,
      );
      expect(yield* read({ path: page, renderIntent: "file-preview", download: true })).toBe(html);
      expect(yield* read({ path: page })).toBe(html);
      expect(yield* read({ path: style, renderIntent: "file-preview" })).toBe("body{}");
    }).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("browser API CORS", () => {
  const makeCorsApp = (devUrl?: URL) => {
    const layerRoute = Layer.effectDiscard(
      Effect.gen(function* () {
        const router = yield* HttpRouter.HttpRouter;
        yield* router.add(
          "GET",
          "/api/environment",
          HttpServerResponse.empty({ headers: { vary: "Accept-Encoding" } }),
        );
      }),
    );
    const baseConfig = ServerConfig.layerTest(process.cwd(), { prefix: "http-cors-test-" });
    const layerConfig = devUrl
      ? Layer.effect(
          ServerConfig.ServerConfig,
          Effect.map(ServerConfig.ServerConfig, (config) => ({ ...config, devUrl })),
        ).pipe(Layer.provide(baseConfig))
      : baseConfig;
    return HttpRouter.toWebHandler(
      Layer.merge(layerRoute, ServerHttp.layerBrowserApiCors).pipe(
        Layer.provide(layerConfig),
        Layer.provide(NodeServices.layer),
      ),
      { disableLogger: true },
    );
  };

  it("allows authenticated protocol headers in preflight and exposes ETag", async () => {
    const { handler, dispose } = makeCorsApp();
    try {
      const response = await handler(
        new Request("https://backend.example/api/environment", {
          method: "OPTIONS",
          headers: {
            origin: "https://app.checode.dev",
            "access-control-request-method": "GET",
            "access-control-request-headers": [
              ORCHESTRATION_PROTOCOL_HEADER,
              "authorization",
              "dpop",
            ].join(", "),
          },
        }),
      );
      expect(response.status).toBe(204);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      const allowedHeaders = new Set(
        (response.headers.get("access-control-allow-headers") ?? "")
          .split(",")
          .map((header) => header.trim().toLowerCase()),
      );
      for (const required of [
        ORCHESTRATION_PROTOCOL_HEADER,
        "authorization",
        "content-encoding",
        "dpop",
        "if-none-match",
      ]) {
        expect(allowedHeaders.has(required)).toBe(true);
      }

      const getResponse = await handler(
        new Request("https://backend.example/api/environment", {
          headers: { origin: "https://app.checode.dev" },
        }),
      );
      expect(getResponse.headers.get("access-control-expose-headers")?.toLowerCase()).toContain(
        "etag",
      );
    } finally {
      await dispose();
    }
  });

  it("allows originless desktop requests in dev mode while rejecting disallowed origins", async () => {
    const { handler, dispose } = makeCorsApp(new URL("http://127.0.0.1:5733"));
    try {
      const originless = await handler(new Request("https://dev.example/api/environment"));
      expect(originless.headers.get("access-control-allow-origin")).toBe("*");
      expect(originless.headers.get("access-control-allow-credentials")).toBeNull();
      expect(originless.headers.get("vary")).toBe("Accept-Encoding, Origin");

      const allowed = await handler(
        new Request("https://dev.example/api/environment", {
          headers: { origin: "http://127.0.0.1:5733" },
        }),
      );
      expect(allowed.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5733");
      expect(allowed.headers.get("access-control-allow-credentials")).toBe("true");

      const disallowed = await handler(
        new Request("https://dev.example/api/environment", {
          headers: { origin: "https://evil.example" },
        }),
      );
      expect(disallowed.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      await dispose();
    }
  });
});

describe("browser trace export", () => {
  const makeTraceSink = (recorded: Array<TraceRecord> = []): TraceSink => ({
    filePath: "/dev/null",
    push: (record) => {
      recorded.push(record);
    },
    flush: Effect.void,
    flushSync: () => {},
    close: () => Effect.void,
  });
  const authenticated = Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        sessionId: AuthSessionId.make("otlp-test"),
        subject: "otlp-test",
        method: "bearer-access-token",
        scopes: [AuthOrchestrationOperateScope],
      }),
  } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]);

  it("collects plain and gzip OTLP and caps the decoded size", async () => {
    const recorded: Array<TraceRecord> = [];
    const layer = ServerHttp.layerOtlpTracesProxyRoute.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "http-otlp-test-" }),
          authenticated,
          BrowserTraceCollector.layer(makeTraceSink(recorded), { sampleRoutineSpans: false }),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die(new Error("unexpected export"))),
          ),
          layerOtlpSerialization("http/json"),
        ),
      ),
      Layer.provide(NodeServices.layer),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(layer, { disableLogger: true });
    const post = (body: string | Uint8Array<ArrayBuffer>) =>
      handler(
        new Request("https://backend.example/api/observability/v1/traces", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(typeof body === "string" ? {} : { "content-encoding": "gzip" }),
          },
          body,
        }),
      );
    const json = JSON.stringify({
      resourceSpans: [
        {
          scopeSpans: [
            { spans: [{ name: "browser.work", startTimeUnixNano: "0", endTimeUnixNano: "1000" }] },
          ],
        },
      ],
    });
    try {
      expect((await post(json)).status).toBe(204);
      expect((await post(NodeZlib.gzipSync(json))).status).toBe(204);
      expect(
        (await post(NodeZlib.gzipSync(json + " ".repeat(ServerHttp.API_MAX_BODY_BYTES)))).status,
      ).toBe(413);
      expect((await post(new Uint8Array([1, 2, 3]))).status).toBe(400);
      expect(recorded.map((record) => record.name)).toEqual(["browser.work", "browser.work"]);
    } finally {
      await dispose();
    }
  });

  it.effect("keeps the collector URL's credentials out of the failed-export log", () =>
    Effect.gen(function* () {
      const otlpTracesUrl =
        "https://user:url-password@collector.example/v1/traces?auth=query-secret";
      const logs: Array<string> = [];
      const requestedUrls: Array<string> = [];
      const config = yield* ServerConfig.ServerConfig;
      const route = yield* HttpRouter.toHttpEffect(ServerHttp.layerOtlpTracesProxyRoute);
      const response = yield* route.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("https://backend.example/api/observability/v1/traces", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ resourceSpans: [] }),
            }),
          ),
        ),
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layer({ ...config, otlpTracesUrl }),
            authenticated,
            BrowserTraceCollector.layer(makeTraceSink(), { sampleRoutineSpans: false }),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make((request) => {
                requestedUrls.push(request.url);
                return Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response(null, { status: 401 })),
                );
              }),
            ),
            layerOtlpSerialization("http/json"),
            Logger.layer([
              Logger.make(({ message }) => logs.push(NodeUtil.inspect(message, { depth: null }))),
            ]),
          ),
        ),
      );

      expect(response.status).toBe(502);
      expect(requestedUrls).toEqual([otlpTracesUrl]);
      const logged = logs.join("\n");
      expect(logged).toContain("Failed to export browser OTLP traces");
      expect(logged).not.toContain("url-password");
      expect(logged).not.toContain("query-secret");
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "http-otlp-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );
});

describe("desktop readiness proof", () => {
  it.effect("answers a challenge with a proof bound to the launch's readiness secret", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handler, dispose } = HttpRouter.toWebHandler(
          ServerHttp.layerDesktopReadinessProofRoute.pipe(
            Layer.provideMerge(
              Layer.effect(
                ServerConfig.ServerConfig,
                Effect.map(ServerConfig.ServerConfig, (config) => ({
                  ...config,
                  desktopReadinessSecret: "launch-secret",
                })),
              ).pipe(
                Layer.provide(
                  ServerConfig.layerTest(process.cwd(), { prefix: "http-readiness-test-" }),
                ),
              ),
            ),
            Layer.provideMerge(NodeCrypto.layerMac),
            Layer.provide(NodeServices.layer),
          ),
          { disableLogger: true },
        );
        yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));
        const get = (query: string) =>
          Effect.promise(() =>
            handler(new Request(`http://172.20.84.98:3773${DESKTOP_READINESS_PROOF_PATH}${query}`)),
          );

        const response = yield* get("?challenge=abc123");
        const proof = yield* readBody(response);

        expect(response.status).toBe(200);
        expect(yield* isValidDesktopReadinessProof("launch-secret", "abc123", proof)).toBe(true);
        expect(yield* isValidDesktopReadinessProof("launch-secret", "other", proof)).toBe(false);
        expect(yield* isValidDesktopReadinessProof("another-launch", "abc123", proof)).toBe(false);
        expect(proof).not.toContain("launch-secret");

        expect((yield* get("")).status).toBe(404);
        expect((yield* get(`?challenge=${"a".repeat(129)}`)).status).toBe(404);
      }),
    ).pipe(Effect.provide(NodeCrypto.layerMac)),
  );
});

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "che-static-http-test-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("static HTTP responses", (it) => {
  it.effect("revalidates non-HTML files and returns changed contents", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-static-cache-" });
      const assetPath = path.join(staticDir, "app.js");
      yield* fs.writeFileString(assetPath, 'export const build = "first";');
      const request = yield* makeStaticRequest(staticDir);

      const initial = yield* request("/app.js");
      const etag = initial.headers["etag"]!;
      const lastModified = initial.headers["last-modified"]!;
      expect(initial.status).toBe(200);
      expect(etag).toBeTruthy();

      const notModified = yield* request("/app.js", {
        headers: { "if-none-match": etag.replace(/^W\//, "") },
      });
      expect(notModified.status).toBe(304);
      expect(notModified.headers["cache-control"]).toBe("no-cache");
      expect(yield* notModified.text).toBe("");

      const mismatched = yield* request("/app.js", {
        headers: { "if-none-match": '"another-build"', "if-modified-since": lastModified },
      });
      expect(mismatched.status).toBe(200);

      yield* fs.writeFileString(assetPath, 'export const build = "the next build";');
      const changed = yield* request("/app.js", { headers: { "if-none-match": etag } });
      expect(changed.status).toBe(200);
      expect(changed.headers["etag"]).not.toBe(etag);
      expect(yield* changed.text).toContain("next build");
    }),
  );

  it.effect("serves static files without handles and skips fallback reads for HEAD and 304", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-static-no-open-" });
      const filePath = path.join(staticDir, "app.txt");
      yield* fs.writeFileString(filePath, "packaged asset");
      let reads = 0;
      // Electron asar files can be statted and read even when opening a handle fails.
      const fileSystem = FileSystem.FileSystem.of({
        ...fs,
        open: (candidate, options) =>
          candidate === filePath
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "NotFound",
                  module: "FileSystem",
                  method: "open",
                  pathOrDescriptor: candidate,
                }),
              )
            : fs.open(candidate, options),
        readFile: (candidate) =>
          Effect.gen(function* () {
            if (candidate === filePath) reads += 1;
            return yield* fs.readFile(candidate);
          }),
      });
      const request = yield* makeStaticRequest(staticDir).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );

      const get = yield* request("/app.txt");
      expect(yield* get.text).toBe("packaged asset");
      const readsAfterGet = reads;
      expect(readsAfterGet).toBeGreaterThan(0);

      const head = yield* request("/app.txt", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(yield* head.text).toBe("");
      expect(reads).toBe(readsAfterGet);

      const unchanged = yield* request("/app.txt", {
        headers: { "if-none-match": get.headers["etag"]! },
      });
      expect(unchanged.status).toBe(304);
      expect(reads).toBe(readsAfterGet);
    }),
  );

  it.effect("serves changed HTML across same-size same-mtime edits with framing protection", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-static-html-" });
      const indexPath = path.join(staticDir, "index.html");
      const modifiedAt = DateTime.toDateUtc(DateTime.makeUnsafe("1985-10-26T08:15:00.000Z"));
      yield* fs.writeFileString(indexPath, "<html>old build</html>");
      yield* fs.utimes(indexPath, modifiedAt, modifiedAt);
      const request = yield* makeStaticRequest(staticDir);
      const initial = yield* request("/");
      const nextHtml = "<html>new build</html>";
      yield* fs.writeFileString(indexPath, nextHtml);
      yield* fs.utimes(indexPath, modifiedAt, modifiedAt);

      const response = yield* request("/threads/example", {
        headers: {
          "if-none-match": initial.headers["etag"] ?? '"previous-html"',
          "if-modified-since": modifiedAt.toUTCString(),
        },
      });
      expect(response.status).toBe(200);
      expect(yield* response.text).toBe(nextHtml);
      expect(response.headers["cache-control"]).toBe("no-cache");
      expect(response.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
      expect(response.headers["x-frame-options"]).toBe("DENY");
      expect(response.headers["etag"]).toBeUndefined();
      expect(response.headers["last-modified"]).toBeUndefined();
    }),
  );

  it.effect("closes static descriptors after GET, HEAD, 304, and request cancellation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-static-close-" });
      const filePath = path.join(staticDir, "app.txt");
      const body = "file content\n".repeat(1024);
      yield* fs.writeFileString(filePath, body);
      const closed = yield* Queue.unbounded<FileSystem.File>();
      const blocked = yield* Deferred.make<void>();
      const active = new Set<FileSystem.File>();
      let blockAfterOpen = false;
      let bodyReads = 0;
      const trackedFileSystem = FileSystem.FileSystem.of({
        ...fs,
        open: (candidate, options) =>
          Effect.gen(function* () {
            if (candidate !== filePath) return yield* fs.open(candidate, options);
            let opened: FileSystem.File | undefined;
            yield* Effect.addFinalizer(() =>
              Effect.gen(function* () {
                if (opened === undefined) return;
                active.delete(opened);
                yield* Queue.offer(closed, opened);
              }),
            );
            const file = yield* fs.open(candidate, options);
            opened = file;
            active.add(file);
            if (blockAfterOpen) {
              yield* Deferred.succeed(blocked, undefined);
              return yield* Effect.never;
            }
            return Object.create(file, {
              readAlloc: {
                value: (size: number) => {
                  bodyReads += 1;
                  return file.readAlloc(size);
                },
              },
            }) as FileSystem.File;
          }),
      });
      const request = yield* makeStaticRequest(staticDir).pipe(
        Effect.provideService(FileSystem.FileSystem, trackedFileSystem),
      );

      const get = yield* request("/app.txt");
      expect(yield* get.text).toBe(body);
      yield* Queue.take(closed);
      expect(active.size).toBe(0);
      const readsAfterGet = bodyReads;
      expect(readsAfterGet).toBeGreaterThan(0);

      const head = yield* request("/app.txt", {
        method: "HEAD",
        headers: { "accept-encoding": "gzip" },
      });
      expect(head.headers["content-encoding"]).toBe("gzip");
      expect(yield* head.text).toBe("");
      yield* Queue.take(closed);
      expect(bodyReads).toBe(readsAfterGet);

      const unchanged = yield* request("/app.txt", {
        headers: { "if-none-match": get.headers["etag"]! },
      });
      expect(unchanged.status).toBe(304);
      yield* Queue.take(closed);
      expect(bodyReads).toBe(readsAfterGet);

      blockAfterOpen = true;
      const cancelled = yield* request("/app.txt").pipe(Effect.forkChild);
      yield* Deferred.await(blocked);
      expect(active.size).toBe(1);
      yield* Fiber.interrupt(cancelled);
      yield* Queue.take(closed);
      expect(active.size).toBe(0);
    }),
  );
});

describe("asset byte ranges and conditional requests", () => {
  it.effect("serves valid byte ranges, falls back on malformed/If-Range, and returns 416", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-video-range-" });
      const file = path.join(directory, "clip.mp4");
      yield* fs.writeFileString(file, "0123456789");
      const asset = { path: file, mimeType: "video/mp4" };

      for (const [header, expected, contentRange] of [
        ["bytes=0-1", "01", "bytes 0-1/10"],
        ["bytes=-3", "789", "bytes 7-9/10"],
        ["bytes=8-999999999999999999999999", "89", "bytes 8-9/10"],
      ] as const) {
        const response = toWeb(yield* assetFileResponse(asset, header));
        expect(response.status).toBe(206);
        expect(response.headers.get("content-range")).toBe(contentRange);
        expect(yield* readBody(response)).toBe(expected);
      }

      for (const header of ["items=0-1", "bytes=8-2", "bytes=-"]) {
        const response = toWeb(yield* assetFileResponse(asset, header));
        expect(response.status).toBe(200);
        expect(yield* readBody(response)).toBe("0123456789");
      }

      const ifRangeMismatch = toWeb(yield* assetFileResponse(asset, "bytes=0-1", '"old-etag"'));
      expect(ifRangeMismatch.status).toBe(200);

      const unsatisfiable = toWeb(
        yield* assetFileResponse({ path: file, mimeType: "text/plain" }, "bytes=10-"),
      );
      expect(unsatisfiable.status).toBe(416);
    }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect("validates regular and guarded assets by weak ETag and rejects date-only IMS", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-asset-304-" });
      const filePath = path.join(directory, "photo.png");
      const firstModified = DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-10T00:00:00.000Z"));
      const sameSecond = DateTime.toDateUtc(DateTime.makeUnsafe("2026-01-10T00:00:00.500Z"));
      yield* fs.writeFileString(filePath, "png-bytes-v1");
      yield* fs.utimes(filePath, firstModified, firstModified);
      const canonicalPath = yield* fs.realPath(filePath);

      for (const guarded of [false, true] as const) {
        const openAsset = Effect.gen(function* () {
          if (!guarded) return { path: canonicalPath, mimeType: "image/png" };
          const file = yield* openMediaFile(canonicalPath);
          if (!file) return yield* Effect.die(new Error("Expected an opened media file"));
          return { path: canonicalPath, file, mimeType: "image/png" };
        });

        yield* fs.writeFileString(filePath, "png-bytes-v1");
        yield* fs.utimes(filePath, firstModified, firstModified);
        const initial = toWeb(yield* assetFileResponse(yield* openAsset));
        const etag = initial.headers.get("etag")!;
        const lastModified = initial.headers.get("last-modified")!;
        expect(etag).toMatch(/^W\/"[0-9a-f]+-[0-9a-f]+"$/);

        // Matching If-None-Match takes precedence over Range (RFC 9110 §13.2.2).
        const unchanged = toWeb(
          yield* assetFileResponse(yield* openAsset, "bytes=0-2", undefined, "GET", false, {
            ifNoneMatch: etag,
          }),
        );
        expect(unchanged.status).toBe(304);
        expect(unchanged.headers.get("vary")).toBe("Accept-Encoding");

        // Same-second overwrite keeps HTTP-date Last-Modified; date-only IMS must not serve stale bytes.
        yield* fs.writeFileString(filePath, "png-bytes-same-second");
        yield* fs.utimes(filePath, sameSecond, sameSecond);
        const dateOnly = toWeb(
          yield* assetFileResponse(yield* openAsset, undefined, undefined, "GET", false, {
            ifModifiedSince: lastModified,
          }),
        );
        expect(dateOnly.status).toBe(200);
        expect(dateOnly.headers.get("etag")).not.toBe(etag);
        expect(yield* readBody(dateOnly)).toBe("png-bytes-same-second");
      }

      const clipPath = path.join(directory, "clip.mp4");
      yield* fs.writeFileString(clipPath, "video-bytes");
      const media = toWeb(
        yield* assetFileResponse(
          { path: clipPath, mimeType: "video/mp4" },
          undefined,
          undefined,
          "GET",
          false,
          { ifNoneMatch: "*" },
        ),
      );
      expect(media.status).toBe(200);
      expect(media.headers.get("cache-control")).toBe("private, no-store");
      expect(media.headers.get("etag")).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(layerFileResponse)),
  );

  it.effect("hashes file-preview HTML and dependencies across same-size same-mtime edits", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-file-preview-304-" });
      const modified = DateTime.toDateUtc(DateTime.makeUnsafe("2026-02-01T00:00:00.000Z"));
      const page = path.join(directory, "report.html");
      const style = path.join(directory, "report.css");
      yield* fs.writeFileString(page, "<h1>v1</h1>");
      yield* fs.writeFileString(style, "body{color:red}");
      yield* fs.utimes(page, modified, modified);
      yield* fs.utimes(style, modified, modified);

      const pageV1 = toWeb(yield* assetFileResponse({ path: page, renderIntent: "file-preview" }));
      const pageEtagV1 = pageV1.headers.get("etag")!;
      expect(pageEtagV1).toBe(yield* previewEtagFor("<h1>v1</h1>" + FILE_PREVIEW_SCROLL_SCRIPT));
      expect(pageV1.headers.get("last-modified")).toBeNull();

      // Script change invalidates the ETag even when file bytes on disk are unchanged.
      const differentScriptEtag = yield* previewEtagFor(
        "<h1>v1</h1>" + FILE_PREVIEW_SCROLL_SCRIPT.replace("scrollY", "scrollX"),
      );
      expect(
        toWeb(
          yield* assetFileResponse(
            { path: page, renderIntent: "file-preview" },
            undefined,
            undefined,
            "GET",
            false,
            { ifNoneMatch: differentScriptEtag },
          ),
        ).status,
      ).toBe(200);

      // Same-size, same-mtime edit invalidates both HTML and dependency ETags.
      yield* fs.writeFileString(page, "<h1>v2</h1>");
      yield* fs.utimes(page, modified, modified);
      const pageV2 = toWeb(
        yield* assetFileResponse(
          { path: page, renderIntent: "file-preview" },
          undefined,
          undefined,
          "GET",
          false,
          { ifNoneMatch: pageEtagV1, ifModifiedSince: modified.toUTCString() },
        ),
      );
      expect(pageV2.status).toBe(200);
      expect(pageV2.headers.get("etag")).not.toBe(pageEtagV1);

      const styleEtagV1 = yield* previewEtagFor("body{color:red}");
      yield* fs.writeFileString(style, "body{color:tan}");
      yield* fs.utimes(style, modified, modified);
      const styleV2 = toWeb(
        yield* assetFileResponse(
          { path: style, renderIntent: "file-preview" },
          undefined,
          undefined,
          "GET",
          false,
          { ifNoneMatch: styleEtagV1 },
        ),
      );
      const styleEtagV2 = styleV2.headers.get("etag")!;
      expect(styleV2.status).toBe(200);
      expect(styleEtagV2).toBe(yield* previewEtagFor("body{color:tan}"));

      // Matching If-None-Match takes precedence over Range on preview dependencies; mismatches keep 206/416.
      expect(
        toWeb(
          yield* assetFileResponse(
            { path: style, renderIntent: "file-preview" },
            "bytes=11-14",
            undefined,
            "GET",
            false,
            { ifNoneMatch: styleEtagV2 },
          ),
        ).status,
      ).toBe(304);
      const partial = toWeb(
        yield* assetFileResponse(
          { path: style, renderIntent: "file-preview" },
          "bytes=11-14",
          undefined,
          "GET",
          false,
          { ifNoneMatch: styleEtagV1 },
        ),
      );
      expect(partial.status).toBe(206);
      expect(yield* readBody(partial)).toBe("tan}");
      expect(
        toWeb(yield* assetFileResponse({ path: style, renderIntent: "file-preview" }, "bytes=15-"))
          .status,
      ).toBe(416);

      // Oversized preview assets skip hashing and never return 304.
      const huge = path.join(directory, "huge.css");
      yield* fs.writeFile(huge, new Uint8Array(MCP_APP_MAX_HTML_BYTES + 1).fill(120));
      const hugeRes = toWeb(
        yield* assetFileResponse(
          { path: huge, renderIntent: "file-preview" },
          undefined,
          undefined,
          "GET",
          false,
          { ifNoneMatch: "*" },
        ),
      );
      expect(hugeRes.status).toBe(200);
      expect(hugeRes.headers.get("etag")).toBeNull();
    }).pipe(Effect.provide(layerFileResponse)),
  );

  it.effect("omits stale uncompressed Content-Length on compressed HEAD responses", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "che-preview-head-gzip-" });
        const largeCss = "body{color:red;margin:0;padding:0;}\n".repeat(40);
        const smallCss = "body{color:red}";
        const largeCssPath = path.join(directory, "large.css");
        const smallCssPath = path.join(directory, "small.css");
        yield* fs.writeFileString(largeCssPath, largeCss);
        yield* fs.writeFileString(smallCssPath, smallCss);

        const route = (resource: "/large.css" | "/small.css", filePath: string) =>
          HttpRouter.add(
            "GET",
            resource,
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              return yield* assetFileResponse(
                { path: filePath, renderIntent: "file-preview" },
                undefined,
                undefined,
                request.method === "HEAD" ? "HEAD" : "GET",
                false,
                { ifNoneMatch: request.headers["if-none-match"] },
              );
            }),
          );
        const layerApp = Layer.mergeAll(
          route("/large.css", largeCssPath),
          route("/small.css", smallCssPath),
          ServerHttp.layerHttpCompression,
        ).pipe(Layer.provideMerge(layerFileResponse));
        const services = yield* Layer.build(
          HttpRouter.serve(layerApp, { disableListenLog: true, disableLogger: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
          ),
        );
        const client = Context.get(services, HttpClient.HttpClient);
        const send = (resource: string, method: "GET" | "HEAD", acceptEncoding: string) =>
          client.execute(
            HttpClientRequest.make(method)(resource, {
              headers: { "accept-encoding": acceptEncoding },
            }),
          );

        const getGzip = yield* send("/large.css", "GET", "gzip");
        expect(getGzip.headers["content-encoding"]).toBe("gzip");
        expect(Number(getGzip.headers["content-length"])).toBeLessThan(Buffer.byteLength(largeCss));

        const headGzip = yield* send("/large.css", "HEAD", "gzip");
        expect(headGzip.headers["content-encoding"]).toBe("gzip");
        expect(headGzip.headers["content-length"]).toBeUndefined();
        expect(headGzip.headers["etag"]).toBe(getGzip.headers["etag"]);

        const headIdentity = yield* send("/large.css", "HEAD", "identity");
        expect(headIdentity.headers["content-encoding"]).toBeUndefined();
        expect(headIdentity.headers["content-length"]).toBe(String(Buffer.byteLength(largeCss)));

        const headSmall = yield* send("/small.css", "HEAD", "gzip");
        expect(headSmall.headers["content-encoding"]).toBeUndefined();
        expect(headSmall.headers["content-length"]).toBe(String(Buffer.byteLength(smallCss)));
      }),
    ).pipe(Effect.provide(layerFileResponse)),
  );
});

describe("assetResponseHeaders", () => {
  it("sandboxes SVG, XML, and HTML assets and coerces unsafe downloads to octet-stream", () => {
    for (const file of ["user-image.svg", "user-image.SVG", "page.xhtml", "feed.xml"]) {
      expect(assetResponseHeaders(`/workspace/${file}`)).toMatchObject({
        "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        "X-Content-Type-Options": "nosniff",
      });
    }
    expect(assetResponseHeaders("/workspace/photo.png")).not.toHaveProperty(
      "Content-Security-Policy",
    );
    expect(assetResponseHeaders("/workspace/page.HTM")).toMatchObject({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-popups allow-downloads",
    });
    expect(
      assetResponseHeaders("/attachments/upload.bin", {
        download: true,
        fileName: "Q3 report.pdf",
        mimeType: "application/pdf",
      }),
    ).toMatchObject({
      "Content-Disposition": 'attachment; filename="Q3 report.pdf"',
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Type": "application/pdf",
    });
    for (const mimeType of [
      "text/html",
      "IMAGE/SVG+XML",
      "application/xml-external-parsed-entity",
      "not a mime",
    ]) {
      expect(
        assetResponseHeaders("/attachments/upload.bin", { download: true, mimeType }),
      ).toHaveProperty("Content-Type", "application/octet-stream");
    }
  });
});

describe("downloadContentDisposition", () => {
  it("quotes plain names and strips quotes and control characters", () => {
    expect(downloadContentDisposition("report.pdf")).toBe('attachment; filename="report.pdf"');
    expect(downloadContentDisposition('we"ird\n.pdf')).toBe('attachment; filename="we_ird_.pdf"');
  });
});
