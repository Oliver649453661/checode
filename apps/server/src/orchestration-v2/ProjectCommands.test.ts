import { assert, describe, it } from "@effect/vitest";
import { CommandId, EventId, ProjectId } from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";

import {
  planProjectCommand,
  type ProjectCommand,
  type ProjectCommandState,
} from "./ProjectCommands.ts";
import type { ProjectRow } from "./ProjectStore.ts";

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const projectId = ProjectId.make("project-scripts");
const row = (overrides: Partial<ProjectRow> = {}): ProjectRow => ({
  projectId,
  title: "Scripts",
  workspaceRoot: "/tmp/scripts",
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  hasCustomTitle: false,
  autoPull: false,
  faviconPath: null,
  projectIcon: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: null,
  ...overrides,
});
const plan = (command: ProjectCommand, state: Partial<ProjectCommandState> = {}) =>
  planProjectCommand({
    command,
    state: { project: undefined, workspaceOwner: undefined, ...state },
    eventId: EventId.make("event:planned"),
    now,
  });
const failureTag = (result: ReturnType<typeof plan>) =>
  Result.isFailure(result) ? result.failure._tag : assert.fail("expected rejection");

describe("planProjectCommand", () => {
  it("keeps initial pin/archive timestamps, clears on undo, and enforces lifecycle conflicts", () => {
    const earlier = "2025-12-01T00:00:00.000Z";
    const organized = row({ pinnedAt: earlier, archivedAt: earlier });
    const update = (project: ProjectRow, change: { pinned?: boolean; archived?: boolean }) =>
      Result.getOrThrow(
        plan(
          { type: "project.meta.update", commandId: CommandId.make("cmd"), projectId, ...change },
          { project },
        ),
      ).payload as Record<string, unknown>;
    assert.deepInclude(update(row(), { pinned: true, archived: true }), {
      pinnedAt: "2026-01-01T00:00:00.000Z",
      archivedAt: "2026-01-01T00:00:00.000Z",
    });
    assert.deepInclude(update(organized, { pinned: true, archived: true }), {
      pinnedAt: earlier,
      archivedAt: earlier,
    });
    assert.deepInclude(update(organized, { pinned: false, archived: false }), {
      pinnedAt: null,
      archivedAt: null,
    });
    assert.notProperty(update(organized, {}), "pinnedAt");

    const owner = row({
      projectId: ProjectId.make("project-existing"),
      workspaceRoot: "/tmp/project",
    });
    assert.equal(
      failureTag(
        plan(
          {
            type: "project.create",
            commandId: CommandId.make("cmd-dup"),
            projectId: ProjectId.make("project-dup"),
            title: "Dup",
            workspaceRoot: "/tmp/project",
          },
          { workspaceOwner: owner },
        ),
      ),
      "ProjectWorkspaceConflictError",
    );
    assert.equal(
      failureTag(
        plan(
          {
            type: "project.meta.update",
            commandId: CommandId.make("cmd-move"),
            projectId,
            workspaceRoot: "/tmp/project",
          },
          { project: row(), workspaceOwner: owner },
        ),
      ),
      "ProjectWorkspaceConflictError",
    );

    const deleted = row({ deletedAt: "2026-01-01T00:00:00.000Z" });
    const create: ProjectCommand = {
      type: "project.create",
      commandId: CommandId.make("cmd-twice"),
      projectId,
      title: "Twice",
      workspaceRoot: "/tmp/twice",
    };
    assert.equal(failureTag(plan(create, { project: row() })), "ProjectCommandInvariantError");
    assert.equal(failureTag(plan(create, { project: deleted })), "ProjectCommandInvariantError");
    assert.equal(
      failureTag(plan({ type: "project.delete", commandId: CommandId.make("cmd-del"), projectId })),
      "ProjectCommandMissingProjectError",
    );
    assert.equal(
      failureTag(
        plan(
          { type: "project.meta.update", commandId: CommandId.make("cmd-upd"), projectId },
          { project: deleted },
        ),
      ),
      "ProjectCommandMissingProjectError",
    );
  });
});
