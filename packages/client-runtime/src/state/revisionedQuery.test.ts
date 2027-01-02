import { VcsStatusResult } from "@cheche/contracts";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import { revisionedQuery, workingTreeStatusRevision } from "./revisionedQuery.ts";

const decodeStatus = Schema.decodeSync(VcsStatusResult);
const baseStatus = {
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "dev",
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
} as const;

const status = (insertions: number) =>
  decodeStatus({
    ...baseStatus,
    hasWorkingTreeChanges: insertions > 0,
    workingTree: {
      rootPath: "/repo",
      files: insertions > 0 ? [{ path: "a.txt", insertions, deletions: 0 }] : [],
      insertions,
      deletions: 0,
    },
  });

const omittedStatus = (filesDigest: string) =>
  decodeStatus({
    ...baseStatus,
    hasWorkingTreeChanges: true,
    workingTree: {
      rootPath: "/repo",
      files: [],
      filesOmitted: true,
      fileCount: 1,
      filesDigest,
      insertions: 1,
      deletions: 0,
    },
  });

async function assertRereadsOnChange(
  initial: VcsStatusResult,
  same: VcsStatusResult,
  changed: VcsStatusResult,
) {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  // Mobile reads the working tree without a workspace mutation id.
  const read = (current: VcsStatusResult) => {
    const detail = workingTreeStatusRevision(current);
    return registry.mount(revisionedQuery(query, null, detail === undefined ? {} : { detail }));
  };
  try {
    const first = read(initial);
    await Promise.resolve();
    expect(reads).toBe(1);
    read(same);
    await Promise.resolve();
    expect(reads).toBe(1);
    read(changed);
    await Promise.resolve();
    expect(reads).toBe(2);
    first();
  } finally {
    registry.dispose();
  }
}

it("rereads the Uncommitted list when Git status reports a commit no mutation made", () =>
  assertRereadsOnChange(status(1), status(1), status(0)));

it("rereads the Uncommitted list when filesOmitted uses filesDigest at the same totals", () =>
  assertRereadsOnChange(
    omittedStatus("digest-a"),
    omittedStatus("digest-a"),
    omittedStatus("digest-b"),
  ));
