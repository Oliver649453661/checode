import { SourceControlProviderKind } from "@cheche/contracts";
import type { EnvironmentId, ProjectId, PullRequestListEntry } from "@cheche/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterPullRequestsByInvolvement,
  findProjectForRepository,
  mergePullRequestLists,
  pullRequestEntryKey,
  groupPullRequestsByInvolvement,
  pullRequestStatsBatches,
  pullRequestStatsKeysToRequest,
  mergePullRequestDiffStats,
  type EnvironmentPullRequestEntry,
  settlePullRequestOverrides,
} from "./pullRequestList.logic";

function entry(
  overrides: Partial<EnvironmentPullRequestEntry> & Pick<PullRequestListEntry, "number">,
) {
  return {
    environmentId: "env-1",
    provider: SourceControlProviderKind.make("github"),
    host: "github.com",
    projectId: "project-1",
    projectTitle: "checode",
    repository: "Oliver649453661/checode",
    title: "Add the pull requests page",
    url: `https://github.com/Oliver649453661/checode/pull/${overrides.number}`,
    author: { login: "octocat", name: null, avatarUrl: null },
    headBranch: `feat/branch-${overrides.number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
    ...overrides,
  } as EnvironmentPullRequestEntry;
}

describe("visible pull request line-count targets", () => {
  it("does not request a row again after its received batch is pruned", () => {
    const entries = [
      entry({ additions: 0, deletions: 0, number: 1 }),
      entry({ additions: 0, deletions: 0, number: 2 }),
    ];
    const entriesByKey = new Map(entries.map((item) => [pullRequestEntryKey(item), item]));
    const firstKey = pullRequestEntryKey(entries[0]!);
    const secondKey = pullRequestEntryKey(entries[1]!);
    const completedStats = mergePullRequestDiffStats(new Map(), [
      {
        environmentId: ENV_1,
        projectId: "project-1",
        repository: "Oliver649453661/checode",
        number: 1,
        additions: 1,
        deletions: 1,
      },
    ]);

    const keys = pullRequestStatsKeysToRequest(
      entriesByKey,
      new Set([firstKey, secondKey]),
      [],
      completedStats,
    );
    expect([...keys]).toEqual([secondKey]);
    expect(pullRequestStatsBatches(entriesByKey, keys)[0]?.input.refs).toEqual([
      {
        projectId: "project-1",
        host: "github.com",
        repository: "Oliver649453661/checode",
        number: 2,
      },
    ]);
  });
});

const ENV_1 = "env-1" as EnvironmentId;
const ENV_2 = "env-2" as EnvironmentId;

describe("merging the environments' own listings", () => {
  const answer = (
    overrides: Partial<Parameters<typeof mergePullRequestLists>[0][number][1]> = {},
  ) =>
    ({
      viewers: { "github.com": "Bilal" },
      providers: [
        {
          host: "github.com",
          kind: "github",
          searchesOnHost: true,
          projectCount: 1,
          configured: true,
          detail: null,
        },
      ],
      entries: [],
      errors: [],
      truncated: false,
      nextCursors: {},
      ...overrides,
    }) as Parameters<typeof mergePullRequestLists>[0][number][1];

  it("merges worktree batches without duplicate rows", () => {
    const older = entry({
      projectId: "worktree-1" as ProjectId,
      number: 4,
      updatedAt: "2026-07-01T00:00:00Z",
    });
    const newer = entry({
      projectId: "worktree-101" as ProjectId,
      number: 4,
      updatedAt: "2026-07-02T00:00:00Z",
    });
    const merged = mergePullRequestLists([
      [ENV_1, answer({ entries: [older] })],
      [ENV_1, answer({ entries: [newer] })],
      [ENV_2, answer({ entries: [older] })],
    ]);
    expect(merged?.entries).toEqual([{ ...newer, environmentId: ENV_1 }]);
  });

  it("keeps continuations from every project batch on the same environment", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ truncated: true, nextCursors: { "github.com acme/first": "cursor-1" } })],
      [ENV_1, answer({ truncated: true, nextCursors: { "github.com acme/second": "cursor-2" } })],
    ]);
    expect(merged?.nextCursors).toEqual({
      [ENV_1]: { "github.com acme/first": "cursor-1", "github.com acme/second": "cursor-2" },
    });
    expect(merged?.truncatedEnvironments).toEqual([ENV_1]);
  });
});

describe('who "I" am, per server', () => {
  const answer = (viewers: Record<string, string>, entries: ReadonlyArray<PullRequestListEntry>) =>
    ({
      viewers,
      providers: [],
      entries,
      errors: [],
      truncated: false,
      nextCursors: {},
    }) as Parameters<typeof mergePullRequestLists>[0][number][1];
  const byBilal = { login: "Bilal", name: null, avatarUrl: null };

  it("does not let one server's account decide who authored another server's rows", () => {
    const merged = mergePullRequestLists([
      [ENV_1, answer({ "github.com": "Bilal" }, [entry({ number: 1, author: byBilal })])],
      [ENV_2, answer({ "github.com": "Octocat" }, [entry({ number: 2, author: byBilal })])],
    ])!;

    const groups = groupPullRequestsByInvolvement(merged.entries, merged.viewers);
    expect(
      groups.find((group) => group.key === "authored")?.entries.map((row) => row.number),
    ).toEqual([1]);
    expect(
      filterPullRequestsByInvolvement(merged.entries, merged.viewers, "authored").map(
        (row) => row.number,
      ),
    ).toEqual([1]);
  });
});

describe("pull request list override settlement", () => {
  const key = (row: { number: number }) => `#${row.number}`;

  it("keeps an override until an answer agrees with it", () => {
    const at = 1_000_000;
    const closed = { state: "closed" as const, updatedAt: "2026-07-03T00:00:00Z", token: 1, at };
    const overrides = new Map([["#1", closed]]);
    expect(
      settlePullRequestOverrides(overrides, [entry({ number: 1, state: "open" })], key, at + 5_000),
    ).toBe(overrides);
    expect(
      settlePullRequestOverrides(overrides, [entry({ number: 2, state: "open" })], key, at + 5_000)
        .size,
    ).toBe(1);
    expect(
      settlePullRequestOverrides(
        overrides,
        [entry({ number: 1, state: "closed" })],
        key,
        at + 5_000,
      ).size,
    ).toBe(0);
    expect(
      settlePullRequestOverrides(overrides, [entry({ number: 1, state: "open" })], key, at + 90_000)
        .size,
    ).toBe(0);
  });
});

describe("findProjectForRepository", () => {
  it("keeps repository matches on the selected environment when project IDs overlap", () => {
    const project = (id: string, environmentId: string, repository: string) => ({
      id,
      environmentId,
      repositoryIdentity: {
        canonicalKey: `github.com/${repository}`,
        locator: { source: "git-remote" as const, remoteName: "origin", remoteUrl: "" },
        provider: SourceControlProviderKind.make("github"),
        displayName: repository,
      },
    });
    const unrelated = project("p1", ENV_1, "acme/web");
    const local = project("p2", ENV_1, "acme/api");
    const remote = project("p1", ENV_2, "acme/api");
    const projects = [unrelated, local, remote];

    expect(findProjectForRepository(projects, { repository: "acme/api" })).toBe(local);
    expect(
      findProjectForRepository(projects, {
        repository: "acme/api",
        selectedEnvironmentId: ENV_2,
      }),
    ).toBe(remote);
    expect(
      findProjectForRepository(projects, {
        repository: "acme/web",
        selectedEnvironmentId: ENV_2,
      }),
    ).toBeUndefined();
    expect(
      findProjectForRepository(projects, {
        repository: "acme/api",
        selectedEnvironmentId: "env-connecting",
      }),
    ).toBeUndefined();
  });
});
