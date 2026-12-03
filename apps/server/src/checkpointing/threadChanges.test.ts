import {
  CheckpointScopeId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { boundFileChangeForStorage } from "../orchestration-v2/WireProjection.ts";
import { recordedFileChanges } from "./recordedFileChanges.ts";
import { summarizeThreadChanges } from "./threadChanges.ts";

const first = RunId.make("first");
const next = RunId.make("next");
const scope = CheckpointScopeId.make("project");
const external = CheckpointScopeId.make("library");
type FileEdit = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;
function edit(id: string, path: string, extra: Partial<FileEdit> = {}): FileEdit {
  return {
    type: "file_change",
    threadId: ThreadId.make("thread"),
    runId: first,
    id: TurnItemId.make(id),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-12-03T10:00:00Z"),
    fileName: path,
    diffStr: "@@ -1 +1,2 @@\n-before\n+after\n+another\n",
    ...extra,
  };
}
function records(
  turnItems: OrchestrationV2TurnItem[],
): Parameters<typeof summarizeThreadChanges>[0] {
  return {
    thread: { worktreePath: null },
    runs: [
      { id: first, ordinal: 1, status: "completed" },
      { id: next, ordinal: 2, status: "running" },
    ],
    checkpointScopes: [{ id: scope, runId: first, kind: "root_run", cwd: "E:\\work" }],
    checkpoints: [],
    turnItems,
  };
}

describe("thread change history", () => {
  it("counts repeated edits across turns and drives, including an active turn with no checkpoint", () => {
    const data = records([
      edit("1", "F:\\che\\a.ts"),
      edit("2", "f:/CHE/a.ts", { runId: next }),
      edit("3", "a.ts"),
    ]);
    expect(summarizeThreadChanges(data)).toMatchObject({
      fileCount: 2,
      entryCount: 3,
      additions: 6,
      deletions: 3,
      entries: [],
    });
    const page = summarizeThreadChanges(data, 0);
    expect(page.entries.map((entry) => entry.turn)).toEqual([2, 1, 1]);
    expect(page.entries[0]?.path.toLowerCase()).toBe("f:/che/a.ts");
  });
  it("uses each checkpoint once and supplements edits outside its scope", () => {
    const data = records([
      edit("1", "f:/che/same.ts"),
      edit("2", "same.ts"),
      edit("3", "D:\\notes.txt"),
    ]);
    const file = { path: "same.ts", kind: "modified", additions: 3, deletions: 1 };
    data.checkpointScopes = [
      ...data.checkpointScopes,
      { id: external, runId: first, cwd: "F:\\che", kind: "manual", repositoryPath: "F:\\che" },
    ];
    data.checkpoints = [
      { runId: first, scopeId: scope, appRunOrdinal: 1, status: "ready", files: [file] },
      {
        runId: first,
        scopeId: external,
        appRunOrdinal: null,
        status: "ready",
        files: [file, { ...file, path: "shell.ts" }],
      },
    ];
    const page = summarizeThreadChanges(data, 0);
    expect(page).toMatchObject({ fileCount: 4, additions: 11, deletions: 4, entryCount: 4 });
    expect(page.entries.filter((entry) => entry.source.kind === "tool")).toHaveLength(1);
    expect(page.entries.map((entry) => entry.source)).toContainEqual({
      kind: "checkpoint",
      filePath: "F:/che/shell.ts",
    });
  });
  it("excludes failed, unexecuted and rewound work, retaining unknown counts in incomplete records", () => {
    const data = records([
      edit("1", "failed", { status: "failed" }),
      edit("2", "declined", { toolNonExecutionKind: "declined" }),
      edit("3", "rewound"),
      edit("4", "D:\\old", {
        runId: next,
        diffStr: "incomplete\n… output truncated for transport",
      }),
    ]);
    data.runs = [{ id: first, ordinal: 1, status: "rolled_back" }, data.runs[1]!];
    expect(summarizeThreadChanges(data, 0)).toMatchObject({
      entryCount: 1,
      fileCount: 1,
      incomplete: true,
      entries: [{ additions: null, deletions: null }],
    });
  });
  it("deduplicates repository-relative checkpoints against tools running in a project subdirectory", () => {
    const data = records([edit("one", "lib.ts")]);
    data.checkpointScopes = [{ id: scope, runId: first, kind: "root_run", cwd: "E:\\work\\src" }];
    data.checkpoints = [
      {
        runId: first,
        scopeId: scope,
        appRunOrdinal: 1,
        status: "ready",
        files: [{ path: "src/lib.ts", kind: "modified", additions: 4, deletions: 2 }],
      },
    ];
    const page = summarizeThreadChanges(data, 0, new Map([["E:\\work\\src", "E:\\work"]]));
    expect(page).toMatchObject({
      fileCount: 1,
      additions: 4,
      entries: [{ path: "lib.ts", source: { filePath: "src/lib.ts" } }],
    });
  });
  it("keeps exact counts beyond the stored patch limit and parses each older multi-file patch separately", () => {
    const path = "D:\\large.txt";
    const original = edit("new", path, {
      changes: [{ path, operation: "add" }],
      diffStr: "a line\n".repeat(8_000),
    });
    const bounded = boundFileChangeForStorage(original);
    expect(summarizeThreadChanges(records([bounded]))).toMatchObject({
      additions: 8_000,
      deletions: 0,
      incomplete: false,
    });
    const multi = edit("multi", "one", {
      diffStr:
        "diff --git a/one b/one\n--- a/one\n+++ b/one\n@@ -1 +1 @@\n-before\n+after\n" +
        "diff --git a/two b/two\n--- /dev/null\n+++ b/two\n@@ -0,0 +1,2 @@\n+first\n+second\n",
      changes: [
        { operation: "update", path: "one" },
        { operation: "add", path: "two" },
      ],
    });
    expect(recordedFileChanges(multi)).toMatchObject([
      { additions: 1, deletions: 1 },
      { additions: 2, deletions: 0 },
    ]);
  });
  it("pages every recorded file and returns the same full totals on each page", () => {
    const data = records(
      Array.from({ length: 111 }, (_, number) => edit(String(number), "file-" + number)),
    );
    const page = summarizeThreadChanges(data, 100);
    expect(page).toMatchObject({ fileCount: 111, entryCount: 111, additions: 222, deletions: 111 });
    expect(page.entries).toHaveLength(11);
    expect(
      new Set(
        [...summarizeThreadChanges(data, 0).entries, ...page.entries].map((entry) => entry.path),
      ).size,
    ).toBe(111);
  });
});
