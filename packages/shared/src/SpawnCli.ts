// @effect-diagnostics nodeBuiltinImport:off -- Low-level Windows .cmd shim parser and process-tree reaper for non-Effect CLI callers.
// @effect-diagnostics globalTimers:off -- Bounded SIGKILL fallback timer during synchronous/Promise child disposal.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";

export interface ResolvedCliCommand {
  readonly file: string;
  readonly args: string[];
  readonly shell: boolean;
}

// oxlint-disable-next-line checode/no-global-process-runtime -- synchronous bootstrap helper when caller omits platform.
const defaultPlatform = (): NodeJS.Platform => NodeOS.platform();

const isExistingFile = (candidate: string): boolean => {
  try {
    return NodeFS.statSync(candidate).isFile();
  } catch {
    return false;
  }
};

/** Locate `command` along `PATH` on Windows using executable extension precedence. */
function locateOnWindowsPath(command: string, env: NodeJS.ProcessEnv): string | undefined {
  const hasPathSeparator =
    command.includes("\\") || command.includes("/") || command.includes(":");
  const hasExt = NodePath.win32.extname(command) !== "";
  if (hasPathSeparator) {
    if (isExistingFile(command)) return command;
    if (!hasExt) {
      for (const ext of [".exe", ".cmd", ".bat", ".com"]) {
        if (isExistingFile(`${command}${ext}`)) return `${command}${ext}`;
      }
    }
    return undefined;
  }
  const rawPath = env["PATH"] ?? env["Path"] ?? "";
  const dirs = rawPath.split(";").filter((entry) => entry.trim().length > 0);
  const exts = [".exe", ".cmd", ".bat", ".com"];
  for (const dir of dirs) {
    const cleanDir = dir.replace(/^"(.*)"$/, "$1");
    if (hasExt) {
      const exact = NodePath.join(cleanDir, command);
      if (isExistingFile(exact)) return exact;
    } else {
      for (const ext of exts) {
        const full = NodePath.join(cleanDir, `${command}${ext}`);
        if (isExistingFile(full)) return full;
      }
    }
  }
  return undefined;
}

/** Extracts the target `.js`/`.mjs`/`.cjs` entrypoint from an npm/pnpm `.cmd` wrapper. */
export function parseCmdShimJsEntry(cmdFilePath: string): string | undefined {
  let content: string;
  try {
    content = NodeFS.readFileSync(cmdFilePath, "utf8");
  } catch {
    return undefined;
  }
  const baseDir = NodePath.dirname(cmdFilePath);
  const patterns = [
    /"%~dp0[\\/]([^"]+\.(?:m|c)?js)"/i,
    /"%dp0%[\\/]([^"]+\.(?:m|c)?js)"/i,
    /'%~dp0[\\/]([^']+\.(?:m|c)?js)'/i,
    /'%dp0%[\\/]([^']+\.(?:m|c)?js)'/i,
  ];
  for (const regex of patterns) {
    const match = regex.exec(content);
    if (match?.[1] !== undefined) {
      const candidate = NodePath.resolve(baseDir, match[1].replace(/[\\/]/g, NodePath.sep));
      if (isExistingFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function resolveNodeExecutable(env: NodeJS.ProcessEnv): string {
  const explicit = env["CHECODE_NODE_EXE"];
  if (explicit !== undefined && isExistingFile(explicit)) return explicit;
  return NodeProcess.execPath;
}

/** Resolves `command` + `args` into a shell-free `child_process.spawn` invocation. */
export function resolveCliLaunch(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = NodeProcess.env,
  platform: NodeJS.Platform = defaultPlatform(),
): ResolvedCliCommand {
  if (platform !== "win32") {
    return { file: command, args: [...args], shell: false };
  }
  const located = locateOnWindowsPath(command, env) ?? command;
  const lower = located.toLowerCase();
  if (lower.endsWith(".cmd") || lower.endsWith(".bat")) {
    const jsEntry = parseCmdShimJsEntry(located);
    if (jsEntry !== undefined) {
      return {
        file: resolveNodeExecutable(env),
        args: [jsEntry, ...args],
        shell: false,
      };
    }
    const comspec = env["ComSpec"] ?? "cmd.exe";
    return {
      file: comspec,
      args: ["/d", "/s", "/c", located, ...args],
      shell: false,
    };
  }
  return { file: located, args: [...args], shell: false };
}

export interface IsolatedEnvOptions {
  readonly baseEnv?: NodeJS.ProcessEnv | undefined;
  readonly tmpDir?: string | undefined;
  readonly profileDir?: string | undefined;
  readonly homeEnvKey?: string | undefined;
  readonly extraEnv?: Readonly<Record<string, string>> | undefined;
}

/** Builds a child environment with `TMP`/`TEMP`/`NPM_CONFIG_CACHE` redirected off the system drive. */
export function buildIsolatedEnv(options: IsolatedEnvOptions): NodeJS.ProcessEnv {
  const base = options.baseEnv ?? NodeProcess.env;
  const effectiveTmp =
    options.profileDir !== undefined
      ? NodePath.join(options.profileDir, "tmp")
      : options.tmpDir;

  const isolated: Record<string, string | undefined> = { ...base };

  if (options.profileDir !== undefined) {
    NodeFS.mkdirSync(options.profileDir, { recursive: true });
    if (options.homeEnvKey !== undefined) {
      isolated[options.homeEnvKey] = options.profileDir;
    }
    isolated["XDG_CONFIG_HOME"] = NodePath.join(options.profileDir, ".config");
    isolated["XDG_CACHE_HOME"] = NodePath.join(options.profileDir, ".cache");
  }

  if (effectiveTmp !== undefined) {
    const npmCache = NodePath.join(effectiveTmp, "npm-cache");
    NodeFS.mkdirSync(effectiveTmp, { recursive: true });
    NodeFS.mkdirSync(npmCache, { recursive: true });
    isolated["TMP"] = effectiveTmp;
    isolated["TEMP"] = effectiveTmp;
    isolated["TMPDIR"] = effectiveTmp;
    isolated["NPM_CONFIG_CACHE"] = npmCache;
  }

  if (NodeProcess.versions["electron"] !== undefined) {
    isolated["ELECTRON_RUN_AS_NODE"] = "1";
  }

  if (options.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      isolated[key] = value;
    }
  }
  return isolated;
}

/** Spawns a CLI process safely across Windows `.cmd` shims and POSIX binaries. */
export function spawnCli(
  command: string,
  args: readonly string[],
  options: NodeChildProcess.SpawnOptions = {},
  platform: NodeJS.Platform = defaultPlatform(),
): NodeChildProcess.ChildProcess {
  const env = (options.env ?? NodeProcess.env) as NodeJS.ProcessEnv;
  const resolved = resolveCliLaunch(command, args, env, platform);
  return NodeChildProcess.spawn(resolved.file, resolved.args, {
    ...options,
    env,
    shell: resolved.shell,
    windowsHide: options.windowsHide ?? true,
  });
}

/** Synchronously reaps a process and all of its descendants by captured PID. */
export function killProcessTreeSync(
  pid: number | undefined,
  platform: NodeJS.Platform = defaultPlatform(),
): void {
  if (pid === undefined || pid <= 0) return;
  if (platform === "win32") {
    try {
      NodeChildProcess.spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        timeout: 5_000,
      });
    } catch {
      // Process already exited.
    }
    return;
  }
  try {
    NodeProcess.kill(-pid, "SIGTERM");
  } catch {
    try {
      NodeProcess.kill(pid, "SIGTERM");
    } catch {
      // Process already exited.
    }
  }
}

/** Terminates a `ChildProcess` and awaits its `close` event with a bounded deadline. */
export async function disposeChildProcess(
  child: NodeChildProcess.ChildProcess,
  isClosed: () => boolean,
  graceMs = 3_000,
): Promise<void> {
  if (isClosed()) return;
  killProcessTreeSync(child.pid);
  await new Promise<void>((resolve) => {
    if (isClosed()) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already dead.
      }
      resolve();
    }, graceMs);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("close", done);
    child.once("error", done);
  });
}
