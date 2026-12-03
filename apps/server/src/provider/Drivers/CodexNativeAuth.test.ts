import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CodexSettings, ProviderInstanceId } from "@cheche/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexRpc from "effect-codex-app-server/rpc";

import { makeCodexNativeAuth } from "./CodexNativeAuth.ts";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const noSpawn = ChildProcessSpawner.make(() =>
  Effect.die("CodexNativeAuth unit tests use an injected client"),
);

const layerTest = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, noSpawn),
);

function makeFakeCodexClient(handlers: {
  readonly request: (
    method: string,
    payload: unknown,
  ) => Effect.Effect<unknown, CodexErrors.CodexAppServerError>;
}) {
  return Effect.gen(function* () {
    const termination = yield* Deferred.make<never, CodexErrors.CodexAppServerError>();
    const notificationHandlers = new Map<
      string,
      Array<(payload: unknown) => Effect.Effect<void, CodexErrors.CodexAppServerError>>
    >();
    const emit = (method: string, payload: unknown) =>
      Effect.forEach(notificationHandlers.get(method) ?? [], (handler) => handler(payload), {
        discard: true,
      });
    const client = {
      awaitTermination: Deferred.await(termination),
      raw: {} as CodexClient.CodexAppServerClient["Service"]["raw"],
      request: ((method: string, payload: unknown) =>
        handlers.request(
          method,
          payload,
        )) as CodexClient.CodexAppServerClient["Service"]["request"],
      notify: () => Effect.void,
      handleServerRequest: () => Effect.void,
      handleServerNotification: ((
        method: CodexRpc.ServerNotificationMethod,
        handler: (payload: never) => Effect.Effect<void, CodexErrors.CodexAppServerError>,
      ) =>
        Effect.sync(() => {
          const list = notificationHandlers.get(method) ?? [];
          list.push(
            handler as (payload: unknown) => Effect.Effect<void, CodexErrors.CodexAppServerError>,
          );
          notificationHandlers.set(method, list);
        })) as CodexClient.CodexAppServerClient["Service"]["handleServerNotification"],
      handleUnknownServerRequest: () => Effect.void,
      handleUnknownServerNotification: () => Effect.void,
    } satisfies CodexClient.CodexAppServerClient["Service"];
    return { client, emit, termination };
  });
}

it.layer(layerTest)("CodexNativeAuth", (it) => {
  it.effect("runs native ChatGPT browser sign-in and refreshes the snapshot on completion", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-codex-native-auth-" });
      const sharedHome = path.join(tempDir, "shared");
      const shadowHome = path.join(tempDir, "shadow");
      const requests: Array<{ readonly method: string; readonly payload: unknown }> = [];
      let invalidated = 0;
      let refreshed = 0;
      const fake = yield* makeFakeCodexClient({
        request: (method, payload) =>
          Effect.sync(() => {
            requests.push({ method, payload });
            if (method === "account/login/start") {
              return {
                type: "chatgpt",
                loginId: "login-1",
                authUrl: "https://auth.openai.com/oauth/authorize?state=abc",
              };
            }
            return {};
          }),
      });

      const auth = yield* makeCodexNativeAuth({
        instanceId: ProviderInstanceId.make("codex_plus"),
        homeLayout: {
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${sharedHome}`,
        },
        hasExplicitHomePath: false,
        processEnv: {},
        resolveCurrentConfig: Effect.succeed(
          decodeCodexSettings({ homePath: shadowHome, binaryPath: "codex" }),
        ),
        invalidateHelper: Effect.sync(() => {
          invalidated += 1;
        }),
        refreshSnapshot: Effect.sync(() => {
          refreshed += 1;
        }),
        openClient: () => Effect.succeed({ client: fake.client }),
      });

      expect(auth.credentialBinding).toEqual({
        key: `codex:home:${shadowHome}`,
        owner: "che",
      });

      yield* auth.start("owner-1");
      const waiting = yield* auth.subscribe("owner-1").pipe(
        Stream.filter((state) => state.phase === "waiting"),
        Stream.runHead,
      );
      expect(waiting._tag).toBe("Some");
      if (waiting._tag === "Some") {
        expect(waiting.value.interaction).toEqual({
          type: "browser",
          id: "login-1",
          url: "https://auth.openai.com/oauth/authorize?state=abc",
          requiresConsent: false,
          acceptsCallback: false,
        });
      }

      yield* fake.emit("account/login/completed", { loginId: "login-1", success: true });
      const succeeded = yield* auth.subscribe("owner-1").pipe(
        Stream.filter((state) => state.phase === "succeeded"),
        Stream.runHead,
      );
      expect(succeeded._tag).toBe("Some");
      expect(requests).toEqual([{ method: "account/login/start", payload: { type: "chatgpt" } }]);
      expect(invalidated).toBe(1);
      expect(refreshed).toBe(1);
    }),
  );

  it.effect("cancels an in-flight login and clears shadow auth.json on logout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-codex-native-auth-" });
      const sharedHome = path.join(tempDir, "shared");
      const shadowHome = path.join(tempDir, "shadow");
      const shadowAuthPath = path.join(shadowHome, "auth.json");
      yield* fs.makeDirectory(shadowHome, { recursive: true });
      yield* fs.writeFileString(shadowAuthPath, '{"token":"test"}\n');

      const requests: Array<{ readonly method: string; readonly payload: unknown }> = [];
      let invalidated = 0;
      let refreshed = 0;
      const fake = yield* makeFakeCodexClient({
        request: (method, payload) =>
          Effect.sync(() => {
            requests.push({ method, payload });
            if (method === "account/login/start") {
              return {
                type: "chatgptDeviceCode",
                loginId: "login-2",
                userCode: "ABCD-1234",
                verificationUrl: "https://auth.openai.com/codex/device",
              };
            }
            return {};
          }),
      });

      const auth = yield* makeCodexNativeAuth({
        instanceId: ProviderInstanceId.make("codex_plus"),
        homeLayout: {
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${sharedHome}`,
        },
        hasExplicitHomePath: false,
        processEnv: {},
        resolveCurrentConfig: Effect.succeed(
          decodeCodexSettings({ homePath: shadowHome, binaryPath: "codex" }),
        ),
        invalidateHelper: Effect.sync(() => {
          invalidated += 1;
        }),
        refreshSnapshot: Effect.sync(() => {
          refreshed += 1;
        }),
        openClient: () => Effect.succeed({ client: fake.client }),
      });

      const started = yield* auth.start("owner-2", Effect.void, "chatgpt-device-code");
      yield* auth.subscribe("owner-2").pipe(
        Stream.filter((state) => state.phase === "waiting"),
        Stream.runHead,
      );
      yield* auth.cancel("owner-2", started.flowId!);
      expect(requests).toContainEqual({
        method: "account/login/cancel",
        payload: { loginId: "login-2" },
      });

      yield* auth.logout(Effect.void);
      expect(requests).toContainEqual({ method: "account/logout", payload: undefined });
      expect(yield* fs.exists(shadowAuthPath)).toBe(false);
      expect(invalidated).toBe(1);
      expect(refreshed).toBe(1);
    }),
  );
});
