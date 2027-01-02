import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import { assertCheckoutIdle, busyThreadsInCheckout } from "./sharedCheckoutGuard.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");
const nestedProjectId = ProjectId.make("project-nested");
const childRepositoryProjectId = ProjectId.make("project-child-repository");
const trackedProjectId = ProjectId.make("project-tracked");
const trackedNestedProjectId = ProjectId.make("project-tracked-nested");
const missingTrackedProjectId = ProjectId.make("project-tracked-missing");

const makeThread = (
  title: string,
  overrides: {
    readonly projectId?: ProjectId;
    readonly worktreePath?: string | null;
    readonly activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null;
    readonly archived?: boolean;
  } = {},
) => ({
  archived: overrides.archived ?? false,
  id: ThreadId.make(title),
  title,
  projectId: overrides.projectId ?? projectId,
  worktreePath: overrides.worktreePath ?? null,
  activityRunStatus:
    overrides.activityRunStatus === undefined ? "running" : overrides.activityRunStatus,
});

const defaultProjects = [
  { id: projectId, workspaceRoot: "/repo" },
  { id: nestedProjectId, workspaceRoot: "/repo/packages/app" },
  { id: childRepositoryProjectId, workspaceRoot: "/repo/child" },
  {
    id: trackedProjectId,
    workspaceRoot: "/workspace",
    trackedFolders: [{ path: "/repo", name: "repo" }],
  },
  {
    id: trackedNestedProjectId,
    workspaceRoot: "/workspace-nested",
    trackedFolders: [{ path: "/repo/packages/lib", name: "lib" }],
  },
  {
    id: missingTrackedProjectId,
    workspaceRoot: "/workspace-missing",
    trackedFolders: [{ path: "/repo/missing", name: "missing" }],
  },
  { id: otherProjectId, workspaceRoot: "/other" },
];

const guardLayer = (input: {
  readonly repositoryRoot: string | ((cwd: string) => string | null);
  readonly threads: ReadonlyArray<ReturnType<typeof makeThread>>;
  readonly projects?: ReadonlyArray<{
    readonly id: ProjectId;
    readonly workspaceRoot: string;
    readonly trackedFolders?: ReadonlyArray<{ readonly path: string; readonly name: string }>;
  }>;
  readonly taskFolder?: { readonly root: string; readonly projectPath: string };
}) =>
  Layer.mergeAll(
    NodeServices.layer,
    Layer.succeed(
      GitWorkflowService.GitWorkflowService,
      GitWorkflowService.GitWorkflowService.of({
        repositoryRoot: (cwd: string) =>
          Effect.succeed(
            typeof input.repositoryRoot === "function"
              ? input.repositoryRoot(cwd)
              : cwd === "/repo/missing"
                ? null
                : cwd.startsWith("/repo/child")
                  ? "/repo/child"
                  : input.repositoryRoot,
          ),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
    ),
    Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        snapshot: Effect.succeed({ projects: input.projects ?? defaultProjects }),
      } as unknown as ProjectService.ProjectService["Service"]),
    ),
    Layer.succeed(
      TaskFolders.TaskFolders,
      TaskFolders.TaskFolders.of({
        find: (target: string) =>
          Effect.succeed(
            input.taskFolder && target.startsWith(input.taskFolder.root) ? input.taskFolder : null,
          ),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    ),
    Layer.succeed(
      ThreadManagementService.ThreadManagementService,
      ThreadManagementService.ThreadManagementService.of({
        getShellSnapshot: (options?: {
          readonly projectId?: ProjectId;
          readonly worktreePath?: string;
        }) => {
          const matching = input.threads.filter(
            (candidate) =>
              (options?.projectId === undefined || candidate.projectId === options.projectId) &&
              (options?.worktreePath === undefined ||
                candidate.worktreePath === options.worktreePath),
          );
          return Effect.succeed({
            threads: matching.filter((candidate) => !candidate.archived),
            archivedThreads: matching.filter((candidate) => candidate.archived),
          });
        },
      } as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    ),
  );

describe("busyThreadsInCheckout", () => {
  it("matches running local threads by project and worktree threads by path", () => {
    expect(
      busyThreadsInCheckout({
        checkoutPaths: ["/repo"],
        projectIds: new Set([projectId]),
        threads: [
          makeThread("local running"),
          makeThread("local idle", { activityRunStatus: null }),
          makeThread("worktree running", { worktreePath: "/worktrees/a" }),
          makeThread("other project", { projectId: otherProjectId }),
        ],
      }).map(({ title }) => title),
    ).toEqual(["local running"]);

    expect(
      busyThreadsInCheckout({
        checkoutPaths: ["/worktrees/a"],
        projectIds: new Set(),
        threads: [
          makeThread("same worktree", {
            worktreePath: "/worktrees/a",
            activityRunStatus: "waiting",
          }),
          makeThread("other worktree", { worktreePath: "/worktrees/b" }),
          makeThread("local running"),
        ],
      }).map(({ title }) => title),
    ).toEqual(["same worktree"]);
  });
});

describe("assertCheckoutIdle", () => {
  it.effect("refuses a switch from a subdirectory of a busy checkout", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo/src").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({ repositoryRoot: "/repo", threads: [makeThread("local running")] }),
        ),
      );
      expect(error.detail).toContain("'local running'");
    }),
  );

  it.effect(
    "refuses a switch in a repository of a running multi-repository thread's task folder",
    () =>
      Effect.gen(function* () {
        const error = yield* assertCheckoutIdle("test", "/tasks/a/shop/api").pipe(
          Effect.flip,
          Effect.provide(
            guardLayer({
              repositoryRoot: "/tasks/a/shop/api",
              projects: [
                {
                  id: projectId,
                  workspaceRoot: "/shop",
                  trackedFolders: [{ path: "/shop/api", name: "api" }],
                },
              ],
              threads: [makeThread("working on api", { worktreePath: "/tasks/a/shop" })],
              taskFolder: { root: "/tasks/a", projectPath: "/tasks/a/shop" },
            }),
          ),
        );
        expect(error.detail).toContain("'working on api'");
      }),
  );

  it.effect("refuses a switch while a nested project or archived thread is working", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [
              makeThread("nested running", { projectId: nestedProjectId }),
              makeThread("archived running", { archived: true }),
              makeThread("other running", { projectId: otherProjectId }),
              makeThread("child repository running", { projectId: childRepositoryProjectId }),
            ],
          }),
        ),
      );
      // Exactly these two: a third busy thread would read "and 1 more".
      expect(error.detail).toMatch(
        /^'(nested|archived) running' and '(nested|archived) running' are still working/,
      );
    }),
  );

  it.effect("refuses a switch while a local thread shares the checkout via a tracked folder", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo/src").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [
              makeThread("tracked running", { projectId: trackedProjectId }),
              makeThread("tracked nested running", { projectId: trackedNestedProjectId }),
              makeThread("tracked worktree running", {
                projectId: trackedProjectId,
                worktreePath: "/worktrees/a",
              }),
              makeThread("tracked missing running", { projectId: missingTrackedProjectId }),
            ],
          }),
        ),
      );
      expect(error.detail).toMatch(
        /^('tracked running' and 'tracked nested running'|'tracked nested running' and 'tracked running') are still working/,
      );
    }),
  );

  it.effect("matches Windows nested tracked folders without false prefix matches", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "C:\\repo\\src").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: (cwd: string) =>
              cwd.toLowerCase().startsWith("c:\\repo\\") ? "C:\\repo" : null,
            projects: [
              {
                id: trackedProjectId,
                workspaceRoot: "C:\\workspace",
                trackedFolders: [{ path: "C:\\repo", name: "repo" }],
              },
              {
                id: trackedNestedProjectId,
                workspaceRoot: "C:\\workspace-nested",
                trackedFolders: [{ path: "C:\\repo\\packages\\lib", name: "lib" }],
              },
              {
                id: otherProjectId,
                workspaceRoot: "C:\\workspace-other",
                trackedFolders: [{ path: "C:\\repo-other", name: "repo-other" }],
              },
            ],
            threads: [
              makeThread("win tracked running", { projectId: trackedProjectId }),
              makeThread("win nested running", { projectId: trackedNestedProjectId }),
              makeThread("win prefix other running", { projectId: otherProjectId }),
            ],
          }),
        ),
      );
      expect(error.detail).toMatch(
        /^('win tracked running' and 'win nested running'|'win nested running' and 'win tracked running') are still working/,
      );
    }),
  );

  it.effect("refuses a switch in a freshly discovered child repo before snapshot sync", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "che-shared-guard-test-" });
      const workspace = path.join(tempRoot, "workspace");
      const otherWorkspace = path.join(tempRoot, "other-workspace");
      const newRepo = path.join(workspace, "new-repo");
      const newRepoSrc = path.join(newRepo, "src");
      const ignoredRepo = path.join(workspace, "ignored-repo");
      for (const dir of [
        otherWorkspace,
        newRepoSrc,
        path.join(newRepo, ".git"),
        path.join(ignoredRepo, ".git"),
      ]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* fs.writeFileString(
        path.join(workspace, "che.json"),
        JSON.stringify({ ignoreRepositories: ["ignored-repo"] }),
      );

      const projects = [
        { id: trackedProjectId, workspaceRoot: workspace, trackedFolders: [] },
        { id: otherProjectId, workspaceRoot: otherWorkspace, trackedFolders: [] },
      ];
      const threads = [
        makeThread("workspace local running", { projectId: trackedProjectId }),
        makeThread("sibling local running", { projectId: otherProjectId }),
      ];

      const error = yield* assertCheckoutIdle("test", newRepoSrc).pipe(
        Effect.flip,
        Effect.provide(guardLayer({ repositoryRoot: newRepo, projects, threads })),
      );
      expect(error.detail).toMatch(/^'workspace local running' is still working/);

      yield* assertCheckoutIdle("test", ignoredRepo).pipe(
        Effect.provide(guardLayer({ repositoryRoot: ignoredRepo, projects, threads })),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("allows a switch when no thread is working", () =>
    assertCheckoutIdle("test", "/repo").pipe(
      Effect.provide(
        guardLayer({
          repositoryRoot: "/repo",
          threads: [
            makeThread("local idle", { activityRunStatus: null }),
            makeThread("tracked worktree running", {
              projectId: trackedProjectId,
              worktreePath: "/worktrees/a",
            }),
            makeThread("tracked missing running", { projectId: missingTrackedProjectId }),
          ],
        }),
      ),
    ),
  );
});
