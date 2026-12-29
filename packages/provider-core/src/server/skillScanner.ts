import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

const DEFAULT_SKILL_READ_CHUNK_BYTES = 1024;

const DASH = 0x2d;
const CR = 0x0d;
const LF = 0x0a;

/** A symlink loop (ELOOP, mapped to BadResource) resolves nowhere, like a dangling link. */
export function isSymlinkLoopError({ reason }: PlatformError.PlatformError): boolean {
  return (
    reason._tag === "BadResource" &&
    typeof reason.cause === "object" &&
    reason.cause !== null &&
    "code" in reason.cause &&
    reason.cause.code === "ELOOP"
  );
}

export function normalizeSkillPathForComparison(
  value: string,
  sep: string,
  isWindows: boolean,
): string {
  const normalized = isWindows ? value.toLowerCase() : value;
  return normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized;
}

export function isWithinSkillDirectory(
  candidate: string,
  base: string,
  sep: string,
  isWindows: boolean,
  allowEqual = false,
): boolean {
  const left = normalizeSkillPathForComparison(candidate, sep, isWindows);
  const right = normalizeSkillPathForComparison(base, sep, isWindows);
  if (left === right) return allowEqual;
  const prefix = right.endsWith(sep) ? right : `${right}${sep}`;
  return left.startsWith(prefix);
}

export interface SkillFrontmatterReadResult {
  readonly bytes: Uint8Array;
  readonly bytesRead: number;
  readonly hasFrontmatter: boolean;
  readonly exceededLimit: boolean;
}

function concatUint8Chunks(chunks: ReadonlyArray<Uint8Array>, sliceEnd?: number): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const length = sliceEnd === undefined ? total : Math.min(total, sliceEnd);
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset >= length) break;
    const remaining = length - offset;
    const part = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

/** Finds the byte offset after the second `---` anywhere in the stream. */
function makeAnywhereFrontmatterScanner() {
  let bytesSeen = 0;
  let dashes = 0;
  let markers = 0;
  let endOffset: number | undefined;
  return {
    push(chunk: Uint8Array): boolean {
      for (const byte of chunk) {
        bytesSeen += 1;
        dashes = byte === DASH ? dashes + 1 : 0;
        if (dashes === 3) {
          dashes = 0;
          markers += 1;
          if (markers === 2) {
            endOffset = bytesSeen;
            return true;
          }
        }
      }
      return false;
    },
    finish() {
      return {
        hasFrontmatter: endOffset !== undefined,
        endOffset,
      };
    },
  };
}

/**
 * Matches a leading YAML fence (`^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)`) across arbitrary chunk
 * boundaries and stops immediately once frontmatter closes or the opening fence fails.
 */
function makeLeadingFenceFrontmatterScanner() {
  let state:
    | "open-0"
    | "open-1"
    | "open-2"
    | "open-eol"
    | "open-cr"
    | "line-start"
    | "closing-cr"
    | "mid-line"
    | "no-frontmatter"
    | "done" = "open-0";
  let bytesSeen = 0;
  let lineDashes = 0;
  let endOffset: number | undefined;

  return {
    push(chunk: Uint8Array): boolean {
      for (const byte of chunk) {
        bytesSeen += 1;
        switch (state) {
          case "open-0":
            state = byte === DASH ? "open-1" : "no-frontmatter";
            break;
          case "open-1":
            state = byte === DASH ? "open-2" : "no-frontmatter";
            break;
          case "open-2":
            state = byte === DASH ? "open-eol" : "no-frontmatter";
            break;
          case "open-eol":
            if (byte === LF) {
              state = "line-start";
              lineDashes = 0;
            } else if (byte === CR) {
              state = "open-cr";
            } else {
              state = "no-frontmatter";
            }
            break;
          case "open-cr":
            if (byte === LF) {
              state = "line-start";
              lineDashes = 0;
            } else {
              state = "no-frontmatter";
            }
            break;
          case "line-start":
            if (byte === DASH && lineDashes < 3) {
              lineDashes += 1;
            } else if (lineDashes === 3 && byte === LF) {
              endOffset = bytesSeen;
              state = "done";
              return true;
            } else if (lineDashes === 3 && byte === CR) {
              state = "closing-cr";
            } else if (byte === LF) {
              lineDashes = 0;
            } else {
              lineDashes = 0;
              state = "mid-line";
            }
            break;
          case "closing-cr":
            if (byte === LF) {
              endOffset = bytesSeen;
              state = "done";
              return true;
            }
            lineDashes = 0;
            state = "mid-line";
            break;
          case "mid-line":
            if (byte === LF) {
              lineDashes = 0;
              state = "line-start";
            }
            break;
          case "no-frontmatter":
          case "done":
            return true;
        }
        if (state === "no-frontmatter") return true;
      }
      return false;
    },
    finish() {
      if (state === "done") {
        return { hasFrontmatter: true, endOffset };
      }
      if (state === "line-start" && lineDashes === 3) {
        return { hasFrontmatter: true, endOffset: bytesSeen };
      }
      return { hasFrontmatter: false, endOffset: undefined };
    },
  };
}

/**
 * Streams only the frontmatter prefix of a `SKILL.md` file in small chunks so large skill bodies
 * are never read into memory or charged against scan byte budgets.
 */
export const readSkillFrontmatterBytes = Effect.fn("skillScanner.readSkillFrontmatterBytes")(
  function* (input: {
    readonly filePath: string;
    readonly maxBytes: number;
    readonly chunkSize?: number;
    readonly mode: "leading-fence" | "anywhere";
  }): Effect.fn.Return<
    SkillFrontmatterReadResult,
    PlatformError.PlatformError,
    FileSystem.FileSystem
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const maxBytes = Math.max(0, input.maxBytes);
    const chunkSize = input.chunkSize ?? DEFAULT_SKILL_READ_CHUNK_BYTES;
    const scanner =
      input.mode === "leading-fence"
        ? makeLeadingFenceFrontmatterScanner()
        : makeAnywhereFrontmatterScanner();

    const chunks = yield* fileSystem
      .stream(input.filePath, { bytesToRead: maxBytes + 1, chunkSize })
      .pipe(
        Stream.takeUntil((chunk) => scanner.push(chunk)),
        Stream.runCollect,
      );

    let bytesRead = 0;
    for (const chunk of chunks) bytesRead += chunk.byteLength;
    const { hasFrontmatter, endOffset } = scanner.finish();
    const effectiveBytes = endOffset ?? bytesRead;
    const exceededLimit =
      input.mode === "anywhere"
        ? effectiveBytes > maxBytes
        : !hasFrontmatter && bytesRead > maxBytes;
    const bytes = concatUint8Chunks(chunks, endOffset);
    return {
      bytes,
      bytesRead,
      hasFrontmatter: hasFrontmatter && effectiveBytes <= maxBytes,
      exceededLimit,
    };
  },
);

const utf8Decoder = new TextDecoder("utf-8");

export const readSkillFrontmatterText = Effect.fn("skillScanner.readSkillFrontmatterText")(
  function* (input: {
    readonly filePath: string;
    readonly maxBytes: number;
    readonly chunkSize?: number;
    readonly mode: "leading-fence" | "anywhere";
  }) {
    const result = yield* readSkillFrontmatterBytes(input);
    return {
      ...result,
      text: utf8Decoder.decode(result.bytes),
    };
  },
);
