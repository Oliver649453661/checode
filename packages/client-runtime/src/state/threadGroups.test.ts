import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@cheche/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { previewThreads } from "../threadRowPreviewThreads.ts";
import {
  groupDifferences,
  groupIconDraft,
  groupIconEdit,
  savedGroupIcons,
  threadGroupRows,
} from "./threadGroups.ts";

it("saves icon removal while rejecting invalid edits and duplicate saves", () => {
  const group = { id: "a", name: "Alpha" };
  const icons = { a: { kind: "emoji", emoji: "⭐" }, b: { kind: "emoji", emoji: "🎯" } } as const;
  const draft = groupIconDraft(group, icons.a);
  const removed = { ...draft, mode: "lucide" as const, iconName: undefined };
  const edit = groupIconEdit(removed, false);
  expect(edit).toEqual({ disabled: false, next: undefined });
  if (!edit.disabled) expect(savedGroupIcons(icons, group.id, edit.next)).toEqual({ b: icons.b });
  expect(groupIconEdit(removed, true).disabled).toBe(true);
  expect(groupIconEdit({ ...draft, emoji: "⭐🎯" }, false)).toEqual({ disabled: true, next: null });
  expect(groupIconEdit({ ...draft, emoji: "👩‍💻" }, false).disabled).toBe(false);
});

function makeMember(
  overrides: {
    readonly environmentId?: string;
    readonly projectId?: string;
    readonly model?: string;
    readonly instanceId?: string;
    readonly prNumber?: number | null;
  } = {},
) {
  const prNumber = overrides.prNumber ?? null;
  return {
    environmentId: EnvironmentId.make(overrides.environmentId ?? "env-1"),
    projectId: ProjectId.make(overrides.projectId ?? "proj-1"),
    modelSelection: {
      instanceId: ProviderInstanceId.make(overrides.instanceId ?? "codex"),
      model: overrides.model ?? "gpt-5.4",
    },
    pullRequests: (prNumber === null
      ? []
      : [
          {
            host: "github.com",
            repository: "org/repo",
            number: prNumber,
            url: `https://github.com/org/repo/pull/${prNumber}`,
            source: "manual",
            linkedAt: "2026-06-01T00:00:00.000Z",
            snapshot: null,
            stack: null,
          },
        ]) satisfies ReadonlyArray<ThreadPullRequestLink>,
    linkedPullRequest: null,
    branchPullRequest: null,
  };
}

describe("groupDifferences", () => {
  it("returns shared identity for 1-member groups and detects all four trait bits in one pass", () => {
    const base = makeMember();
    expect(groupDifferences([base], (t) => `${t.environmentId}:${t.projectId}`)).toMatchObject({
      environment: false,
      model: false,
      pullRequest: false,
      project: false,
      multiline: false,
    });

    const projectKey = vi.fn(
      (t: ReturnType<typeof makeMember>) => `${t.environmentId}:${t.projectId}`,
    );
    const allDifferent = makeMember({
      environmentId: "env-2",
      projectId: "proj-2",
      model: "claude-opus-4-6",
      prNumber: 42,
    });
    const extra = makeMember({ environmentId: "env-3", projectId: "proj-3" });
    const diff = groupDifferences([base, allDifferent, extra], projectKey);
    expect(diff).toMatchObject({
      environment: true,
      model: true,
      pullRequest: true,
      project: true,
      multiline: true,
    });
    // Breaks early once all 4 bits are set, so extra member's projectKey is never called.
    expect(projectKey).toHaveBeenCalledTimes(2);
  });

  it("supports a custom projectKey on threadGroupRows", () => {
    const group = { id: "g", name: "Launch" };
    const samples = previewThreads({
      environmentId: EnvironmentId.make("env-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: Date.parse("2026-06-02T00:00:00.000Z"),
      random: null,
    });
    const a = {
      ...samples[0]!.thread,
      id: ThreadId.make("a"),
      projectId: ProjectId.make("p1"),
      group,
    };
    const b = {
      ...samples[0]!.thread,
      id: ThreadId.make("b"),
      projectId: ProjectId.make("p2"),
      group,
    };

    const defaultRows = threadGroupRows([a, b]);
    expect(defaultRows.get(a)?.differences.project).toBe(true);
    expect(defaultRows.get(a)?.heading).toBe("Launch  ·  2");
    expect(defaultRows.get(b)?.heading).toBeNull();

    // When custom logical projectKey maps both checkouts to the same repo, project no longer differs.
    const logicalRows = threadGroupRows([a, b], [a, b], () => "repo:shared");
    expect(logicalRows.get(a)?.differences.project).toBe(false);
  });
});
