import * as NodeServices from "@effect/platform-node/NodeServices";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopRendererHistory from "./DesktopRendererHistory.ts";

function makeFakeWebContents(id: number, pid: number) {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  return {
    id,
    isDestroyed: () => false,
    getOSProcessId: () => pid,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, listener);
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, listener);
    },
    removeListener: (event: string) => {
      listeners.delete(event);
    },
    emit: (event: string, ...args: unknown[]) => listeners.get(event)?.(...args),
  };
}

describe("DesktopRendererHistory", () => {
  it.effect("defers log writer creation until first write and batches queued records", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = isNonSystemWindowsDrivePath(import.meta.dirname)
        ? path.resolve(import.meta.dirname, "../../node_modules/.cache")
        : undefined;
      if (tempRoot !== undefined) yield* realFs.makeDirectory(tempRoot, { recursive: true });
      const baseDir = yield* realFs.makeTempDirectoryScoped({
        prefix: "che-renderer-history-",
        ...(tempRoot === undefined ? {} : { directory: tempRoot }),
      });
      const logDir = path.join(baseDir, "userdata", "logs");
      const logFile = path.join(logDir, "renderer-history.ndjson");

      let mkdirCalls = 0;
      const writeChunks: string[] = [];
      const wrappedFs: FileSystem.FileSystem = {
        ...realFs,
        makeDirectory: (dir, options) => {
          if (dir === logDir) mkdirCalls += 1;
          return realFs.makeDirectory(dir, options);
        },
        writeFile: (filePath, data, options) => {
          if (filePath === logFile) {
            writeChunks.push(new TextDecoder().decode(data));
          }
          return realFs.writeFile(filePath, data, options);
        },
      };

      const envLayer = DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/dist-electron",
        homeDirectory: baseDir,
        platform: "win32",
        processArch: "x64",
        appVersion: "1.0.0",
        appPath: "/repo",
        isPackaged: false,
        resourcesPath: "/repo/resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ CHECODE_HOME: baseDir })),
        ),
      );
      const historyLayer = DesktopRendererHistory.layer.pipe(
        Layer.provide(Layer.mergeAll(envLayer, Layer.succeed(FileSystem.FileSystem, wrappedFs))),
      );

      yield* Effect.gen(function* () {
        const history = yield* DesktopRendererHistory.DesktopRendererHistory;
        // Layer construction must not eagerly open or create the rotating log directory.
        assert.equal(mkdirCalls, 0);
        assert.isFalse(yield* realFs.exists(logFile));

        // Burst 10 registrations synchronously before yielding so Queue.takeBetween batches them.
        const contents = Array.from({ length: 10 }, (_, index) =>
          makeFakeWebContents(100 + index, 2000 + index),
        );
        for (const wc of contents) {
          yield* history.register(wc as unknown as Electron.WebContents, {
            surface: "preview",
            tabId: `tab-${wc.id}`,
          });
        }
        yield* history.shutdown;
      }).pipe(Effect.scoped, Effect.provide(historyLayer));

      const raw = yield* realFs.readFileString(logFile);
      const lines = raw.trim().split("\n");
      assert.equal(lines.length, 10);
      // All 10 records should flush in far fewer than 10 individual writeFile syscalls.
      assert.isBelow(writeChunks.length, 10);
      for (const line of lines) {
        const parsed = JSON.parse(line) as { event: string; surface: string };
        assert.equal(parsed.event, "created");
        assert.equal(parsed.surface, "preview");
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
