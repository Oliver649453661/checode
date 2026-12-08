import type { EnvironmentId, NotificationBadgeTone, ThreadId } from "@cheche/contracts";
import type { ClientSettings } from "@cheche/contracts/settings";
import { msg, type Msg } from "gt-react";

import completionUrl from "./assets/notification-completion.mp3";
import inputUrl from "./assets/notification-input.mp3";

export type { NotificationBadgeTone };

type NotificationMode = ClientSettings["notificationMode"];
export const NOTIFICATION_MODE_LABELS = {
  off: msg({ context: "notification setting, no notifications or sound" })`Off`,
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
} satisfies Record<NotificationMode, string | Msg>;

export function hasNotificationSound(mode: NotificationMode) {
  return mode === "sound" || mode === "notifications-and-sound";
}

export function hasDesktopNotifications(mode: NotificationMode) {
  return mode === "notifications" || mode === "notifications-and-sound";
}

const TAG_HASH_OFFSET_BASIS = 0xcbf29ce484222325n;
const TAG_HASH_PRIME = 0x100000001b3n;
const TAG_HASH_MASK = 0xffffffffffffffffn;

/** Windows drops toast notifications with the 73-character environment/thread tag. */
export function threadNotificationTag(environmentId: EnvironmentId, threadId: ThreadId): string {
  const key = `${environmentId}:${threadId}`;
  let hash = TAG_HASH_OFFSET_BASIS;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= BigInt(key.charCodeAt(index));
    hash = (hash * TAG_HASH_PRIME) & TAG_HASH_MASK;
  }
  return hash.toString(16).padStart(16, "0");
}

interface SealPalette {
  readonly start: string;
  readonly mid: string;
  readonly end: string;
  readonly sheen: string;
  readonly shadow: string;
  readonly ringKeyline: string;
  readonly glyphShadow: string;
}

const SEAL_PALETTES: Record<NotificationBadgeTone, SealPalette> = {
  completion: {
    start: "#6B8AF2",
    mid: "#8370EC",
    end: "#9D66E4",
    sheen: "rgba(199, 216, 255, 0.44)",
    shadow: "rgba(63, 52, 112, 0.28)",
    ringKeyline: "rgba(92, 80, 156, 0.22)",
    glyphShadow: "rgba(38, 26, 82, 0.22)",
  },
  attention: {
    start: "#F3A652",
    mid: "#E57D44",
    end: "#CF5D4E",
    sheen: "rgba(254, 240, 199, 0.44)",
    shadow: "rgba(110, 56, 44, 0.26)",
    ringKeyline: "rgba(150, 88, 66, 0.22)",
    glyphShadow: "rgba(92, 40, 28, 0.22)",
  },
  failed: {
    start: "#E35F8A",
    mid: "#CB416E",
    end: "#B02E59",
    sheen: "rgba(255, 209, 226, 0.40)",
    shadow: "rgba(104, 34, 62, 0.28)",
    ringKeyline: "rgba(142, 56, 88, 0.24)",
    glyphShadow: "rgba(78, 20, 44, 0.24)",
  },
};

export function resolveNotificationBadgeTone(
  tones: Iterable<NotificationBadgeTone>,
): NotificationBadgeTone {
  let resolved: NotificationBadgeTone = "completion";
  for (const tone of tones) {
    if (tone === "failed") return "failed";
    if (tone === "attention") resolved = "attention";
  }
  return resolved;
}

function traceCapsule(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  halfSpread: number,
) {
  ctx.beginPath();
  if (halfSpread <= 0) {
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    return;
  }
  ctx.arc(cx - halfSpread, cy, radius, Math.PI * 0.5, Math.PI * 1.5);
  ctx.arc(cx + halfSpread, cy, radius, -Math.PI * 0.5, Math.PI * 0.5);
  ctx.closePath();
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
) {
  const r = Math.min(radius, width * 0.5, height * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function tracePureCGlyph(
  ctx: CanvasRenderingContext2D,
  originX: number,
  originY: number,
  tileSize: number,
) {
  const scale = tileSize / 100;
  const px = (value: number) => originX + value * scale;
  const py = (value: number) => originY + value * scale;

  ctx.beginPath();
  ctx.arc(px(52), py(50), 28.5 * scale, Math.PI * 0.5, Math.PI * 1.5, false);
  ctx.lineTo(px(67.5), py(21.5));
  ctx.arc(px(67.5), py(28.5), 7 * scale, -Math.PI * 0.5, Math.PI * 0.5, false);
  ctx.lineTo(px(52), py(35.5));
  ctx.arc(px(52), py(50), 14.5 * scale, -Math.PI * 0.5, Math.PI * 0.5, true);
  ctx.lineTo(px(67.5), py(64.5));
  ctx.arc(px(67.5), py(71.5), 7 * scale, -Math.PI * 0.5, Math.PI * 0.5, false);
  ctx.lineTo(px(52), py(78.5));
  ctx.closePath();
}

function drawCheBrandTile(
  ctx: CanvasRenderingContext2D,
  originX: number,
  originY: number,
  tileSize: number,
) {
  const scale = tileSize / 100;
  const px = (value: number) => originX + value * scale;
  const py = (value: number) => originY + value * scale;

  ctx.save();
  traceRoundedRect(ctx, originX, originY, tileSize, tileSize, 22.5 * scale);
  ctx.clip();

  if (typeof ctx.createLinearGradient === "function") {
    const tileGradient = ctx.createLinearGradient(originX, originY, originX, originY + tileSize);
    tileGradient.addColorStop(0, "#FFFFFF");
    tileGradient.addColorStop(1, "#F5F4FC");
    ctx.fillStyle = tileGradient;
  } else {
    ctx.fillStyle = "#F8F7FC";
  }
  ctx.fillRect(originX, originY, tileSize, tileSize);

  if (typeof ctx.createRadialGradient === "function") {
    const coolBreath = ctx.createRadialGradient(px(20), py(84), 0, px(20), py(84), 58 * scale);
    coolBreath.addColorStop(0, "rgba(186, 230, 253, 0.28)");
    coolBreath.addColorStop(1, "rgba(186, 230, 253, 0)");
    ctx.fillStyle = coolBreath;
    ctx.fillRect(originX, originY, tileSize, tileSize);

    const warmBreath = ctx.createRadialGradient(px(84), py(18), 0, px(84), py(18), 58 * scale);
    warmBreath.addColorStop(0, "rgba(251, 207, 232, 0.24)");
    warmBreath.addColorStop(0.55, "rgba(253, 230, 138, 0.12)");
    warmBreath.addColorStop(1, "rgba(253, 230, 138, 0)");
    ctx.fillStyle = warmBreath;
    ctx.fillRect(originX, originY, tileSize, tileSize);
  }
  ctx.restore();

  ctx.save();
  tracePureCGlyph(ctx, originX, originY + 1.6 * scale, tileSize);
  ctx.fillStyle = "rgba(63, 52, 112, 0.09)";
  ctx.fill();
  ctx.restore();

  ctx.save();
  tracePureCGlyph(ctx, originX, originY, tileSize);
  ctx.clip();
  if (typeof ctx.createLinearGradient === "function") {
    const baseInk = ctx.createLinearGradient(px(58), py(78), px(68), py(22));
    baseInk.addColorStop(0, "#758FE6");
    baseInk.addColorStop(0.36, "#A183EC");
    baseInk.addColorStop(0.72, "#D474A2");
    baseInk.addColorStop(1, "#EDA86B");
    ctx.fillStyle = baseInk;
  } else {
    ctx.fillStyle = "#8B7FE8";
  }
  ctx.fillRect(px(20), py(18), 58 * scale, 64 * scale);

  if (typeof ctx.createRadialGradient === "function") {
    const blooms: ReadonlyArray<readonly [number, number, number, string, string]> = [
      [58, 73, 24, "rgba(106, 139, 232, 0.92)", "rgba(138, 160, 233, 0)"],
      [31, 56, 25, "rgba(154, 120, 235, 0.88)", "rgba(178, 148, 240, 0)"],
      [43, 29, 23, "rgba(207, 105, 154, 0.88)", "rgba(216, 139, 174, 0)"],
      [67, 28, 21, "rgba(236, 159, 92, 0.92)", "rgba(253, 230, 138, 0)"],
    ];
    for (const [bx, by, br, inner, outer] of blooms) {
      const bloom = ctx.createRadialGradient(px(bx), py(by), 0, px(bx), py(by), br * scale);
      bloom.addColorStop(0, inner);
      bloom.addColorStop(1, outer);
      ctx.fillStyle = bloom;
      ctx.fillRect(px(18), py(16), 62 * scale, 68 * scale);
    }
  }
  ctx.restore();

  ctx.save();
  traceRoundedRect(
    ctx,
    originX + 1.5 * scale,
    originY + 1.5 * scale,
    97 * scale,
    97 * scale,
    21 * scale,
  );
  ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
  ctx.lineWidth = Math.max(0.75, 1.15 * scale);
  ctx.stroke();

  traceRoundedRect(
    ctx,
    originX + 0.6 * scale,
    originY + 0.6 * scale,
    98.8 * scale,
    98.8 * scale,
    21.9 * scale,
  );
  ctx.strokeStyle = "rgba(74, 63, 122, 0.16)";
  ctx.lineWidth = Math.max(0.75, 1.2 * scale);
  ctx.stroke();
  ctx.restore();
}

function drawPorcelainAuroraSeal(
  ctx: CanvasRenderingContext2D,
  options: {
    readonly cx: number;
    readonly cy: number;
    readonly coreRadius: number;
    readonly ringWidth: number;
    readonly count: number;
    readonly tone: NotificationBadgeTone;
  },
) {
  const { cx, cy, coreRadius, ringWidth, count, tone } = options;
  const palette = SEAL_PALETTES[tone];
  const halfSpread = count > 9 ? coreRadius * 0.19 : 0;
  const haloRadius = coreRadius + ringWidth;

  // 1. Ice-Porcelain halo ring with soft brand-tinted elevation
  ctx.save();
  ctx.shadowColor = palette.shadow;
  ctx.shadowBlur = coreRadius * 0.2;
  ctx.shadowOffsetY = coreRadius * 0.08;
  traceCapsule(ctx, cx, cy, haloRadius, halfSpread);
  if (typeof ctx.createLinearGradient === "function") {
    const porcelain = ctx.createLinearGradient(cx, cy - haloRadius, cx, cy + haloRadius);
    porcelain.addColorStop(0, "#FFFFFF");
    porcelain.addColorStop(1, "#F4F2FC");
    ctx.fillStyle = porcelain;
  } else {
    ctx.fillStyle = "#FFFFFF";
  }
  ctx.fill();
  ctx.restore();

  ctx.save();
  traceCapsule(ctx, cx, cy, haloRadius, halfSpread);
  ctx.strokeStyle = palette.ringKeyline;
  ctx.lineWidth = Math.max(0.75, coreRadius * 0.045);
  ctx.stroke();
  ctx.restore();

  // 2. Aurora jewel core + top-left liquid sheen
  ctx.save();
  traceCapsule(ctx, cx, cy, coreRadius, halfSpread);
  if (typeof ctx.createLinearGradient === "function") {
    const jewel = ctx.createLinearGradient(
      cx - coreRadius,
      cy - coreRadius,
      cx + coreRadius,
      cy + coreRadius,
    );
    jewel.addColorStop(0, palette.start);
    jewel.addColorStop(0.54, palette.mid);
    jewel.addColorStop(1, palette.end);
    ctx.fillStyle = jewel;
  } else {
    ctx.fillStyle = palette.mid;
  }
  ctx.fill();

  if (typeof ctx.createRadialGradient === "function") {
    ctx.clip();
    const sheen = ctx.createRadialGradient(
      cx - coreRadius * 0.34,
      cy - coreRadius * 0.38,
      0,
      cx - coreRadius * 0.34,
      cy - coreRadius * 0.38,
      coreRadius * 1.22,
    );
    sheen.addColorStop(0, palette.sheen);
    sheen.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = sheen;
    ctx.fillRect(
      cx - haloRadius - halfSpread,
      cy - haloRadius,
      (haloRadius + halfSpread) * 2,
      haloRadius * 2,
    );
  }
  ctx.restore();

  // 3. Inner specular glass rim
  ctx.save();
  traceCapsule(ctx, cx, cy, Math.max(1, coreRadius - coreRadius * 0.045), halfSpread);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.34)";
  ctx.lineWidth = Math.max(0.75, coreRadius * 0.055);
  ctx.stroke();
  ctx.restore();

  // 4. Semantic foreground glyph (count === 1) or crisp count numeral (count >= 2)
  ctx.save();
  ctx.shadowColor = palette.glyphShadow;
  ctx.shadowBlur = coreRadius * 0.08;
  ctx.shadowOffsetY = coreRadius * 0.045;
  ctx.fillStyle = "#FFFFFF";
  ctx.strokeStyle = "#FFFFFF";
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (count === 1) {
    if (tone === "completion") {
      ctx.lineWidth = Math.max(1.6, coreRadius * 0.225);
      ctx.beginPath();
      ctx.moveTo(cx - coreRadius * 0.35, cy + coreRadius * 0.03);
      ctx.lineTo(cx - coreRadius * 0.07, cy + coreRadius * 0.31);
      ctx.lineTo(cx + coreRadius * 0.38, cy - coreRadius * 0.24);
      ctx.stroke();
    } else {
      ctx.lineWidth = Math.max(1.6, coreRadius * 0.22);
      ctx.beginPath();
      ctx.moveTo(cx, cy - coreRadius * 0.35);
      ctx.lineTo(cx, cy + coreRadius * 0.06);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(cx, cy + coreRadius * 0.34, Math.max(1, coreRadius * 0.12), 0, Math.PI * 2);
      ctx.fill();
    }
  } else {
    const label = count > 9 ? "9+" : String(count);
    const fontSize = Math.round(coreRadius * (count > 9 ? 0.94 : 1.14));
    ctx.font = `700 ${fontSize}px "Segoe UI Variable Display", "Segoe UI", system-ui, sans-serif`;
    ctx.textAlign = "center";
    const metrics = typeof ctx.measureText === "function" ? ctx.measureText(label) : undefined;
    if (
      metrics &&
      typeof metrics.actualBoundingBoxAscent === "number" &&
      typeof metrics.actualBoundingBoxDescent === "number" &&
      metrics.actualBoundingBoxAscent + metrics.actualBoundingBoxDescent > 0
    ) {
      ctx.textBaseline = "alphabetic";
      ctx.fillText(
        label,
        cx,
        cy + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) * 0.5,
      );
    } else {
      ctx.textBaseline = "middle";
      ctx.fillText(label, cx, cy + coreRadius * 0.02);
    }
  }
  ctx.restore();
}

const overlayPngCache = new Map<string, string>();
const compositePngCache = new Map<string, string>();

export function renderNotificationOverlayPng(
  count: number,
  tone: NotificationBadgeTone = "completion",
): string | null {
  if (count <= 0 || typeof document === "undefined") return null;
  const normalizedCount = count > 9 ? 10 : count;
  const cacheKey = `${tone}:${normalizedCount}`;
  const cached = overlayPngCache.get(cacheKey);
  if (cached) return cached;

  const size = 96;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) return null;

  drawPorcelainAuroraSeal(context, {
    cx: normalizedCount > 9 ? 48 : 51,
    cy: 45,
    coreRadius: normalizedCount > 9 ? 29.5 : 31,
    ringWidth: 6.5,
    count: normalizedCount,
    tone,
  });

  const dataUrl = canvas.toDataURL("image/png");
  overlayPngCache.set(cacheKey, dataUrl);
  return dataUrl;
}

export function renderBadgedAppIconPng(
  count: number,
  tone: NotificationBadgeTone = "completion",
  size = 64,
): string | null {
  if (count <= 0 || typeof document === "undefined") return null;
  const normalizedCount = count > 9 ? 10 : count;
  const cacheKey = `${size}:${tone}:${normalizedCount}`;
  const cached = compositePngCache.get(cacheKey);
  if (cached) return cached;

  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) return null;

  const tileSize = size * 0.84;
  drawCheBrandTile(context, size * 0.03, size - tileSize - size * 0.03, tileSize);
  drawPorcelainAuroraSeal(context, {
    cx: size * (normalizedCount > 9 ? 0.72 : 0.75),
    cy: size * 0.25,
    coreRadius: size * (normalizedCount > 9 ? 0.185 : 0.195),
    ringWidth: Math.max(1.5, size * 0.042),
    count: normalizedCount,
    tone,
  });

  const dataUrl = canvas.toDataURL("image/png");
  compositePngCache.set(cacheKey, dataUrl);
  return dataUrl;
}

export function getNotificationCardIcon(
  tone: NotificationBadgeTone = "completion",
): string | undefined {
  return renderBadgedAppIconPng(1, tone, 128) ?? undefined;
}

let originalFavicons: Array<HTMLLinkElement> = [];
let badgeFavicon: HTMLLinkElement | undefined;

export function setNotificationBadge(count: number, tone: NotificationBadgeTone = "completion") {
  const bridge = window.desktopBridge;
  const isWindowsDesktop = bridge?.getClientPlatform() === "win32";
  const overlayImage =
    count > 0 && isWindowsDesktop ? renderNotificationOverlayPng(count, tone) : null;
  const compositeImage =
    count > 0 && (!bridge || isWindowsDesktop) ? renderBadgedAppIconPng(count, tone, 64) : null;

  if (!bridge) {
    if (compositeImage) {
      if (!badgeFavicon) {
        originalFavicons = Array.from(
          document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]'),
        );
        badgeFavicon = document.createElement("link");
        badgeFavicon.rel = "icon";
        badgeFavicon.type = "image/png";
        badgeFavicon.sizes.value = "64x64";
        for (const link of originalFavicons) link.remove();
        document.head.append(badgeFavicon);
      }
      badgeFavicon.href = compositeImage;
    } else if (badgeFavicon) {
      badgeFavicon.remove();
      badgeFavicon = undefined;
      for (const link of originalFavicons) document.head.append(link);
      originalFavicons = [];
    }
  }

  void bridge
    ?.setNotificationBadge({
      count,
      image: overlayImage,
      trayImage: compositeImage,
      ...(count > 0 ? { tone } : {}),
    })
    .catch(() => undefined);
}

let audioContext: AudioContext | undefined;
const buffers = new Map<string, Promise<AudioBuffer>>();
/** When each sound's current playback ends, on the audio context's clock. */
const playingUntil = new Map<string, number>();

function loadNotificationBuffer(context: AudioContext, url: string): Promise<AudioBuffer> {
  let buffer = buffers.get(url);
  if (!buffer) {
    buffer = fetch(url)
      .then((response) => response.arrayBuffer())
      .then((data) => context.decodeAudioData(data))
      .catch((error: unknown) => {
        buffers.delete(url);
        throw error;
      });
    buffers.set(url, buffer);
  }
  return buffer;
}

/** Called from a gesture so browsers allow later background playback. */
export function unlockNotificationAudio() {
  const firstUnlock = audioContext === undefined;
  audioContext ??= new AudioContext();
  void audioContext.resume().catch(() => undefined);
  if (!firstUnlock) return;
  // Fetch and decode during interaction so the first alert is ready when the thread finishes.
  for (const url of [completionUrl, inputUrl]) {
    void loadNotificationBuffer(audioContext, url).catch(() => undefined);
  }
}

export async function playNotificationSound(
  kind: "completion" | "input",
  shouldPlay: () => boolean,
) {
  if (!audioContext || audioContext.state !== "running") return;
  const context = audioContext;
  const url = kind === "completion" ? completionUrl : inputUrl;
  try {
    const decoded = await loadNotificationBuffer(context, url);
    if (!shouldPlay() || context.state !== "running") return;
    // Coalesce same-sound bursts after decode to avoid clipping; input and completion alerts keep separate slots.
    if (context.currentTime < (playingUntil.get(url) ?? 0)) return;
    const source = context.createBufferSource();
    source.buffer = decoded;
    source.connect(context.destination);
    source.start();
    playingUntil.set(url, context.currentTime + decoded.duration);
  } catch {
    // A failed load is retried on the next alert.
  }
}
