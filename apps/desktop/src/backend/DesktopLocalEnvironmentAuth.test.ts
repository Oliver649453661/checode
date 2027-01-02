import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { PRIMARY_LOCAL_ENVIRONMENT_ID } from "@cheche/contracts";
import {
  DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS,
  currentDesktopBootstrapToken,
} from "@cheche/shared/desktopBootstrapToken";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopBackendPool from "./DesktopBackendPool.ts";
import * as DesktopLocalEnvironmentAuth from "./DesktopLocalEnvironmentAuth.ts";

const config = {
  executablePath: "/electron",
  entryPath: "/server/bin.mjs",
  cwd: "/server",
  env: {},
  bootstrap: {
    mode: "desktop",
    noBrowser: true,
    port: 3773,
    cheHome: "/tmp/che",
    host: "127.0.0.1",
    desktopBootstrapToken: "desktop-bootstrap-token",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  },
  httpBaseUrl: new URL("http://127.0.0.1:3773"),
  captureOutput: true,
};

const tokenResponse = (request: HttpClientRequest.HttpClientRequest) =>
  HttpClientResponse.fromWeb(
    request,
    Response.json({
      access_token: "desktop-bearer-token",
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "orchestration:read",
    }),
  );

const makePoolLayer = (options?: {
  readonly bootstrap?: typeof config.bootstrap & { readonly desktopBootstrapSecret?: string };
  readonly waitForReady?: (timeout: Duration.Duration) => Effect.Effect<boolean>;
}) =>
  Layer.succeed(DesktopBackendPool.DesktopBackendPool, {
    list: Effect.succeed([
      {
        id: PRIMARY_LOCAL_ENVIRONMENT_ID,
        label: Effect.succeed("Windows"),
        currentConfig: Effect.succeedSome(
          options?.bootstrap ? { ...config, bootstrap: options.bootstrap } : config,
        ),
        waitForReady: options?.waitForReady ?? (() => Effect.succeed(true)),
      },
    ]),
  } as unknown as DesktopBackendPool.DesktopBackendPool["Service"]);

const provideAuth = (
  poolLayer: Layer.Layer<DesktopBackendPool.DesktopBackendPool>,
  httpClientLayer: Layer.Layer<HttpClient.HttpClient>,
) =>
  DesktopLocalEnvironmentAuth.layer.pipe(
    Layer.provide(Layer.mergeAll(poolLayer, httpClientLayer, NodeCrypto.layerMac)),
  );

describe("DesktopLocalEnvironmentAuth", () => {
  it.effect("exchanges the desktop bootstrap credential only once after readiness", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const waiting = yield* Deferred.make<void>();
      const ready = yield* Deferred.make<boolean>();
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.update(requestCount, (count) => count + 1).pipe(Effect.as(tokenResponse(request))),
        ),
      );
      const poolLayer = makePoolLayer({
        waitForReady: (timeout) =>
          Deferred.succeed(waiting, undefined).pipe(
            Effect.andThen(Deferred.await(ready)),
            Effect.timeoutOrElse({
              duration: timeout,
              orElse: () => Effect.succeed(false),
            }),
          ),
      });

      const [first, second] = yield* Effect.gen(function* () {
        const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
        const tokens = yield* Effect.all([auth.getBearerToken, auth.getBearerToken]).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(waiting);
        yield* TestClock.adjust(Duration.seconds(16));
        assert.strictEqual(yield* Ref.get(requestCount), 0);
        yield* Deferred.succeed(ready, true);
        return yield* Fiber.join(tokens);
      }).pipe(Effect.provide(provideAuth(poolLayer, httpLayer)));

      assert.strictEqual(first, "desktop-bearer-token");
      assert.strictEqual(second, "desktop-bearer-token");
      assert.strictEqual(yield* Ref.get(requestCount), 1);
    }),
  );

  it.effect("exchanges the current window's token when launched with a secret", () =>
    Effect.gen(function* () {
      const presented = yield* Ref.make<string | null>(null);
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const body =
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
          return Ref.set(presented, new URLSearchParams(body).get("subject_token")).pipe(
            Effect.as(tokenResponse(request)),
          );
        }),
      );
      const now = DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS * 2 + 1;
      yield* TestClock.setTime(now);
      yield* Effect.gen(function* () {
        const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth;
        return yield* auth.getBearerToken;
      }).pipe(
        Effect.provide(
          provideAuth(
            makePoolLayer({
              bootstrap: { ...config.bootstrap, desktopBootstrapSecret: "desktop-secret" },
            }),
            httpLayer,
          ),
        ),
      );
      assert.strictEqual(
        yield* Ref.get(presented),
        yield* currentDesktopBootstrapToken("desktop-secret", now).pipe(
          Effect.provide(NodeCrypto.layerMac),
        ),
      );
    }),
  );

  it.effect("waits for readiness before retrying a 503 exchange", () =>
    Effect.gen(function* () {
      const stopped = yield* Ref.make(false);
      const readyAgain = yield* Deferred.make<void>();
      const requestCount = yield* Ref.make(0);
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.updateAndGet(requestCount, (count) => count + 1).pipe(
            Effect.tap(() => Ref.set(stopped, true)),
            Effect.map((count) =>
              count === 1
                ? HttpClientResponse.fromWeb(request, new Response(null, { status: 503 }))
                : tokenResponse(request),
            ),
          ),
        ),
      );
      const poolLayer = makePoolLayer({
        waitForReady: () =>
          Ref.get(stopped).pipe(
            Effect.flatMap((isStopped) => (isStopped ? Deferred.await(readyAgain) : Effect.void)),
            Effect.as(true),
          ),
      });
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(provideAuth(poolLayer, httpLayer)),
      );
      const fiber = yield* Effect.forkChild(auth.getBearerToken);
      yield* TestClock.adjust(Duration.seconds(5));
      assert.strictEqual(yield* Ref.get(requestCount), 1);
      yield* Ref.set(stopped, false);
      yield* Deferred.succeed(readyAgain, undefined);
      assert.strictEqual(yield* Fiber.join(fiber), "desktop-bearer-token");
      assert.strictEqual(yield* Ref.get(requestCount), 2);
    }),
  );

  it.effect("does not retry a rejected bootstrap credential", () =>
    Effect.gen(function* () {
      const requestCount = yield* Ref.make(0);
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Ref.update(requestCount, (count) => count + 1).pipe(
            Effect.as(
              HttpClientResponse.fromWeb(
                request,
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    traceId: "trace-1",
                  },
                  { status: 401 },
                ),
              ),
            ),
          ),
        ),
      );
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(provideAuth(makePoolLayer(), httpLayer)),
      );
      const fiber = yield* auth.getBearerToken.pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(1));
      assert.strictEqual(
        (yield* Fiber.join(fiber))._tag,
        "DesktopLocalEnvironmentAuthSessionBootstrapError",
      );
      assert.strictEqual(yield* Ref.get(requestCount), 1);
    }),
  );

  it.effect("retries through a backend stall after it reports ready", () =>
    Effect.gen(function* () {
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) =>
              now < 30_000 ? Effect.never : Effect.succeed(tokenResponse(request)),
            ),
          ),
        ),
      );
      const auth = yield* DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth.pipe(
        Effect.provide(provideAuth(makePoolLayer(), httpLayer)),
      );
      const fiber = yield* auth.getBearerToken.pipe(Effect.result, Effect.forkChild);
      yield* TestClock.adjust(Duration.seconds(45));
      assert.isTrue(Result.isSuccess(yield* Fiber.join(fiber)));
    }),
  );
});
