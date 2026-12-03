import { ProviderSetupError, type CodexSettings, type ProviderInstanceId } from "@cheche/contracts";
import * as ProviderAuthFlow from "@cheche/provider-core/server/providerAuthFlow";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import { ChildProcessSpawner } from "effect/process";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as CodexErrors from "effect-codex-app-server/errors";

import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import { withCodexAppServerClient } from "../CodexProvider.ts";
import type { CodexHomeLayout } from "./CodexHomeLayout.ts";

const WEB_URL_PATTERN = /^https?:\/\//i;

interface NativeCodexClientInput {
  readonly binaryPath: string;
  readonly homePath?: string | undefined;
  readonly launchArgs?: string | undefined;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}

export type OpenNativeCodexAuthClient = (
  input: NativeCodexClientInput,
) => Effect.Effect<
  { readonly client: CodexClient.CodexAppServerClient["Service"] },
  CodexErrors.CodexAppServerError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
>;

function codexAuthErrorDetail(error: CodexErrors.CodexAppServerError, fallback: string): string {
  switch (error._tag) {
    case "CodexAppServerSpawnError":
      return "Could not start Codex CLI to sign in. Check Settings → Providers → Codex → Binary path.";
    case "CodexAppServerProcessExitedError":
      return "Codex CLI exited before sign-in completed. Try again.";
    case "CodexAppServerRequestError":
      return error.message.trim() || fallback;
    default:
      return fallback;
  }
}

export const makeCodexNativeAuth = Effect.fn("CodexNativeAuth.make")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly homeLayout: CodexHomeLayout;
  readonly hasExplicitHomePath: boolean;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly resolveCurrentConfig: Effect.Effect<CodexSettings>;
  readonly invalidateHelper: Effect.Effect<void>;
  readonly refreshSnapshot: Effect.Effect<unknown>;
  readonly openClient?: OpenNativeCodexAuthClient;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const openClient = input.openClient ?? withCodexAppServerClient;
  const accountKey = input.homeLayout.effectiveHomePath ?? input.homeLayout.sharedHomePath;
  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId: input.instanceId, operation, detail });

  const openAuthClient = Effect.gen(function* () {
    const currentConfig = yield* input.resolveCurrentConfig;
    const launchArgs = resolveCodexLaunchArgs(currentConfig.launchArgs, input.processEnv);
    return yield* openClient({
      binaryPath: currentConfig.binaryPath,
      homePath: currentConfig.homePath || undefined,
      launchArgs: launchArgs || undefined,
      cwd: process.cwd(),
      environment: input.processEnv,
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError((error) =>
        failure("start", codexAuthErrorDetail(error, "Could not start Codex sign-in. Try again.")),
      ),
    );
  });

  const authenticate = Effect.fn("CodexNativeAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const outcome = yield* Effect.gen(function* () {
      const { client } = yield* openAuthClient;
      const completed = yield* Deferred.make<{
        readonly success: boolean;
        readonly error: string | null;
      }>();
      let activeLoginId: string | null = null;
      let finished = false;

      yield* client.handleServerNotification("account/login/completed", (payload) =>
        Effect.suspend(() => {
          if (
            activeLoginId !== null &&
            payload.loginId !== null &&
            payload.loginId !== undefined &&
            payload.loginId !== activeLoginId
          ) {
            return Effect.void;
          }
          finished = true;
          return Deferred.succeed(completed, {
            success: payload.success,
            error: payload.error ?? null,
          }).pipe(Effect.asVoid);
        }),
      );

      const loginParams =
        methodId === "chatgpt-device-code"
          ? ({ type: "chatgptDeviceCode" } as const)
          : ({ type: "chatgpt" } as const);

      const started = yield* client
        .request("account/login/start", loginParams)
        .pipe(
          Effect.mapError((error) =>
            failure(
              "start",
              codexAuthErrorDetail(error, "Codex could not start sign-in. Try again."),
            ),
          ),
        );

      if (started.type === "chatgpt") {
        if (!WEB_URL_PATTERN.test(started.authUrl)) {
          return yield* failure("start", "Codex returned an invalid sign-in URL.");
        }
        activeLoginId = started.loginId;
        yield* Effect.addFinalizer(() =>
          finished
            ? Effect.void
            : client
                .request("account/login/cancel", { loginId: started.loginId })
                .pipe(Effect.timeoutOption("2 seconds"), Effect.ignore),
        );
        yield* context.setInteraction({
          type: "browser",
          id: started.loginId,
          url: started.authUrl,
          requiresConsent: false,
          acceptsCallback: false,
        });
      } else if (started.type === "chatgptDeviceCode") {
        if (!WEB_URL_PATTERN.test(started.verificationUrl) || !started.userCode.trim()) {
          return yield* failure("start", "Codex returned an invalid device-code sign-in response.");
        }
        activeLoginId = started.loginId;
        yield* Effect.addFinalizer(() =>
          finished
            ? Effect.void
            : client
                .request("account/login/cancel", { loginId: started.loginId })
                .pipe(Effect.timeoutOption("2 seconds"), Effect.ignore),
        );
        yield* context.setInteraction({
          type: "deviceCode",
          id: started.loginId,
          url: started.verificationUrl,
          userCode: started.userCode,
        });
      } else {
        return yield* failure("start", "Codex returned an unsupported sign-in response.");
      }

      const terminated = client.awaitTermination.pipe(
        Effect.mapError((error) =>
          failure(
            "authenticate",
            codexAuthErrorDetail(error, "Codex exited before sign-in finished. Try again."),
          ),
        ),
      );

      return yield* Effect.raceFirst(Deferred.await(completed), terminated);
    }).pipe(Effect.scoped);

    if (!outcome.success) {
      return yield* failure(
        "authenticate",
        outcome.error?.trim() || "Codex sign-in did not complete. Try again.",
      );
    }

    yield* context.verifying;
    yield* input.invalidateHelper.pipe(Effect.ignore);
    yield* input.refreshSnapshot.pipe(Effect.ignore);
  });

  const logout = Effect.gen(function* () {
    const rpcResult = yield* openAuthClient.pipe(
      Effect.flatMap(({ client }) =>
        client
          .request("account/logout", undefined)
          .pipe(
            Effect.mapError((error) =>
              failure(
                "logout",
                codexAuthErrorDetail(error, "Could not sign out of Codex. Try again."),
              ),
            ),
          ),
      ),
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(failure("logout", "Codex sign-out timed out. Try again.")),
      }),
      Effect.result,
    );

    if (input.homeLayout.mode === "authOverlay" && input.homeLayout.effectiveHomePath) {
      const removeResult = yield* fs
        .remove(path.join(input.homeLayout.effectiveHomePath, "auth.json"), { force: true })
        .pipe(Effect.result);
      if (removeResult._tag === "Failure" && rpcResult._tag === "Failure") {
        return yield* rpcResult.failure;
      }
    } else if (rpcResult._tag === "Failure") {
      return yield* rpcResult.failure;
    }

    yield* input.invalidateHelper.pipe(Effect.ignore);
    yield* input.refreshSnapshot.pipe(Effect.ignore);
  });

  return yield* ProviderAuthFlow.make({
    instanceId: input.instanceId,
    credentialBinding: {
      key: `codex:home:${accountKey}`,
      owner:
        input.homeLayout.mode === "authOverlay" || input.hasExplicitHomePath ? "che" : "provider",
    },
    methods: Effect.succeed([
      {
        id: "chatgpt",
        name: "ChatGPT (Browser)",
        description: "Sign in with ChatGPT via Codex CLI for in-app limits and Fast speed.",
        type: "agent",
      },
      {
        id: "chatgpt-device-code",
        name: "ChatGPT (Device code)",
        description: "Sign in on another device with a one-time code.",
        type: "agent",
      },
    ]),
    defaultMethodId: "chatgpt",
    authenticate,
    logout,
  });
});
