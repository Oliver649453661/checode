import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@cheche/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as CheProjectFileLoader from "../project/CheProjectFileLoader.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as SecretResolverLayer from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";

const projectId = ProjectId.make("project:upgrade");
const icon = { kind: "emoji", emoji: "🦊" } as const;
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const expectedSettings = {
  default_thread_env_mode: "worktree",
  auto_pull: 1,
  favicon_path: "brand/icon.svg",
  project_icon_json: encodeJson(icon),
};

const seedV1Database = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 54 });
  for (const [version, type, payload] of [
    [
      0,
      "project.created",
      {
        projectId,
        title: "Upgrade",
        workspaceRoot: "/work/upgrade",
        defaultModelSelection: null,
        faviconPath: null,
        projectIcon: null,
        scripts: [],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    [
      1,
      "project.meta-updated",
      {
        projectId,
        defaultThreadEnvMode: "worktree",
        autoPull: true,
        faviconPath: "brand/icon.svg",
        projectIcon: icon,
        updatedAt: "2026-01-02T00:00:00.000Z",
      },
    ],
  ] as const) {
    yield* sql`INSERT INTO orchestration_events (event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, command_id, causation_event_id, correlation_id, actor_kind, payload_json, metadata_json)
      VALUES (${`v1:${type}`}, 'project', ${projectId}, ${version}, ${type}, ${payload.updatedAt}, ${`command:${type}`}, NULL, ${`command:${type}`}, 'client', ${encodeJson(payload)}, '{}')`;
  }
  yield* sql`INSERT INTO projection_projects (project_id, title, workspace_root, default_model_selection_json, default_thread_env_mode, auto_pull, favicon_path, project_icon_json, scripts_json, created_at, updated_at, deleted_at)
    VALUES (${projectId}, 'Upgrade', '/work/upgrade', NULL, ${expectedSettings.default_thread_env_mode}, 1, ${expectedSettings.favicon_path}, ${expectedSettings.project_icon_json}, '[]', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', NULL)`;
  yield* sql`INSERT INTO projection_state (projector, last_applied_sequence, updated_at) VALUES ('projection.projects', 2, '2026-01-02T00:00:00.000Z')`;
});

const layerRuntime = (dbPath: string) => {
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerPlatform = Layer.merge(
    layerNode,
    ServerConfig.layerTest(process.cwd(), { prefix: "che-project-upgrade-" }).pipe(
      Layer.provide(layerNode),
    ),
  );
  const layerSettings = ServerSettings.layerTest();
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProjectConfig.layer),
    Layer.provideMerge(
      Layer.mergeAll(VcsProcess.layer, GitVcsDriver.layer).pipe(Layer.provideMerge(layerPlatform)),
    ),
  );
  const layerSourceControl = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.makeWithProviders([]),
  ).pipe(
    Layer.provide(
      ServerSourceControlHost.layer.pipe(
        Layer.provide(SecretResolverLayer.layer.pipe(Layer.provide(layerSettings))),
        Layer.provide(layerSettings),
        Layer.provide(layerVcs),
      ),
    ),
    Layer.provide(layerSettings),
    Layer.provide(layerVcs),
    Layer.provide(layerPlatform),
  );
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(layerPlatform));
  const layerEnrichment = ProjectEnrichmentService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        RepositoryIdentityResolver.layer.pipe(
          Layer.provide(ProcessRunner.layer),
          Layer.provide(layerSourceControl),
        ),
        ProjectFaviconResolver.layer.pipe(
          Layer.provide(Layer.mergeAll(layerWorkspacePaths, CheProjectFileLoader.layer)),
        ),
      ),
    ),
    Layer.provide(layerPlatform),
  );
  const layerDb = SqlitePersistence.layerFromPath(dbPath);
  return Layer.mergeAll(
    RuntimeLayer.layerProjectService,
    LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink)),
  ).pipe(
    Layer.provide(layerEnrichment),
    Layer.provide(layerWorkspacePaths),
    Layer.provide(RuntimeLayer.layerEventSink),
    Layer.provide(layerSettings),
    Layer.provideMerge(layerDb),
    Layer.provide(layerPlatform),
  );
};

it.live("keeps project settings through V2 migrations and first V2 boot", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dbPath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "che-project-upgrade-" }),
        "statev2.sqlite",
      );
      yield* seedV1Database.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* Effect.gen(function* () {
        yield* (yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter).reconcileShells;
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<
          typeof expectedSettings
        >`SELECT default_thread_env_mode, auto_pull, favicon_path, project_icon_json FROM projection_projects WHERE project_id = ${projectId}`;
        assert.deepEqual(rows[0], expectedSettings);
        assert.equal(
          (yield* (yield* ProjectService.ProjectService).getById(projectId))._tag,
          "Some",
        );
      }).pipe(Effect.provide(layerRuntime(dbPath)));
    }),
  ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
