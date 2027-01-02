import * as DateTime from "effect/DateTime";

// Escapes grow a string past its UTF-8 length: newlines double, control characters and lone surrogates take six bytes.
const JSON_STRING_ESCAPE = /["\\\u0000-\u001f]/;
const MAX_ESTIMATE_DEPTH = 32;
// ISO-8601 UTC strings for years 0000..9999 are always 24 ASCII characters plus two quotes.
const MIN_FOUR_DIGIT_YEAR_MS = -62_167_219_200_000;
const MAX_FOUR_DIGIT_YEAR_MS = 253_402_300_799_999;

function jsonStringBytes(value: string): number {
  const len = value.length;
  // Short strings avoid regex + native Buffer.byteLength FFI overhead; longer payloads use V8 SIMD paths.
  if (len <= 64) {
    let bytes = 2;
    for (let i = 0; i < len; i += 1) {
      const code = value.charCodeAt(i);
      if (code >= 0x20 && code <= 0x7f) {
        bytes += code === 0x22 || code === 0x5c ? 2 : 1;
      } else if (code < 0x20) {
        bytes +=
          code === 0x0a || code === 0x0d || code === 0x09 || code === 0x08 || code === 0x0c ? 2 : 6;
      } else if (code < 0x800) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdfff) {
        if (code <= 0xdbff && i + 1 < len) {
          const next = value.charCodeAt(i + 1);
          if (next >= 0xdc00 && next <= 0xdfff) {
            bytes += 4;
            i += 1;
            continue;
          }
        }
        bytes += 6;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }
  return JSON_STRING_ESCAPE.test(value) || !value.isWellFormed()
    ? Buffer.byteLength(JSON.stringify(value))
    : 2 + Buffer.byteLength(value);
}

export function estimateJsonBytes(value: unknown, depth = 0): number {
  switch (typeof value) {
    case "string":
      return jsonStringBytes(value);
    case "number": {
      if (!Number.isFinite(value)) return 4;
      if (Number.isInteger(value) && value >= 0 && value < 1_000_000_000) {
        if (value < 10) return 1;
        if (value < 100) return 2;
        if (value < 1_000) return 3;
        if (value < 10_000) return 4;
        if (value < 100_000) return 5;
        if (value < 1_000_000) return 6;
        if (value < 10_000_000) return 7;
        if (value < 100_000_000) return 8;
        return 9;
      }
      return String(value).length;
    }
    case "boolean":
      return value ? 4 : 5;
    case "object": {
      if (value === null) return 4;
      if (depth > MAX_ESTIMATE_DEPTH) return Buffer.byteLength(JSON.stringify(value) ?? "");
      if (DateTime.isDateTime(value) && DateTime.isUtc(value)) {
        const millis = DateTime.toEpochMillis(value);
        if (millis >= MIN_FOUR_DIGIT_YEAR_MS && millis <= MAX_FOUR_DIGIT_YEAR_MS) return 26;
      }
      if ("toJSON" in value && typeof value.toJSON === "function") {
        return estimateJsonBytes(value.toJSON(), depth + 1);
      }
      if (Array.isArray(value)) {
        let total = 2;
        for (let index = 0; index < value.length; index += 1) {
          if (index > 0) total += 1;
          const entry: unknown = value[index];
          total +=
            entry === undefined || typeof entry === "function" || typeof entry === "symbol"
              ? 4
              : estimateJsonBytes(entry, depth + 1);
        }
        return total;
      }
      if (value instanceof Uint8Array) return 2 + value.byteLength * 2;
      let total = 2;
      let first = true;
      const record = value as Record<string, unknown>;
      for (const key in record) {
        if (!Object.hasOwn(record, key)) continue;
        const entry = record[key];
        if (entry === undefined || typeof entry === "function" || typeof entry === "symbol") {
          continue;
        }
        if (!first) total += 1;
        first = false;
        total += jsonStringBytes(key) + 1 + estimateJsonBytes(entry, depth + 1);
      }
      return total;
    }
    default:
      return 0;
  }
}

// Immutable events are shared across subscribers; cache sizes without retaining events or serialized copies.
const cachedJsonBytes = new WeakMap<object, number>();

export function estimateCachedJsonBytes(value: object): number {
  const cached = cachedJsonBytes.get(value);
  if (cached !== undefined) return cached;
  const bytes = estimateJsonBytes(value, 0);
  cachedJsonBytes.set(value, bytes);
  return bytes;
}
