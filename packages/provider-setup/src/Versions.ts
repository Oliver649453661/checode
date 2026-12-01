/** Dotted semver-ish comparison; >0 when left is newer. Prerelease suffixes (rc1, beta…) sort below the bare number. */
export function compareVersions(left: string, right: string): number {
  const leftParts = left.split(".");
  const rightParts = right.split(".");
  const length = Math.max(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index++) {
    const l = versionPartKey(leftParts[index]);
    const r = versionPartKey(rightParts[index]);
    if (l.number !== r.number) return l.number - r.number;
    if (l.hasSuffix !== r.hasSuffix) return l.hasSuffix ? -1 : 1;
  }
  return 0;
}

function versionPartKey(part: string | undefined): { number: number; hasSuffix: boolean } {
  if (part === undefined) return { number: 0, hasSuffix: false };
  const match = /^(\d+)(.*)$/.exec(part);
  if (match === null) return { number: -1, hasSuffix: true };
  return { number: Number.parseInt(match[1] ?? "0", 10), hasSuffix: (match[2] ?? "").length > 0 };
}

/** First semver-ish token of a `--version` output line. */
export function parseVersionOutput(output: string): string | undefined {
  const match = /(\d+\.\d+(?:\.\d+)?)/.exec(output);
  return match?.[1];
}
