// A typed straight apostrophe or double quote finds a curly one: iOS keyboards type "’" and "“”".
const foldCharacters = (text: string) =>
  text.replace(/ς/g, "σ").replace(/[‘’]/g, "'").replace(/[“”]/g, '"');

function foldThreadSearchCase(text: string): string {
  const lowered = foldCharacters(text.toLowerCase());
  if (lowered.length === text.length) return lowered;

  let folded = "";
  for (const character of text) {
    // Lowercasing İ adds a combining dot. Drop that expansion to preserve source offsets.
    const loweredCharacter = foldCharacters(character.toLowerCase()).replace("i\u0307", "i");
    folded += loweredCharacter.length === character.length ? loweredCharacter : character;
  }
  return folded;
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// U+0130, U+212A, and curly quotes are the only non-ASCII code points that fold to ASCII under foldThreadSearchCase.
const directAsciiPattern = (text: string) =>
  escapeRegExp(text)
    .replace(/i/g, "[i\\u0130]")
    .replace(/k/g, "[k\\u212a]")
    .replace(/'/g, "['\\u2018\\u2019]")
    .replace(/"/g, '["\\u201c\\u201d]');
let cachedAscii: { query: string; pattern: RegExp } | undefined;

function scanThreadSearchOccurrences(text: string, query: string, offsets?: number[]): number {
  if (text.length === 0 || query.length === 0) return 0;

  const foldedQuery = foldThreadSearchCase(query);
  if (/^[\x00-\x7f]{3,}$/.test(foldedQuery)) {
    if (cachedAscii?.query !== foldedQuery) {
      cachedAscii = {
        query: foldedQuery,
        pattern: new RegExp(directAsciiPattern(foldedQuery), "gi"),
      };
    }
    const { pattern } = cachedAscii;
    pattern.lastIndex = 0;
    let count = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      offsets?.push(match.index);
      count++;
    }
    return count;
  }
  const foldedText = foldThreadSearchCase(text);
  let count = 0;
  let cursor = 0;

  while (cursor <= foldedText.length - foldedQuery.length) {
    const offset = foldedText.indexOf(foldedQuery, cursor);
    if (offset === -1) break;
    offsets?.push(offset);
    count += 1;
    cursor = offset + foldedQuery.length;
  }
  return count;
}

export function countThreadSearchOccurrences(text: string, query: string): number {
  return scanThreadSearchOccurrences(text, query);
}

export function findThreadSearchOccurrences(text: string, query: string): number[] {
  const offsets: number[] = [];
  scanThreadSearchOccurrences(text, query, offsets);
  return offsets;
}
