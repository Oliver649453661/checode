import {
  ProviderSetupError,
  type ClaudeSettings,
  type ProviderInstanceId,
} from "@cheche/contracts";
import * as ProviderAuthFlow from "@cheche/provider-core/server/providerAuthFlow";
import { runProviderAuthTerminal } from "@cheche/provider-core/server/providerAuthTerminal";
import * as PtyAdapter from "@cheche/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { makeClaudeEnvironment, resolveClaudeHomePath } from "./ClaudeHome.ts";
import { resolveClaudeSdkExecutablePath } from "./ClaudeExecutable.ts";

const URL_PATTERN = /https:\/\/[^\s"'<>\x1b]+/u;

export const makeClaudeAuthController = Effect.fn("ClaudeAuth.make")(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly config: ClaudeSettings;
  readonly processEnv: NodeJS.ProcessEnv;
  readonly stateDir: string;
  readonly refreshSnapshot: Effect.Effect<unknown>;
}) {
  const ptyOpt = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const configDir = yield* resolveClaudeHomePath(input.config, input.processEnv);

  const authenticate = Effect.fn("ClaudeAuth.authenticate")(function* (
    _methodId: string,
    context: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (Option.isNone(ptyOpt)) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "start",
        detail: "Interactive sign-in terminal is unavailable in this runtime.",
      });
    }
    yield* fs.makeDirectory(configDir, { recursive: true }).pipe(Effect.ignore);
    const env = yield* makeClaudeEnvironment({ homePath: configDir }, input.processEnv).pipe(
      Effect.provideService(Path.Path, path),
    );
    const executable = yield* resolveClaudeSdkExecutablePath(input.config.binaryPath, env);
    const isJsScript = /\.(?:m|c)?js$/iu.test(executable);
    const command = isJsScript ? process.execPath : executable;
    const args = isJsScript ? [executable, "auth", "login"] : ["auth", "login"];
    const spawnEnv: NodeJS.ProcessEnv = {
      ...env,
      ...(isJsScript && process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    };
    yield* runProviderAuthTerminal({
      instanceId: input.instanceId,
      context,
      pty: ptyOpt.value,
      command: {
        shell: command,
        args,
        cwd: input.stateDir,
        env: spawnEnv,
      },
      signInUrl: (out) => URL_PATTERN.exec(out)?.[0],
      failureDetail: (out) =>
        out.trim().slice(-240) || "Claude sign-in exited before completing authentication.",
    });
    yield* context.verifying;
    yield* input.refreshSnapshot.pipe(Effect.ignore);
  });

  return yield* ProviderAuthFlow.make({
    instanceId: input.instanceId,
    credentialBinding: {
      key: `claude:home:${configDir}`,
      owner: input.config.homePath.trim().length > 0 ? "che" : "provider",
    },
    methods: Effect.succeed([
      {
        id: "claude-oauth",
        name: "Claude subscription",
        description: "Sign in with your Claude subscription through an interactive terminal.",
        type: "terminal",
      },
    ]),
    defaultMethodId: "claude-oauth",
    authenticate,
    logout: Effect.gen(function* () {
      const credFile = path.join(configDir, ".credentials.json");
      yield* fs.remove(credFile, { force: true }).pipe(Effect.ignore);
      yield* input.refreshSnapshot.pipe(Effect.ignore);
    }),
  });
});
