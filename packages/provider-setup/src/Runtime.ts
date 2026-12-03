// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics globalTimers:off -- Spawn timeout guard for non-Effect CLI probe/extract calls.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeStreamPromises from "node:stream/promises";
import { killProcessTreeSync, spawnCli } from "@cheche/shared/SpawnCli";
import { decompressBrotliFile, extractTarGz } from "./Archive.ts";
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
    exists: (targetPath) => {
      try {
        NodeFS.lstatSync(targetPath);
        return true;
      } catch {
        return false;
      }
    },
    isSymbolicLink: (targetPath) => {
      try {
        return NodeFS.lstatSync(targetPath).isSymbolicLink();
      } catch {
        return false;
      }
    },
    readLink: (targetPath) => {
      try {
        return NodeFS.readlinkSync(targetPath, "utf8");
      } catch {
        return undefined;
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
    readBytes: (targetPath) => NodeFS.promises.readFile(targetPath),
    readRange: async (targetPath, offset, length) => {
      if (length <= 0) return new Uint8Array(0);
      const handle = await NodeFS.promises.open(targetPath, "r");
      try {
        const buffer = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return filled === length ? buffer : buffer.subarray(0, filled);
      } finally {
        await handle.close();
      }
    },
    mkdir: (targetPath) => NodeFS.mkdirSync(targetPath, { recursive: true }),
    writeFile: (targetPath, data) => NodeFS.writeFileSync(targetPath, data),
    exclusiveCreateFile: (targetPath, data) => {
      try {
        NodeFS.writeFileSync(targetPath, data, { flag: "wx", mode: 0o600 });
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") {
          return false;
        }
        throw error;
      }
    },
    rename: (fromPath, toPath) => NodeFS.renameSync(fromPath, toPath),
    copyFile: (fromPath, toPath) => NodeFS.copyFileSync(fromPath, toPath),
    appendFile: (targetPath, data) => NodeFS.appendFileSync(targetPath, data),
    chmod: (targetPath, mode) => {
      try {
        NodeFS.chmodSync(targetPath, mode);
      } catch {}
    },
    writeStream: (targetPath) => {
      const stream = NodeFS.createWriteStream(targetPath, { highWaterMark: 4 * 1024 * 1024 });
      const closed = NodeStreamPromises.finished(stream, { cleanup: true });
      // An open or write error can arrive before the caller reaches end().
      let streamError: unknown;
      void closed.catch((error: unknown) => {
        streamError = error;
      });
      return {
        write: (chunk) => {
          if (streamError !== undefined) return Promise.reject(streamError);
          if (stream.write(chunk)) return Promise.resolve();
          return new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              stream.off("error", onError);
              stream.off("close", onClose);
              resolve();
            };
            const onError = (error: Error) => {
              stream.off("drain", onDrain);
              stream.off("close", onClose);
              reject(error);
            };
            const onClose = () => {
              stream.off("drain", onDrain);
              stream.off("error", onError);
              if (streamError !== undefined) reject(streamError);
              else resolve();
            };
            stream.once("drain", onDrain);
            stream.once("error", onError);
            stream.once("close", onClose);
          });
        },
        end: () => {
          stream.end();
          return closed;
        },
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
  if (input.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      timedOut: false,
      aborted: true,
      stdout: "",
      stderr: "",
    });
  }
  return new Promise((resolve) => {
    const child = spawnCli(input.command, input.args, {
      env: input.env,
      cwd: input.cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let timedOut = false;
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      killProcessTreeSync(child.pid);
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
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
    const finish = (exitCode: number | null) => {
      if (timer !== undefined) clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, timedOut, aborted, stdout, stderr });
    };
    child.on("error", () => finish(null));
    child.on("close", (code) => finish(code));
  });
}

export function createNodeRuntime(): LifecycleRuntime {
  return {
    fs: createNodeFs(),
    fetch,
    spawn: nodeSpawnAdapter,
    extractTarGz,
    decompressBrotliFile,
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
