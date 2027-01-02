// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import type { GitCommandError } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";

const hostLayer = TestSourceControlHost.layerWithRealGit({
  git: { resolvePrimaryRemoteName: () => Effect.succeed("origin") },
});
const cliLayer = AzureDevOpsCli.layer.pipe(
  Layer.provide(hostLayer),
  Layer.provide(NodeServices.layer),
  Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
);

const withRepository = <A, E>(
  test: (input: {
    readonly git: (...args: string[]) => Effect.Effect<string, GitCommandError>;
    readonly write: (path: string, contents: string) => Effect.Effect<void>;
    readonly commit: Effect.Effect<void, GitCommandError>;
    readonly readTemplate: (treeish?: string) => Effect.Effect<Option.Option<string>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const host = yield* SourceControlHost.SourceControlHost;
    const cwd = yield* Effect.acquireRelease(
      Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "che-azure-template-"))),
      (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );
    const git = (...args: string[]) =>
      host.git
        .execute({ operation: "AzureDevOpsTemplate.test", cwd, args })
        .pipe(Effect.map((result) => result.stdout.trim()));
    const write = (path: string, contents: string) =>
      Effect.sync(() => {
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, path)), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(cwd, path), contents);
      });
    const commit = Effect.gen(function* () {
      yield* git("add", "-A");
      yield* git("commit", "--allow-empty", "-m", "Add pull request templates");
    });
    yield* git("init", "--initial-branch=main");
    yield* git("config", "user.email", "test@example.com");
    yield* git("config", "user.name", "Test User");
    yield* git("config", "core.autocrlf", "false");
    yield* git("remote", "add", "origin", cwd);
    const provider = yield* AzureDevOpsSourceControlProvider.make;
    return yield* test({
      git,
      write,
      commit,
      readTemplate: (treeish = "main") => provider.readChangeRequestTemplate!({ cwd, treeish }),
    });
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(hostLayer, cliLayer)));

const publishMain = (git: (...args: string[]) => Effect.Effect<string, GitCommandError>) =>
  Effect.gen(function* () {
    yield* git("update-ref", "refs/remotes/origin/main", "main");
    yield* git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  });

it.effect("reads the default-branch template whatever branch the pull request targets", () =>
  withRepository(({ git, write, commit, readTemplate }) =>
    Effect.gen(function* () {
      const templatePath = ".azuredevops/pull_request_template.md";
      yield* write(templatePath, "Default branch template");
      yield* commit;
      yield* publishMain(git);
      yield* git("checkout", "-b", "release");
      yield* write(templatePath, "Release branch template");
      yield* commit;
      yield* write(templatePath, "Uncommitted template");

      assert.deepStrictEqual(
        yield* readTemplate("release"),
        Option.some("Default branch template"),
      );
    }),
  ),
);
