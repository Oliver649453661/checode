import { ProjectId } from "@cheche/contracts";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Providers from "../sourceControl/SourceControlProviderRegistry.ts";
import * as Repositories from "../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProjectCloneTracker from "./ProjectCloneTracker.ts";

const layer = ProjectCloneTracker.layer.pipe(
  Layer.provide(Repositories.layer),
  Layer.provide(
    Layer.effect(Providers.SourceControlProviderRegistry, Providers.makeWithProviders([])),
  ),
  Layer.provide(TestSourceControlHost.layer()),
  Layer.provide(VcsDriverRegistry.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "che-clone-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

it.live("blocks threads after a failed clone and preserves the completed checkout on discard", () =>
  Effect.gen(function* () {
    const tracker = yield* ProjectCloneTracker.ProjectCloneTracker;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "che-clone-retry-" });
    const projectId = ProjectId.make("project-1");
    const remoteUrl = path.join(cwd, "source");
    const destinationPath = path.join(cwd, "checkout");
    const finished = tracker.stream.pipe(
      Stream.filter((list) => list.some((clone) => clone.phase !== "running")),
      Stream.runHead,
    );
    const createThread = ProjectCloneTracker.rejectCommandsDuringClone(tracker, {
      type: "thread.create",
      projectId,
    });
    yield* tracker.start(
      {
        projectId,
        title: "Project",
        createdAt: "2026-01-01T00:00:00.000Z",
        remoteUrl,
        destinationPath,
      },
      { createProject: () => Effect.void, onCloned: () => Effect.void },
    );
    yield* finished;
    expect((yield* tracker.get(projectId))?.phase).toBe("failed");
    yield* Effect.flip(createThread);

    yield* git.execute({ operation: "clone-test", cwd, args: ["init", "source"] });
    expect(yield* tracker.retry(projectId)).toBe(true);
    yield* finished;
    expect((yield* tracker.get(projectId))?.phase).toBe("done");
    yield* createThread;
    yield* tracker.discard(projectId);
    expect(yield* fs.exists(path.join(destinationPath, ".git"))).toBe(true);
  }).pipe(Effect.provide(layer)),
);
