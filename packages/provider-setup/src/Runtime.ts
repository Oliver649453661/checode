// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off -- Spawn timeout guard for non-Effect CLI probe/extract calls.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import { killProcessTreeSync, spawnCli } from "@cheche/shared/SpawnCli";
import type { LifecycleRuntime, SetupFs, SpawnInput, SpawnResult } from "./Types.ts";

/** Injectable fs surface (writes go strictly under the CheCode data root). */
export function createNodeFs(): SetupFs {
  return {
    isFile: (targetPath) => {
      try {
        return NodeFS.statSync(targetPath).isFile();
      } catch {
        return false;
      }
    },
    readDir: (targetPath) => {
      try {
        return NodeFS.readdirSync(targetPath);
      } catch {
        return [];
      }
    },
    readTextFile: (targetPath) => {
      try {
        return NodeFS.readFileSync(targetPath, "utf8");
      } catch {
        return undefined;
      }
    },
    mkdir: (targetPath) => NodeFS.mkdirSync(targetPath, { recursive: true }),
    writeFile: (targetPath, data) => NodeFS.writeFileSync(targetPath, data),
    appendFile: (targetPath, data) => NodeFS.appendFileSync(targetPath, data),
    chmod: (targetPath, mode) => {
      try {
        NodeFS.chmodSync(targetPath, mode);
      } catch {}
    },
    writeStream: (targetPath) => {
      const stream = NodeFS.createWriteStream(targetPath, { highWaterMark: 4 * 1024 * 1024 });
      let failure: Error | undefined;
      stream.on("error", (error) => {
        failure = error;
      });
      return {
        write: (chunk) =>
          new Promise<void>((resolve, reject) => {
            if (failure !== undefined) {
              reject(failure);
              return;
            }
            if (stream.write(chunk)) resolve();
            else stream.once("drain", () => resolve());
          }),
        end: () =>
          new Promise<void>((resolve, reject) => {
            stream.end(() => {
              if (failure !== undefined) reject(failure);
              else resolve();
            });
          }),
      };
    },
    fileSize: (targetPath) => {
      try {
        return NodeFS.statSync(targetPath).size;
      } catch {
        return undefined;
      }
    },
    remove: (targetPath) => NodeFS.rmSync(targetPath, { recursive: true, force: true }),
  };
}

const OUTPUT_CAP = 1024 * 1024;

function nodeSpawnAdapter(input: SpawnInput): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const child = spawnCli(input.command, input.args, {
      env: input.env,
      cwd: input.cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let timedOut = false;
    const timer =
      input.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            killProcessTreeSync(child.pid);
          }, input.timeoutMs);
    let stdout = "";
    let stderr = "";
    const cap = (current: string, chunk: string) =>
      current.length < OUTPUT_CAP ? current + chunk : current;
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout = cap(stdout, chunk);
      input.onStdout?.(chunk);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr = cap(stderr, chunk);
      input.onStderr?.(chunk);
    });
    child.on("error", () => {
      if (timer !== undefined) clearTimeout(timer);
      resolve({ exitCode: null, timedOut, stdout, stderr });
    });
    child.on("close", (code) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve({ exitCode: code, timedOut, stdout, stderr });
    });
  });
}

export function createNodeRuntime(): LifecycleRuntime {
  return {
    fs: createNodeFs(),
    fetch,
    spawn: nodeSpawnAdapter,
    hashFile: (targetPath, algorithm) =>
      new Promise((resolve, reject) => {
        const hash = NodeCrypto.createHash(algorithm);
        const stream = NodeFS.createReadStream(targetPath);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("error", reject);
        stream.on("end", () => resolve(hash.digest("hex")));
      }),
  };
}
