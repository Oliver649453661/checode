// @effect-diagnostics nodeBuiltinImport:off -- Streaming archive I/O belongs to the Node installer.
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";
import { LifecycleError } from "./Types.ts";

export const MAX_ARCHIVE_ENTRIES = 10_000;

export function validateArchiveEntryPath(rawEntryName: string): void {
  if (rawEntryName.length === 0 || rawEntryName.includes("\0")) {
    throw new LifecycleError("verify", "Archive contains empty or NUL-byte entry path.");
  }
  const normalized = rawEntryName.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new LifecycleError("verify", `Refusing absolute path in archive: ${rawEntryName}`);
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      throw new LifecycleError("verify", `Refusing path traversal in archive: ${rawEntryName}`);
    }
  }
  if (segments.length > 32) {
    throw new LifecycleError(
      "verify",
      `Archive directory nesting exceeds safety limit: ${rawEntryName}`,
    );
  }
}

/** Only publish the staging directory after all entries and outstanding file writes have settled. */
export async function extractTarGz(
  file: string,
  destination: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<void> {
  const { Unpack } = await import("tar");
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let failure: Error | undefined;
  let entries = 0;
  let fileBytes = 0;
  const fail = (error: Error) => {
    failure ??= error;
    stop.abort();
  };
  const countEntry = () => {
    if (++entries > MAX_ARCHIVE_ENTRIES) {
      fail(new LifecycleError("verify", "Archive entry count exceeds the installation limit."));
    }
  };
  const unpack = new Unpack({
    cwd: destination,
    strict: true,
    preserveOwner: false,
    maxDepth: 32,
    filter(name, entry) {
      if (failure) return false;
      countEntry();
      try {
        validateArchiveEntryPath(name);
        if (!("type" in entry) || !["File", "OldFile", "Directory"].includes(entry.type)) {
          throw new LifecycleError("verify", `Refusing unsafe tar entry type: ${name}`);
        }
        fileBytes += entry.size;
        if (fileBytes > maxBytes)
          throw new LifecycleError("verify", "Archive exceeds cap on extracted bytes.");
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
      return !failure;
    },
  });
  unpack.on("error", fail);
  unpack.on("meta", countEntry);
  unpack.on("ignoredEntry", () => fail(new LifecycleError("verify", "Unsupported archive entry.")));
  const closed = new Promise<void>((resolve) => {
    unpack.once("close", resolve);
    unpack.once("abort", resolve);
  });
  try {
    await NodeStreamPromises.pipeline(
      NodeFS.createReadStream(file),
      NodeZlib.createGunzip(),
      async (chunks) => {
        let expanded = 0;
        for await (const chunk of chunks) {
          expanded += chunk.length;
          if (expanded > maxBytes + 1024 * 1024) {
            throw new LifecycleError("verify", "Archive exceeds cap on decompressed bytes.");
          }
          if (!unpack.write(chunk))
            await NodeEvents.EventEmitter.once(unpack, "drain", { signal: active });
        }
      },
      { signal: active },
    );
  } catch (error) {
    if (signal?.aborted) throw new LifecycleError("cancelled", "Installation cancelled.");
    throw failure ?? error;
  } finally {
    unpack.end();
    await closed;
  }
  if (failure) throw failure;
}

/** Stream-decompresses a `.br` binary payload with a strict uncompressed byte cap. */
export async function decompressBrotliFile(
  sourcePath: string,
  destinationPath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new LifecycleError("cancelled", "Installation cancelled.");
  const stop = new AbortController();
  const active = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let failure: Error | undefined;
  const output = NodeFS.createWriteStream(destinationPath, { highWaterMark: 1024 * 1024 });
  const closed = new Promise<void>((resolve) => {
    output.once("close", resolve);
  });
  try {
    await NodeStreamPromises.pipeline(
      NodeFS.createReadStream(sourcePath, { highWaterMark: 1024 * 1024 }),
      NodeZlib.createBrotliDecompress({ chunkSize: 256 * 1024 }),
      async function* (chunks: AsyncIterable<Buffer>) {
        let expanded = 0;
        for await (const chunk of chunks) {
          expanded += chunk.length;
          if (expanded > maxBytes) {
            failure = new LifecycleError("verify", "Brotli binary exceeds cap on extracted bytes.");
            stop.abort();
            throw failure;
          }
          yield chunk;
        }
      },
      output,
      { signal: active },
    );
  } catch (error) {
    if (!output.closed) {
      output.destroy();
      await closed;
    }
    if (signal?.aborted) throw new LifecycleError("cancelled", "Installation cancelled.");
    throw failure ?? error;
  }
  if (!output.closed) await closed;
  if (failure) throw failure;
}
