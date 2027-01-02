import * as HostProcess from "@cheche/shared/HostProcess";
import { OrchestratorMcpFailure, ThreadHandoffError } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as IgnoreFile from "effect/IgnoreFile";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PathFilter from "effect/PathFilter";
import { workspaceFsPromises } from "../../AsarSafeFileSystem.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

const MAX_ENTRIES = 10_000;
const MAX_IGNORE_BYTES = 128 * 1024;
const MAX_IGNORE_RULES = 4096;
const BLOCK = 512;
const tooLarge = new ThreadHandoffError({
  reason: "refused",
  message: "The No project folder exceeds the move limit of 50 MiB or 10,000 entries.",
});
const ignoreTooLarge = new ThreadHandoffError({
  reason: "refused",
  message: "The No project folder exceeds the .gitignore limit of 128 KiB or 4,096 rules.",
});
const unsupported = new ThreadHandoffError({
  reason: "refused",
  message:
    "A No project move cannot include Git repositories, links, special files or unsafe names.",
});
const invalid = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "The No project folder could not be unpacked safely.",
});
const omitted = (part: string) => /^(?:node_modules$|\.env(?:\.|$))/i.test(part);
const unsafe = (part: string) =>
  !part ||
  /^(?:\.{1,2}|\.git|(?:aux|con|prn|nul|com[1-9]|lpt[1-9])(?:\..*)?)$/i.test(part) ||
  /[\\/:*?"<>|\p{Cc}]|[. ]$/u.test(part);
const padding = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK;

// Git folds ASCII for core.ignoreCase. Effect's matcher is case-sensitive.
const foldPath = (path: string) => path.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const POSIX_CLASSES = new Set([
  "alnum",
  "alpha",
  "blank",
  "cntrl",
  "digit",
  "graph",
  "lower",
  "print",
  "punct",
  "space",
  "upper",
  "word",
  "xdigit",
]);

function foldClass(
  chars: ReadonlyArray<string>,
  open: number,
): { readonly text: string; readonly end: number } | undefined {
  let i = open + 1;
  let out = "[";
  if (chars[i] === "!" || chars[i] === "^") out += chars[i++];
  for (let first = true; i < chars.length; i++, first = false) {
    const start = i;
    let char = chars[i]!;
    if (char === "/" || char === "\n" || char === "\r") return undefined;
    if (char === "]" && !first) return { text: out + "]", end: i };
    if (char === "[" && chars[i + 1] === ":") {
      let close = -1;
      for (let k = i + 2; k < chars.length && k <= i + 8; k++) {
        if (chars[k] === ":" && chars[k + 1] === "]") {
          close = k;
          break;
        }
      }
      if (close !== -1) {
        const name = chars.slice(i + 2, close).join("");
        if (POSIX_CLASSES.has(name)) {
          out += name === "upper" ? "[:alpha:]" : chars.slice(i, close + 2).join("");
          i = close + 1;
          continue;
        }
      }
    }
    if (char === "\\" && i + 1 < chars.length && chars[i + 1] !== "\n" && chars[i + 1] !== "\r") {
      char = chars[++i]!;
    }
    if (
      chars[i + 1] === "-" &&
      i + 2 < chars.length &&
      chars[i + 2] !== "]" &&
      chars[i + 2] !== "\n" &&
      chars[i + 2] !== "\r"
    ) {
      let next = i + 2;
      if (chars[next] === "/") return undefined;
      if (
        chars[next] === "\\" &&
        next + 1 < chars.length &&
        chars[next + 1] !== "\n" &&
        chars[next + 1] !== "\r"
      ) {
        next++;
      }
      const endChar = chars[next]!;
      const raw = chars.slice(start, next + 1).join("");
      // Preserve punctuation in ranges such as [X-c] or [X-\c] and add folded uppercase letters.
      const from = char < "A" ? "A" : char;
      const to = endChar > "Z" ? "Z" : endChar;
      out += from > to ? raw : raw + foldPath(`${from}-${to}`);
      i = next;
      continue;
    }
    out += foldPath(chars.slice(start, i + 1).join(""));
  }
  return undefined;
}

function foldPatterns(source: string) {
  const chars = Array.from(source);
  let out = "";
  let lineStart = true;
  let classes = true;
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    if (lineStart && char === "#") {
      let end = i + 1;
      while (end < chars.length && chars[end] !== "\n") end++;
      out += chars.slice(i, end).join("");
      i = end - 1;
      lineStart = false;
      continue;
    }
    if (char === "\n" || char === "\r") {
      out += char;
      lineStart = true;
      classes = true;
      continue;
    }
    lineStart = false;
    if (char === "/") {
      out += char;
      classes = true;
      continue;
    }
    if (char === "\\" && i + 1 < chars.length && chars[i + 1] !== "\n" && chars[i + 1] !== "\r") {
      out += foldPath(char + chars[++i]!);
    } else if (char === "[" && classes) {
      const folded = foldClass(chars, i);
      if (folded !== undefined) {
        out += folded.text;
        i = folded.end;
      } else {
        classes = false;
        out += char;
      }
    } else {
      out += foldPath(char);
    }
  }
  return out;
}

function checksum(header: Buffer) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : header[i]!;
  return sum;
}

// Only plain ustar files and directories. A local PAX path carries long and non-ASCII names.
function tarHeader(name: string, type: "0" | "5" | "x", size: number, mode: number) {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100);
  const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, "0");
  header.write(octal(mode, 8), 100);
  header.write(octal(0, 8), 108);
  header.write(octal(0, 8), 116);
  header.write(octal(size, 12), 124);
  header.write(octal(0, 12), 136);
  header.write(type, 156);
  header.write("ustar\x0000", 257);
  header.write(octal(checksum(header), 7) + "\0 ", 148);
  return header;
}

function tarHeaders(name: string, directory: boolean, size: number, executable: boolean) {
  const mode = directory || executable ? 0o755 : 0o644;
  const type = directory ? "5" : "0";
  if (Buffer.byteLength(name) <= 100 && /^[\x20-\x7e]+$/.test(name)) {
    return tarHeader(name, type, size, mode);
  }
  const field = " path=" + name + "\n";
  let length = Buffer.byteLength(field) + 1;
  while (length !== Buffer.byteLength(String(length) + field))
    length = Buffer.byteLength(String(length) + field);
  const record = Buffer.from(String(length) + field);
  return Buffer.concat([
    tarHeader("./PaxHeader", "x", record.length, 0o644),
    record,
    Buffer.alloc(padding(record.length)),
    tarHeader("./PaxEntry", type, size, mode),
  ]);
}

const sameEntry = (actual: FileSystem.File.Info, expected: FileSystem.File.Info) =>
  actual.type === expected.type &&
  actual.dev === expected.dev &&
  Option.isSome(expected.ino) &&
  Option.getOrUndefined(actual.ino) === expected.ino.value;

const scanDirectory = (parent: string, remaining: number) =>
  Effect.tryPromise({
    try: async (signal) => {
      const entries = [];
      for await (const entry of await workspaceFsPromises.opendir(parent)) {
        if (signal.aborted || entries.length >= remaining) return null;
        entries.push(entry);
      }
      return entries;
    },
    catch: (cause) =>
      new ThreadHandoffError({
        reason: "failed",
        message: "Could not read the No project folder.",
        cause,
      }),
  });

export const pack = Effect.fn("HandoffScratch.pack")(
  function* (root: string, folder: string | null, outDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const invalidFolder = new ThreadHandoffError({
      reason: "refused",
      message: "This thread needs its own No project folder to move.",
    });
    if (
      folder === null ||
      path.resolve(folder) === path.resolve(root) ||
      path.dirname(path.resolve(folder)) !== path.resolve(root)
    )
      return yield* invalidFolder;
    const rootPath = yield* fs.realPath(root);
    const identity = yield* fs.lstat(folder);
    const base = yield* fs.realPath(folder);
    if (identity.type !== "Directory" || path.dirname(base) !== rootPath)
      return yield* invalidFolder;
    const output = path.relative(base, yield* fs.realPath(outDir));
    if (output !== ".." && !output.startsWith(".." + path.sep) && !path.isAbsolute(output)) {
      return yield* unsupported;
    }
    const windows = (yield* HostProcess.Platform) === "win32";
    const fold = (text: string) => (windows ? foldPath(text) : text);
    const bundlePath = path.join(outDir, "scratch.tar");
    const archive = yield* fs.open(bundlePath, { flag: "wx", mode: 0o600 });
    yield* archive.writeAll(tarHeader("./", "5", 0, 0o755));
    let bytes = 3 * BLOCK;
    let remaining = MAX_ENTRIES;
    let ignoreBytes = MAX_IGNORE_BYTES;
    let ignoreRules = MAX_IGNORE_RULES;
    const pending = [{ dir: "", rules: PathFilter.empty, expected: identity }];
    while (pending.length) {
      const { dir, rules, expected } = pending.pop()!;
      const parent = path.join(base, dir);
      const verifyDirectory = Effect.gen(function* () {
        if (
          (yield* fs.realPath(parent)) !== parent ||
          !sameEntry(yield* fs.lstat(parent), expected)
        )
          return yield* unsupported;
      });
      yield* verifyDirectory;
      const entries = yield* scanDirectory(parent, remaining);
      if (entries === null) return yield* tooLarge;
      remaining -= entries.length;
      yield* verifyDirectory;

      // Open both rules and data through the same identity check before reading any bytes.
      const readFile = (file: string, info: FileSystem.File.Info, buffer?: Buffer) =>
        Effect.scoped(
          Effect.gen(function* () {
            const source = yield* fs.open(file, { flag: "r" });
            const opened = yield* source.stat;
            yield* verifyDirectory;
            if (
              !sameEntry(opened, info) ||
              opened.size !== info.size ||
              Option.getOrUndefined(opened.nlink) !== 1n ||
              (yield* fs.realPath(file)) !== file ||
              !sameEntry(yield* fs.lstat(file), opened)
            )
              return yield* unsupported;
            const size = Number(info.size);
            let offset = 0;
            while (offset < size) {
              const chunk = yield* source.readAlloc(Math.min(size - offset, 128 * 1024));
              if (Option.isNone(chunk) || chunk.value.length === 0) return yield* unsupported;
              if (buffer) buffer.set(chunk.value, offset);
              else yield* archive.writeAll(chunk.value);
              offset += chunk.value.length;
            }
            if (
              (yield* source.stat).size !== info.size ||
              !sameEntry(yield* fs.lstat(file), info) ||
              (yield* fs.realPath(file)) !== file
            )
              return yield* unsupported;
          }),
        );
      let ignored = rules;
      const ignoreFiles = entries.filter((entry) => fold(entry.name) === ".gitignore");
      if (ignoreFiles.length > 1) return yield* unsupported;
      const ignoreFile = ignoreFiles[0];
      let ignoreContent: Buffer | undefined;
      if (ignoreFile) {
        const file = path.join(parent, ignoreFile.name);
        const info = yield* fs.lstat(file);
        if (info.type !== "File") return yield* unsupported;
        if (Number(info.size) > ignoreBytes) return yield* ignoreTooLarge;
        ignoreBytes -= Number(info.size);
        ignoreContent = Buffer.alloc(Number(info.size));
        yield* readFile(file, info, ignoreContent);
        const source = ignoreContent.toString("utf8");
        // Git strips the initial BOM, a final CR and unescaped trailing spaces, never tabs.
        for (const line of source.replace(/^\uFEFF/, "").split("\n")) {
          if (!line.startsWith("#") && !/^ *\r?$/.test(line) && --ignoreRules < 0) {
            return yield* ignoreTooLarge;
          }
        }
        ignored = PathFilter.concat(
          rules,
          IgnoreFile.gitignore(windows ? foldPatterns(source) : source, { scope: fold(dir) }),
        );
      }
      for (const entry of entries) {
        const { name } = entry;
        const relative = dir ? dir + "/" + name : name;
        const directory = entry.isDirectory();
        if (omitted(name) || PathFilter.excludes(ignored, fold(relative), { directory })) continue;
        if (unsafe(name) || (!directory && !entry.isFile())) return yield* unsupported;
        const file = path.join(parent, name);
        const info = yield* fs.lstat(file);
        if (
          info.type !== (directory ? "Directory" : "File") ||
          (!directory && Option.getOrUndefined(info.nlink) !== 1n)
        )
          return yield* unsupported;
        const size = directory ? 0 : Number(info.size);
        if (size > MAX_HANDOFF_BUNDLE_BYTES - bytes) return yield* tooLarge;
        const header = tarHeaders(
          "./" + relative + (directory ? "/" : ""),
          directory,
          size,
          (info.mode & 0o111) !== 0,
        );
        bytes += header.length + size + padding(size);
        if (bytes > MAX_HANDOFF_BUNDLE_BYTES) return yield* tooLarge;
        yield* archive.writeAll(header);
        if (directory) {
          pending.push({ dir: relative, rules: ignored, expected: info });
          continue;
        }
        if (entry === ignoreFile && ignoreContent) {
          if (size !== ignoreContent.length) return yield* unsupported;
          yield* archive.writeAll(ignoreContent);
        } else {
          yield* readFile(file, info);
        }
        if (padding(size)) yield* archive.writeAll(Buffer.alloc(padding(size)));
      }
      yield* verifyDirectory;
    }
    if ((yield* fs.realPath(folder)) !== base || !sameEntry(yield* fs.lstat(folder), identity))
      return yield* unsupported;
    yield* archive.writeAll(Buffer.alloc(2 * BLOCK));
    return { bundlePath, bundleBytes: bytes };
  },
  Effect.scoped,
  Effect.catchTags({
    PlatformError: (cause) =>
      Effect.fail(
        new ThreadHandoffError({
          reason: "failed",
          message: "Could not read the No project folder.",
          cause,
        }),
      ),
  }),
);

function octal(bytes: Buffer) {
  const field = bytes.toString("ascii").replace(/\0.*$/, "").trim();
  return /^[0-7]+$/.test(field) ? Number.parseInt(field, 8) : NaN;
}

function archiveEntries(bytes: Buffer) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const entries: Array<{ name: string; directory: boolean; mode: number; data: Buffer }> = [];
  const seen = new Set<string>();
  const directories = new Set<string>();
  let pax: string | undefined;
  let root = false;
  let offset = 0;
  while (offset + BLOCK <= bytes.length) {
    const header = bytes.subarray(offset, offset + BLOCK);
    if (header[0] === 0) {
      if (
        !root ||
        pax !== undefined ||
        bytes.length - offset < 2 * BLOCK ||
        bytes.subarray(offset).some((b) => b !== 0)
      )
        throw invalid;
      return entries;
    }
    if (
      header.toString("ascii", 257, 263) !== "ustar\0" ||
      checksum(header) !== octal(header.subarray(148, 156))
    )
      throw invalid;
    const type = header.toString("ascii", 156, 157);
    const mode = octal(header.subarray(100, 108));
    const size = octal(header.subarray(124, 136));
    offset += BLOCK;
    if (
      !Number.isSafeInteger(size) ||
      !Number.isSafeInteger(mode) ||
      mode > 0o777 ||
      offset + size > bytes.length ||
      header[157] !== 0
    )
      throw invalid;
    const data = bytes.subarray(offset, offset + size);
    offset += size + padding(size);
    if (type === "x") {
      if (pax !== undefined || !root || size > 128 * 1024) throw invalid;
      const record = /^(\d+) path=([^\n]+)\n$/.exec(decoder.decode(data));
      if (!record || Number(record[1]) !== size) throw invalid;
      pax = record[2];
      continue;
    }
    const directory = type === "5";
    if ((type !== "0" && !directory) || (directory && size !== 0)) throw invalid;
    const path = pax ?? decoder.decode(header.subarray(0, 100)).split("\0", 1)[0]!;
    pax = undefined;
    if (!root) {
      if (path !== "./" || !directory) throw invalid;
      root = true;
      continue;
    }
    if (!path.startsWith("./") || entries.length >= MAX_ENTRIES) throw invalid;
    const name = path.slice(2).replace(/\/$/, "");
    const slash = name.lastIndexOf("/");
    if (
      name.split("/").some((part) => unsafe(part) || omitted(part)) ||
      seen.has(name) ||
      (slash >= 0 && !directories.has(name.slice(0, slash)))
    )
      throw invalid;
    seen.add(name);
    if (directory) directories.add(name);
    entries.push({ name, directory, mode, data });
  }
  throw invalid;
}

// Validate everything before writing. The caller owns a new empty folder and rolls it back on failure.
export const unpack = Effect.fn("HandoffScratch.unpack")(
  function* (file: string, cwd: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const info = yield* fs.lstat(file);
    if (
      info.type !== "File" ||
      Number(info.size) > MAX_HANDOFF_BUNDLE_BYTES ||
      (yield* fs.lstat(cwd)).type !== "Directory" ||
      (yield* fs.readDirectory(cwd)).length
    )
      return yield* invalid;
    const archive = yield* fs.readFile(file);
    if (archive.length !== Number(info.size) || archive.length % BLOCK !== 0) return yield* invalid;
    const entries = yield* Effect.try({
      try: () =>
        archiveEntries(Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength)),
      catch: () => invalid,
    });
    for (const entry of entries) {
      const target = path.join(cwd, entry.name);
      if (entry.directory) yield* fs.makeDirectory(target, { mode: 0o700 });
      else
        yield* fs.writeFile(target, entry.data, {
          flag: "wx",
          mode: entry.mode & 0o111 ? 0o700 : 0o600,
        });
    }
  },
  Effect.catchTags({ PlatformError: () => Effect.fail(invalid) }),
);
