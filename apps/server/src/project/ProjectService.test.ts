import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  ProjectId,
  type ProjectTrackedFolder,
  ProviderInstanceId,
  ServerSettingsError,
} from "@cheche/contracts";
import { resolveProjectScripts } from "@cheche/shared/projectScripts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: () => Effect.succeed(null),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: () => Effect.succeed(null),
  }),
);
const layerProjectServiceDependencies = Layer.mergeAll(
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  IdAllocator.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink))),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(layerWorkspacePaths),
  Layer.provideMerge(layerMetadata),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "project-service-race-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = ProjectService.layer.pipe(Layer.provideMerge(layerProjectServiceDependencies));
it.effect("resolves only the requested active project page in creation order", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const service = yield* ProjectService.ProjectService;
    const rows = Arr.makeBy(6, (index) => ({
      project_id: `page:${index}`,
      title: `Project ${index}`,
      workspace_root: `/work/page-${index}`,
      scripts_json: "[]",
      created_at: "2026-10-01T00:00:00.000Z",
      updated_at: "2026-10-01T00:00:00.000Z",
      deleted_at: index === 1 ? "2026-10-02T00:00:00.000Z" : null,
      auto_pull: 0,
    }));
    yield* sql`INSERT INTO projection_projects ${sql.insert(rows)}`;
    const first = yield* service.listPage({ cursor: 0, limit: 2 });
    assert.deepEqual(
      first.projects.map((project) => project.id),
      ["page:0", "page:2"],
    );
    assert.equal(first.nextCursor, 2);
    const second = yield* service.listPage({ cursor: first.nextCursor!, limit: 2 });
    assert.deepEqual(
      second.projects.map((project) => project.id),
      ["page:3", "page:4"],
    );
    assert.equal(second.nextCursor, 4);
    const last = yield* service.listPage({ cursor: second.nextCursor!, limit: 2 });
    assert.deepEqual(
      last.projects.map((project) => project.id),
      ["page:5"],
    );
    assert.isNull(last.nextCursor);
  }).pipe(Effect.provide(layerTest)),
);
it.effect("a retry finishes saving project actions after a settings write failure", () =>
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    let failWrite = true;
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        updateSettings: (patch) =>
          Effect.suspend(() => {
            if (failWrite) {
              failWrite = false;
              return Effect.fail(
                new ServerSettingsError({
                  settingsPath: "/synthetic/settings.json",
                  operation: "write-file",
                  cause: new Error("Temporary settings write failure"),
                }),
              );
            }
            return settings.updateSettings(patch);
          }),
      }),
    );
    const projectId = ProjectId.make("project:settings-retry");
    yield* service.create({
      commandId: CommandId.make("command:settings-retry:create"),
      projectId,
      title: "Settings retry",
      workspaceRoot: "/work/settings-retry",
    });
    const scripts = [
      {
        id: "setup",
        name: "Setup",
        command: "pnpm install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
    ];
    const input = {
      commandId: CommandId.make("command:settings-retry:update"),
      projectId,
      scripts,
    };
    const error = yield* service.update(input).pipe(Effect.flip);
    assert.equal(error._tag, "ProjectOperationError");
    const retried = yield* service.update(input);
    assert.deepEqual(resolveProjectScripts(yield* settings.getSettings, retried), scripts);
  }).pipe(
    Effect.provide(
      Layer.merge(
        layerProjectServiceDependencies,
        ServerSettings.layerTest({ projectSettingsFolded: true }),
      ),
    ),
  ),
);

it.layer(layerTest)("ProjectService", (it) => {
  it.effect("creates, updates, resolves, snapshots, and soft-deletes projects", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:service-test");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("codex_custom"),
        model: "gpt-5.1-codex",
      } as const;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));

      const created = yield* service.create({
        commandId: CommandId.make("command:project:create"),
        projectId,
        title: "Project",
        workspaceRoot: "/work/project/",
        defaultModelSelection: modelSelection,
      });
      assert.equal(created.workspaceRoot, "/work/project");
      assert.deepEqual(created.defaultModelSelection, modelSelection);
      assert.deepEqual(
        (yield* (yield* ServerSettings.ServerSettingsService).getSettings).projectSettingsOverrides[
          projectId
        ]?.defaultModelSelection,
        modelSelection,
      );

      const updated = yield* service.update({
        commandId: CommandId.make("command:project:update"),
        projectId,
        title: "Renamed",
        autoPull: true,
        defaultThreadEnvMode: "worktree",
      });
      assert.equal(updated.title, "Renamed");
      assert.equal(updated.createdAt, created.createdAt);
      const byId = yield* service.getById(projectId);
      const byWorkspace = yield* service.getByWorkspaceRoot("/work/project/");
      assert.equal(Option.getOrThrow(byWorkspace).id, projectId);
      assert.isTrue(Option.getOrThrow(byId).autoPull);
      assert.equal(Option.getOrThrow(byId).defaultThreadEnvMode, "worktree");
      assert.deepEqual(
        (yield* service.snapshot).projects.map((project) => project.id),
        [projectId],
      );

      const deleted = yield* service.delete({
        commandId: CommandId.make("command:project:delete"),
        projectId,
      });
      assert.isNotNull(deleted.deletedAt);
      assert.isTrue(Option.isNone(yield* service.getById(projectId)));
      assert.isTrue(Option.isSome(yield* service.getById(projectId, { includeDeleted: true })));
      assert.deepEqual((yield* service.snapshot).projects, []);

      const sql = yield* SqlClient.SqlClient;
      const changes = yield* sql<{ readonly event_type: string }>`
        SELECT event_type
        FROM orchestration_events
        WHERE aggregate_kind = 'project' AND stream_id = ${projectId}
        ORDER BY sequence ASC
      `;
      assert.deepEqual(
        changes.map((change) => change.event_type),
        ["project.created", "project.meta-updated", "project.deleted"],
      );
    }),
  );

  it.effect("keeps a valid tracked folder list and refuses the others", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:tracked-folders");
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const work = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-tracked-" }),
      );
      yield* fileSystem.makeDirectory(`${work}/app/packages/web`, { recursive: true });
      yield* fileSystem.makeDirectory(`${work}/api`);
      yield* fileSystem.writeFileString(`${work}/notes.txt`, "not a folder\n");
      const folder = (folderPath: string) => ({ path: folderPath, name: "Folder" });
      const invalid = [
        ["relative", [folder("sibling")]],
        ["own-folder", [folder(`${work}/app/`)]],
        ["parent", [folder(work)]],
        ["duplicate", [folder(`${work}/api`), folder(`${work}/api/`)]],
        ["missing", [folder(`${work}/gone`)]],
        ["file", [folder(`${work}/notes.txt`)]],
      ] as const;
      const create = (key: string, trackedFolders: ReadonlyArray<ProjectTrackedFolder>) =>
        service.create({
          commandId: CommandId.make(`command:tracked:create:${key}`),
          projectId,
          title: "Tracked",
          workspaceRoot: `${work}/app`,
          trackedFolders,
        });
      const update = (key: string, change: Partial<ProjectService.ProjectUpdateInput>) =>
        service.update({
          commandId: CommandId.make(`command:tracked:update:${key}`),
          projectId,
          ...change,
        });

      const tracked = [folder(path.join(work, "api")), folder(path.join(work, "app/packages/web"))];
      const created = yield* create("valid", [folder(`${work}/api/`), tracked[1]!]);
      assert.deepEqual(created.trackedFolders, tracked);

      for (const [key, trackedFolders] of invalid) {
        assert.equal(
          (yield* update(key, { trackedFolders }).pipe(Effect.flip))._tag,
          "ProjectInvalidError",
        );
      }
      // The kept list is checked against the new folder, and stays as it was when refused.
      assert.equal(
        (yield* update("move-onto", { workspaceRoot: `${work}/api` }).pipe(Effect.flip))._tag,
        "ProjectInvalidError",
      );
      assert.deepEqual((yield* update("rename", { title: "Renamed" })).trackedFolders, tracked);
      assert.deepEqual(
        Option.getOrThrow(yield* service.getById(projectId)).trackedFolders,
        tracked,
      );
      // One folder out or in applies to the list the project has, not to one a client read.
      assert.deepEqual(
        (yield* update("untrack", { untrackFolders: [`${work}/api/`] })).trackedFolders,
        tracked.slice(1),
      );
      assert.deepEqual(
        (yield* update("track", { trackFolders: tracked })).trackedFolders,
        tracked.toReversed(),
      );
      yield* update("reorder", { trackedFolders: tracked });
      // A folder already tracked may go missing; only one being added has to be there.
      yield* fileSystem.remove(`${work}/api`, { recursive: true });
      assert.deepEqual(
        (yield* update("gone", { trackedFolders: tracked })).trackedFolders,
        tracked,
      );
      assert.deepEqual((yield* update("clear", { trackedFolders: [] })).trackedFolders, []);

      // A moved project lists the repositories of the folder it moved to, without being told.
      const moved = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "project-moved-" }),
      );
      yield* fileSystem.makeDirectory(`${moved}/web/.git`, { recursive: true });
      assert.deepEqual((yield* update("move", { workspaceRoot: moved })).trackedFolders, [
        { path: path.join(moved, "web"), name: "web", discovered: true },
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("auto-bootstraps a workspace exactly once", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      yield* TestClock.setTime(Date.parse("2026-06-20T10:00:00.000Z"));
      const input = {
        commandId: CommandId.make("command:bootstrap:first"),
        projectId: ProjectId.make("project:bootstrap"),
        title: "Bootstrap",
        workspaceRoot: "/work/bootstrap/",
      };
      const first = yield* service.bootstrap(input);
      const second = yield* service.bootstrap({
        ...input,
        commandId: CommandId.make("command:bootstrap:second"),
        projectId: ProjectId.make("project:bootstrap:unused"),
      });
      assert.isTrue(first.created);
      assert.isFalse(second.created);
      assert.equal(second.project.id, first.project.id);
    }),
  );

  it.effect("commits the event, the row and the receipt together, once per command id", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:retry");
      const input = {
        commandId: CommandId.make("command:retry:create"),
        projectId,
        title: "Retry",
        workspaceRoot: "/work/retry",
      };
      const first = yield* service.create(input);
      const retried = yield* service.create(input);
      assert.deepEqual(retried, first);
      const updateInput = {
        commandId: CommandId.make("command:retry:update"),
        projectId,
        autoPull: true,
      };
      yield* service.update(updateInput);
      yield* service.update(updateInput);

      const committed = yield* sql<{
        readonly sequence: number;
        readonly event_type: string;
        readonly receipt_sequence: number;
        readonly status: string;
        readonly aggregate_kind: string;
      }>`
        SELECT events.sequence, events.event_type,
          receipts.result_sequence AS receipt_sequence, receipts.status, receipts.aggregate_kind
        FROM orchestration_events AS events
        JOIN orchestration_command_receipts AS receipts ON receipts.command_id = events.command_id
        WHERE events.stream_id = ${projectId}
        ORDER BY events.sequence
      `;
      assert.deepEqual(
        committed.map((row) => [row.event_type, row.status, row.aggregate_kind]),
        [
          ["project.created", "accepted", "project"],
          ["project.meta-updated", "accepted", "project"],
        ],
      );
      for (const row of committed) assert.equal(row.receipt_sequence, row.sequence);
      assert.isTrue(Option.getOrThrow(yield* service.getById(projectId)).autoPull);
    }),
  );

  it.effect("replays a rejected receipt instead of re-planning the command", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:rejected");
      yield* service.create({
        commandId: CommandId.make("command:rejected:create"),
        projectId,
        title: "Rejected",
        workspaceRoot: "/work/rejected",
      });
      const invalid = {
        commandId: CommandId.make("command:rejected:script"),
        projectId,
        scripts: [
          {
            id: "Not.Valid",
            name: "Invalid",
            command: "true",
            icon: "play" as const,
            runOnWorktreeCreate: false,
          },
        ],
      };
      const first = yield* service.update(invalid).pipe(Effect.flip);
      assert.equal(first._tag, "ProjectInvalidError");
      assert.include(first.message, "Script IDs must be 1-24 lowercase letters");
      const replayed = yield* service
        .update({ ...invalid, scripts: [{ ...invalid.scripts[0]!, id: "valid" }] })
        .pipe(Effect.flip);
      assert.deepEqual(replayed, first);
      const receipts = yield* sql<{ readonly status: string; readonly aggregate_id: string }>`
        SELECT status, aggregate_id FROM orchestration_command_receipts
        WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(receipts, [{ status: "rejected", aggregate_id: projectId }]);
      const events = yield* sql`
        SELECT sequence FROM orchestration_events WHERE command_id = ${invalid.commandId}
      `;
      assert.deepEqual(events, []);
      assert.deepEqual(Option.getOrThrow(yield* service.getById(projectId)).scripts, []);
    }),
  );

  it.effect("saves a project's actions where Settings reads them", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const settings = yield* ServerSettings.ServerSettingsService;
      const projectId = ProjectId.make("project:actions");
      const script = {
        id: "likec4-start",
        name: "LikeC4 podgląd",
        command: "npx -y likec4@latest start",
        icon: "play" as const,
        runOnWorktreeCreate: false,
      };
      yield* service.create({
        commandId: CommandId.make("command:actions:create"),
        projectId,
        title: "Actions",
        workspaceRoot: "/work/actions",
        scripts: [script],
      });
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultProjectScripts,
        [script],
      );
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [projectId]: { defaultProjectScripts: [script], defaultThreadEnvMode: "worktree" },
        },
      });
      yield* service.update({
        commandId: CommandId.make("command:actions:update"),
        projectId,
        scripts: [],
      });
      assert.deepEqual((yield* settings.getSettings).projectSettingsOverrides[projectId], {
        defaultProjectScripts: [],
        defaultThreadEnvMode: "worktree",
      });
      // A retried command must not put its old actions back over a later edit.
      yield* settings.updateSettings({
        projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [script] } },
      });
      yield* service.update({
        commandId: CommandId.make("command:actions:update"),
        projectId,
        scripts: [],
      });
      assert.deepEqual(
        (yield* settings.getSettings).projectSettingsOverrides[projectId]?.defaultProjectScripts,
        [script],
      );
    }),
  );

  it.effect("rejects a workspace another active project holds", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const other = ProjectId.make("project:conflict:mover");
      yield* service.create({
        commandId: CommandId.make("command:conflict:holder"),
        projectId: ProjectId.make("project:conflict:holder"),
        title: "Holder",
        workspaceRoot: "/work/conflict",
      });
      yield* service.create({
        commandId: CommandId.make("command:conflict:mover"),
        projectId: other,
        title: "Mover",
        workspaceRoot: "/work/conflict-mover",
      });
      const move = yield* service
        .update({
          commandId: CommandId.make("command:conflict:move"),
          projectId: other,
          workspaceRoot: "/work/conflict",
        })
        .pipe(Effect.flip);
      assert.equal(move._tag, "ProjectConflictError");
      assert.equal(
        Option.getOrThrow(yield* service.getById(other)).workspaceRoot,
        "/work/conflict-mover",
      );
    }),
  );

  it.effect("rolls back the event and receipt when the row write fails", () =>
    Effect.gen(function* () {
      const service = yield* ProjectService.ProjectService;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project:atomic");
      yield* sql`
        CREATE TRIGGER fail_project_row BEFORE INSERT ON projection_projects
        WHEN NEW.project_id = 'project:atomic'
        BEGIN SELECT RAISE(ABORT, 'injected row failure'); END
      `;
      const input = {
        commandId: CommandId.make("command:atomic:create"),
        projectId,
        title: "Atomic",
        workspaceRoot: "/work/atomic",
      };
      const revision = yield* service.topologyRevision;
      const failure = yield* service.create(input).pipe(Effect.flip);
      assert.equal(failure._tag, "ProjectOperationError");
      const leftovers = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_events WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM orchestration_command_receipts WHERE command_id = ${input.commandId}) +
          (SELECT COUNT(*) FROM projection_projects WHERE project_id = ${projectId}) AS count
      `;
      assert.equal(leftovers[0]?.count, 0);
      assert.equal(yield* service.topologyRevision, revision);
      yield* sql`DROP TRIGGER fail_project_row`;
      assert.equal((yield* service.create(input)).id, projectId);
      assert.equal(yield* service.topologyRevision, revision + 1);
      yield* service.create(input);
      assert.equal(yield* service.topologyRevision, revision + 1);
    }),
  );
});

it.effect("serializes two projects claiming the same workspace root", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const firstReachedCommit = yield* Deferred.make<void>();
    const releaseFirst = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        input.projectId === "project:race:first"
          ? Deferred.succeed(firstReachedCommit, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFirst)),
              Effect.andThen(eventSink.commitProjectCommand(input)),
            )
          : eventSink.commitProjectCommand(input),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const claim = (name: string) =>
      service.create({
        commandId: CommandId.make(`command:race:${name}`),
        projectId: ProjectId.make(`project:race:${name}`),
        title: name,
        workspaceRoot: "/work/race",
      });
    const first = yield* claim("first").pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(firstReachedCommit);
    const second = yield* claim("second").pipe(
      Effect.flip,
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(releaseFirst, undefined);
    assert.equal((yield* Fiber.join(first)).id, "project:race:first");
    assert.equal((yield* Fiber.join(second))._tag, "ProjectConflictError");
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);

it.effect("bumps topologyRevision even when interrupted after a durable project commit", () =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const committed = yield* Deferred.make<void>();
    const releaseCommit = yield* Deferred.make<void>();
    const gatedSink = EventSink.EventSinkV2.of({
      ...eventSink,
      commitProjectCommand: (input) =>
        Effect.gen(function* () {
          const result = yield* eventSink.commitProjectCommand(input);
          yield* Deferred.succeed(committed, undefined);
          yield* Deferred.await(releaseCommit);
          return result;
        }),
    });
    const service = yield* ProjectService.make.pipe(
      Effect.provideService(EventSink.EventSinkV2, gatedSink),
    );
    const projectId = ProjectId.make("project:interrupt-topology");
    const commandId = CommandId.make("command:interrupt-topology:create");
    assert.equal(yield* service.topologyRevision, 0);

    const creation = yield* service
      .create({
        commandId,
        projectId,
        title: "Interrupted create",
        workspaceRoot: "/work/interrupted-create",
      })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(committed);
    const interrupting = yield* Fiber.interrupt(creation).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.succeed(releaseCommit, undefined);
    yield* Fiber.join(interrupting);

    const exit = yield* Fiber.await(creation);
    assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    assert.isTrue(Option.isSome(yield* service.getById(projectId)));
    assert.equal(yield* service.topologyRevision, 1);

    // Retrying the same command id replays the receipt without bumping topologyRevision twice.
    yield* service.create({
      commandId,
      projectId,
      title: "Interrupted create",
      workspaceRoot: "/work/interrupted-create",
    });
    assert.equal(yield* service.topologyRevision, 1);
  }).pipe(Effect.provide(layerProjectServiceDependencies)),
);
