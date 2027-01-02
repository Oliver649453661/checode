import type {
  ClaudeSettings,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  mergeEnvironmentVariables,
  mergeProviderInstanceEnvironment,
  omitEnvironmentKeys,
  readEnvironmentValue,
  withVendorCliInstallPath,
} from "@cheche/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@cheche/provider-core/server/pathExpansion";
import { withInAppProviderEnvironment } from "@cheche/shared/DataHome";
import * as HostProcess from "@cheche/shared/HostProcess";

import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import { readClaudeSettingsEnv } from "./ClaudeSkills.ts";
import { claudeProfile, claudeProfileEnvironment } from "./ClaudeProfile.ts";

const quotePath = Schema.encodeSync(Schema.fromJsonString(Schema.String));

export const resolveAutoIsolatedClaudeHomePath = Effect.fn("resolveAutoIsolatedClaudeHomePath")(
  function* (
    stateDir: string | undefined,
    instanceId: ProviderInstanceId,
    config: Pick<ClaudeSettings, "homePath">,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path> {
    const path = yield* Path.Path;
    if (
      stateDir &&
      instanceId !== "claudeAgent" &&
      config.homePath.trim().length === 0 &&
      !claudeProfileEnvironment(
        environment ?? {},
        yield* HostProcess.Platform,
      ).CLAUDE_CONFIG_DIR?.trim()
    ) {
      return path.join(stateDir, "accounts", "claude", instanceId);
    }
    return config.homePath;
  },
);

export const resolveClaudeHomePath = Effect.fn("resolveClaudeHomePath")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  environment?: NodeJS.ProcessEnv,
  baseDir?: string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const { home, env } = yield* claudeProfile(environment);
  const homePath = config.homePath.trim();
  if (homePath.length > 0) {
    return path.resolve(expandHomePath(homePath, home, baseDir));
  }
  // Inherited env vars are not shell-expanded, so a literal `~` stays literal.
  const inherited = env.CLAUDE_CONFIG_DIR?.trim() ?? "";
  if (inherited.length > 0) {
    return path.resolve(inherited);
  }
  return path.resolve(path.join(home, ".claude"));
});

export const makeClaudeEnvironment = Effect.fn("makeClaudeEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath">,
  baseEnv?: NodeJS.ProcessEnv,
): Effect.fn.Return<NodeJS.ProcessEnv, never, Path.Path> {
  const resolvedBaseEnv = claudeProfileEnvironment(
    baseEnv ?? process.env,
    yield* HostProcess.Platform,
  );
  const homePath = config.homePath.trim();
  if (homePath.length === 0) return resolvedBaseEnv;
  const resolvedHomePath = yield* resolveClaudeHomePath(config, resolvedBaseEnv);
  return {
    ...resolvedBaseEnv,
    // Changing HOME hides macOS Keychain credentials; use CLAUDE_CONFIG_DIR to keep login access.
    CLAUDE_CONFIG_DIR: resolvedHomePath,
  };
});

// A Claude Code session that launched Che exports these. A claude spawned with them acts as part of
// that session: its session id, messaging socket and token, and effort.
const CLAUDE_HOST_SESSION_VARIABLES = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_DESKTOP_APP_VERSION",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
];

/**
 * Base env for the Claude processes CheCode runs, before `makeClaudeEnvironment`.
 * Claude Code reads its entrypoint from the process env, not its settings `env`, so CheCode applies that override itself.
 */
const CLAUDE_STRIPPED_HOST_VARIABLES = new Set<string>([
  ...CLAUDE_HOST_SESSION_VARIABLES,
  "ELECTRON_RUN_AS_NODE",
]);

export const mergeClaudeProcessEnvironment = Effect.fn("mergeClaudeProcessEnvironment")(function* (
  config: Pick<ClaudeSettings, "homePath" | "enabled">,
  instanceEnvironment: ProviderInstanceEnvironment | undefined,
  hostEnvironment: NodeJS.ProcessEnv,
  options?: {
    readonly instanceId?: ProviderInstanceId;
    readonly stateDir?: string;
    readonly baseDir?: string;
  },
) {
  const platform = yield* HostProcess.Platform;
  const hostWithInApp = options?.baseDir
    ? withInAppProviderEnvironment(options.baseDir, hostEnvironment)
    : hostEnvironment;
  // The desktop runs the server as Node through Electron. Commands Claude runs inherit its env, so
  // an Electron app they start (CheCode itself, VS Code) would run as Node and exit.
  const baseEnvironment: NodeJS.ProcessEnv = mergeEnvironmentVariables(
    omitEnvironmentKeys(
      claudeProfileEnvironment(hostWithInApp, platform),
      CLAUDE_STRIPPED_HOST_VARIABLES,
      platform,
    ),
    { CLAUDE_CODE_ENTRYPOINT: "che-code" },
    platform,
  );
  const configuredDirectory = instanceEnvironment?.findLast(
    ({ name }) => (platform === "win32" ? name.toUpperCase() : name) === "CLAUDE_CONFIG_DIR",
  );
  const usesIsolatedHome =
    options?.stateDir &&
    options.instanceId &&
    options.instanceId !== "claudeAgent" &&
    (configuredDirectory !== undefined || !baseEnvironment.CLAUDE_CONFIG_DIR?.trim());
  // An inherited OAuth token overrides a saved login. Explicit instance values still win.
  const sanitizedBase =
    config.homePath.trim() ||
    (typeof configuredDirectory?.value === "string" && configuredDirectory.value.trim()) ||
    usesIsolatedHome
      ? omitEnvironmentKeys(baseEnvironment, new Set(["CLAUDE_CODE_OAUTH_TOKEN"]), platform)
      : baseEnvironment;
  const environment = yield* withVendorCliInstallPath(
    yield* mergeProviderInstanceEnvironment(instanceEnvironment, sanitizedBase),
  );
  // A turned-off Claude never runs, so its settings stay unread.
  if (!config.enabled) return environment;
  const effectiveHomePath =
    options?.instanceId !== undefined
      ? yield* resolveAutoIsolatedClaudeHomePath(
          options.stateDir,
          options.instanceId,
          config,
          environment,
        )
      : config.homePath;
  const settingsEntrypoint = (yield* readClaudeSettingsEnv(
    { ...config, homePath: effectiveHomePath },
    undefined,
    environment,
  )).CLAUDE_CODE_ENTRYPOINT;
  return settingsEntrypoint
    ? mergeEnvironmentVariables(
        environment,
        { CLAUDE_CODE_ENTRYPOINT: settingsEntrypoint },
        platform,
      )
    : environment;
});

/** managed-mcp.json excludes other MCP config and forbids --strict-mcp-config; omit the flag when present. */
export const hasClaudeManagedMcpConfig = Effect.fn("hasClaudeManagedMcpConfig")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const hostEnvironment = yield* HostProcess.Environment;
  const programFiles =
    platform === "win32"
      ? readEnvironmentValue(hostEnvironment, "ProgramFiles", platform)?.trim() ||
        "C:\\Program Files"
      : undefined;
  const managedMcpConfigPath =
    platform === "darwin"
      ? "/Library/Application Support/ClaudeCode/managed-mcp.json"
      : platform === "win32"
        ? `${programFiles}\\ClaudeCode\\managed-mcp.json`
        : "/etc/claude-code/managed-mcp.json";
  return yield* fileSystem.exists(managedMcpConfigPath).pipe(Effect.orElseSucceed(() => false));
});

// A worktree's .git file points at <main>/.git/worktrees/<name>, whose commondir leads back to
// <main>/.git. A bare repository has no main checkout, so its worktree keeps its own file.
// Untraced because claudeLocalSettingsDirectory already owns the span.
const mainCheckoutRoot = Effect.fnUntraced(function* (checkout: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(checkout, ".git")).pipe(
    Effect.flatMap((pointer) => {
      const gitDir = parseGitfileTarget(pointer);
      if (gitDir === undefined) return Effect.succeed(checkout);
      const worktreeGitDir = path.resolve(checkout, gitDir);
      return fileSystem.readFileString(path.join(worktreeGitDir, "commondir")).pipe(
        Effect.map((commonDir) => {
          const common = path.resolve(worktreeGitDir, commonDir.trim());
          return path.basename(common) === ".git" ? path.dirname(common) : checkout;
        }),
      );
    }),
    Effect.orElseSucceed(() => checkout),
  );
});

// Claude Code keeps .claude/settings.local.json at the repository root, or in cwd outside a
// repository, on Windows, or when the root is home. Its owner check is skipped, so callers must
// stay safe when Claude Code ignores the root file.
export const claudeLocalSettingsDirectory = Effect.fn("claudeLocalSettingsDirectory")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if ((yield* HostProcess.Platform) === "win32") return cwd;
  for (let directory = cwd; ; directory = path.dirname(directory)) {
    const isCheckout = yield* fileSystem
      .exists(path.join(directory, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isCheckout) {
      const root = yield* mainCheckoutRoot(directory);
      return root === (yield* HostProcess.HomeDirectory) ? cwd : root;
    }
    if (path.dirname(directory) === directory) return cwd;
  }
});

export const makeClaudeContinuationGroupKey = Effect.fn("makeClaudeContinuationGroupKey")(
  function* (
    config: Pick<ClaudeSettings, "homePath">,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path | FileSystem.FileSystem> {
    const fileSystem = yield* FileSystem.FileSystem;
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    // Two instances that reach one Claude home through a symlink share sessions, so they can resume.
    // Only the key uses the real path: the spawn keeps the literal path, which names the Keychain login.
    const canonicalHomePath = yield* fileSystem
      .realPath(resolvedHomePath)
      .pipe(Effect.orElseSucceed(() => resolvedHomePath));
    return `claude:home:${canonicalHomePath}`;
  },
);

export const makeClaudeCapabilitiesCacheKey = Effect.fn("makeClaudeCapabilitiesCacheKey")(
  function* (
    config: Pick<ClaudeSettings, "binaryPath" | "homePath">,
    cwd?: string,
    environment?: NodeJS.ProcessEnv,
  ): Effect.fn.Return<string, never, Path.Path> {
    const resolvedHomePath = yield* resolveClaudeHomePath(config, environment);
    return `${config.binaryPath}\0${resolvedHomePath}\0${cwd ?? ""}`;
  },
);

/** Separate spawn env from login commands to preserve literal paths, including relative inherited values. */
export const claudeSignedOutMessage = (input: {
  readonly configDir: string | undefined;
  readonly cwd: string;
}): string => {
  const configuration =
    input.configDir !== undefined
      ? ` from ${quotePath(input.cwd)}, with CLAUDE_CONFIG_DIR set to ${quotePath(input.configDir)}`
      : "";
  return `Claude could not authenticate. Sign in to Claude Code in this provider's settings, or run \`claude auth login\` on this environment's machine${configuration}, then start a new thread. For API-key authentication, check this instance's configured credentials.`;
};
