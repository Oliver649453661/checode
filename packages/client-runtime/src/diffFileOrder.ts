import { classifyChangedFile } from "@cheche/shared/changedFileKind";

/** Source files, then tests, then generated files. */
function reviewTier(path: string): number {
  // Build output and snapshots go last even when the breakdown counts them as code or test fixtures.
  if (/(?:^|\/)(?:__snapshots__|dist|build|vendor)\/|\.snap$/u.test(path)) return 2;
  const kind = classifyChangedFile(path);
  if (kind === "generated") return 2;
  return kind === "tests" || kind === "mocks" ? 1 : 0;
}

/** Where each file, and each directory (with a trailing slash), first appears in `paths`. */
export function diffFileTreePositions(paths: ReadonlyArray<string>): ReadonlyMap<string, number> {
  const positions = new Map<string, number>();
  paths.forEach((path, index) => {
    if (!positions.has(path)) positions.set(path, index);
    let directory = "";
    for (const segment of path.split("/").slice(0, -1)) {
      directory += `${segment}/`;
      if (!positions.has(directory)) positions.set(directory, index);
    }
  });
  return positions;
}

/** Keeps each directory's files together, in the order each entry first appears. */
function groupByDirectory<F extends { path: string }>(files: ReadonlyArray<F>, start = 0): F[] {
  const groups = new Map<string, F[]>();
  for (const file of files) {
    const slash = file.path.indexOf("/", start);
    const key = slash < 0 ? file.path.slice(start) : file.path.slice(start, slash + 1);
    const group = groups.get(key);
    if (group) group.push(file);
    else groups.set(key, [file]);
  }
  return [...groups].flatMap(([key, group]) =>
    group.length > 1 && key.endsWith("/") ? groupByDirectory(group, start + key.length) : group,
  );
}

let pathCollator: Intl.Collator | undefined;
function getPathCollator(): Intl.Collator {
  return (pathCollator ??= new Intl.Collator());
}

export function orderDiffFilesForReview<F>(
  files: ReadonlyArray<F>,
  pathOf: (file: F) => string,
): ReadonlyArray<F> {
  const collator = getPathCollator();
  const ranked = files.map((file) => {
    const path = pathOf(file);
    return { file, path, tier: reviewTier(path) };
  });
  ranked.sort((left, right) => left.tier - right.tier || collator.compare(left.path, right.path));
  return groupByDirectory(ranked).map(({ file }) => file);
}
