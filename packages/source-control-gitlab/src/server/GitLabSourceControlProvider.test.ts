import { SourceControlProviderKind, VcsProcessExitError } from "@cheche/contracts";
import { normalizeGitRemoteUrl } from "@cheche/shared/git";
import { refineUnknownRemoteProvider } from "@cheche/source-control-core/server/discovery";
import type * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import { processOutput } from "@cheche/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabSourceControlProvider from "./GitLabSourceControlProvider.ts";
import { definition } from "../shared/definition.ts";

function makeProvider(run?: SourceControlHost.SourceControlHost["Service"]["process"]["run"]) {
  const host = TestSourceControlHost.layer(run === undefined ? {} : { process: { run } });
  return GitLabSourceControlProvider.make.pipe(
    Effect.provide(
      Layer.merge(
        host,
        GitLabCli.layer.pipe(
          Layer.provide(host),
          Layer.provide(FileSystem.layerNoop({ readFileString: () => Effect.succeed("Body") })),
        ),
      ),
    ),
  );
}

it("accepts authenticated GitLab hosts when another configured host fails", () => {
  const auth = GitLabSourceControlProvider.discovery.parseAuth({
    exitCode: ChildProcessSpawner.ExitCode(1),
    stdout: `gitlab.com
  x gitlab.com: API call failed: 401 Unauthorized
  ! No token found
self-hosted.example.test
  ✓ Logged in to self-hosted.example.test as gitlab-user
  ✓ Token found: ******
`,
    stderr: "",
  });

  assert.deepStrictEqual(
    {
      status: auth.status,
      account: auth.account,
      host: auth.host,
    },
    {
      status: "authenticated",
      account: Option.some("gitlab-user"),
      host: Option.some("self-hosted.example.test"),
    },
  );
});

// regression: #15395 self-hosted GitLab remotes resolve bare MR numbers once glab is signed in
it.effect.each([
  ["git@code.example.test:team/repo.git", true, "gitlab"],
  ["https://code.example.test/team/repo.git", false, "unknown"],
  ["https://github.com/team/repo.git", true, "github"],
] as const)(
  "resolves MR numbers for %s with authenticated=%s as %s",
  ([remoteUrl, authenticated, expectedProvider, expectedAuthHost = "code.example.test"]) =>
    Effect.gen(function* () {
      const provider = yield* makeProvider();
      const identity = {
        canonicalKey: normalizeGitRemoteUrl(remoteUrl),
        locator: { source: "git-remote" as const, remoteName: "upstream", remoteUrl },
        rootPath: "/repo",
        // Only a remote no host recognised is left for glab to refine.
        provider: SourceControlProviderKind.make(
          expectedProvider === "github" ? "github" : "unknown",
        ),
      };
      let authCalls = 0;
      const refined = yield* (
        provider.refineRepositoryIdentity?.({
          identity,
          resolveContext: (input) =>
            refineUnknownRemoteProvider({
              ...input,
              specs: [GitLabSourceControlProvider.discovery],
              process: {
                run: ({ command, args, cwd }) => {
                  authCalls++;
                  assert.deepStrictEqual(
                    { command, args, cwd },
                    {
                      command: "glab",
                      args: ["auth", "status", "--hostname", expectedAuthHost],
                      cwd: "/repo",
                    },
                  );
                  return Effect.succeed(
                    processOutput(
                      authenticated
                        ? `${expectedAuthHost}\n  ✓ Logged in to ${expectedAuthHost} as gitlab-user\n`
                        : "x code.example.test has not been authenticated with glab.",
                      { exitCode: ChildProcessSpawner.ExitCode(authenticated ? 0 : 1) },
                    ),
                  );
                },
              },
            }).pipe(
              Effect.map(({ provider }) =>
                provider ? { ...input.context, provider } : input.context,
              ),
            ),
        }) ?? Effect.succeed(identity)
      );
      if (expectedProvider === "gitlab") {
        const [host, ...repository] = refined.canonicalKey.split("/");
        assert.strictEqual(
          definition.changeRequestUrl({
            host: host!,
            repository: repository.join("/"),
            number: 42,
          }),
          "https://code.example.test/team/repo/-/merge_requests/42",
        );
      }
      assert.deepStrictEqual(refined, {
        ...identity,
        provider: SourceControlProviderKind.make(expectedProvider),
      });
      if (expectedProvider === "github") assert.strictEqual(authCalls, 0);
    }),
);

it.effect("resolves merge request subjects on the linked host without using the checkout", () =>
  Effect.gen(function* () {
    const provider = yield* makeProvider((input) => {
      assert.deepStrictEqual(input.args, [
        "api",
        "--hostname",
        "gitlab.com",
        "projects/group%2Fsubgroup%2Fproject/merge_requests/42",
      ]);
      assert.strictEqual(input.maxOutputBytes, 32_000);
      assert.strictEqual(input.timeoutMs, 3_000);
      return Effect.succeed(
        processOutput(
          JSON.stringify({
            title: "Pairing expiry",
            description: "Preserve remote access",
          }),
        ),
      );
    });
    const lookup = provider.resolveLink?.({
      cwd: "/unrelated",
      url: new URL("https://gitlab.com/group/subgroup/project/-/merge_requests/42"),
    });
    assert.ok(lookup);
    assert.deepStrictEqual(yield* lookup, {
      title: "Pairing expiry",
      body: "Preserve remote access",
    });
    for (const url of [
      "https://gitlab.com/owner/repo",
      "https://gitlab.attacker.test/team/project/-/issues/1",
    ]) {
      assert.strictEqual(
        provider.resolveLink?.({ cwd: "/unrelated", url: new URL(url) }),
        undefined,
      );
    }
  }),
);

it.effect.each(["read", "decode"] as const)(
  "retains the %s failure without exposing its raw contents",
  (stage) =>
    Effect.gen(function* () {
      const provider = yield* makeProvider((input) =>
        stage === "read"
          ? Effect.fail(
              new VcsProcessExitError({
                operation: input.operation,
                command: input.command,
                cwd: input.cwd,
                exitCode: 1,
                detail: "private response text",
                failureKind: "command-failed",
              }),
            )
          : Effect.succeed(processOutput("private response text")),
      );
      const lookup = provider.resolveLink?.({
        cwd: "/repo",
        url: new URL("https://gitlab.com/owner/repo/-/issues/42"),
      });
      assert.ok(lookup);
      const error = yield* Effect.flip(lookup);
      assert.strictEqual(error.operation, stage === "read" ? "resolveLink" : "resolveLink.decode");
      assert.strictEqual(error.detail, "The linked subject could not be read.");
      assert.notInclude(error.message, "private response text");
      if (stage === "read") assert.propertyVal(error.cause, "_tag", "GitLabCliCommandError");
      else assert.propertyVal(error.cause, "_tag", "SchemaError");
    }),
);

it.effect("creates a fork MR from the fork project into the current project", () =>
  Effect.gen(function* () {
    const requests: ReadonlyArray<string>[] = [];
    const provider = yield* makeProvider((input) => {
      requests.push(input.args);
      if (input.args[1] === "projects/:fullpath") {
        return Effect.succeed(processOutput(JSON.stringify({ id: 100, path: "checode" })));
      }
      assert.deepStrictEqual(input.args, [
        "api",
        "--method",
        "POST",
        "projects/octocat%2Fchecode/merge_requests",
        "--raw-field",
        "source_branch=feature/fix",
        "--raw-field",
        "target_branch=main",
        "--raw-field",
        "target_project_id=100",
        "--raw-field",
        "title=Fix remote flow",
        "--field",
        "description=@-",
      ]);
      assert.strictEqual(input.stdin, "Body");
      return Effect.succeed(processOutput("{}"));
    });
    yield* provider.createChangeRequest({
      cwd: "/repo",
      baseRefName: "main",
      headSelector: "octocat:feature/fix",
      title: "Fix remote flow",
      bodyFile: "/tmp/body.md",
    });
    assert.strictEqual(requests.length, 2);
    assert.deepStrictEqual(requests[0], ["api", "projects/:fullpath"]);
  }),
);
