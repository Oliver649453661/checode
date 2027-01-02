import { parseFileUrlHref, resolvePathLinkTarget } from "@cheche/shared/fileLinks";
import { isMacPlatform } from "@cheche/shared/keybindings";
import { scriptPunctuationAfterAscii } from "@cheche/shared/markdownLinks";

export type TerminalLinkKind = "url" | "path";

export interface TerminalLinkMatch {
  kind: TerminalLinkKind;
  text: string;
  start: number;
  end: number;
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface WrappedTerminalLinkLineSegment {
  bufferLineNumber: number;
  text: string;
  startIndex: number;
  endIndex: number;
}

export interface WrappedTerminalLinkLine {
  text: string;
  segments: ReadonlyArray<WrappedTerminalLinkLineSegment>;
}

interface LinkRange {
  readonly start: number;
  readonly end: number;
}

// Persian and other scripts join letters with zero-width characters.
const WORD = String.raw`\p{L}\p{M}\p{N}_\u200C\u200D`;
const WORD_CHAR = new RegExp(String.raw`^[${WORD}]$`, "u");
const INNER_APOSTROPHE = String.raw`(?<=[\p{L}\p{N}])’(?=[\p{L}\p{N}])`;
const FILE_EXT = String.raw`\.\p{L}[${WORD}]*\+*`;
const FILE_EXT_END = new RegExp(String.raw`${FILE_EXT}$`, "u");
const LINE_AND_COLUMN = String.raw`(?::\d+){0,2}`;

const URL_PATTERN = new RegExp(
  String.raw`https?://(?:[${WORD}\-.~:/?#@!$&*+,;=%()[\]{}]|${INNER_APOSTROPHE})+`,
  "giu",
);
const SCHEME_BODY_CHAR = String.raw`(?:[^\s"'\x60<>“”‘’«»„‟‹›]|(?<=[\p{L}\p{N}])['’](?=[\p{L}\p{N}]))`;
const FILE_URL_PATTERN = new RegExp(String.raw`file:\/\/${SCHEME_BODY_CHAR}+`, "giu");
// Do not match scheme-like suffixes inside paths (e.g. Rust grep `src/lib.rs:/// docs`).
const OTHER_SCHEME_URL_PATTERN = new RegExp(
  String.raw`(?<![A-Za-z0-9_+./\\-])[A-Za-z][A-Za-z0-9+.-]*:\/\/${SCHEME_BODY_CHAR}+`,
  "gu",
);
const SCP_REMOTE_PATTERN =
  /(?<![\p{L}\p{N}._@/-])[A-Za-z0-9._-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*:[^\s"'`<>()]+/gu;
const HTTP_REQUEST_PATTERN =
  /\b(?:(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|CONNECT|TRACE) \/[^\s"'`]* )?HTTP\/\d(?:\.\d)?\b/gu;
const REQUEST_ROUTE_PATTERN =
  /(?:^|[\s"'`])(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE|proxying)\s+["'`]?(?:\/|[A-Za-z0-9_-]+\/)[^\s?]*\?\S*/gu;

const FIRST_CHAR = String.raw`(?:[${WORD}.~@$+\-]|${INNER_APOSTROPHE})`;
const TOKEN_START = String.raw`(?<![${WORD}.~@$+\-/\\]|[\p{L}\p{N}]’)`;
// Route folders such as `[id]`, `[id=integer]`, `(home,search)`, `(.)photo` and `{-$locale}` are part of a path.
const ROUTE_GROUP = String.raw`(?:\(\.{1,3}\)|\([${WORD}.\-,$]+\)|\[{1,2}[${WORD}.\-=]+\]{1,2}|\{[${WORD}.\-$,]+\})`;
const PATH_CHAR = String.raw`(?:[${WORD}.~@$+\-#=%]|${INNER_APOSTROPHE}|\*(?!\*(?![/\\]))|\(\.{1,3}\)(?=[${WORD}(])|\[{1,2}[${WORD}.\-=]+\]{1,2}(?=[${WORD}./\\\-])|\([${WORD}.\-,$]+\)(?=[/\\])|\{[${WORD}.\-$,]+\}(?=[${WORD}./\\\-]))`;
const VERBATIM_PREFIX = String.raw`\\\\\?\\(?:UNC|[A-Za-z]:)`;
const EXTENSIONLESS_FILE = String.raw`(?:GNU)?[Mm]akefile|(?:Docker|Container|Rake|Gem|Just|Jenkins|Vagrant|Brew|Proc|Task|Earth|Caddy|Pod|Fast)file`;
const LONE_POSITION_LOOKAHEAD = String.raw`(?=:\d|:\(\d+|:\[\d+|\(\d+(?:[,:] ?\d+)?\)(?=$|\s*$| ?:| [A-Z][a-z]+:)|\(\d+[,:] ?\d+\)| \(\d+:\d+\)(?=: |\s*$)| \(line \d+\)| \d+:\d+-\d+|(?<=\.s[ac]ss) \d+:\d+ {2}|(?:[,:]?(?: on)? |:)line:? \d|\[\d+\](?=:))`;
// `dir/file`, `/dir`, `~/dir`, `../..`, `(home)/page.tsx`, `\\?\C:\dir` or `C:\dir`, or a lone file followed by a position.
const PATH_PATTERN = new RegExp(
  String.raw`${TOKEN_START}(?:(?:${VERBATIM_PREFIX}|[A-Za-z]:|(?:\(\.{1,3}\))*${FIRST_CHAR}+|${ROUTE_GROUP}|(?<![A-Za-z]:|\\)\\(?=\\))?(?:[/\\]${PATH_CHAR}+)+(?:(?<!\.)|(?<=[/\\]\.{1,2}))|(?:${FIRST_CHAR}+${FILE_EXT}|${EXTENSIONLESS_FILE})${LONE_POSITION_LOOKAHEAD})${LINE_AND_COLUMN}`,
  "gu",
);
const QUOTED_PATH_CANDIDATE = new RegExp(String.raw`(?:[/\\]|${FILE_EXT}${LINE_AND_COLUMN}$)`, "u");
// Unquoted paths with spaces: rooted, relative after a slash, or TitleCase leading folders.
const SPACED_PATTERN = new RegExp(
  String.raw`${TOKEN_START}(?:(?:${VERBATIM_PREFIX}|[A-Za-z]:|~|\.{1,2}|${FIRST_CHAR}+)?[/\\]|\p{Lu}[${WORD}.\-]*(?: [\p{Lu}\p{N}][${WORD}.\-]*){1,6}[/\\])[^\s:"'\x60<>|]*(?:(?<![/\\,;]) (?=[\p{L}\p{N}([{])[^\s:"'\x60<>|]+){0,8}?${FILE_EXT}(?=\.?(?:[\s:,;()\]]|$))${LINE_AND_COLUMN}`,
  "gu",
);
// Spaced lowercase relative paths in compiler/shell/debugger diagnostics directly followed by a position.
const SPACED_DIAGNOSTIC_BODY = String.raw`(?:[${WORD}.\-]|${INNER_APOSTROPHE})+(?:[ /\\](?:[${WORD}.\-]|${INNER_APOSTROPHE})+){1,8}${FILE_EXT}`;
const SPACED_DIAGNOSTIC_PATTERN = new RegExp(
  String.raw`(?:(?<=[:,] file |^[^\s:]+: ?|\b(?:from|in|at) )${SPACED_DIAGNOSTIC_BODY}(?=(?::\d+|\(\d+[,:)]|[,:] line \d))|^${SPACED_DIAGNOSTIC_BODY}(?=(?:: line \d+|:\d+:\d+ - |\(\d+,\d+\): )))${LINE_AND_COLUMN}`,
  "gu",
);
// Node stack frames with spaces or colons in directory names (e.g. `at fn (/tmp/queue:old/source dir/index.js:14:6)`).
const NODE_LOCATION = String.raw`(?:\/(?!\/)|[A-Za-z]:[\\/])(?:[^:]|:(?!\s|\/\/))+:\d+:\d+`;
const NODE_FRAME_PATTERN = new RegExp(
  String.raw`^\s*at (?:[^(]+ \((${NODE_LOCATION})\)|(?:async )?(${NODE_LOCATION}))$`,
  "du",
);
// Man-page single-digit extension after troff/mandoc/tbl or standalone `name.1:line:`.
const MANPAGE_LOCATION_PATTERN = new RegExp(
  String.raw`(?:(?<=^(?:(?:troff|tbl): ?|mandoc: ))[${WORD}.\-]+|(?<![${WORD}./\\-])[\p{L}_-]+\.\d(?=(?::\d+){1,2}: ))(?:\.\d)?(?::\d+){1,2}(?=: )`,
  "gu",
);
const PRETTIER_BARE_FILE_PATTERN = new RegExp(
  String.raw`^${FIRST_CHAR}+${FILE_EXT}(?=: SyntaxError: )`,
  "u",
);
const GREP_CONTEXT_SEGMENT_PATTERN = new RegExp(String.raw`^(.+?${FILE_EXT})-(\d+)-(.*)$`, "u");
// Tail-anchored O(1) position suffixes right after a path.
const POSITION_AFTER_PATH_PATTERN =
  /^(?::?\((\d+)(?:[,:] ?(\d+))?\)| \((\d+):\d+\)(?=: |\s*$)| (\d+):\d+-\d+(?::\d+)?(?=\s*$)|:\[(\d+)(?:,(\d+))?\]|(?:[,:]?(?: on)? |:)line:? (\d+)\b| \(line (\d+)\)| (\d+):(\d+)(?= {2})|\[(\d+)\](?=:))/u;
const WEBPACK_LINE_ONLY_PATTERN = /^ (\d+):\d+(?=\s*$)/u;
const QUOTED_COLON_POSITION_PATTERN = /^:(\d+)(?::(\d+))?(?!\d)/u;

function isQuoteChar(ch: string | undefined): boolean {
  return ch === '"' || ch === "'" || ch === "`";
}

function canOpenQuote(line: string, index: number, quote: string): boolean {
  if (index === 0) return true;
  const prev = line[index - 1]!;
  if (!WORD_CHAR.test(prev)) return true;
  if (quote !== '"' && quote !== "'") return false;
  if (/^[rfbu]$/i.test(prev) && (index === 1 || !WORD_CHAR.test(line[index - 2]!))) return true;
  return (
    index >= 2 &&
    /^(?:rf|fr|rb|br)$/i.test(line.slice(index - 2, index)) &&
    (index === 2 || !WORD_CHAR.test(line[index - 3]!))
  );
}

function isUrlTrailingChar(c: number): boolean {
  return (
    c === 46 ||
    c === 44 ||
    c === 58 ||
    c === 59 ||
    c === 33 ||
    c === 63 ||
    c === 42 ||
    c === 0x2026 ||
    c === 0x00ab ||
    c === 0x00bb ||
    (c >= 0x2018 && c <= 0x201f) ||
    c === 0x2039 ||
    c === 0x203a
  );
}

// Single-pass O(N) balanced delimiter and punctuation trimmer for URLs.
function trimBalancedUrl(raw: string): string {
  const scriptStop = scriptPunctuationAfterAscii(raw);
  const source = scriptStop > 0 ? raw.slice(0, scriptStop) : raw;
  let end = source.length;
  while (end > 0 && isUrlTrailingChar(source.charCodeAt(end - 1))) end -= 1;
  if (end === 0) return "";
  const last = source.charCodeAt(end - 1);
  if (last !== 41 && last !== 93 && last !== 125) return source.slice(0, end);
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let unmatched: number[] | null = null;
  for (let i = 0; i < end; i += 1) {
    const ch = source.charCodeAt(i);
    if (ch === 40) paren += 1;
    else if (ch === 41) {
      if (paren > 0) paren -= 1;
      else (unmatched ??= []).push(i);
    } else if (ch === 91) bracket += 1;
    else if (ch === 93) {
      if (bracket > 0) bracket -= 1;
      else (unmatched ??= []).push(i);
    } else if (ch === 123) brace += 1;
    else if (ch === 125) {
      if (brace > 0) brace -= 1;
      else (unmatched ??= []).push(i);
    }
  }
  let unmatchedTop = unmatched ? unmatched.length - 1 : -1;
  while (end > 0) {
    if (unmatchedTop >= 0 && unmatched![unmatchedTop] === end - 1) {
      end -= 1;
      unmatchedTop -= 1;
    } else if (isUrlTrailingChar(source.charCodeAt(end - 1))) {
      end -= 1;
    } else {
      break;
    }
  }
  return source.slice(0, end);
}

// Blanks the `](` that ends a Markdown label so a URL in the label stops there, keeping indices intact.
function separateMarkdownLinkDestinations(line: string): string {
  if (!line.includes("](")) return line;
  const labelOpeners: boolean[] = [];
  let inUrl = false;
  return line.replace(/\\[\\[\]]|\[|\]\(?|(?:https?|file):\/\/|[\s"'`<>]+/giu, (token) => {
    if (token === "[") {
      labelOpeners.push(!inUrl);
    } else if (token.startsWith("]")) {
      if (labelOpeners.pop() && token === "](") {
        inUrl = false;
        return "  ";
      }
    } else if (!token.startsWith("\\")) {
      inUrl = token.includes("://");
    }
    return token;
  });
}

function hasOddPrecedingBackslashes(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === "\\"; i -= 1) backslashes += 1;
  return (backslashes & 1) === 1;
}

function normalizeFileUrl(url: string): string | null {
  try {
    const uri = new URL(url);
    if (uri.protocol !== "file:") return null;
    const lineHash = /^#L(\d+)(?:C(\d+)|:(\d+))?$/u.exec(uri.hash);
    const pathPosition =
      lineHash === null && uri.hash === "" ? /:(\d+)(?::(\d+))?$/u.exec(uri.pathname) : null;
    const hashPosition =
      lineHash === null && pathPosition === null && uri.hash !== ""
        ? /:(\d+)(?::(\d+))?$/u.exec(uri.hash)
        : null;
    const pathname = (
      pathPosition ? uri.pathname.slice(0, pathPosition.index) : uri.pathname
    ).replace(/^\/([a-z])%3a\//iu, "/$1:/");
    if (pathname === "/" || /%00|^\/(?:\/|%2f|%5c)/iu.test(pathname)) return null;
    let hash = uri.hash;
    if (lineHash) {
      const col = lineHash[2] ?? lineHash[3];
      hash = `#L${lineHash[1]}${col ? `C${col}` : ""}`;
    } else if (pathPosition) {
      hash = `#L${pathPosition[1]}${pathPosition[2] ? `C${pathPosition[2]}` : ""}`;
    } else if (hashPosition) {
      hash = `#L${hashPosition[1]}${hashPosition[2] ? `C${hashPosition[2]}` : ""}`;
    }
    const host = uri.hostname && uri.hostname.toLowerCase() !== "localhost" ? uri.hostname : "";
    return `file://${host}${pathname}${uri.search}${hash}`;
  } catch {
    return null;
  }
}

function isTokenBoundaryChar(c: number): boolean {
  return (
    c === 32 || c === 9 || c === 34 || c === 39 || c === 96 || c === 40 || c === 91 || c === 60
  );
}

function isAsciiLetter(c: number): boolean {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

// Single forward O(N) pass tracking token boundaries monotonically without backward rescans.
function maskShellEscapedSpaces(line: string, quotedRanges: ReadonlyArray<LinkRange>): string {
  if (!line.includes("\\ ")) return line;
  let rangeIndex = 0;
  let tokenStart = 0;
  let tokenBlocked = false;
  let lastCopied = 0;
  let parts: string[] | null = null;
  const len = line.length;
  for (let i = 0; i < len; i += 1) {
    while (rangeIndex < quotedRanges.length && quotedRanges[rangeIndex]!.end <= i) {
      rangeIndex += 1;
    }
    const quoted = quotedRanges[rangeIndex];
    if (quoted && i >= quoted.start && i < quoted.end) {
      i = quoted.end - 1;
      tokenStart = quoted.end;
      tokenBlocked = false;
      continue;
    }
    const code = line.charCodeAt(i);
    if (isTokenBoundaryChar(code)) {
      tokenStart = i + 1;
      tokenBlocked = false;
      continue;
    }
    if (code === 92 && i + 1 < len) {
      const next = line.charCodeAt(i + 1);
      if (next === 32) {
        const isDrivePrefix =
          i === tokenStart + 2 &&
          isAsciiLetter(line.charCodeAt(tokenStart)) &&
          line.charCodeAt(tokenStart + 1) === 58;
        if (!tokenBlocked && !isDrivePrefix) {
          (parts ??= []).push(line.slice(lastCopied, i), "__");
          lastCopied = i + 2;
          i += 1;
        }
      } else if (next !== 9 && next !== 10 && next !== 13) {
        tokenBlocked = true;
      }
    }
  }
  if (!parts) return line;
  parts.push(line.slice(lastCopied));
  return parts.join("");
}

function mergeRanges(ranges: LinkRange[]): LinkRange[] {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LinkRange[] = [ranges[0]!];
  for (let i = 1; i < ranges.length; i += 1) {
    const next = ranges[i]!;
    const prev = merged[merged.length - 1]!;
    if (next.start <= prev.end) {
      if (next.end > prev.end) merged[merged.length - 1] = { start: prev.start, end: next.end };
    } else {
      merged.push(next);
    }
  }
  return merged;
}

function firstEndingAfter(ranges: readonly LinkRange[], start: number): number {
  const len = ranges.length;
  if (len === 0 || ranges[len - 1]!.end <= start) return len;
  let low = 0;
  let high = len;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ranges[mid]!.end > start) high = mid;
    else low = mid + 1;
  }
  return low;
}

function hasOverlappingRange(ranges: readonly LinkRange[], start: number, end: number): boolean {
  const index = firstEndingAfter(ranges, start);
  return index < ranges.length && ranges[index]!.start < end;
}

function isContainedInRange(ranges: readonly LinkRange[], start: number, end: number): boolean {
  const index = firstEndingAfter(ranges, start);
  return index < ranges.length && ranges[index]!.start <= start && end <= ranges[index]!.end;
}

function extractTrailingDiagnosticPositions(line: string): Map<number, string> | null {
  if (!line.endsWith(")") || (!line.includes("SyntaxError:") && !line.includes("[plugin:"))) {
    return null;
  }
  const endPos = /\((\d+):(\d+)\)$/u.exec(line);
  if (!endPos) return null;
  const positions = new Map<number, string>();
  // Prettier counts columns from 1; Babel/Vite plugins count columns from 0 (emit line-only).
  if (line.startsWith("[error] ")) {
    positions.set(8, `${endPos[1]}:${endPos[2]}`);
  }
  for (const match of line.matchAll(/SyntaxError: |\[plugin:[\w:-]+\] /gu)) {
    positions.set(match.index + match[0].length, endPos[1]!);
  }
  return positions.size > 0 ? positions : null;
}

/** The links on a line. Matches may overlap; the first one that names a file is the link. */
export function extractTerminalLinks(line: string): TerminalLinkMatch[] {
  if (!/[.:/\\(]/u.test(line)) return [];
  const links: TerminalLinkMatch[] = [];
  const rawReserved: LinkRange[] = [];
  const rawScpRanges: LinkRange[] = [];
  const separatedLine = separateMarkdownLinkDestinations(line);

  if (line.includes("://")) {
    for (const { 0: raw, index: start } of separatedLine.matchAll(URL_PATTERN)) {
      const text = trimBalancedUrl(raw);
      if (text.length <= text.indexOf("://") + 3) continue;
      const match: TerminalLinkMatch = { kind: "url", text, start, end: start + text.length };
      links.push(match);
      rawReserved.push(match);
    }
    for (const { 0: raw, index: start } of separatedLine.matchAll(FILE_URL_PATTERN)) {
      const url = trimBalancedUrl(raw);
      if (url.length <= 7) continue;
      const text = normalizeFileUrl(url);
      if (!text) continue;
      const match: TerminalLinkMatch = { kind: "path", text, start, end: start + url.length };
      links.push(match);
      rawReserved.push(match);
    }
    for (const { 0: raw, index: start } of separatedLine.matchAll(OTHER_SCHEME_URL_PATTERN)) {
      if (/^(?:https?|file):\/\//iu.test(raw)) continue;
      const url = trimBalancedUrl(raw);
      if (url.length > url.indexOf("://") + 3) {
        rawReserved.push({ start, end: start + url.length });
      }
    }
  }
  if (line.includes("@") && line.includes(":")) {
    for (const { 0: raw, index: start } of line.matchAll(SCP_REMOTE_PATTERN)) {
      rawScpRanges.push({ start, end: start + raw.length });
    }
  }
  if (line.includes("HTTP/")) {
    for (const { 0: raw, index: start } of line.matchAll(HTTP_REQUEST_PATTERN)) {
      rawReserved.push({ start, end: start + raw.length });
    }
  }
  if (line.includes("?")) {
    for (const { 0: raw, index: start } of line.matchAll(REQUEST_ROUTE_PATTERN)) {
      rawReserved.push({ start, end: start + raw.length });
    }
  }
  const prompt = /^(?:(?:[A-Za-z]+ )?([A-Za-z]:[\\/][^<>]*)|PS ((?:\\\\|\/)[^<>]*))>/u.exec(line);
  const promptPath = prompt?.[1] ?? prompt?.[2];
  if (promptPath?.includes(" ")) {
    const start = prompt![0].length - promptPath.length - 1;
    const match: TerminalLinkMatch = {
      kind: "path",
      text: promptPath,
      start,
      end: start + promptPath.length,
    };
    links.push(match);
    rawReserved.push(match);
  }

  const reserved = mergeRanges(rawReserved);
  const scpRanges = mergeRanges(rawScpRanges);
  const diagnosticPositions = extractTrailingDiagnosticPositions(line);
  const trimmedLineEnd = line.trimEnd().length;
  const seenPathSpans = new Set<string>();

  const addPath = (
    rawPath: string,
    start: number,
    unescape: "none" | "spaces" | "backslashes" = "none",
  ) => {
    let path = rawPath;
    // Trim closing single-star Markdown italic delimiter without touching globs such as `/tmp/*`.
    if (
      path.endsWith("*") &&
      !path.endsWith("/*") &&
      !path.endsWith("\\*") &&
      start > 0 &&
      line[start - 1] === "*"
    ) {
      path = path.slice(0, -1);
      if (path.length === 0) return;
    }
    const end = start + path.length;
    if (hasOverlappingRange(reserved, start, end) || isContainedInRange(scpRanges, start, end)) {
      return;
    }
    const spanKey = `${start}:${end}`;
    if (seenPathSpans.has(spanKey)) return;

    const isWrappedInMatchingQuote =
      start > 0 && isQuoteChar(line[start - 1]) && line[end] === line[start - 1];
    const hasTrailingPosition = /:\d+$/u.test(path);
    const tailStart = isWrappedInMatchingQuote ? end + 1 : end;
    const tail = line.slice(tailStart, tailStart + 64);

    // Grep/rg `-C` context lines start at line start with `path-line-text` and no colon.
    const driveOffset = /^[A-Za-z]:/u.test(path) ? 2 : 0;
    if (
      !isWrappedInMatchingQuote &&
      !hasTrailingPosition &&
      line[end] !== ":" &&
      !path.includes(":", driveOffset) &&
      (start === 0 || !/\S/u.test(line.slice(0, start)))
    ) {
      const lastSlash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
      const grepContext =
        lastSlash >= 0 ? GREP_CONTEXT_SEGMENT_PATTERN.exec(path.slice(lastSlash + 1)) : null;
      if (grepContext) {
        const prefix = path.slice(0, lastSlash + 1) + grepContext[1]!;
        const value = unescape === "spaces" ? prefix.replaceAll("\\ ", " ") : prefix;
        seenPathSpans.add(spanKey);
        links.push({ kind: "path", text: `${value}:${grepContext[2]}`, start, end });
        if (grepContext[3]!.length > 0) {
          const literal = unescape === "spaces" ? path.replaceAll("\\ ", " ") : path;
          links.push({ kind: "path", text: literal, start, end });
        }
        return;
      }
    }

    const colonPosition =
      !hasTrailingPosition && isWrappedInMatchingQuote
        ? QUOTED_COLON_POSITION_PATTERN.exec(tail)
        : null;
    const afterPosition =
      hasTrailingPosition || colonPosition ? null : POSITION_AFTER_PATH_PATTERN.exec(tail);
    let row: string | undefined = colonPosition?.[1];
    let column: string | undefined = colonPosition?.[2];

    if (afterPosition) {
      const matchEnd = tailStart + afterPosition[0].length;
      if (afterPosition[1] !== undefined) {
        const afterParen = tail.slice(afterPosition[0].length);
        if (
          afterPosition[2] !== undefined ||
          /^(?: ?:| [A-Z][a-z]+:)/u.test(afterParen) ||
          (matchEnd >= trimmedLineEnd && FILE_EXT_END.test(path))
        ) {
          row = afterPosition[1];
          column = afterPosition[2];
        }
      } else if (afterPosition[3] !== undefined) {
        // Rollup `(row:col)` uses 0-based columns; emit line-only when followed by `: ` or EOL.
        if (tail.startsWith(": ", afterPosition[0].length) || matchEnd >= trimmedLineEnd) {
          row = afterPosition[3];
        }
      } else if (afterPosition[4] !== undefined) {
        // Webpack `row:col-end` uses 0-based columns; emit line-only at EOL.
        if (matchEnd >= trimmedLineEnd) row = afterPosition[4];
      } else {
        row =
          afterPosition[5] ??
          afterPosition[7] ??
          afterPosition[8] ??
          afterPosition[9] ??
          afterPosition[11];
        column = afterPosition[6] ?? afterPosition[10];
      }
    } else if (
      !hasTrailingPosition &&
      !colonPosition &&
      /^(?:ERROR|WARNING) in $/u.test(line.slice(0, start))
    ) {
      const webpackLine = WEBPACK_LINE_ONLY_PATTERN.exec(tail);
      if (webpackLine && tailStart + webpackLine[0].length >= trimmedLineEnd) {
        row = webpackLine[1];
      }
    }

    const diagnosticPosition =
      !hasTrailingPosition &&
      row === undefined &&
      tail.startsWith(": ") &&
      diagnosticPositions?.get(start);
    const value =
      unescape === "spaces"
        ? path.replaceAll("\\ ", " ")
        : unescape === "backslashes"
          ? path.replaceAll("\\\\", "\\")
          : path;
    const suffix = diagnosticPosition
      ? `:${diagnosticPosition}`
      : `${row !== undefined ? `:${row}` : ""}${column !== undefined ? `:${column}` : ""}`;
    seenPathSpans.add(spanKey);
    links.push({ kind: "path", text: `${value}${suffix}`, start, end });
  };

  if (line.includes("at ")) {
    const frame = NODE_FRAME_PATTERN.exec(line)?.indices;
    const loc = frame?.[1] ?? frame?.[2];
    if (loc) addPath(line.slice(loc[0], loc[1]), loc[0]);
  }
  if (diagnosticPositions?.has(8)) {
    const prettierFile = PRETTIER_BARE_FILE_PATTERN.exec(line.slice(8));
    if (prettierFile) addPath(prettierFile[0], 8);
  }

  // Linear O(N) quote scan prevents ReDoS on unclosed quotes and handles nested/JSON-escaped quotes.
  const quotedRanges: LinkRange[] = [];
  if (line.includes('"') || line.includes("'") || line.includes("`")) {
    const exhaustedQuotes = new Set<string>();
    const consumedClosers = new Set<number>();
    for (let i = 0; i < line.length; i += 1) {
      const q = line[i]!;
      if (!isQuoteChar(q) || consumedClosers.has(i) || exhaustedQuotes.has(q)) continue;
      const escapedOpener = q === '"' && hasOddPrecedingBackslashes(line, i);
      if (!escapedOpener && !canOpenQuote(line, i, q)) continue;
      const close = line.indexOf(q, i + 1);
      if (close === -1) {
        exhaustedQuotes.add(q);
        continue;
      }
      const escapedCloser = q === '"' && close > i + 1 && hasOddPrecedingBackslashes(line, close);
      // Inside a plain `"..."`, `\"` before non-space opens an inner JSON-escaped quote rather than closing it.
      if (
        !escapedOpener &&
        escapedCloser &&
        close + 1 < line.length &&
        !/\s/u.test(line[close + 1]!)
      ) {
        continue;
      }
      if (close + 1 < line.length && WORD_CHAR.test(line[close + 1]!)) continue;
      const pathEnd = escapedOpener && escapedCloser ? close - 1 : close;
      const path = line.slice(i + 1, pathEnd);
      consumedClosers.add(close);
      // Let single-quoted paths inside a double-quoted diagnostic (e.g. JSON ENOENT) still be scanned.
      const hasInnerSingleQuote = q === '"' && /(?:^|\s)'|'(?:\s|$)/u.test(path);
      if (!hasInnerSingleQuote) {
        quotedRanges.push({ start: i, end: close + 1 });
        const jsonEscapedBackslashes =
          q === '"' &&
          path.includes("\\\\") &&
          !path.replaceAll("\\\\", "").includes("\\") &&
          /^(?:[A-Za-z]:\\\\|\\\\\\\\\?\\\\|\\\\\\\\[^\\]+\\\\|[^\\]+\\\\)/u.test(path);
        if (
          path.length > 0 &&
          QUOTED_PATH_CANDIDATE.test(path) &&
          (jsonEscapedBackslashes ||
            /[ ,'’]/u.test(path) ||
            !/[/\\]/u.test(path) ||
            line[close + 1] === ":")
        ) {
          addPath(path, i + 1, jsonEscapedBackslashes ? "backslashes" : "none");
        }
        if (q !== '"' || !path.includes("'")) {
          i = close;
        }
      }
    }
  }

  if (line.includes(" ") && line.includes(".")) {
    if (line.includes("/") || line.includes("\\")) {
      for (const { 0: path, index } of line.matchAll(SPACED_PATTERN)) {
        if (path.includes(" ")) addPath(path, index);
      }
    }
    if (line.includes(":") || line.includes("(")) {
      for (const { 0: path, index } of line.matchAll(SPACED_DIAGNOSTIC_PATTERN)) {
        if (path.includes(" ")) addPath(path, index);
      }
    }
  }
  if (line.includes(": ") && /\.\d:\d+/u.test(line)) {
    for (const { 0: path, index } of line.matchAll(MANPAGE_LOCATION_PATTERN)) {
      addPath(path, index);
    }
  }
  // Keep terminal offsets while treating unquoted POSIX `\ ` as part of the token.
  const tokens = maskShellEscapedSpaces(line, quotedRanges);
  for (const { 0: path, index } of tokens.matchAll(PATH_PATTERN)) {
    const raw = line.slice(index, index + path.length);
    addPath(raw, index, raw !== path ? "spaces" : "none");
  }
  return links;
}

export function isTerminalUrl(value: string): boolean {
  return /^https?:\/\//iu.test(value);
}

/**
 * Explicit OSC 8 targets may be `file://` URIs; everything else is a path relative to `cwd`.
 * `hostname` is the terminal's environment's, which producers such as GNU `ls` put in the URI.
 * A URI's path is the exact filename, so only its `#L12C3` hash is a position.
 */
export function resolveTerminalLinkTarget(text: string, cwd: string, hostname?: string): string {
  const fileUrl = /^file:\/\//iu.test(text) ? parseFileUrlHref(text, hostname) : null;
  if (!fileUrl) return resolvePathLinkTarget(text, cwd);
  // Keep URI identity until consumers decode the filename, separately from its position.
  const uri = new URL(text);
  if (!fileUrl.path.startsWith("\\")) uri.hostname = "";
  return uri.href;
}

export function collectWrappedTerminalLinkLine(
  bufferLineNumber: number,
  getLine: (bufferLineIndex: number) => TerminalBufferLineLike | null | undefined,
): WrappedTerminalLinkLine | null {
  const anchorLine = getLine(bufferLineNumber - 1);
  if (!anchorLine) return null;

  let startBufferLineNumber = bufferLineNumber;
  let startLine = anchorLine;

  while (startBufferLineNumber > 1 && startLine.isWrapped) {
    const previousLine = getLine(startBufferLineNumber - 2);
    if (!previousLine) return null;
    startBufferLineNumber -= 1;
    startLine = previousLine;
  }

  const segments: WrappedTerminalLinkLineSegment[] = [];
  let nextStartIndex = 0;
  let currentBufferLineNumber = startBufferLineNumber;

  while (true) {
    const currentLine = getLine(currentBufferLineNumber - 1);
    if (!currentLine) break;

    const nextLine = getLine(currentBufferLineNumber);
    const hasWrappedContinuation = nextLine?.isWrapped === true;
    const text = currentLine.translateToString(!hasWrappedContinuation);

    segments.push({
      bufferLineNumber: currentBufferLineNumber,
      text,
      startIndex: nextStartIndex,
      endIndex: nextStartIndex + text.length,
    });
    nextStartIndex += text.length;

    if (!hasWrappedContinuation) break;
    currentBufferLineNumber += 1;
  }

  return {
    text: segments.map((segment) => segment.text).join(""),
    segments,
  };
}

export function isTerminalLinkActivation(
  event: Pick<MouseEvent, "metaKey" | "ctrlKey">,
  platform = typeof navigator === "undefined" ? "" : navigator.platform,
): boolean {
  if (platform.length === 0) return false;
  return isMacPlatform(platform)
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
}
