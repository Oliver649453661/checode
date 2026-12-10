/**
 * Fractional order keys for the sidebar's Pinned section. Keys are lowercase
 * digit strings compared as plain strings; a smaller key sorts higher. Shared
 * so the server places an agent-issued pin the same way a client pin is placed.
 */
/** Prefix of a tier that sorts before every plain key (see `activeThreadSortKey`). */
export const LEADING_ORDER_TIER = "0";

export function isValidPinOrderKey(key: string): boolean {
  const start = key.charCodeAt(0) === 48 ? LEADING_ORDER_TIER.length : 0;
  const len = key.length;
  if (len <= start) return false;
  for (let i = start; i < len; i += 1) {
    const code = key.charCodeAt(i);
    if (code < 97 || code > 122) return false;
  }
  // A trailing minimum digit would leave no room to sort a key immediately
  // before this one; generators never produce it, so treat it as corrupt.
  return key.charCodeAt(len - 1) !== 97;
}

/** Midpoint of two digit strings interpreted as fractions in (0, 1).
    "" stands for the open bound on either side. Requires a < b. */
function pinOrderMidpoint(a: string, b: string): string {
  if (b !== "" && a >= b) throw new Error("pinOrderMidpoint: bounds out of order");
  const aLen = a.length;
  const bLen = b.length;
  let n = 0;
  if (bLen > 0) {
    while (n < bLen) {
      const ca = n < aLen ? a.charCodeAt(n) : 97;
      if (ca !== b.charCodeAt(n)) break;
      n += 1;
    }
  }
  const prefix = n > 0 ? b.slice(0, n) : "";
  const digitA = n < aLen ? a.charCodeAt(n) - 97 : 0;
  const digitB = n < bLen ? b.charCodeAt(n) - 97 : 26;
  if (digitB - digitA > 1) {
    return prefix + String.fromCharCode(97 + Math.round((digitA + digitB) / 2));
  }
  if (bLen - n > 1) return prefix + b.charAt(n);
  // Step right along a until a digit < 'z' has room above it (equivalent to recursing with b = "").
  const codes: number[] = [97 + digitA];
  let idx = n + 1;
  while (true) {
    const da = idx < aLen ? a.charCodeAt(idx) - 97 : 0;
    if (26 - da > 1) {
      codes.push(97 + Math.round((da + 26) / 2));
      break;
    }
    codes.push(97 + da);
    idx += 1;
  }
  return prefix + String.fromCharCode(...codes);
}

/** Key that sorts strictly between two neighbors; null bounds mean "top of
    the pinned block" / "bottom of the keyed run". Returns null instead of
    throwing when existing keys are corrupt or out of order — callers fall
    back to rewriting the section. */
export function pinOrderKeyBetween(before: string | null, after: string | null): string | null {
  const a = before ?? "";
  const b = after ?? "";
  if (a !== "" && !isValidPinOrderKey(a)) return null;
  if (b !== "" && !isValidPinOrderKey(b)) return null;
  if (b !== "" && a >= b) return null;
  const tier = LEADING_ORDER_TIER;
  if (b.charCodeAt(0) === 48)
    return tier + pinOrderMidpoint(a.slice(tier.length), b.slice(tier.length));
  if (a.charCodeAt(0) === 48) return tier + pinOrderMidpoint(a.slice(tier.length), "");
  return pinOrderMidpoint(a, b);
}

/** Key for a newly pinned thread at the top of the pinned run: before the
    smallest existing key, or a fresh key when there is none. Null when the
    smallest key is corrupt; callers then send no key. */
export function topOfPinnedRunOrderKey(
  existingKeys: Iterable<string | null | undefined>,
): string | null {
  let firstKey: string | null = null;
  for (const key of existingKeys) {
    if (key == null) continue;
    if (firstKey === null || key < firstKey) firstKey = key;
  }
  return pinOrderKeyBetween(null, firstKey);
}

export function generateSpreadPinOrderKeys(count: number): string[] {
  let width = 2;
  let space = 26 ** width;
  while (space <= (count + 1) * 2) {
    width += 1;
    space *= 26;
  }
  const step = space / (count + 1);
  const keys = new Array<string>(count);
  const codes = new Array<number>(width);
  for (let i = 0; i < count; i += 1) {
    let value = Math.round(step * (i + 1));
    if (value % 26 === 0) value += 1;
    for (let digit = width - 1; digit >= 0; digit -= 1) {
      codes[digit] = 97 + (value % 26);
      value = Math.floor(value / 26);
    }
    keys[i] = String.fromCharCode(...codes);
  }
  return keys;
}
