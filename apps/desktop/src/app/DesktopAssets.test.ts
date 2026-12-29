import * as NodeServices from "@effect/platform-node/NodeServices";
import { isNonSystemWindowsDrivePath } from "@cheche/shared/DataHome";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopAssets from "./DesktopAssets.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const makePackagedWinAssetsTest = (input: {
  readonly baseDir: string;
  readonly asarIcoPath: string;
  readonly appVersion: string;
  readonly onReadFile?: (path: string) => void;
}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const wrappedFs: FileSystem.FileSystem = {
        ...realFs,
        readFile: (filePath) => {
          input.onReadFile?.(filePath);
          return realFs.readFile(filePath);
        },
      };
      const fsLayer = Layer.succeed(FileSystem.FileSystem, wrappedFs);
      const envLayer = DesktopEnvironment.layer({
        dirname: `${input.baseDir}/app.asar/dist-electron`,
        homeDirectory: input.baseDir,
        platform: "win32",
        processArch: "x64",
        appVersion: input.appVersion,
        appPath: `${input.baseDir}/app.asar`,
        isPackaged: true,
        resourcesPath: `${input.baseDir}/app.asar`,
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeServices.layer,
            DesktopConfig.layerTest({ CHECODE_HOME: input.baseDir }),
          ),
        ),
      );
      return DesktopAssets.layer.pipe(Layer.provideMerge(envLayer), Layer.provideMerge(fsLayer));
    }),
  ).pipe(Layer.provide(NodeServices.layer));

describe("DesktopAssets.resolveTrayIconPath", () => {
  it.effect(
    "caches Windows ASAR tray icon extraction by appVersion and size, skipping byte reads on warm launch",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = isNonSystemWindowsDrivePath(import.meta.dirname)
          ? path.resolve(import.meta.dirname, "../../node_modules/.cache")
          : undefined;
        if (tempRoot !== undefined) yield* fs.makeDirectory(tempRoot, { recursive: true });
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "che-assets-test-",
          ...(tempRoot === undefined ? {} : { directory: tempRoot }),
        });
        const asarIcoPath = path.join(baseDir, "app.asar", "resources", "icon.ico");
        yield* fs.makeDirectory(path.dirname(asarIcoPath), { recursive: true });
        const iconBytes = new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0]);
        yield* fs.writeFile(asarIcoPath, iconBytes);

        // Cold launch extracts icon and writes stamp.
        const coldReads: string[] = [];
        const extracted1 = yield* Effect.gen(function* () {
          const assets = yield* DesktopAssets.DesktopAssets;
          return yield* assets.resolveTrayIconPath!;
        }).pipe(
          Effect.provide(
            makePackagedWinAssetsTest({
              baseDir,
              asarIcoPath,
              appVersion: "1.0.0",
              onReadFile: (filePath) => coldReads.push(filePath),
            }),
          ),
        );
        assert(Option.isSome(extracted1));
        const extractedPath = extracted1.value;
        assert.equal(coldReads.filter((p) => p === asarIcoPath).length, 1);

        // Warm launch with matching appVersion and byte size skips readFile completely.
        const warmReads: string[] = [];
        const extracted2 = yield* Effect.gen(function* () {
          const assets = yield* DesktopAssets.DesktopAssets;
          return yield* assets.resolveTrayIconPath!;
        }).pipe(
          Effect.provide(
            makePackagedWinAssetsTest({
              baseDir,
              asarIcoPath,
              appVersion: "1.0.0",
              onReadFile: (filePath) => warmReads.push(filePath),
            }),
          ),
        );
        assert.deepEqual(extracted2, extracted1);
        assert.deepEqual(warmReads, []);

        // Version bump triggers re-extraction.
        const upgradeReads: string[] = [];
        const updatedIconBytes = new Uint8Array([...iconBytes, 9, 9]);
        yield* fs.writeFile(asarIcoPath, updatedIconBytes);
        const extracted3 = yield* Effect.gen(function* () {
          const assets = yield* DesktopAssets.DesktopAssets;
          return yield* assets.resolveTrayIconPath!;
        }).pipe(
          Effect.provide(
            makePackagedWinAssetsTest({
              baseDir,
              asarIcoPath,
              appVersion: "1.0.1",
              onReadFile: (filePath) => upgradeReads.push(filePath),
            }),
          ),
        );
        assert.deepEqual(extracted3, extracted1);
        assert.equal(upgradeReads.filter((p) => p === asarIcoPath).length, 1);
        const onDisk = yield* fs.readFile(extractedPath);
        assert.deepEqual(onDisk, updatedIconBytes);

        // Truncated/corrupted extracted icon triggers re-extraction even on same appVersion.
        yield* fs.writeFile(extractedPath, new Uint8Array([1, 2]));
        const repairReads: string[] = [];
        yield* Effect.gen(function* () {
          const assets = yield* DesktopAssets.DesktopAssets;
          return yield* assets.resolveTrayIconPath!;
        }).pipe(
          Effect.provide(
            makePackagedWinAssetsTest({
              baseDir,
              asarIcoPath,
              appVersion: "1.0.1",
              onReadFile: (filePath) => repairReads.push(filePath),
            }),
          ),
        );
        assert.equal(repairReads.filter((p) => p === asarIcoPath).length, 1);
        assert.deepEqual(yield* fs.readFile(extractedPath), updatedIconBytes);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
