import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

export interface DesktopIconPaths {
  readonly ico: Option.Option<string>;
  readonly icns: Option.Option<string>;
  readonly png: Option.Option<string>;
}

export class DesktopAssetProbeError extends Schema.TaggedError<DesktopAssetProbeError>()(
  "DesktopAssetProbeError",
  {
    fileName: Schema.String,
    candidatePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to probe desktop asset "${this.fileName}" at ${this.candidatePath}.`;
  }
}

export class DesktopAssets extends Context.Service<
  DesktopAssets,
  {
    readonly iconPaths: Effect.Effect<DesktopIconPaths>;
    readonly resolveTrayIconPath?: Effect.Effect<Option.Option<string>>;
    readonly resolveResourcePath: (
      fileName: string,
    ) => Effect.Effect<Option.Option<string>, DesktopAssetProbeError>;
  }
>()("@cheche/desktop/app/DesktopAssets") {}

const resolveResourcePath = Effect.fn("desktop.assets.resolveResourcePath")(function* (
  fileName: string,
): Effect.fn.Return<
  Option.Option<string>,
  DesktopAssetProbeError,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const candidates = environment.resolveResourcePathCandidates(fileName);
  for (const candidate of candidates) {
    const exists = yield* fileSystem
      .exists(candidate)
      .pipe(
        Effect.mapError(
          (cause) => new DesktopAssetProbeError({ fileName, candidatePath: candidate, cause }),
        ),
      );
    if (exists) {
      return Option.some(candidate);
    }
  }
  return Option.none<string>();
});

const sourceTreeIconFileNames = {
  dev: {
    ico: "blueprint-windows.ico",
    macPng: "blueprint-macos-1024.png",
    universalPng: "blueprint-universal-1024.png",
  },
  prod: {
    ico: "che-black-windows.ico",
    macPng: "black-macos-1024.png",
    universalPng: "black-universal-1024.png",
  },
} as const;

function resolveSourceTreeIconPath(
  environment: DesktopEnvironment.DesktopEnvironment["Service"],
  ext: keyof DesktopIconPaths,
): string | undefined {
  if (environment.isPackaged || ext === "icns") return undefined;
  const brand = environment.isDevelopment ? "dev" : "prod";
  const fileNames = sourceTreeIconFileNames[brand];
  const fileName =
    ext === "ico"
      ? fileNames.ico
      : environment.platform === "darwin"
        ? fileNames.macPng
        : fileNames.universalPng;
  return environment.path.join(environment.rootDir, "assets", brand, fileName);
}

const resolveIconPath = Effect.fn("desktop.assets.resolveIconPath")(function* (
  ext: keyof DesktopIconPaths,
): Effect.fn.Return<
  Option.Option<string>,
  DesktopAssetProbeError,
  FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const sourceTreeIconPath = resolveSourceTreeIconPath(environment, ext);
  if (sourceTreeIconPath !== undefined) {
    const sourceTreeIconExists = yield* fileSystem.exists(sourceTreeIconPath).pipe(
      Effect.mapError(
        (cause) =>
          new DesktopAssetProbeError({
            fileName: `icon.${ext}`,
            candidatePath: sourceTreeIconPath,
            cause,
          }),
      ),
    );
    if (sourceTreeIconExists) {
      return Option.some(sourceTreeIconPath);
    }
  }

  return yield* resolveResourcePath(`icon.${ext}`);
});

const isAsarInternalPath = (filePath: string): boolean =>
  /[\\/]app\.asar(?:[\\/]|$)/i.test(filePath) && !/app\.asar\.unpacked/i.test(filePath);

const trayIconStamp = (appVersion: string, byteSize: number, sourcePath: string): string =>
  `${appVersion}\n${byteSize}\n${sourcePath}`;

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const context = yield* Effect.context<
    FileSystem.FileSystem | DesktopEnvironment.DesktopEnvironment
  >();
  const [ico, icns, png] = yield* Effect.all(
    [
      environment.platform === "win32" ? resolveIconPath("ico") : Effect.succeedNone,
      Effect.succeedNone,
      environment.platform !== "win32" ? resolveIconPath("png") : Effect.succeedNone,
    ] as const,
    { concurrency: "unbounded" },
  );
  const iconPaths = { ico, icns, png } satisfies DesktopIconPaths;

  const resolveTrayIconPath = yield* Effect.cached(
    Effect.gen(function* () {
      if (Option.isNone(ico)) return Option.none<string>();
      if (environment.platform !== "win32" || !isAsarInternalPath(ico.value)) {
        return ico;
      }
      const extractedPath = environment.path.join(environment.stateDir, "tray-icon.ico");
      const stampPath = `${extractedPath}.meta`;
      const [sourceStat, extractedStat, existingStamp] = yield* Effect.all(
        [
          fileSystem.stat(ico.value),
          fileSystem.stat(extractedPath).pipe(Effect.option),
          fileSystem.readFileString(stampPath).pipe(Effect.option),
        ],
        { concurrency: "unbounded" },
      );
      const sourceSize = Number(sourceStat.size);
      const expectedStamp = trayIconStamp(environment.appVersion, sourceSize, ico.value);
      if (
        Option.isSome(extractedStat) &&
        Number(extractedStat.value.size) === sourceSize &&
        Option.isSome(existingStamp) &&
        existingStamp.value.trim() === expectedStamp
      ) {
        return Option.some(extractedPath);
      }
      const iconBytes = yield* fileSystem.readFile(ico.value);
      yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
      yield* fileSystem.writeFile(extractedPath, iconBytes);
      yield* fileSystem.writeFileString(
        stampPath,
        trayIconStamp(environment.appVersion, iconBytes.byteLength, ico.value),
      );
      return Option.some(extractedPath);
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not prepare Windows tray icon", { error }).pipe(
          Effect.as(Option.none<string>()),
        ),
      ),
    ),
  );

  return DesktopAssets.of({
    iconPaths: Effect.succeed(iconPaths),
    resolveTrayIconPath,
    resolveResourcePath: Effect.fn("desktop.assets.resolveResourcePath.scoped")(
      function* (fileName) {
        return yield* resolveResourcePath(fileName).pipe(Effect.provide(context));
      },
    ),
  });
});

export const layer = Layer.effect(DesktopAssets, make);
