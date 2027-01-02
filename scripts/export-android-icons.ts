#!/usr/bin/env node

// Android masks the center 72dp of 108dp. Keep the desktop mark separate from its tile.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import sharp, { type OverlayOptions, type Sharp } from "sharp";

type IconVariant = "dev" | "nightly" | "prod";

const ADAPTIVE_CANVAS = 432;
const TEXT = { x: 15.53, y: 37, width: 94.5, height: 57 };
const WORDMARK_FRACTION = 0.48;
const COMPOSER_CANVAS_PT = 1024;
const SVG_DENSITY = 300;
const OUTPUT_DIRECTORY = "apps/mobile/assets";
const NITRO = "apps/mobile-nitro/android/app/src/main/res/drawable-nodpi";

export class AndroidIconRenderError extends Schema.TaggedError<AndroidIconRenderError>()(
  "AndroidIconRenderError",
  { layer: Schema.String, cause: Schema.Defect() },
) {}

const wordmarkTransform = (size: number) => {
  const scale = (size * WORDMARK_FRACTION) / TEXT.width;
  const tx = (size - TEXT.width * scale) / 2 - TEXT.x * scale;
  const ty = (size - TEXT.height * scale) / 2 - TEXT.y * scale;
  return `translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${scale.toFixed(4)})`;
};

const canvasSvg = (size: number, inner: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none">${inner}</svg>`;

// Remove the iOS 10pt corner clip; Android's own mask needs full bleed.
const fullBleed = (svg: string) =>
  svg.replace(/<rect width="128" height="128" rx="10"\/>/, '<rect width="128" height="128"/>');

const renderPng = (layer: string, image: () => Sharp) =>
  Effect.tryPromise({
    try: () => image().png().toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer, cause }),
  });
const rasterize = (layer: string, svg: string, width: number, height = width) =>
  renderPng(layer, () => sharp(Buffer.from(svg), { density: SVG_DENSITY }).resize(width, height));
const composite = (layer: string, base: Buffer, overlays: OverlayOptions[]) =>
  renderPng(layer, () => sharp(base).composite(overlays));

const readLayerSource = Effect.fn("androidIcons.readLayerSource")(function* (
  repositoryRoot: string,
  variant: IconVariant,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(
    path.join(repositoryRoot, "assets", variant, "app-icon.icon", "Assets", file),
  );
});

const productionLayers = Effect.fn("androidIcons.productionLayers")(function* (root: string) {
  const source = yield* readLayerSource(root, "prod", "checode.svg");
  // The two outline rectangles belong to the desktop tile. Android supplies its own edge.
  const parts = source.match(
    /(<defs>[\s\S]*?<\/defs>)\s*<g clip-path="url\(#sq\)">([\s\S]*?)<\/g>([\s\S]+<\/g>)\s*<rect[^>]+stroke=/,
  );
  if (!parts?.[2] || !parts[3]?.includes("url(#gc)")) {
    return yield* new AndroidIconRenderError({
      layer: "checode.svg",
      cause: "Expected the CheCode tile and C layers",
    });
  }
  const [, defs, tile, mark] = parts;
  const render = (name: string, body: string, width: number) =>
    rasterize(
      name,
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width}" viewBox="0 0 100 100" fill="none">${defs}${body}</svg>`,
      width,
    );
  // Keep the mark and its shadow within the 66dp safe circle on the 108dp canvas.
  const inset = (body: string) => `<g transform="translate(11 11) scale(.78)">${body}</g>`;
  const foreground = inset(mark);
  const mask = inset('<rect width="100" height="100" fill="white" clip-path="url(#gc)"/>');
  return {
    foreground: yield* render("foreground", foreground, ADAPTIVE_CANVAS),
    background: yield* render("background", tile, ADAPTIVE_CANVAS),
    nitro: yield* render("nitro", foreground, 1024),
    monochrome: yield* render("monochrome", mask, ADAPTIVE_CANVAS),
  };
});

const renderDevelopmentBackground = Effect.fn("androidIcons.renderDevelopmentBackground")(
  function* (repositoryRoot: string, size: number) {
    const annotations = yield* readLayerSource(repositoryRoot, "dev", "annotations.svg");
    const defs = annotations.match(/<defs>[\s\S]*?<\/defs>/)?.[0] ?? "";
    const body = annotations.replace(/^[\s\S]*?<\/defs>/, "").replace(/<\/svg>\s*$/, "");
    const paper = yield* readLayerSource(repositoryRoot, "dev", "background.svg");
    const background = yield* rasterize("dev-background", fullBleed(paper), size);
    const overlay = yield* rasterize(
      "dev-annotations",
      canvasSvg(size, `${defs}<g transform="${wordmarkTransform(size)}">${body}</g>`),
      size,
    );
    return yield* composite("dev-background", background, [{ input: overlay }]);
  },
);

const renderNightlyBackground = Effect.fn("androidIcons.renderNightlyBackground")(function* (
  repositoryRoot: string,
  size: number,
) {
  // Keep the preview sky and both cloud placements independent of the production tile.
  const clouds = [
    { file: "cloud-lower-left.svg", scale: 25, translation: [-309.6375, 268.66077693836917] },
    {
      file: "cloud-upper-right.svg",
      scale: 15,
      translation: [387.9605131881942, -134.30064713259117],
    },
  ] as const;
  const k = size / COMPOSER_CANVAS_PT;
  const overlays = yield* Effect.forEach(clouds, (cloud) =>
    Effect.gen(function* () {
      const width = Math.round(64 * cloud.scale * k);
      const height = Math.round(32 * cloud.scale * k);
      const left = Math.round((COMPOSER_CANVAS_PT / 2 + cloud.translation[0]) * k - width / 2);
      const top = Math.round((COMPOSER_CANVAS_PT / 2 + cloud.translation[1]) * k - height / 2);
      const source = yield* readLayerSource(repositoryRoot, "nightly", cloud.file);
      const png = yield* rasterize(
        cloud.file,
        source.replace(/ filter="url\(#soft\)"/, ""),
        width,
        height,
      );
      const x0 = Math.max(0, left);
      const y0 = Math.max(0, top);
      const x1 = Math.min(size, left + width);
      const y1 = Math.min(size, top + height);
      const clipped = yield* renderPng(cloud.file, () =>
        sharp(png).extract({ left: x0 - left, top: y0 - top, width: x1 - x0, height: y1 - y0 }),
      );
      return { input: clipped, left: x0, top: y0 };
    }),
  );
  const sky = yield* readLayerSource(repositoryRoot, "nightly", "background.svg");
  const background = yield* rasterize("nightly-background", fullBleed(sky), size);
  return yield* composite("nightly-background", background, overlays);
});

const exportAndroidIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const { foreground, background, nitro, monochrome } = yield* productionLayers(repositoryRoot);
  const text = yield* readLayerSource(repositoryRoot, "prod", "text.svg");
  const paths = (text.match(/<path[^>]*\/>/g) ?? []).join("");
  const white = canvasSvg(
    ADAPTIVE_CANVAS,
    `<g transform="${wordmarkTransform(ADAPTIVE_CANVAS)}">${paths}</g>`,
  );
  const outputs = [
    [
      OUTPUT_DIRECTORY,
      "android-icon-foreground.png",
      yield* rasterize("white", white, ADAPTIVE_CANVAS),
    ],
    [OUTPUT_DIRECTORY, "android-icon-mark.png", monochrome],
    [OUTPUT_DIRECTORY, "android-icon-foreground-prod.png", foreground],
    [OUTPUT_DIRECTORY, "android-icon-background.png", background],
    [
      OUTPUT_DIRECTORY,
      "android-icon-background-dev.png",
      yield* renderDevelopmentBackground(repositoryRoot, ADAPTIVE_CANVAS),
    ],
    [
      OUTPUT_DIRECTORY,
      "android-icon-background-nightly.png",
      yield* renderNightlyBackground(repositoryRoot, ADAPTIVE_CANVAS),
    ],
    [NITRO, "ic_launcher_foreground.png", foreground],
    [NITRO, "ic_launcher_background.png", background],
    [NITRO, "ic_launcher_monochrome.png", monochrome],
    ["apps/mobile-nitro/ios/ReactNitro/AppIcon.icon/Assets", "checode.png", nitro],
  ] as const;
  for (const [folder, name, contents] of outputs) {
    yield* fs.writeFile(path.join(repositoryRoot, folder, name), contents);
    yield* Console.log(`wrote ${folder}/${name}`);
  }
});

if (import.meta.main) {
  exportAndroidIcons.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
