import { memo } from "react";
import { Image } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";

import { decodeDataImageUri, decodeInlineSvgDataUrl, isInlineSvgDataUrl } from "./dataImageUri.ts";
import { rasterizeSvg } from "./uikit.ts";

interface LoaderEntry {
  readonly loader: ImageLoader;
  bytes: number;
  loading: boolean;
}

// Nitro's Image takes no URL, only bytes or bundled images, so remote and data URLs are loaded here.
// One loader per URL: rows that scroll back in reuse it, and native code caches its decode.
const loaders = new Map<string, LoaderEntry>();
const svgLoaders = new Map<string, LoaderEntry>();
const MAX_LOADERS = 300;
const MAX_LOADER_BYTES = 32 * 1024 * 1024;
const MAX_SVG_LOADERS = 100;
const MAX_SVG_LOADER_BYTES = 24 * 1024 * 1024;
// Enough for a full-width inline embed at 3x without blowing memory.
const SVG_PIXEL_SIZE = 960;
const DECODED_IMAGE_BYTES = 256 * 1024;
const DECODED_SVG_BYTES = 1024 * 1024;
const MIN_EVICT_DISPOSE_MS = 1_000;

const pendingDispose: Array<{ readonly loader: ImageLoader; readonly evictedAt: number }> = [];
let disposeTimer: ReturnType<typeof setTimeout> | undefined;

function flushPendingDisposals() {
  disposeTimer = undefined;
  const now = performance.now();
  let nextDelay = Infinity;
  let writeIndex = 0;
  for (let index = 0; index < pendingDispose.length; index += 1) {
    const item = pendingDispose[index]!;
    const remaining = MIN_EVICT_DISPOSE_MS - (now - item.evictedAt);
    if (remaining <= 0) {
      item.loader.dispose();
    } else {
      pendingDispose[writeIndex] = item;
      writeIndex += 1;
      if (remaining < nextDelay) nextDelay = remaining;
    }
  }
  pendingDispose.length = writeIndex;
  if (writeIndex > 0) {
    disposeTimer = setTimeout(flushPendingDisposals, Math.max(1, Math.ceil(nextDelay)));
  }
}

/** Views scrolling off-screen may still bind the loader briefly before native release. */
function scheduleDispose(loader: ImageLoader) {
  pendingDispose.push({ loader, evictedAt: performance.now() });
  disposeTimer ??= setTimeout(flushPendingDisposals, MIN_EVICT_DISPOSE_MS);
}

function getCachedLoader(cache: Map<string, LoaderEntry>, key: string): ImageLoader | undefined {
  const cached = cache.get(key);
  if (cached === undefined) return undefined;
  cache.delete(key);
  cache.set(key, cached);
  return cached.loader;
}

function evictCache(
  cache: Map<string, LoaderEntry>,
  maxCount: number,
  maxBytes: number,
  keepKey?: string,
) {
  let totalBytes = 0;
  for (const entry of cache.values()) totalBytes += entry.bytes;
  for (const [key, entry] of cache) {
    if (cache.size <= maxCount && totalBytes <= maxBytes) break;
    if (key === keepKey || entry.loading) continue;
    cache.delete(key);
    totalBytes -= entry.bytes;
    scheduleDispose(entry.loader);
  }
}

const layoutBySize = new Map<
  number,
  { readonly width: number; readonly height: number; readonly overflow: "hidden" }
>();
const styleByRadius = new Map<number, { readonly cornerRadius: number }>();

function imageLayout(size: number) {
  let layout = layoutBySize.get(size);
  if (layout === undefined) {
    layout = { width: size, height: size, overflow: "hidden" };
    layoutBySize.set(size, layout);
  }
  return layout;
}

function imageStyle(radius: number) {
  let style = styleByRadius.get(radius);
  if (style === undefined) {
    style = { cornerRadius: radius };
    styleByRadius.set(radius, style);
  }
  return style;
}

export async function downloadImage(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
  return response.arrayBuffer();
}

export function imageLoaderFor(url: string): ImageLoader {
  const cached = getCachedLoader(loaders, url);
  if (cached !== undefined) return cached;
  evictCache(loaders, MAX_LOADERS - 1, MAX_LOADER_BYTES);
  const entry: LoaderEntry = {
    loader: new ImageLoader(
      async () => {
        entry.loading = true;
        try {
          let bytes: ArrayBuffer;
          if (/^data:/i.test(url)) {
            const decoded = decodeDataImageUri(url);
            if (decoded === null || decoded.byteLength === 0) {
              throw new Error("Invalid data image URI");
            }
            bytes = decoded;
          } else {
            bytes = await downloadImage(url);
          }
          entry.bytes = bytes.byteLength + DECODED_IMAGE_BYTES;
          return bytes;
        } finally {
          entry.loading = false;
          evictCache(loaders, MAX_LOADERS, MAX_LOADER_BYTES, url);
        }
      },
      { allowCaching: true },
    ),
    bytes: 0,
    loading: false,
  };
  loaders.set(url, entry);
  return entry.loader;
}

/** UIImage and Android BitmapFactory cannot decode SVG, so SVG sources are rasterized first. */
export function svgImageLoaderFor(url: string, pixelSize = SVG_PIXEL_SIZE): ImageLoader {
  const key = `${pixelSize}:${url}`;
  const cached = getCachedLoader(svgLoaders, key);
  if (cached !== undefined) return cached;
  evictCache(svgLoaders, MAX_SVG_LOADERS - 1, MAX_SVG_LOADER_BYTES);
  const entry: LoaderEntry = {
    loader: new ImageLoader(
      async () => {
        entry.loading = true;
        try {
          let png: ArrayBuffer;
          if (isInlineSvgDataUrl(url)) {
            const svg = decodeInlineSvgDataUrl(url);
            if (svg === null || svg.trim().length === 0) {
              throw new Error("Invalid inline SVG data URI");
            }
            png = await rasterizeSvg(svg, pixelSize);
          } else {
            const response = await fetch(url);
            if (!response.ok) throw new Error(`Image request failed with ${response.status}`);
            png = await rasterizeSvg(await response.text(), pixelSize);
          }
          entry.bytes = png.byteLength + DECODED_SVG_BYTES;
          return png;
        } finally {
          entry.loading = false;
          evictCache(svgLoaders, MAX_SVG_LOADERS, MAX_SVG_LOADER_BYTES, key);
        }
      },
      { allowCaching: true },
    ),
    bytes: 0,
    loading: false,
  };
  svgLoaders.set(key, entry);
  return entry.loader;
}

/** A remote image, e.g. an avatar, as a round square of `size`. */
export const RemoteImage = memo(function RemoteImage(props: {
  readonly url: string;
  readonly size: number;
  readonly cornerRadius?: number;
}) {
  return (
    <Image
      image={imageLoaderFor(props.url)}
      resizeMode="cover"
      layout={imageLayout(props.size)}
      style={imageStyle(props.cornerRadius ?? props.size / 2)}
    />
  );
});
