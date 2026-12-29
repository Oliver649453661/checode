export function isWindowsDrivePath(value: string): boolean {
  if (value.length < 2 || value.charCodeAt(1) !== 58) return false;
  const c0 = value.charCodeAt(0);
  if (!((c0 >= 65 && c0 <= 90) || (c0 >= 97 && c0 <= 122))) return false;
  if (value.length === 2) return true;
  const c2 = value.charCodeAt(2);
  return c2 === 47 || c2 === 92;
}

export function isUncPath(value: string): boolean {
  return value.startsWith("\\\\");
}

/**
 * Windows treats `/` and `\` alike, so any two leading separators name a UNC
 * or device path. Touching one makes Windows sign in to that host with the
 * user's NTLM credentials, so agent-authored paths must not reach one.
 */
export function isNetworkPath(value: string): boolean {
  if (value.length < 2) return false;
  const c0 = value.charCodeAt(0);
  const c1 = value.charCodeAt(1);
  return (c0 === 47 || c0 === 92) && (c1 === 47 || c1 === 92);
}

/** A `\\wsl.localhost\<distro>` or `\\wsl$\<distro>` share: a WSL distro's files seen from Windows over 9P. */
export function isWslSharePath(value: string): boolean {
  return /^[\\/]{2}(?:[?.][\\/]UNC[\\/])?wsl(?:\.localhost|\$)[\\/]/i.test(value.trim());
}

export function isWindowsAbsolutePath(value: string): boolean {
  return isUncPath(value) || isWindowsDrivePath(value);
}

export function isExplicitRelativePath(value: string): boolean {
  return (
    value === "." ||
    value === ".." ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.startsWith(".\\") ||
    value.startsWith("..\\")
  );
}

function isRootPath(value: string): boolean {
  // Bare C: means the current directory on C, not its root; require the drive separator.
  if (value.length === 1) return value === "/" || value === "\\";
  return value.length === 3 && isWindowsDrivePath(value);
}

function trimTrailingPathSeparators(value: string): string {
  const len = value.length;
  if (len === 0 || isRootPath(value)) {
    return value;
  }
  const posix = value.charCodeAt(0) === 47;
  let end = len;
  if (posix) {
    while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  } else {
    while (end > 0) {
      const code = value.charCodeAt(end - 1);
      if (code !== 47 && code !== 92) break;
      end--;
    }
  }
  if (end === len) return value;
  if (end === 0) return value;
  const trimmed = value.slice(0, end);
  return end === 2 && isWindowsDrivePath(trimmed) ? `${trimmed}\\` : trimmed;
}

export function normalizeProjectPathForDispatch(value: string): string {
  return trimTrailingPathSeparators(value.trim());
}

const NORMALIZED_PATH_CACHE_LIMIT = 4096;
const normalizedPathCache = new Map<string, string>();

export function normalizeProjectPathForComparison(value: string): string {
  const cached = normalizedPathCache.get(value);
  if (cached !== undefined) return cached;
  const normalized = normalizeProjectPathForDispatch(value);
  const result =
    isWindowsDrivePath(normalized) || isUncPath(normalized) || isWslSharePath(normalized)
      ? normalized.replaceAll("/", "\\").toLowerCase()
      : normalized;
  if (normalizedPathCache.size >= NORMALIZED_PATH_CACHE_LIMIT) {
    normalizedPathCache.clear();
  }
  normalizedPathCache.set(value, result);
  return result;
}

/** Whether `target` is `root` or a path inside it, under {@link normalizeProjectPathForComparison}. */
export function isSameOrInsideProjectPath(root: string, target: string): boolean {
  const rootKey = normalizeProjectPathForComparison(root);
  const targetKey = normalizeProjectPathForComparison(target);
  if (rootKey.length === 0 || targetKey.length === 0) return false;
  if (targetKey === rootKey) return true;
  if (targetKey.length <= rootKey.length || !targetKey.startsWith(rootKey)) return false;
  const separator = isWindowsAbsolutePath(rootKey) ? "\\" : "/";
  return (
    rootKey.endsWith(separator) || targetKey.charCodeAt(rootKey.length) === separator.charCodeAt(0)
  );
}

/** Root threads share the project checkout. Linked worktrees compare with the host path's case rules. */
export function sameProjectWorktree(
  left: { readonly projectId: string; readonly worktreePath: string | null },
  right: { readonly projectId: string; readonly worktreePath: string | null },
): boolean {
  if (left.projectId !== right.projectId) return false;
  if (left.worktreePath === null || right.worktreePath === null)
    return left.worktreePath === right.worktreePath;
  return (
    normalizeProjectPathForComparison(left.worktreePath) ===
    normalizeProjectPathForComparison(right.worktreePath)
  );
}

export function normalizeFileMetadataPath(value: string): string {
  const trimmed = value.trim();
  return isWindowsDrivePath(trimmed) || isUncPath(trimmed) || isWslSharePath(trimmed)
    ? normalizeProjectPathForComparison(trimmed)
    : trimTrailingPathSeparators(value);
}

// Windows refuses these as file names, with or without an extension.
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;

// Latin letters NFKD leaves whole (ł, ø, ß) or splits with a spacing mark (Ŀ, ŉ).
const LATIN_FOLDS: Record<string, string> = {
  Ŀ: "L",
  ŀ: "l",
  ŉ: "n",
  Đ: "D",
  đ: "d",
  Ð: "D",
  ð: "d",
  ß: "ss",
  ẞ: "SS",
  Ł: "L",
  ł: "l",
  Ø: "O",
  ø: "o",
  Æ: "AE",
  æ: "ae",
  Œ: "OE",
  œ: "oe",
  Þ: "TH",
  þ: "th",
  Ħ: "H",
  ħ: "h",
  ı: "i",
  ĸ: "q",
  Ŋ: "N",
  ŋ: "n",
  Ŧ: "T",
  ŧ: "t",
};
const LATIN_FOLD_PATTERN = new RegExp(`[${Object.keys(LATIN_FOLDS).join("")}]`, "g");

const NON_ASCII_PATTERN = /[^\u0000-\u007f]/;
const LATIN_LETTER_WITH_MARKS_PATTERN = /\p{Script=Latin}\p{M}*/gu;

/** Folds accented Latin letters to ASCII ("tìm" -> "tim"); other scripts pass through. */
export function foldLatinDiacritics(text: string): string {
  return text
    .replace(LATIN_FOLD_PATTERN, (letter) => LATIN_FOLDS[letter] ?? letter)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
}

/** Lowercases and folds Latin diacritics and final sigma for case/accent-insensitive search. */
export function foldSearchText(text: string): string {
  if (!NON_ASCII_PATTERN.test(text)) return text.toLowerCase();
  return text
    .toLowerCase()
    .normalize("NFC")
    .replace(LATIN_LETTER_WITH_MARKS_PATTERN, foldLatinDiacritics)
    .replace(/ς/g, "σ");
}

export function newProjectFolderName(name: string): string {
  const slug = foldLatinDiacritics(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, 64)
    .replace(/-+$/, "");
  if (slug.length === 0) return "project";
  return WINDOWS_RESERVED_NAME.test(slug) ? `${slug}-project` : slug;
}

const SLASH_PREFIXED_WINDOWS_DRIVE_PATTERN = /^\/[A-Za-z]:[\\/]/;

/** Browser URL parsers write `C:/foo` as `/C:/foo` for file URLs. */
export function stripSlashPrefixedWindowsDrive(path: string): string {
  return SLASH_PREFIXED_WINDOWS_DRIVE_PATTERN.test(path) ? path.slice(1) : path;
}

export function isPosixAbsolutePath(path: string): boolean {
  return (
    path.startsWith("/") && !isNetworkPath(path) && !SLASH_PREFIXED_WINDOWS_DRIVE_PATTERN.test(path)
  );
}

export function fileBasename(path: string): string {
  const isPosix = isPosixAbsolutePath(path);
  const trimmed = path.replace(isPosix ? /\/+$/ : /[/\\]+$/, "");
  if (trimmed.length === 0) return path;
  const separatorIndex = isPosix
    ? trimmed.lastIndexOf("/")
    : Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return separatorIndex >= 0 ? trimmed.slice(separatorIndex + 1) : trimmed;
}

/** A path's last segment composed to NFC for display: macOS stores many names in NFD. */
export function fileDisplayName(path: string): string {
  return fileBasename(path).normalize("NFC");
}

export function workspaceRelativeFilePath(
  path: string,
  workspaceRoot: string | null | undefined,
): string | null {
  if (!workspaceRoot) return null;
  const caseInsensitive =
    isWindowsAbsolutePath(stripSlashPrefixedWindowsDrive(workspaceRoot)) ||
    (isNetworkPath(workspaceRoot) && isUncPath(path));
  const normalizedPath = caseInsensitive
    ? stripSlashPrefixedWindowsDrive(path.replaceAll("\\", "/"))
    : path;
  const normalizedRoot = (
    caseInsensitive
      ? stripSlashPrefixedWindowsDrive(workspaceRoot.replaceAll("\\", "/"))
      : workspaceRoot
  ).replace(/\/+$/, "");
  const pathForCompare = caseInsensitive ? normalizedPath.toLowerCase() : normalizedPath;
  const rootForCompare = caseInsensitive ? normalizedRoot.toLowerCase() : normalizedRoot;
  if (pathForCompare.replace(/\/+$/, "") === rootForCompare) return ".";
  if (!pathForCompare.startsWith(`${rootForCompare}/`)) return null;
  const relativePath = normalizedPath.slice(normalizedRoot.length + 1).replace(/^\/+/, "");
  // `/repo/../x` starts with the root but escapes it; the server rejects that as a workspace path.
  let depth = 0;
  for (const segment of relativePath.split("/")) {
    if (segment === "..") depth -= 1;
    else if (segment.length > 0 && segment !== ".") depth += 1;
    if (depth < 0) return null;
  }
  return relativePath;
}

export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || isWindowsAbsolutePath(value);
}

/** Both ~/ and ~\ home prefixes are expanded by the destination server. */
export function isHostPath(value: string): boolean {
  return isAbsolutePath(value) || value.startsWith("~/") || value.startsWith("~\\");
}

// Finder and Explorer copy a path ready for a shell: `'/a b'`, `/a\'s\ b`, or `"C:\a b"`.
// Explorer's `"C:\"` ends in a backslash, so Windows paths are matched before shell escapes are.
const QUOTED_PATH_AT_END =
  /(?:'((?:[^']|'\\'')+)'|"([a-zA-Z]:[^"]*|\\\\[^"]*)"|"((?:[^"\\]|\\[\s\S])+)")\s*$/;
const SHELL_ESCAPE = /\\([\s'"\\()[\]{}<>|&;$`!*?#~^=])/g;
// Inside POSIX double quotes a backslash only escapes these; `"\q"` keeps its backslash.
const DOUBLE_QUOTED_ESCAPE = /\\(["\\$`])/g;

// Folder browsers only navigate `~/` home paths, so a pasted `~\` path is not a replacement.
function isPastedFolderPath(value: string): boolean {
  return isAbsolutePath(value) || value.startsWith("~/");
}

/**
 * What a folder box holds after a change. A full path pasted into it replaces the box, even after
 * the text already there, because `~/'/a b'` would create that nested folder.
 */
export function resolvePastedPath(previous: string, next: string): string {
  const isTyping = next.startsWith(previous)
    ? next.length === previous.length + 1
    : previous.startsWith(next);
  if (isTyping) return next;

  const match = QUOTED_PATH_AT_END.exec(next);
  // Text before the quote that wasn't in the box is a search, not a folder to paste after.
  if (match && previous.startsWith(next.slice(0, match.index).trimEnd())) {
    const quoted =
      match[1]?.replaceAll("'\\''", "'") ??
      match[2] ??
      match[3]?.replace(DOUBLE_QUOTED_ESCAPE, "$1") ??
      "";
    if (isPastedFolderPath(quoted)) return quoted;
  }

  // Without a trailing separator, `/a` then `/a/b` is a longer path, not one pasted after a folder.
  const afterFolder = /[/\\]$/.test(previous) && next.startsWith(previous);
  const path = afterFolder ? next.slice(previous.length) : next;
  if (!isPastedFolderPath(path)) return next;
  // `\` separates folders in Windows paths, so it only escapes in `/` and `~/` paths.
  return isWindowsAbsolutePath(path) ? path : path.replace(SHELL_ESCAPE, "$1");
}

export function resolveWorkspaceFilePath(path: string, workspaceRoot: string): string {
  if (isAbsolutePath(path) || path.startsWith("~/") || path.startsWith("~\\")) return path;
  const isWindows = isWindowsAbsolutePath(workspaceRoot);
  const base = workspaceRoot.replace(isWindows ? /[/\\]+$/ : /\/+$/, "");
  return isWindows ? `${base}\\${path.replaceAll("/", "\\")}` : `${base}/${path}`;
}
