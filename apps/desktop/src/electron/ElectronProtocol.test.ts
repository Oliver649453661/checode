import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { beforeEach, vi } from "vite-plus/test";

const { handleMock, netFetchMock, unhandleMock } = vi.hoisted(() => ({
  handleMock: vi.fn(),
  netFetchMock: vi.fn(),
  unhandleMock: vi.fn(),
}));

vi.mock("electron", () => ({
  net: { fetch: netFetchMock },
  protocol: { handle: handleMock, unhandle: unhandleMock },
}));

import * as ElectronProtocol from "./ElectronProtocol.ts";

const layerProtocol = ElectronProtocol.layer.pipe(Layer.provide(NodeServices.layer));

const registerHandler = (input: ElectronProtocol.DesktopProtocolRegistrationInput) =>
  Effect.gen(function* () {
    let handler: ((request: Request) => Promise<Response>) | undefined;
    handleMock.mockImplementation((_scheme, nextHandler) => {
      handler = nextHandler;
    });
    const protocol = yield* ElectronProtocol.ElectronProtocol;
    yield* protocol.registerDesktopProtocol(input);
    assert.isDefined(handler);
    return (url: string, init?: RequestInit) =>
      Effect.promise(() => handler!(new Request(url, init)));
  });

describe("ElectronProtocol", () => {
  beforeEach(() => {
    handleMock.mockReset();
    netFetchMock.mockReset();
    unhandleMock.mockReset();
  });

  it.effect(
    "serves bundled assets with strict CSP and blocks traversal, bad URLs, and writes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.writeFileString(`${directory}/index.html`, "<html>app</html>");
        yield* fileSystem.writeFileString(`${directory}/app.js`, "export default 1;");
        const request = yield* registerHandler({
          scheme: "checode",
          assetDirectory: directory,
          clerkFrontendApiHostname: undefined,
        });

        const page = yield* request("checode://app/settings/connections");
        assert.equal(yield* Effect.promise(() => page.text()), "<html>app</html>");
        const pageCsp = page.headers.get("content-security-policy") ?? "";
        assert.include(pageCsp, "default-src 'self'");
        assert.include(pageCsp, "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval';");
        assert.notInclude(pageCsp, "challenges.cloudflare.com");

        const dottedRoute = yield* request("checode://app/environment/thread.with.dots", {
          headers: { accept: "text/html" },
        });
        assert.equal(yield* Effect.promise(() => dottedRoute.text()), "<html>app</html>");

        const script = yield* request("checode://app/app.js?v=1");
        assert.equal(yield* Effect.promise(() => script.text()), "export default 1;");
        assert.include(script.headers.get("content-type") ?? "", "javascript");

        assert.equal((yield* request("checode://app/missing.js")).status, 404);
        assert.equal((yield* request("checode://app/%2e%2e%2fsecret.txt")).status, 404);
        assert.equal((yield* request("checode://app/%invalid")).status, 400);
        assert.equal((yield* request("checode://app/", { method: "POST" })).status, 405);
        assert.equal(netFetchMock.mock.calls.length, 0);
      }).pipe(Effect.provide(Layer.merge(layerProtocol, NodeServices.layer))),
  );

  it.effect("serves HEAD asset and SPA metadata without reading file contents", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const indexHtml = "<html>app</html>";
      const appJs = "export default 1;";
      yield* fileSystem.writeFileString(`${directory}/index.html`, indexHtml);
      yield* fileSystem.writeFileString(`${directory}/app.js`, appJs);

      const readFileSpy = vi.fn(fileSystem.readFile);
      const trackedFs = FileSystem.make({ ...fileSystem, readFile: readFileSpy });
      const request = yield* registerHandler({
        scheme: "checode",
        assetDirectory: directory,
        clerkFrontendApiHostname: undefined,
      }).pipe(
        Effect.provide(
          ElectronProtocol.layer.pipe(
            Layer.provide(
              Layer.merge(NodeServices.layer, Layer.succeed(FileSystem.FileSystem, trackedFs)),
            ),
          ),
        ),
      );

      for (const [pathname, contentType, body] of [
        ["/app.js", "javascript", appJs],
        ["/settings", "html", indexHtml],
      ] as const) {
        const res = yield* request(`checode://app${pathname}`, { method: "HEAD" });
        assert.equal(res.status, 200);
        assert.equal(yield* Effect.promise(() => res.text()), "");
        assert.include(res.headers.get("content-type") ?? "", contentType);
        assert.equal(
          res.headers.get("content-length"),
          String(new TextEncoder().encode(body).byteLength),
        );
        const csp = res.headers.get("content-security-policy") ?? "";
        assert.include(csp, "default-src 'self'");
        assert.notInclude(csp, "challenges.cloudflare.com");
      }

      const missing = yield* request("checode://app/missing.js", { method: "HEAD" });
      assert.equal(missing.status, 404);
      assert.equal(yield* Effect.promise(() => missing.text()), "");
      assert.equal(readFileSpy.mock.calls.length, 0);
      assert.equal(netFetchMock.mock.calls.length, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "proxies the renderer origin without forwarding renderer origin headers and unhandles on close",
    () =>
      Effect.gen(function* () {
        netFetchMock.mockResolvedValue(new Response("ok"));
        yield* Effect.scoped(
          Effect.gen(function* () {
            const request = yield* registerHandler({
              scheme: "checode-dev",
              targetOrigin: new URL("http://127.0.0.1:3773/"),
              clerkFrontendApiHostname: "clerk.checode.dev",
            });
            const response = yield* request("checode-dev://app/api/health?verbose=1", {
              headers: {
                accept: "application/json",
                origin: "checode-dev://app",
                referer: "checode-dev://app/",
                "sec-fetch-site": "same-origin",
              },
            });
            assert.equal(yield* Effect.promise(() => response.text()), "ok");
            const csp = response.headers.get("content-security-policy") ?? "";
            assert.include(
              csp,
              "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' https://clerk.checode.dev https://challenges.cloudflare.com",
            );
            assert.include(csp, "img-src 'self' checode-dev: blob: data: http: https:");
            assert.include(csp, "font-src 'self' checode-dev: data:");
          }),
        );

        assert.deepEqual(
          handleMock.mock.calls.map((call) => call[0]),
          ["checode-dev"],
        );
        assert.equal(netFetchMock.mock.calls[0]?.[0], "http://127.0.0.1:3773/api/health?verbose=1");
        const forwarded = new Headers(netFetchMock.mock.calls[0]?.[1]?.headers);
        assert.equal(forwarded.get("accept"), "application/json");
        assert.isNull(forwarded.get("origin"));
        assert.isNull(forwarded.get("referer"));
        assert.isNull(forwarded.get("sec-fetch-site"));
        assert.deepEqual(unhandleMock.mock.calls, [["checode-dev"]]);
      }).pipe(Effect.provide(layerProtocol)),
  );
});
