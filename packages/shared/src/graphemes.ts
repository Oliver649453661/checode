let segmenter: Intl.Segmenter | undefined;

// Built on first use: constructing ICU segmenters at import is a measurable share of server cold boot.
export function graphemeSegmenter(): Intl.Segmenter {
  // oxlint-disable-next-line checode/no-hermes-unsupported-apis -- server and web only; mobile uses graphemeCutIndex from ./String
  return (segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" }));
}

// ASCII and CJK Unified Ideographs never join a neighbor in UAX #29 (except CRLF) and are not marks.
const isSafeStandaloneUnit = (code: number): boolean =>
  code < 128 || (code >= 0x4e00 && code <= 0x9fff);

// If the first cluster alone exceeds the limit, keep whole code points instead.
export function graphemePrefix(text: string, limit: number): string {
  if (!(limit > 0)) return "";
  if (text.length <= limit) return text;

  const cut = Math.floor(limit);
  if (cut === 0) return "";

  const beforeCut = text.charCodeAt(cut - 1);
  const atCut = text.charCodeAt(cut);
  if (
    isSafeStandaloneUnit(beforeCut) &&
    isSafeStandaloneUnit(atCut) &&
    !(beforeCut === 13 && atCut === 10)
  ) {
    return text.slice(0, cut);
  }

  // Walk back to a guaranteed cluster boundary so ICU only segments a tiny suffix around `cut`.
  let windowStart = 0;
  for (let s = cut - 1; s > 0; s--) {
    const code = text.charCodeAt(s);
    if (isSafeStandaloneUnit(code)) {
      const prev = text.charCodeAt(s - 1);
      if (isSafeStandaloneUnit(prev) && !(prev === 13 && code === 10)) {
        windowStart = s;
        break;
      }
    }
  }

  // Include the code point at the cut without copying a potentially huge prefix or tail into ICU.
  const segments = graphemeSegmenter().segment(text.slice(windowStart, cut + 2));
  let end = windowStart + segments.containing(cut - windowStart)!.index;
  // Segmenter can put a dependent vowel sign (Myanmar ါ) in its own cluster.
  while (end > windowStart && /^\p{M}/u.test(text.slice(end, end + 2))) {
    end = windowStart + segments.containing(end - 1 - windowStart)!.index;
  }
  return end > 0 ? text.slice(0, end) : text.slice(0, cut).replace(/[\uD800-\uDBFF]$/u, "");
}

/** `graphemePrefix` for limits that count code points instead of UTF-16 units. */
export function graphemePrefixByCodePoints(text: string, limit: number): string {
  if (!(limit > 0)) return "";
  const maxCodePoints = Math.floor(limit);
  if (maxCodePoints === 0) return "";
  let units = 0;
  let count = 0;
  for (const character of text) {
    if (count++ === maxCodePoints) return graphemePrefix(text, units);
    units += character.length;
  }
  return text;
}
