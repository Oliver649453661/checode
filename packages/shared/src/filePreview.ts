import {
  audioMimeTypeFromExtension,
  isWorkspaceImagePreviewPath,
  mediaMimeTypeFromExtension,
} from "./mediaPreview.ts";
export {
  isWorkspaceAudioPreviewPath,
  isWorkspaceImagePreviewPath,
  mediaKindFromPath,
  mediaMimeTypeFromExtension,
} from "./mediaPreview.ts";
import { GENERIC_MIME_TYPES } from "./image.ts";
import { createLegacyTextEncodingDetector, type LegacyTextEncoding } from "./legacyTextEncoding.ts";
export { createLegacyTextEncodingDetector, type LegacyTextEncoding } from "./legacyTextEncoding.ts";
import { parseUrl } from "./url.ts";
import { isAsxPlaylistName, isGoModuleFile, videoMimeType } from "./video.ts";

const EPUB_PREVIEW_PATH = "/epub-preview.html";

export function epubPreviewRequest(url: URL): { src: string; name: string } | null {
  const params = new URLSearchParams(url.hash.slice(1));
  const path = params.get("file");
  if (!path?.startsWith("/api/assets/")) return null;
  const asset = parseUrl(path, url.origin);
  if (asset?.origin !== url.origin || !asset.pathname.startsWith("/api/assets/")) return null;
  return { src: asset.href, name: params.get("name")?.slice(0, 300) || "EPUB" };
}

export function epubPreviewUrl(uri: string, name: string) {
  const asset = parseUrl(uri);
  if (!asset || (asset.protocol !== "https:" && asset.protocol !== "http:")) return null;
  if (!asset.pathname.startsWith("/api/assets/") || asset.username || asset.password) return null;
  const viewer = new URL(EPUB_PREVIEW_PATH, asset.origin);
  viewer.hash = new URLSearchParams({ file: asset.pathname + asset.search, name }).toString();
  return viewer.href;
}

export type FilePreviewKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "html"
  | "markdown"
  | "mermaid"
  | "font"
  | "archive"
  | "sqlite"
  | "docx"
  | "xlsx"
  | "pptx"
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "epub"
  | "ipynb"
  | "text"
  | "unsupported";

export function filePreviewKind(
  file: { readonly name: string; readonly mimeType?: string },
  options?: { readonly richDocuments?: boolean },
): FilePreviewKind {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const name = file.name.toLowerCase();
  const extension = name.slice(name.lastIndexOf("."));
  const generic = !mime || GENERIC_MIME_TYPES.has(mime) || mime === "text/plain";
  const richDocuments = options?.richDocuments !== false;
  const office = richDocuments ? officePreviewKind(file) : null;
  if (office) return office;
  const binary = binaryPreviewKind(file);
  if (binary) return binary;
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/html") return "html";
  if (mime === "text/markdown" || mime === "text/x-markdown") return "markdown";
  // Linux's MIME database assigns .mdx to Sega 32X ROMs; text decoding still rejects binary bytes.
  if (extension === ".mdx" && mime === "application/x-genesis-32x-rom") return "markdown";
  if (richDocuments && mime === "text/vnd.mermaid") return "mermaid";
  if (richDocuments && mime.startsWith("font/")) return "font";
  // Linux's MIME database also assigns .otf to OpenDocument formula templates.
  // FontFace validates the actual bytes before a specimen is shown.
  if (
    richDocuments &&
    extension === ".otf" &&
    mime === "application/vnd.oasis.opendocument.formula-template"
  )
    return "font";
  if (mime.startsWith("image/")) return "image";
  // PLS and ASX playlists are text that no browser plays; Chromium still labels them audio/* or video/*.
  if (mime === "audio/x-scpls" || mime === "audio/x-ms-asx" || isAsxPlaylistName(name))
    return "text";
  if (isGoModuleFile(name, mime)) return "text";
  if (mime.startsWith("video/") && !generic) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (generic) {
    if (isKnownBinaryFile(name)) return "unsupported";
    if (extension === ".pdf") return "pdf";
    if (/^\.html?$/.test(extension)) return "html";
    if (/^\.(md|markdown|mdown|mkd|mdx)$/.test(extension)) return "markdown";
    if (richDocuments && /^\.(mmd|mermaid)$/.test(extension)) return "mermaid";
    if (richDocuments && isWorkspaceFontPreviewPath(name)) return "font";
    if (richDocuments && extension === ".rtf") return "text";
    const media = mediaMimeTypeFromExtension(extension);
    if (media?.startsWith("image/")) return "image";
    if (media?.startsWith("video/")) return "video";
    if (audioMimeTypeFromExtension(extension) !== null) return "audio";
    if (
      /^\.(txt|log|json|jsonc|jsonl|ndjson|yaml|yml|toml|ini|conf|config|env|csv|tsv|xml|css|scss|sass|less|js|jsx|mjs|cjs|ts|tsx|mts|cts|py|pyi|rb|go|rs|swift|kt|kts|java|c|h|cc|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|graphql|gql|vue|svelte|r|lua|ex|exs|erl|hs|clj|dart|diff|patch|lock|properties|gradle)$/.test(
        extension,
      ) ||
      /^(dockerfile|makefile|gemfile|rakefile|license|readme|\.gitignore|\.gitattributes|\.editorconfig|\.env)(\.|$)/i.test(
        name.split(/[\\/]/).at(-1) ?? "",
      )
    )
      return "text";
  }
  if (
    mime.startsWith("text/") ||
    (extension === ".tsx" && mime === "application/x-tiled-tsx") ||
    // Windows labels .csv files as Excel sheets when Excel is installed.
    (extension === ".csv" && mime === "application/vnd.ms-excel") ||
    /^(application\/(json|.*\+json|xml|.*\+xml|javascript|x-javascript|yaml|x-yaml|toml|sql|typescript|x-shellscript|x-ruby|x-php|x-perl|x-awk|x-csh|x-fishscript|vnd\.dart))$/.test(
      mime,
    )
  )
    return "text";
  return "unsupported";
}

const KNOWN_BINARY_EXTENSIONS = new Set([".apk", ".aab", ".ipa", ".exe", ".msi", ".whl", ".nupkg"]);

/** Extensions that are always non-text binaries and should skip text reads. */
export function isKnownBinaryFile(path: string): boolean {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return false;
  return KNOWN_BINARY_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

const BINARY_MIME_TYPES = new Map([
  [".zip", "application/zip"],
  [".jar", "application/java-archive"],
  [".tar", "application/x-tar"],
  [".gz", "application/gzip"],
  [".tgz", "application/gzip"],
  [".dmg", "application/x-apple-diskimage"],
  [".sqlite", "application/vnd.sqlite3"],
  [".sqlite3", "application/vnd.sqlite3"],
  [".db", "application/vnd.sqlite3"],
]);

export function binaryPreviewKind(file: {
  readonly name: string;
  readonly mimeType?: string;
}): "archive" | "sqlite" | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (["application/vnd.sqlite3", "application/x-sqlite3", "application/x-sqlite"].includes(mime))
    return "sqlite";
  if (
    [
      "application/zip",
      "application/x-zip-compressed",
      "application/java-archive",
      "application/x-java-archive",
      "application/x-tar",
      "application/gzip",
      "application/x-gzip",
      "application/x-compressed-tar",
      "application/x-apple-diskimage",
    ].includes(mime)
  )
    return "archive";
  if (mime && !GENERIC_MIME_TYPES.has(mime) && mime !== "text/plain") return null;
  const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
  const inferred = BINARY_MIME_TYPES.get(extension);
  return inferred === "application/vnd.sqlite3" ? "sqlite" : inferred ? "archive" : null;
}

export const FILE_TEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

// The viewer reads the OOXML document data only. Macro-enabled containers keep
// their own MIME when shared, but use the same preview as the plain format.
export const OPEN_XML_MIME_TYPES = {
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".docm": "application/vnd.ms-word.document.macroenabled.12",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xlsm": "application/vnd.ms-excel.sheet.macroenabled.12",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".pptm": "application/vnd.ms-powerpoint.presentation.macroenabled.12",
} as const;

const OFFICE_MIME_TYPES = {
  ...OPEN_XML_MIME_TYPES,
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".rtf": "application/rtf",
  ".epub": "application/epub+zip",
  ".ipynb": "application/x-ipynb+json",
} as const;

type OfficeExtension = keyof typeof OFFICE_MIME_TYPES;
export type OfficePreviewKind =
  | "docx"
  | "xlsx"
  | "pptx"
  | "odt"
  | "ods"
  | "odp"
  | "rtf"
  | "epub"
  | "ipynb";

const OFFICE_BY_EXTENSION = new Map<string, OfficePreviewKind>();
const OFFICE_BY_MIME = new Map<string, OfficePreviewKind>([["text/rtf", "rtf"]]);
for (const [extension, mime] of Object.entries(OFFICE_MIME_TYPES)) {
  const kind = extension.slice(1).replace(/^(doc|xls|ppt)m$/, "$1x") as OfficePreviewKind;
  OFFICE_BY_EXTENSION.set(extension, kind);
  OFFICE_BY_MIME.set(mime, kind);
}

export function officePreviewKind(file: {
  readonly name: string;
  readonly mimeType?: string;
}): OfficePreviewKind | null {
  const mime = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const explicit = OFFICE_BY_MIME.get(mime);
  if (explicit) return explicit;
  const kind = OFFICE_BY_EXTENSION.get(file.name.slice(file.name.lastIndexOf(".")).toLowerCase());
  if (!kind) return null;
  if (!mime || GENERIC_MIME_TYPES.has(mime) || mime === "text/plain") return kind;
  if (
    (kind === "docx" || kind === "xlsx" || kind === "pptx") &&
    (mime === "application/x-ole-storage" || mime === "application/cdfv2")
  )
    return kind;
  if (kind === "rtf" && mime === "application/msword") return kind;
  if (kind === "ipynb" && mime === "application/json") return kind;
  return null;
}

// Hermes lacks the legacy decoders, so mobile installs a TextDecoder polyfill; any other runtime
// without them keeps the UTF-8-only error.
function decodeBoundedText(bounded: Uint8Array, truncated: boolean) {
  // `stream` drops a multi-byte character the byte cap cut in half instead of failing on it.
  const decode = (encoding: "utf-8" | LegacyTextEncoding) =>
    new TextDecoder(encoding, { fatal: true }).decode(bounded, { stream: truncated });
  try {
    return decode("utf-8");
  } catch {}
  try {
    const detector = createLegacyTextEncodingDetector();
    detector.push(bounded);
    return decode(detector.encoding());
  } catch {
    return null;
  }
}

export function decodeFilePreviewText(bytes: Uint8Array, truncated = false) {
  const bounded = bytes.subarray(0, FILE_TEXT_PREVIEW_MAX_BYTES);
  if (bounded.some((byte) => byte === 0))
    throw new Error("This file contains binary data and cannot be shown as text.");
  const isTruncated = truncated || bytes.length > bounded.length;
  const text = decodeBoundedText(bounded, isTruncated);
  if (text === null)
    throw new Error("This file is not UTF-8 text. Open it in another app to view its contents.");
  return { text, truncated: isTruncated };
}

export const WORKSPACE_BROWSER_PREVIEW_EXTENSIONS = [".htm", ".html", ".pdf"] as const;

const BROWSER_MIME_TYPE_BY_EXTENSION = new Map([
  [".htm", "text/html"],
  [".html", "text/html"],
  [".pdf", "application/pdf"],
]);

const FONT_MIME_TYPE_BY_EXTENSION = new Map([
  [".ttf", "font/ttf"],
  [".otf", "font/otf"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

export function isWorkspaceFontPreviewPath(path: string): boolean {
  return /\.(ttf|otf|woff2?)$/i.test(path);
}

export function hostPreviewMimeTypeFromExtension(extension: string): string | null {
  if (!/^\.[a-z0-9-]+$/i.test(extension)) return null;
  const ext = extension.toLowerCase();
  return (
    mediaMimeTypeFromExtension(ext) ??
    audioMimeTypeFromExtension(ext) ??
    BROWSER_MIME_TYPE_BY_EXTENSION.get(ext) ??
    FONT_MIME_TYPE_BY_EXTENSION.get(ext) ??
    BINARY_MIME_TYPES.get(ext) ??
    (Object.hasOwn(OFFICE_MIME_TYPES, ext) ? OFFICE_MIME_TYPES[ext as OfficeExtension] : null)
  );
}

function hasPreviewExtension(path: string, extensions: ReadonlyArray<string>): boolean {
  const literalPath = path.toLowerCase();
  return extensions.some((extension) => literalPath.endsWith(extension));
}

export function isWorkspaceBrowserPreviewPath(path: string): boolean {
  return hasPreviewExtension(path, WORKSPACE_BROWSER_PREVIEW_EXTENSIONS);
}

/** File viewers receive literal filesystem paths, not Markdown URLs. */
export function isWorkspaceVideoPreviewPath(path: string): boolean {
  return videoMimeType({ name: path, mimeType: "" }) !== null;
}

export function isWorkspacePreviewEntryPath(path: string): boolean {
  return (
    isWorkspaceBrowserPreviewPath(path) ||
    isWorkspaceImagePreviewPath(path) ||
    isWorkspaceFontPreviewPath(path) ||
    officePreviewKind({ name: path }) !== null ||
    binaryPreviewKind({ name: path }) !== null
  );
}
