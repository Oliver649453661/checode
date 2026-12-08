import { assert, it } from "@effect/vitest";
import type { ThreadPullRequestLink, ThreadPullRequestWatch } from "@cheche/contracts";

import { foldDuplicatesInto } from "./Orchestrator.ts";

const at = "2026-12-04T12:00:00.000Z";
const watch: ThreadPullRequestWatch = {
  startedAt: at,
  headSha: "abc123",
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: at,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
};
const link = (
  repository: string,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink => ({
  host: "source.tanstack.com",
  repository,
  number: 49038,
  url: `https://source.tanstack.com/@${repository}/pull/49038`,
  source: "manual",
  linkedAt: at,
  snapshot: null,
  stack: null,
  ...overrides,
});

it("keeps a visible, watched companion duplicate over a dismissed first link", () => {
  const dismissed = link("Oliver649453661/checode.private", { source: "stack-dismissed" });
  const visible = link("Oliver649453661/checode", { watch });
  const other = link("Oliver649453661/other");

  const folded = foldDuplicatesInto(dismissed, [dismissed, other, visible]);

  assert.strictEqual(folded.existing, visible);
  assert.deepEqual(folded.links, [visible, other]);
});

it("moves a duplicate's watch onto the first visible link", () => {
  const first = link("Oliver649453661/checode.private");
  const watched = link("Oliver649453661/checode", { watch });

  const folded = foldDuplicatesInto(first, [first, watched]);

  assert.deepEqual(folded.links, [{ ...first, watch }]);
  assert.strictEqual(folded.existing, folded.links[0]);
});
