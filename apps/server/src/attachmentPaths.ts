// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

// Bump a format when its extracted text changes. Old sidecars stay eligible for cleanup.
const textVersions = new Map([
  [".docx", 26],
  [".pptx", 23],
  [".epub", 21],
  [".rtf", 10],
  [".odt", 10],
  [".odp", 6],
  [".ipynb", 5],
  [".ods", 4],
  [".xlsx", 4],
]);

export function hasVersionedText(extension: string): boolean {
  return textVersions.has(extension.toLowerCase());
}

function versionedPath(path: string, extension: string, version: number): string {
  // Retain the single extension before .txt so the pending-upload sweep recognizes the ID.
  return `${path.slice(0, -extension.length)}${extension}-v${version}.txt`;
}

export function extractedTextPath(path: string): string {
  const extension = NodePath.extname(path).toLowerCase();
  const version = textVersions.get(extension);
  return version === undefined ? `${path}.txt` : versionedPath(path, extension, version);
}

export function attachmentStoragePaths(path: string): string[] {
  const extension = NodePath.extname(path).toLowerCase();
  const paths = [path];
  for (let version = textVersions.get(extension) ?? 1; version >= 2; version--) {
    paths.push(versionedPath(path, extension, version));
  }
  paths.push(`${path}.txt`);
  return paths;
}

export function normalizeAttachmentRelativePath(rawRelativePath: string): string | null {
  const normalized = NodePath.normalize(rawRelativePath).replace(/^[/\\]+/, "");
  if (normalized.length === 0 || normalized.startsWith("..") || normalized.includes("\0")) {
    return null;
  }
  return normalized.replace(/\\/g, "/");
}

export function resolveAttachmentRelativePath(input: {
  readonly attachmentsDir: string;
  readonly relativePath: string;
}): string | null {
  const normalizedRelativePath = normalizeAttachmentRelativePath(input.relativePath);
  if (!normalizedRelativePath) {
    return null;
  }

  const attachmentsRoot = NodePath.resolve(input.attachmentsDir);
  const filePath = NodePath.resolve(NodePath.join(attachmentsRoot, normalizedRelativePath));
  if (!filePath.startsWith(`${attachmentsRoot}${NodePath.sep}`)) {
    return null;
  }
  return filePath;
}
