import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import { ServerSettings, SourceControlProviderKind } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

const unknownContext = (baseUrl: string) => ({
  provider: { kind: SourceControlProviderKind.make("unknown"), name: "Unknown", baseUrl },
  remoteName: "origin",
  remoteUrl: "git@code.example.test:team/project.git",
});

const emptyHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }))),
  ),
);

// The default host dies on any command, so refinement never reaches `gh`.
const makeDiscovery = (
  credential: (
    host: string,
  ) => Effect.Effect<
    { readonly token: Redacted.Redacted<string>; readonly fingerprint: string },
    GitHubCredentials.GitHubCredentialUnavailableError
  >,
) => {
  const host = TestSourceControlHost.layer();
  const credentials = Layer.succeed(
    GitHubCredentials.GitHubCredentials,
    GitHubCredentials.GitHubCredentials.of({
      get: (hostName) =>
        credential(hostName).pipe(
          Effect.map((held) => ({ host: hostName, source: "gh" as const, ...held })),
        ),
      saved: () => Effect.succeedNone,
      fingerprint: (hostName, token) => Effect.succeed(`${hostName}:${token}`),
      invalidate: () => Effect.void,
    }),
  );
  return GitHubSourceControlProvider.makeDiscovery.pipe(
    Effect.provide(
      GitHubRest.layer.pipe(
        Layer.provideMerge(
          GitHubAppSignIn.layer.pipe(
            Layer.provide(Layer.mergeAll(host, FeatureFlags.layerTest(), emptyHttp)),
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(credentials, emptyHttp, GitHubQuota.layer, SourceControlRateLimit.layer),
        ),
        Layer.provideMerge(host),
        Layer.provideMerge(FileSystem.layerNoop({})),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {}),
  );
};

it.effect.each([
  { name: "a credential", credential: "found", claimed: true },
  { name: "a host turned off in Settings", credential: "disabled", claimed: true },
  { name: "no credential", credential: "missing", claimed: false },
] as const)("claims a custom-host remote with $name", (scenario) =>
  Effect.gen(function* () {
    const hosts: Array<string> = [];
    const discovery = yield* makeDiscovery((host) => {
      hosts.push(host);
      return scenario.credential === "found"
        ? Effect.succeed({ token: Redacted.make("token"), fingerprint: `${host}:fingerprint` })
        : scenario.credential === "disabled"
          ? Effect.fail(new GitHubCredentials.GitHubHostDisabledError({ host }))
          : Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host }));
    });
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const provider = yield* discovery.refineUnknownRemote({
      cwd: "/repo",
      context: unknownContext("https://code.example.test"),
    });
    assert.deepStrictEqual(
      provider,
      scenario.claimed
        ? {
            kind: SourceControlProviderKind.make("github"),
            name: "GitHub Self-Hosted",
            baseUrl: "https://code.example.test",
          }
        : null,
    );
    assert.deepStrictEqual(hosts, ["code.example.test"]);
  }),
);

it.effect.each([
  ["github-work", "git@github-work:team/project.git"],
  ["github.com-work", "git@github.com-work:team/project.git"],
] as const)("recognizes a GitHub SSH alias on %s (%s)", ([host, remoteUrl]) =>
  Effect.gen(function* () {
    const discovery = yield* makeDiscovery((host) =>
      host === "github.com"
        ? Effect.succeed({ token: Redacted.make("token"), fingerprint: `${host}:fingerprint` })
        : Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host })),
    );
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const provider = yield* discovery.refineUnknownRemote({
      cwd: "/repo",
      context: { ...unknownContext(`https://${host}`), remoteUrl },
    });
    assert.deepStrictEqual(provider, {
      kind: SourceControlProviderKind.make("github"),
      name: "GitHub",
      baseUrl: "https://github.com",
    });
  }),
);

const decodeSettings = Schema.decodeSync(ServerSettings);
const referencedTokenSettings = decodeSettings({
  sourceControlHosts: {
    github: { tokens: { "github.com": { provider: "vault", reference: "op://v/gh" } } },
  },
});

it.effect.each([
  {
    name: "a readable",
    token: "resolved-token",
    status: "authenticated",
    detail: "the token saved in Settings",
  },
  // getWithSecrets leaves a reference its secret provider could not read in place.
  {
    name: "an unreadable",
    token: { provider: "vault", reference: "op://v/gh" },
    status: "unauthenticated",
    detail: 'secret provider "vault"',
  },
])("reports $name saved GitHub token instead of another credential", (scenario) =>
  Effect.gen(function* () {
    const paths: Array<string> = [];
    const host = Layer.effect(
      SourceControlHost.SourceControlHost,
      Effect.gen(function* () {
        const base = yield* SourceControlHost.SourceControlHost;
        return {
          ...base,
          settings: {
            ...base.settings,
            getWithSecrets: () =>
              Effect.succeed(
                decodeSettings({
                  sourceControlHosts: {
                    github: { tokens: { "github.com": scenario.token } },
                  },
                }),
              ),
          },
        };
      }),
    ).pipe(
      Layer.provide(
        TestSourceControlHost.layer({
          settings: referencedTokenSettings,
          process: {
            run: () =>
              Effect.succeed(
                TestSourceControlHost.processOutput("", {
                  exitCode: ChildProcessSpawner.ExitCode(1),
                }),
              ),
          },
        }),
      ),
    );
    const http = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        paths.push(new URL(request.url).pathname.replace(/^\//, ""));
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ login: "octocat" }), {
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      }),
    );
    const credentials = Layer.succeed(
      GitHubCredentials.GitHubCredentials,
      GitHubCredentials.GitHubCredentials.of({
        get: (hostName) =>
          Effect.succeed({
            host: hostName,
            token: Redacted.make("resolved-token"),
            source: "settings" as const,
            fingerprint: `${hostName}:resolved`,
          }),
        saved: () => Effect.succeedNone,
        fingerprint: (hostName, token) => Effect.succeed(`${hostName}:${token}`),
        invalidate: () => Effect.void,
      }),
    );
    const discovery = yield* GitHubSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(
        GitHubRest.layer.pipe(
          Layer.provideMerge(
            GitHubAppSignIn.layer.pipe(
              Layer.provide(Layer.mergeAll(host, FeatureFlags.layerTest(), http)),
            ),
          ),
          Layer.provideMerge(
            Layer.mergeAll(credentials, http, GitHubQuota.layer, SourceControlRateLimit.layer),
          ),
          Layer.provideMerge(host),
          Layer.provideMerge(FileSystem.layerNoop({})),
        ),
      ),
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "environment-token" }),
    );
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const item = yield* discovery.probe("/repo");
    const authenticated = scenario.status === "authenticated";
    assert.deepStrictEqual(paths, authenticated ? ["user"] : []);
    assert.strictEqual(item.auth.status, scenario.status);
    assert.deepStrictEqual(
      item.auth.account,
      authenticated ? Option.some("octocat") : Option.none(),
    );
    assert.include(Option.getOrThrow(item.auth.detail), scenario.detail);
  }),
);
