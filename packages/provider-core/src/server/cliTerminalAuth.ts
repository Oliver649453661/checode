import {
  ProviderSetupError,
  type ProviderAuthMethod,
  type ProviderInstanceId,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as PtyAdapter from "@cheche/shared/PtyAdapter";
import { resolveSpawnCommand } from "@cheche/shared/shell";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ProviderAuthController } from "./auth.ts";
import { mergeEnvironmentVariables } from "./instanceEnvironment.ts";
import * as ProviderAuthFlow from "./providerAuthFlow.ts";
import {
  extractLatestTerminalSignInUrl,
  lastTerminalOutputSummary,
  runProviderAuthTerminal,
} from "./providerAuthTerminal.ts";

const DEFAULT_TERMINAL_AUTH_TIMEOUT_MS = 600_000;
const LOGOUT_TIMEOUT = "30 seconds";
const JS_SCRIPT_PATTERN = /\.(?:m|c)?js$/iu;
const isProviderSetupError = Schema.is(ProviderSetupError);

export interface CliTerminalAuthMethod {
  readonly id: string;
  readonly name: string;
  readonly description?: string | null;
  readonly args: ReadonlyArray<string>;
  readonly allowNonZeroExit?: boolean;
}

export interface CliTerminalAuthOptions {
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
  readonly credentialBinding: NonNullable<ProviderAuthController["credentialBinding"]>;
  readonly methods: ReadonlyArray<CliTerminalAuthMethod>;
  readonly defaultMethodId?: string;
  readonly resolveBinary: () => string;
  readonly cwd: string;
  readonly environment: () => NodeJS.ProcessEnv;
  readonly logoutArgs?: ReadonlyArray<string>;
  readonly onAfterAuth: Effect.Effect<unknown>;
  readonly timeoutMs?: number;
}

function buildCliLaunch(
  executable: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): {
  readonly shell: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
} {
  if (!JS_SCRIPT_PATTERN.test(executable)) {
    return { shell: executable, args, env };
  }
  return {
    shell: process.execPath,
    args: [executable, ...args],
    env: process.versions.electron
      ? mergeEnvironmentVariables(env, { ELECTRON_RUN_AS_NODE: "1" }, platform)
      : env,
  };
}

export const hasCliTerminalAuthRuntime = Effect.gen(function* () {
  const ptyOpt = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const randomOpt = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  return Option.isSome(ptyOpt) && Option.isSome(randomOpt);
});

export const makeCliTerminalAuthController = Effect.fn("CliTerminalAuth.make")(function* (
  options: CliTerminalAuthOptions,
) {
  const ptyOpt = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const randomOpt = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  if (Option.isNone(ptyOpt) || Option.isNone(randomOpt)) {
    return undefined;
  }

  const methodById = new Map(options.methods.map((method) => [method.id, method]));
  const advertisedMethods: ReadonlyArray<ProviderAuthMethod> = options.methods.map((method) => ({
    id: method.id,
    name: method.name,
    description: method.description ?? null,
    type: "terminal" as const,
  }));

  const authenticate = Effect.fn("CliTerminalAuth.authenticate")(function* (
    methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const method = methodById.get(methodId);
    if (!method) {
      return yield* new ProviderSetupError({
        instanceId: options.instanceId,
        operation: "start",
        detail: `${options.displayName} does not support this sign-in method.`,
      });
    }
    const platform = yield* HostProcess.Platform;
    const launch = buildCliLaunch(
      options.resolveBinary(),
      method.args,
      options.environment(),
      platform,
    );
    yield* runProviderAuthTerminal({
      instanceId: options.instanceId,
      context,
      pty: ptyOpt.value,
      command: {
        shell: launch.shell,
        args: [...launch.args],
        cwd: options.cwd,
        env: launch.env,
      },
      signInUrl: extractLatestTerminalSignInUrl,
      ...(method.allowNonZeroExit ? { allowNonZeroExit: true } : {}),
      failureDetail: (out) =>
        lastTerminalOutputSummary(out) ||
        `${options.displayName} sign-in exited before completing authentication.`,
    });
    yield* context.verifying;
    yield* options.onAfterAuth.pipe(Effect.ignore);
  });

  const logout =
    options.logoutArgs && Option.isSome(spawnerOpt)
      ? Effect.scoped(
          Effect.gen(function* () {
            const platform = yield* HostProcess.Platform;
            const launch = buildCliLaunch(
              options.resolveBinary(),
              options.logoutArgs!,
              options.environment(),
              platform,
            );
            const resolved = yield* resolveSpawnCommand(launch.shell, launch.args, {
              env: launch.env,
            });
            const child = yield* spawnerOpt.value.spawn(
              ChildProcess.make(resolved.command, resolved.args, {
                cwd: options.cwd,
                env: launch.env,
                extendEnv: false,
                shell: resolved.shell,
                stdin: "ignore",
                forceKillAfter: "2 seconds",
              }),
            );
            const exitCode = Number(yield* child.exitCode);
            if (exitCode !== 0) {
              return yield* new ProviderSetupError({
                instanceId: options.instanceId,
                operation: "logout",
                detail: `${options.displayName} sign-out failed (exit code ${exitCode}).`,
              });
            }
          }),
        ).pipe(
          Effect.timeoutOrElse({
            duration: LOGOUT_TIMEOUT,
            orElse: () =>
              Effect.fail(
                new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "logout",
                  detail: `${options.displayName} sign-out timed out. Try again.`,
                }),
              ),
          }),
          Effect.mapError((cause) =>
            isProviderSetupError(cause)
              ? cause
              : new ProviderSetupError({
                  instanceId: options.instanceId,
                  operation: "logout",
                  detail: `Could not sign out of ${options.displayName}.`,
                  cause,
                }),
          ),
          Effect.tap(() => options.onAfterAuth.pipe(Effect.ignore)),
        )
      : Effect.fail(
          new ProviderSetupError({
            instanceId: options.instanceId,
            operation: "logout",
            detail: `Sign out of ${options.displayName} from its interactive login menu.`,
          }),
        );

  const resolvedDefaultMethodId = options.defaultMethodId ?? options.methods[0]?.id;
  return yield* ProviderAuthFlow.make({
    instanceId: options.instanceId,
    credentialBinding: options.credentialBinding,
    methods: Effect.succeed(advertisedMethods),
    ...(resolvedDefaultMethodId ? { defaultMethodId: resolvedDefaultMethodId } : {}),
    authenticate,
    logout,
    timeoutMs: options.timeoutMs ?? DEFAULT_TERMINAL_AUTH_TIMEOUT_MS,
  }).pipe(Effect.provideService(SecureRandom.SecureRandom, randomOpt.value));
});
