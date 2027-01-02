import {
  type PullRequestCheck,
  type PullRequestComment,
  type ThreadPullRequestWatch,
} from "@cheche/contracts";
import { assert, describe, it } from "@effect/vitest";

import {
  PULL_REQUEST_WATCH_WAKE_LIMIT,
  evaluatePullRequestWatch as evaluate,
  pullRequestWatchMessage,
} from "./pullRequestWatch.ts";

const evaluatePullRequestWatch = (
  ...args: Parameters<typeof evaluate> extends [...infer Head, number] ? Head : never
) => evaluate(...args, 0);

const STARTED = "2026-10-02T12:00:00.000Z";
const noRemarks: ReadonlyArray<PullRequestComment> = [];
const run = (id: number) => `https://github.com/o/r/actions/runs/${id}`;

const watch = (overrides: Partial<ThreadPullRequestWatch> = {}): ThreadPullRequestWatch => ({
  startedAt: STARTED,
  headSha: null,
  failedChecks: [],
  passed: false,
  passedChecks: [],
  remarksThrough: STARTED,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
  ...overrides,
});

const check = (name: string, status: PullRequestCheck["status"]): PullRequestCheck => ({
  name,
  status,
  description: null,
  url: `https://ci.example/${name}`,
});

type Detail = Parameters<typeof evaluatePullRequestWatch>[1];

const detail = (overrides: Partial<Detail> = {}): Detail => ({
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
    checksAlwaysReport: true,
  },
  headSha: "aaaaaaaaaa",
  checks: [check("lint", "success"), check("test", "pending")],
  mergeability: "mergeable",
  viewer: "agent-user",
  author: { login: "agent-user", name: null, avatarUrl: null },
  ...overrides,
});

const remark = (
  login: string,
  createdAt: string,
  body = "Please rename this.",
): PullRequestComment => ({
  id: `${login}-${createdAt}`,
  kind: "review-comment",
  author: { login, name: null, avatarUrl: null },
  body,
  createdAt,
  url: `https://github.com/o/r/pull/1#${login}`,
  path: "src/index.ts",
  reviewState: null,
});

const codeRabbitReply = (status: string, action = "Action performed") =>
  `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated reply by CodeRabbit -->
<!-- CodeRabbit review command invocation: test -->
<details>
<summary>${action}</summary>
<dl>
<dd>
<br>

${status}

> Note: CodeRabbit is an incremental review system and does not re-review already reviewed commits.

</dd>
</dl>
</details>`;

describe("evaluatePullRequestWatch", () => {
  it("reports a required rebase once until cleared or pushed", () => {
    const blocked = detail({ mergeability: "unknown", rebaseRequired: true });
    const first = evaluatePullRequestWatch(watch(), blocked, noRemarks);
    assert.deepEqual(first.changes, [{ kind: "needs-rebase" }]);
    assert.deepEqual(evaluatePullRequestWatch(first.next, blocked, noRemarks).changes, []);
    const unknown = evaluatePullRequestWatch(
      first.next,
      { ...blocked, rebaseRequired: undefined },
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(unknown.next, blocked, noRemarks).changes, []);
    const clean = evaluatePullRequestWatch(
      first.next,
      { ...blocked, rebaseRequired: false },
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(clean.next, blocked, noRemarks).changes, [
      { kind: "needs-rebase" },
    ]);
  });

  it("baselines existing checks, failures, and conflicts while still reporting new remarks", () => {
    const green = detail({ checks: [{ ...check("test", "success"), required: false }] });
    const baseline = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), green, [
      remark("reviewer", "2026-10-02T11:00:00Z"),
      remark("reviewer", "2026-10-02T12:06:00Z"),
    ]);
    assert.equal(baseline.changes[0]?.kind, "remarks");
    assert.isTrue(baseline.next.passed);
    assert.deepEqual(evaluatePullRequestWatch(baseline.next, green, noRemarks).changes, []);

    const duringReg = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "checks", checksPending: true }),
      green,
      noRemarks,
    );
    assert.deepEqual(duringReg.changes, [{ kind: "checks-passed", count: 1, required: false }]);
    assert.isFalse(duringReg.next.checksPending);

    const broken = detail({
      checks: [check("lint", "failure"), check("test", "pending")],
      mergeability: "conflicting",
      rebaseRequired: true,
    });
    const brokenBase = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      broken,
      noRemarks,
    );
    assert.deepEqual(brokenBase.changes, []);
    const failed = evaluatePullRequestWatch(
      brokenBase.next,
      { ...broken, checks: [check("lint", "failure"), check("test", "failure")] },
      noRemarks,
    );
    assert.deepEqual(failed.changes, [
      { kind: "checks-failed", failed: [check("test", "failure")] },
      {
        kind: "checks-finished",
        passed: 0,
        failing: [check("lint", "failure"), check("test", "failure")],
      },
    ]);
  });

  it("reports first-read failures only when CI was pending and preserves seed on placeholder reads", () => {
    const red = detail({ checks: [check("lint", "failure"), check("test", "pending")] });
    assert.deepEqual(
      evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all", checksPending: true }),
        red,
        noRemarks,
      ).changes,
      [{ kind: "checks-failed", failed: [check("lint", "failure")] }],
    );
    assert.deepEqual(
      evaluatePullRequestWatch(
        watch({ awaitingBaseline: "all", checksPending: false }),
        red,
        noRemarks,
      ).changes,
      [],
    );
    const placeholder = { ...check("Workflow approval status", "pending"), placeholder: true };
    const incomplete = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all", checksPending: true }),
      detail({ checks: [check("lint", "success"), placeholder] }),
      noRemarks,
    );
    assert.deepEqual(incomplete.changes, []);
    assert.deepEqual(
      evaluatePullRequestWatch(
        incomplete.next,
        detail({ checks: [check("lint", "success"), check("gated", "failure")] }),
        noRemarks,
      ).changes,
      [
        { kind: "checks-failed", failed: [check("gated", "failure")] },
        { kind: "checks-finished", passed: 1, failing: [check("gated", "failure")] },
      ],
    );
  });

  it("reports checks appearing after an empty first read and advisory checks finishing after required pass", () => {
    const empty = evaluatePullRequestWatch(
      watch({ awaitingBaseline: "all" }),
      detail({ checks: [] }),
      noRemarks,
    );
    assert.isTrue(empty.next.checksPending);
    assert.deepEqual(
      evaluatePullRequestWatch(
        empty.next,
        detail({ checks: [check("test", "success")] }),
        noRemarks,
      ).changes,
      [{ kind: "checks-passed", count: 1, required: false }],
    );
    const req = detail({
      checks: [{ ...check("test", "success"), required: true }, check("bot", "pending")],
    });
    const reqBase = evaluatePullRequestWatch(watch({ awaitingBaseline: "all" }), req, noRemarks);
    assert.deepEqual(
      evaluatePullRequestWatch(
        reqBase.next,
        { ...req, checks: [req.checks[0]!, check("bot", "success")] },
        noRemarks,
      ).changes,
      [{ kind: "checks-passed", count: 2, required: false }],
    );
  });

  it("waits for workflow approval once through missing or running reads until completion", () => {
    const bot = check("bot", "success");
    const approval = { ...check("CI", "action-required"), url: run(1) };
    const first = evaluatePullRequestWatch(watch(), detail({ checks: [bot, approval] }), noRemarks);
    assert.deepEqual(first.changes, [{ kind: "checks-awaiting-approval", checks: [approval] }]);

    const missing = evaluatePullRequestWatch(first.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(missing.changes, []);
    assert.isFalse(missing.next.passed);

    const job = { ...check("lint", "success"), url: `${run(1)}/job/7` };
    const pending = { ...check("test", "pending"), url: `${run(1)}/job/8` };
    const running = evaluatePullRequestWatch(
      missing.next,
      detail({ checks: [{ ...bot, required: true }, job, pending] }),
      noRemarks,
    );
    assert.deepEqual(running.next.awaitingApproval, [run(1)]);
    const finished = evaluatePullRequestWatch(
      running.next,
      detail({ checks: [{ ...bot, required: true }, job, { ...pending, status: "success" }] }),
      noRemarks,
    );
    assert.deepEqual(finished.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    assert.deepEqual(finished.next.awaitingApproval, []);

    const unnamed = { ...check("Docs", "action-required"), url: null };
    const alone = evaluatePullRequestWatch(watch(), detail({ checks: [bot, unnamed] }), noRemarks);
    const dropped = evaluatePullRequestWatch(alone.next, detail({ checks: [bot] }), noRemarks);
    assert.deepEqual(dropped.next.awaitingApproval, [unnamed.name]);
  });

  it("reports each failure immediately, ignores failed check reads, and wakes when remaining checks finish", () => {
    const lintFail = check("lint", "failure");
    const testFail = check("test", "failure");
    const first = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [lintFail, check("test", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(first.changes, [{ kind: "checks-failed", failed: [lintFail] }]);
    const unreadable = evaluatePullRequestWatch(first.next, detail({ checks: [] }), noRemarks);
    assert.deepEqual(
      evaluatePullRequestWatch(
        unreadable.next,
        detail({ checks: [lintFail, check("test", "pending")] }),
        noRemarks,
      ).changes,
      [],
    );
    const both = evaluatePullRequestWatch(
      first.next,
      detail({ checks: [lintFail, testFail] }),
      noRemarks,
    );
    assert.deepEqual(both.changes, [
      { kind: "checks-failed", failed: [testFail] },
      { kind: "checks-finished", passed: 0, failing: [lintFail, testFail] },
    ]);
    assert.equal(
      pullRequestWatchMessage({
        number: 1,
        url: "https://github.com/o/r/pull/1",
        baseBranch: "main",
        headSha: both.next.headSha,
        report: both,
      }).notification.outcome,
      "failed",
    );
  });

  // regression: #32276, #23712, #16208 pass stability and completion follow-ups
  it.each([false, true])(
    "does not re-report checks passing again after a pending read (required: %s)",
    (required) => {
      const at = (status: PullRequestCheck["status"]) =>
        detail({ checks: [{ ...check("test", status), required }] });
      const passed = evaluatePullRequestWatch(watch(), at("success"), noRemarks);
      const rerun = evaluatePullRequestWatch(passed.next, at("pending"), noRemarks);
      assert.deepEqual(evaluatePullRequestWatch(rerun.next, at("success"), noRemarks).changes, []);
    },
  );

  it("wakes when advisory checks finish after required checks passed and ignores flapping lists", () => {
    const required = (name: string) => ({ ...check(name, "success"), required: true });
    const early = evaluatePullRequestWatch(
      watch(),
      detail({ checks: [required("test"), check("e2e", "pending")] }),
      noRemarks,
    );
    assert.deepEqual(early.changes, [{ kind: "checks-passed", count: 1, required: true }]);
    const done = detail({ checks: [required("test"), check("e2e", "success")] });
    const final = evaluatePullRequestWatch(early.next, done, noRemarks);
    assert.deepEqual(
      final.changes.map((change) => change.kind),
      ["checks-passed"],
    );
    const flipped = evaluatePullRequestWatch(
      final.next,
      detail({ checks: [required("test")] }),
      noRemarks,
    );
    assert.deepEqual(evaluatePullRequestWatch(flipped.next, done, noRemarks).changes, []);
  });

  it("reports new and edited remarks once, ignores self and CodeRabbit progress replies, and enforces wake limit", () => {
    const old = remark("greptile[bot]", "2026-10-02T11:00:00Z");
    const edited = { ...old, editedAt: "2026-10-02T12:06:00Z" };
    const self = remark("agent-user", "2026-10-02T12:05:00Z", "Fixed.");
    const progress = remark(
      "coderabbitai[bot]",
      "2026-10-02T12:06:00Z",
      codeRabbitReply("Full review triggered.", "Actions performed"),
    );
    const outcome = remark(
      "coderabbitai[bot]",
      "2026-10-02T12:06:00Z",
      codeRabbitReply("Unable to review.", "Action not completed"),
    );
    const tired = watch({
      headSha: "aaaaaaaaaa",
      remarkIds: [old.id],
      wakes: PULL_REQUEST_WATCH_WAKE_LIMIT - 1,
    });
    const report = evaluatePullRequestWatch(tired, detail(), [edited, self, progress, outcome]);
    assert.deepEqual(report.changes, [{ kind: "remarks", remarks: [edited, outcome] }]);
    assert.isTrue(report.exhausted);
    assert.deepEqual(
      evaluatePullRequestWatch(report.next, detail(), [edited, self, progress, outcome]).changes,
      [],
    );
    const pushed = evaluatePullRequestWatch(tired, detail({ headSha: "cccccccccc" }), [
      remark("reviewer", "2026-10-02T12:10:00Z"),
    ]);
    assert.isFalse(pushed.exhausted);
    assert.equal(pushed.next.wakes, 1);
  });

  it("reports conflicts and merge queue removals once while ignoring merged removals", () => {
    const conflicting = detail({ mergeability: "conflicting" });
    const conflict = evaluatePullRequestWatch(watch(), conflicting, noRemarks);
    assert.deepEqual(conflict.changes, [{ kind: "conflicting" }]);
    const recomputing = evaluatePullRequestWatch(
      conflict.next,
      detail({ mergeability: "unknown" }),
      noRemarks,
    );
    assert.deepEqual(
      evaluatePullRequestWatch(recomputing.next, conflicting, noRemarks).changes,
      [],
    );
    const clean = evaluatePullRequestWatch(conflict.next, detail(), noRemarks);
    assert.deepEqual(evaluatePullRequestWatch(clean.next, conflicting, noRemarks).changes, [
      { kind: "conflicting" },
    ]);

    const green = detail({ checks: [check("test", "success")] });
    const watching = evaluatePullRequestWatch(watch(), green, noRemarks).next;
    const dropped = detail({
      ...green,
      mergeQueueRemoval: {
        id: "first",
        removedAt: "2026-10-02T12:10:00Z",
        reason: "Merge conflict",
      },
    });
    const removed = evaluatePullRequestWatch(watching, dropped, noRemarks);
    assert.deepEqual(removed.changes, [{ kind: "merge-queue-removed", reason: "Merge conflict" }]);
    assert.deepEqual(evaluatePullRequestWatch(removed.next, dropped, noRemarks).changes, []);
    const merged = evaluatePullRequestWatch(
      watching,
      detail({
        mergeQueueRemoval: { id: "landed", removedAt: "2026-10-02T12:10:00Z", reason: "merged" },
      }),
      noRemarks,
    );
    assert.deepEqual(merged.changes, []);
  });

  it("starts the no-checks clock while a fresh watch awaits its baseline", () => {
    let current = watch({ awaitingBaseline: "all" });
    const kinds: Array<string> = [];
    for (let minute = 0; minute <= 60; minute += 10) {
      const next = evaluate(current, detail({ checks: [] }), noRemarks, minute * 60_000);
      kinds.push(...next.changes.map((change) => change.kind));
      current = next.next;
    }
    assert.deepEqual(kinds, ["no-checks"]);
  });
});
