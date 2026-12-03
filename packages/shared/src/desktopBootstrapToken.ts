import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

/** Accept previous/current windows for token lifetime and the next window for WSL clock lag. */
export const DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS = 12 * 60 * 60 * 1000;

const utf8 = (value: string) => new TextEncoder().encode(value);

function windowIndex(nowMs: number): number {
  return Math.floor(nowMs / DESKTOP_BOOTSTRAP_TOKEN_WINDOW_MS);
}

const TOKEN_CACHE_MAX_ENTRIES = 8;
const tokenCacheByMac = new WeakMap<Mac.Mac["Service"], Map<string, string>>();

// Untraced: an inner step of the named callers below, run up to three times per check.
const deriveToken = Effect.fnUntraced(function* (secret: string, window: number) {
  const mac = yield* Mac.Mac;
  let cache = tokenCacheByMac.get(mac);
  const cacheKey = `${window}:${secret}`;
  const cached = cache?.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const key = yield* Mac.key(Mac.hmacSha256, utf8(secret));
  const token = Hex.encode(yield* mac.sign(key, utf8(`che-desktop-bootstrap:${window}`)));
  if (cache === undefined) {
    cache = new Map();
    tokenCacheByMac.set(mac, cache);
  } else if (cache.size >= TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(cacheKey, token);
  return token;
}, Effect.orDie);

export const currentDesktopBootstrapToken = (secret: string, nowMs: number) =>
  deriveToken(secret, windowIndex(nowMs));

export const isValidDesktopBootstrapToken = Effect.fn("desktopBootstrapToken.isValid")(function* (
  secret: string,
  token: string,
  nowMs: number,
) {
  const presented = utf8(token);
  const current = windowIndex(nowMs);
  for (const window of [current - 1, current, current + 1]) {
    if (Mac.timingSafeEqual(utf8(yield* deriveToken(secret, window)), presented)) return true;
  }
  return false;
});
