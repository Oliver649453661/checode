import { CHECKPOINT_DIFF_TRUNCATED_MARKER } from "@cheche/contracts";
import { filePreviewKind, type FilePreviewKind } from "@cheche/shared/filePreview";

const BINARY_FILE_KINDS: ReadonlySet<FilePreviewKind> = new Set([
  "pdf",
  "image",
  "video",
  "audio",
  "font",
  "archive",
  "sqlite",
  "docx",
  "xlsx",
  "pptx",
  "odt",
  "ods",
  "odp",
  "epub",
]);

// Git counts a file as binary only when its first 8 KB hold a NUL byte, so a PDF or image with a
// text-looking header would get a line count. SVG is the one text image format.
export function isBinaryFormat(path: string): boolean {
  return BINARY_FILE_KINDS.has(filePreviewKind({ name: path })) && !/\.svg$/i.test(path);
}

const patchPathToken = (line: string) => (line.endsWith("\t") ? line.slice(0, -1) : line);

function nextFile(patch: string, from: number): number {
  if (from === 0 && patch.startsWith("diff --git ")) return 0;
  // A short LF-prefixed search skips long lines and ignores embedded diff text.
  let boundary = patch.indexOf("\ndiff ", from);
  while (boundary !== -1) {
    if (patch.startsWith("diff --git ", boundary + 1)) return boundary + 1;
    boundary = patch.indexOf("\ndiff ", boundary + 1);
  }
  return patch.length;
}

// Clients count a patch's lines, so a binary format's text hunks become the line Git prints for
// a file it detects as binary.
export function collapseBinaryFormatPatches(output: string): string {
  // A process cut off at its output limit ends with a marker, which must stay last.
  const patch = output.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER)
    ? output.slice(0, -CHECKPOINT_DIFF_TRUNCATED_MARKER.length)
    : output;
  const kept: string[] = [];
  let copyFrom = 0;
  let line = nextFile(patch, 0);
  while (line < patch.length) {
    // Only LF starts a new line. A hunk closes the header until the next file.
    if (patch.startsWith("@@", line)) {
      line = nextFile(patch, line);
      continue;
    }
    const end = patch.indexOf("\n", line);
    if (end === -1) break;
    const next = end + 1;
    if (patch.startsWith("--- ", line) && patch.startsWith("+++ ", next)) {
      const nextEnd = patch.indexOf("\n", next);
      const oldPath = patchPathToken(patch.slice(line + 4, end));
      const newPath = patchPathToken(
        patch.slice(next + 4, nextEnd === -1 ? patch.length : nextEnd),
      );
      const path = newPath === "/dev/null" ? oldPath : newPath;
      if (isBinaryFormat(path.replace(/^"|"$/g, ""))) {
        const resume = nextFile(patch, next);
        kept.push(patch.slice(copyFrom, line), `Binary files ${oldPath} and ${newPath} differ`);
        if (patch.endsWith("\n", resume)) kept.push("\n");
        copyFrom = resume;
        line = resume;
        continue;
      }
    }
    line = next;
  }
  if (copyFrom === 0) return output;
  // Include any trailing marker. Join once so short survivors do not pin the cut body.
  kept.push(output.slice(copyFrom));
  return kept.join("");
}
