import * as NodeServices from "@effect/platform-node/NodeServices";
import { SourceControlProviderKind } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import type * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { processOutput } from "@cheche/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { ChildProcessSpawner } from "effect/process";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsSourceControlProvider from "./AzureDevOpsSourceControlProvider.ts";

const { parseAuth } = AzureDevOpsSourceControlProvider.discovery;

const makeLayer = (options: {
  readonly run: SourceControlHost.SourceControlHost["Service"]["process"]["run"];
  readonly git?: TestSourceControlHost.TestSourceControlHostOptions["git"];
}) => {
  const support = Layer.mergeAll(
    TestSourceControlHost.layer({
      process: {
        run: (input) =>
          input.command === "git" ? Effect.succeed(processOutput("")) : options.run(input),
      },
      ...(options.git === undefined ? {} : { git: options.git }),
    }),
    NodeServices.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
  );
  return Layer.mergeAll(AzureDevOpsCli.layer.pipe(Layer.provide(support)), support);
};

it("reads the signed-in Azure account and says when az is signed out", () => {
  assert.deepStrictEqual(parseAuth(processOutput("azure-user@example.com\n")), {
    status: "authenticated",
    account: Option.some("azure-user@example.com"),
    host: Option.some("dev.azure.com"),
    detail: Option.none(),
  });
  assert.strictEqual(
    parseAuth(
      processOutput("", {
        stderr: "Please run 'az login' to setup account.\n",
        exitCode: ChildProcessSpawner.ExitCode(1),
      }),
    ).status,
    "unauthenticated",
  );
  assert.strictEqual(parseAuth(processOutput("\n")).status, "unknown");
});

it.effect("names the remote's repository when reading the default branch", () => {
  const calls: Array<SourceControlHost.SourceControlProcessInput> = [];
  const layer = makeLayer({
    run: (input) => {
      calls.push(input);
      return Effect.succeed(
        processOutput(
          JSON.stringify({
            name: "My Repo",
            webUrl: "https://dev.azure.com/acme/project/_git/My%20Repo",
            remoteUrl: "https://dev.azure.com/acme/project/_git/My%20Repo",
            sshUrl: "git@ssh.dev.azure.com:v3/acme/project/My%20Repo",
            defaultBranch: "refs/heads/master",
          }),
        ),
      );
    },
  });
  return Effect.gen(function* () {
    const provider = yield* AzureDevOpsSourceControlProvider.make;
    for (const [remoteUrl, repository, scoped] of [
      ["https://acme@dev.azure.com/acme/project/_git/My%20Repo", "My Repo", true],
      ["https://dev.azure.com/acme/project/_git/My%20Repo?view=x#readme", "My Repo", false],
      ["https://acme.visualstudio.com/DefaultCollection/project/_git/My%20Repo/", "My Repo", false],
      ["git@ssh.dev.azure.com:v3/acme/project/My%20Repo", "My Repo", true],
      ["ssh://git@ssh.dev.azure.com/v3/acme/project/My%20Repo", "My Repo", true],
      ["https://dev.azure.com/acme/project/_git/service.git", "service.git", true],
      ["https://dev.azure.com/acme/project/_git/-repo", "-repo", true],
      ["https://dev.azure.com/acme/project/_git/%40.env", null, false],
    ] as const) {
      calls.length = 0;
      const branch = yield* provider.getDefaultBranch({
        cwd: "/repo",
        context: {
          provider: {
            kind: SourceControlProviderKind.make("azure-devops"),
            name: "Azure DevOps",
            baseUrl: "https://dev.azure.com",
          },
          remoteName: "origin",
          remoteUrl,
        },
      });
      if (repository === null) {
        assert.strictEqual(branch, null, remoteUrl);
        assert.strictEqual(calls.length, 0, remoteUrl);
        continue;
      }
      assert.strictEqual(branch, "master", remoteUrl);
      const args = [...(calls[0]?.args ?? [])];
      assert.include(args, `--repository=${repository}`, remoteUrl);
      // The selected remote names the project, not the checkout's primary remote.
      if (scoped) assert.include(args, "--project=project", remoteUrl);
    }
  }).pipe(Effect.provide(layer));
});

it.effect.each([
  [
    "creates a missing branch from the fetched head",
    [],
    ["fetchRemoteBranch:upstream/feature/x->feature/x"],
  ],
  ["fetches without resetting an existing branch", ["feature/x"], ["fetchRemoteTrackingBranch"]],
] as const)("checks a pull request out with git and %s", ([, localBranches, fetches]) => {
  const calls: Array<string> = [];
  const layer = makeLayer({
    run: () =>
      Effect.succeed(
        processOutput(
          JSON.stringify({
            pullRequestId: 42,
            title: "Change",
            sourceRefName: "refs/heads/feature/x",
            targetRefName: "refs/heads/main",
            status: "active",
            _links: {
              web: { href: "https://dev.azure.com/acme/project/_git/repo/pullrequest/42" },
            },
          }),
        ),
      ),
    git: {
      listLocalBranchNames: () => Effect.succeed([...localBranches]),
      fetchRemoteBranch: (input) => {
        calls.push(
          `fetchRemoteBranch:${input.remoteName}/${input.remoteBranch}->${input.localBranch}`,
        );
        return Effect.void;
      },
      fetchRemoteTrackingBranch: () => {
        calls.push("fetchRemoteTrackingBranch");
        return Effect.void;
      },
      switchRef: (input) => {
        calls.push(`switchRef:${input.refName}`);
        return Effect.succeed({ refName: input.refName });
      },
    },
  });
  return Effect.gen(function* () {
    const provider = yield* AzureDevOpsSourceControlProvider.make;
    yield* provider.checkoutChangeRequest({
      cwd: "/repo",
      reference: "42",
      context: {
        provider: {
          kind: SourceControlProviderKind.make("azure-devops"),
          name: "Azure DevOps",
          baseUrl: "https://dev.azure.com",
        },
        remoteName: "upstream",
        remoteUrl: "https://dev.azure.com/acme/project/_git/repo",
      },
    });
    assert.deepStrictEqual(calls, [...fetches, "switchRef:feature/x"]);
  }).pipe(Effect.provide(layer));
});
