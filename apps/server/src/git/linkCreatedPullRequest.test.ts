import {
  CommandId,
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type GitRunStackedActionResult,
  type OrchestrationProjectShell,
  type OrchestrationV2ServerCommand as OrchestrationCommand,
} from "@cheche/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import {
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../orchestration-v2/testkit/pullRequestFixtures.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { linkCreatedPullRequest } from "./linkCreatedPullRequest.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const commandId = Effect.succeed(CommandId.make("server:pr-created-link:test"));

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
    canonicalKey: "github.acme.test/platform/api",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.acme.test:Platform/API.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "Platform/API",
    owner: "Platform",
    name: "API",
  },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const thread: PullRequestTestThread = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Thread",
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  pullRequests: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-20T00:00:00.000Z",
  archivedAt: null,
  settledOverride: null,
  settledAt: null,
  latestUserMessageAt: "2026-08-20T00:00:00.000Z",
};

const trackedIdentity = {
  ...project.repositoryIdentity!,
  canonicalKey: "github.acme.test/platform/tracked",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "git@github.acme.test:Platform/Tracked.git",
  },
  displayName: "Platform/Tracked",
  name: "Tracked",
};

const prResult = (pr: GitRunStackedActionResult["pr"]) => ({ pr });

const layerDependenciesFor = (dispatch: Orchestrator.OrchestratorV2Shape["dispatch"]) =>
  Layer.mergeAll(
    Layer.succeed(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        // Only the tracked repository answers: anywhere else falls back to the project's identity.
        resolve: (cwd) => Effect.succeed(cwd === "/work/tracked" ? trackedIdentity : null),
      }),
    ),
    Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        getShell: () => Effect.succeedSome(project),
      } as unknown as ProjectService.ProjectService["Service"]),
    ),
    Layer.succeed(
      Orchestrator.OrchestratorV2,
      Orchestrator.OrchestratorV2.of({
        getThreadShell: () => Effect.succeed(v2PullRequestThread(thread)),
        dispatch,
      } as unknown as Orchestrator.OrchestratorV2["Service"]),
    ),
  );

describe("linkCreatedPullRequest", () => {
  it.effect("links a created pull request using the URL or the action repository identity", () =>
    Effect.gen(function* () {
      const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
      const deps = layerDependenciesFor((command) =>
        Ref.update(commands, (recorded) => [...recorded, command]).pipe(
          Effect.as({ sequence: 1, storedEvents: [] }),
        ),
      );
      yield* Effect.gen(function* () {
        yield* linkCreatedPullRequest({
          threadId: THREAD_ID,
          result: prResult({
            status: "created",
            number: 42,
            url: "https://github.com/Oliver649453661/checode/pull/42",
          }),
          cwd: "/work/project",
          commandId,
        });
        // An unreadable URL is keyed by the repository the action ran in, not the project's.
        yield* linkCreatedPullRequest({
          threadId: THREAD_ID,
          result: prResult({ status: "created", number: 7, url: "https://ghe.internal/x/7" }),
          cwd: "/work/tracked",
          commandId,
        });
      }).pipe(Effect.provide(deps));

      const recorded = yield* Ref.get(commands);
      expect(recorded.map((command) => "repository" in command && command.repository)).toEqual([
        "oliver649453661/checode",
        "platform/tracked",
      ]);
      expect(recorded[0]).toEqual({
        type: "thread.pull-request.link",
        commandId: "server:pr-created-link:test",
        threadId: THREAD_ID,
        host: "github.com",
        repository: "oliver649453661/checode",
        number: 42,
        url: "https://github.com/Oliver649453661/checode/pull/42",
        source: "created",
      });
    }),
  );
});
