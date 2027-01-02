// @effect-diagnostics nodeBuiltinImport:off -- Low-level Windows .cmd shim parser and process-tree reaper for non-Effect CLI callers.
// @effect-diagnostics globalTimers:off -- Bounded SIGKILL fallback timer during synchronous/Promise child disposal.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { windowsSystem32Path } from "./windowsSystem.ts";

function readWindowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper && env[key] !== undefined) {
      return env[key];
    }
  }
  return undefined;
}

function windowsPathExts(env: NodeJS.ProcessEnv): readonly string[] {
  const raw = readWindowsEnvValue(env, "PATHEXT")?.trim();
  if (!raw) return [".exe", ".cmd", ".bat", ".com"];
  const exts = raw
    .split(";")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.startsWith(".") && entry.length > 1);
  return exts.length > 0 ? exts : [".exe", ".cmd", ".bat", ".com"];
}

export interface ResolvedCliCommand {
  readonly file: string;
  readonly args: string[];
  readonly shell: boolean;
  readonly windowsVerbatimArguments?: boolean;
}

function quoteCmdArg(value: string): string {
  if (value.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function quoteMsiExecArg(value: string): string {
  const propertyMatch = /^([A-Za-z0-9_]+)=(.*)$/.exec(value);
  if (propertyMatch !== null) {
    const [, key, rawValue] = propertyMatch;
    if (
      rawValue !== undefined &&
      /\s/.test(rawValue) &&
      !(rawValue.startsWith('"') && rawValue.endsWith('"'))
    ) {
      return `${key}="${rawValue.replace(/"/g, '""')}"`;
    }
    return value;
  }
  if (!/[\s"]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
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
  const hasPathSeparator = command.includes("\\") || command.includes("/") || command.includes(":");
  const hasExt = NodePath.win32.extname(command) !== "";
  const exts = windowsPathExts(env);
  if (hasPathSeparator) {
    if (isExistingFile(command)) return command;
    if (!hasExt) {
      for (const ext of exts) {
        if (isExistingFile(`${command}${ext}`)) return `${command}${ext}`;
      }
    }
    return undefined;
  }
  const rawPath = readWindowsEnvValue(env, "PATH") ?? "";
  const dirs = rawPath.split(";").filter((entry) => entry.trim().length > 0);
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
  const explicit = readWindowsEnvValue(env, "CHECODE_NODE_EXE");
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
    const comspec = readWindowsEnvValue(env, "ComSpec") ?? windowsSystem32Path(env, "cmd.exe");
    const commandLine = [quoteCmdArg(located), ...args.map(quoteCmdArg)].join(" ");
    return {
      file: comspec,
      args: ["/d", "/s", "/c", `"${commandLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  if (
    (lower === "msiexec" || lower === "msiexec.exe" || lower.endsWith("\\msiexec.exe")) &&
    args.some((arg) => /^[A-Za-z0-9_]+=.*\s/.test(arg))
  ) {
    return {
      file: located,
      args: args.map(quoteMsiExecArg),
      shell: false,
      windowsVerbatimArguments: true,
    };
  }
  return { file: located, args: [...args], shell: false };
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
    ...(resolved.windowsVerbatimArguments !== undefined &&
    options.windowsVerbatimArguments === undefined
      ? { windowsVerbatimArguments: resolved.windowsVerbatimArguments }
      : {}),
  });
}

/** Reaps a process and all of its descendants by captured PID without blocking the event loop. */
export function killProcessTreeSync(
  pid: number | undefined,
  platform: NodeJS.Platform = defaultPlatform(),
): void {
  if (pid === undefined || pid <= 0) return;
  if (platform === "win32") {
    const killDirect = () => {
      try {
        NodeProcess.kill(pid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    };
    try {
      const killer = NodeChildProcess.spawn(
        windowsSystem32Path(NodeProcess.env, "taskkill.exe"),
        ["/pid", String(pid), "/T", "/F"],
        {
          windowsHide: true,
          stdio: "ignore",
        },
      );
      killer.once("error", killDirect);
      killer.unref();
    } catch {
      killDirect();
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
