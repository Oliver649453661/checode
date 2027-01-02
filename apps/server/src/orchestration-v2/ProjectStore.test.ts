import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

const at = "2026-03-24T00:00:00.000Z";
const meta = { commandId: null, causationEventId: null, correlationId: null, metadata: {} };
const create = (id: string, workspaceRoot: string, sequence: number) => ({
  sequence,
  eventId: EventId.make(`event:${id}`),
  aggregateKind: "project" as const,
  aggregateId: ProjectId.make(id),
  occurredAt: at,
  ...meta,
  type: "project.created" as const,
  payload: {
    projectId: ProjectId.make(id),
    title: id,
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    createdAt: at,
    updatedAt: at,
  },
});

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "ProjectStoreV2",
  (it) => {
    it.effect(
      "keeps pin/archive/trackedFolders across updates and matches Windows roots case-insensitively",
      () =>
        Effect.gen(function* () {
          const projects = yield* ProjectStore.ProjectStoreV2;
          const projectId = ProjectId.make("project-organized");
          const trackedFolders = [{ path: "/tmp/project-shared", name: "Shared" }];
          yield* projects.apply(create("project-organized", "/tmp/project-organized", 1));
          yield* projects.apply({
            sequence: 2,
            eventId: EventId.make("ev:pin"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: at,
            ...meta,
            type: "project.meta-updated",
            payload: { projectId, pinnedAt: at, archivedAt: at, trackedFolders, updatedAt: at },
          });
          yield* projects.apply({
            sequence: 3,
            eventId: EventId.make("ev:ren"),
            aggregateKind: "project",
            aggregateId: projectId,
            occurredAt: at,
            ...meta,
            type: "project.meta-updated",
            payload: { projectId, title: "Renamed", updatedAt: at },
          });
          const project = Option.getOrNull(yield* projects.get(projectId));
          assert.strictEqual(project?.pinnedAt, at);
          assert.strictEqual(project?.archivedAt, at);
          assert.deepStrictEqual(project?.trackedFolders, trackedFolders);

          const owner = (root: string) =>
            projects
              .findActiveByWorkspaceRoot(root)
              .pipe(Effect.map((r) => Option.getOrNull(r)?.projectId ?? null));
          yield* projects.apply(create("case-drive", "C:\\Work\\Repo", 4));
          yield* projects.apply(create("case-unc", "\\\\server\\Share\\Repo", 5));
          yield* projects.apply(create("case-posix", "/tmp/Case-Repo", 6));
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive");
          assert.strictEqual(yield* owner("\\\\SERVER\\share\\repo"), "case-unc");
          assert.strictEqual(yield* owner("/tmp/case-repo"), null);
          yield* projects.apply(create("case-drive-lower", "c:\\work\\repo", 7));
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive-lower");
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
        }),
    );
  },
);
