import { SourceControlProviderKind } from "@cheche/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { processOutput } from "@cheche/source-control-testing/TestSourceControlHost";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ForgejoCli from "./ForgejoCli.ts";
import * as ForgejoSourceControlProvider from "./ForgejoSourceControlProvider.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

it.effect(
  "checks out fj pull refs and preserves existing branches and dirty files until forced",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const git = (yield* SourceControlHost.SourceControlHost).process;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-fj-checkout-" });
      const source = path.join(root, "source");
      const cwd = path.join(root, "checkout");
      yield* fs.makeDirectory(source);
      for (const args of [
        ["init", "-b", "main"],
        ["config", "user.name", "Test"],
        ["config", "user.email", "test@example.com"],
      ])
        yield* git.run({ operation: "test.setup", command: "git", cwd: source, args });
      yield* fs.writeFileString(path.join(source, "base.txt"), "base\n");
      for (const args of [
        ["add", "base.txt"],
        ["commit", "-m", "base"],
      ])
        yield* git.run({ operation: "test.setup", command: "git", cwd: source, args });
      const base = (yield* git.run({
        operation: "test.setup",
        command: "git",
        cwd: source,
        args: ["rev-parse", "HEAD"],
      })).stdout.trim();
      yield* git.run({
        operation: "test.setup",
        command: "git",
        cwd: root,
        // Compare literal LF fixture bytes even when Git for Windows defaults to CRLF.
        args: ["clone", "-c", "core.autocrlf=false", source, cwd],
      });
      // Use a realistic Forgejo remote URL so Windows drive letters in `source` are not parsed as SCP remotes.
      yield* git.run({
        operation: "test.setup",
        command: "git",
        cwd,
        args: ["remote", "set-url", "origin", "https://forgejo.test/reviewer/project.git"],
      });
      yield* fs.writeFileString(path.join(source, "feature.txt"), "pull request change\n");
      for (const args of [
        ["add", "feature.txt"],
        ["commit", "-m", "feature"],
        ["update-ref", "refs/pull/42/head", "HEAD"],
      ])
        yield* git.run({ operation: "test.setup", command: "git", cwd: source, args });
      const head = (yield* git.run({
        operation: "test.setup",
        command: "git",
        cwd: source,
        args: ["rev-parse", "HEAD"],
      })).stdout.trim();

      const keysDir = path.join(root, "forgejo-cli");
      yield* fs.makeDirectory(keysDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(keysDir, "keys.json"),
        encodeJson({
          hosts: { "forgejo.test": { type: "Application", token: "test-token" } },
        }),
      );

      const fetched: string[] = [];
      const hostLayer = TestSourceControlHost.layerWithRealGit({
        process: {
          run: (input) => {
            if (input.command === "fj") {
              assert.deepStrictEqual(input.args, ["--host", "https://forgejo.test", "whoami"]);
              return Effect.succeed(processOutput(""));
            }
            if (input.args[0] !== "fetch") return git.run(input);
            const url = input.args[2];
            assert.isDefined(url);
            fetched.push(url!);
            return git.run({
              ...input,
              args: input.args.map((arg) =>
                arg === "git@forgejo.test:reviewer/project.git" ? source : arg,
              ),
            });
          },
        },
      });
      const httpLayer = Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          const apiPath = new URL(request.url).pathname.replace(/^\/api\/v1\//u, "");
          assert.include(
            [
              "repos/reviewer/project",
              "repos/reviewer/project/pulls/42",
              "repos/maria/project",
              "repos/maria/project/pulls/42",
            ],
            apiPath,
          );
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json(
                apiPath.endsWith("/pulls/42")
                  ? {
                      number: 42,
                      title: "Checkout",
                      html_url: "https://forgejo.test/reviewer/project/pulls/42",
                      state: "open",
                      merged: false,
                      base: { ref: "main", sha: base, repo: null },
                      head: { ref: "feature", sha: head, repo: null },
                    }
                  : {
                      full_name: "reviewer/project",
                      clone_url: source,
                      ssh_url: "git@forgejo.test:reviewer/project.git",
                      default_branch: "main",
                    },
              ),
            ),
          );
        }),
      );
      const providerLayer = ForgejoCli.layer.pipe(
        Layer.provideMerge(hostLayer),
        Layer.provide(httpLayer),
        Layer.provide(NodeServices.layer),
        Layer.provide(
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { XDG_DATA_HOME: root } })),
        ),
      );
      const provider = yield* ForgejoSourceControlProvider.make.pipe(Effect.provide(providerLayer));

      yield* Effect.gen(function* () {
        yield* provider.checkoutChangeRequest({
          cwd,
          reference: "https://forgejo.test/reviewer/project/pulls/42",
        });
        assert.strictEqual(
          (yield* git.run({
            operation: "test.verify",
            command: "git",
            cwd,
            args: ["branch", "--show-current"],
          })).stdout.trim(),
          "pulls/42",
        );
        assert.strictEqual(
          (yield* git.run({
            operation: "test.verify",
            command: "git",
            cwd,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim(),
          head,
        );
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "feature.txt")),
          "pull request change\n",
        );
        for (const args of [
          ["checkout", "main"],
          ["branch", "-f", "pulls/42", "main"],
        ])
          yield* git.run({ operation: "test.setup", command: "git", cwd, args });
        yield* fs.writeFileString(path.join(cwd, "base.txt"), "uncommitted work\n");
        yield* provider.checkoutChangeRequest({ cwd, reference: "42" });
        assert.strictEqual(
          (yield* git.run({
            operation: "test.verify",
            command: "git",
            cwd,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim(),
          base,
        );
        assert.strictEqual(yield* fs.exists(path.join(cwd, "feature.txt")), false);
        yield* provider.checkoutChangeRequest({
          cwd,
          reference: "42",
          force: true,
          context: {
            provider: {
              kind: SourceControlProviderKind.make("forgejo"),
              name: "Forgejo",
              baseUrl: "https://forgejo.test",
            },
            remoteName: "origin",
            remoteUrl: "git@forgejo.test:maria/project.git",
          },
        });
        assert.strictEqual(
          (yield* git.run({
            operation: "test.verify",
            command: "git",
            cwd,
            args: ["rev-parse", "HEAD"],
          })).stdout.trim(),
          head,
        );
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "base.txt")),
          "uncommitted work\n",
        );
        assert.strictEqual(
          yield* fs.readFileString(path.join(cwd, "feature.txt")),
          "pull request change\n",
        );
        assert.deepStrictEqual(fetched, [source, source, "git@forgejo.test:reviewer/project.git"]);
      }).pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.HomeDirectory, root),
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.merge(TestSourceControlHost.layerWithRealGit(), NodeServices.layer)),
    ),
);
