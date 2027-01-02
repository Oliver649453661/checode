import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { SourceControlProviderKind } from "@cheche/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import type {
  SourceControlCliDiscoverySpec,
  SourceControlManagedCliDiscoverySpec,
  SourceControlProviderDiscoverySpec,
} from "@cheche/source-control-core/server/discovery";
import type * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import { fakeSourceControlProvider } from "@cheche/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { SpawnExecutableResolution } from "@cheche/shared/shell";

import * as ServerSettings from "../serverSettings.ts";
import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as SourceControlProviderRegistry from "./SourceControlProviderRegistry.ts";

const kind = SourceControlProviderKind.make;

const linkSubject = (host: string) => () =>
  Effect.succeed({ title: `${host} subject`, body: null });

/** Only GitHub and GitLab read linked subjects, as in production. */
const PROVIDERS = [
  fakeSourceControlProvider("github", { resolveLink: linkSubject("github") }),
  fakeSourceControlProvider("gitlab", { resolveLink: linkSubject("gitlab") }),
  fakeSourceControlProvider("forgejo"),
  fakeSourceControlProvider("bitbucket"),
  fakeSourceControlProvider("azure-devops"),
];

/** A host CLI that claims every server it is signed in to, as `glab` does. */
const claimingCli = (claims: string): SourceControlCliDiscoverySpec => ({
  type: "cli",
  kind: kind(claims),
  label: claims,
  installHint: `Install ${claims}.`,
  executable: `${claims}-cli`,
  versionArgs: ["--version"],
  authArgs: ["auth", "status"],
  remoteRefinementArgs: ({ provider }) => ["auth", "status", "--hostname", provider.name],
  parseAuth: () => ({
    status: "unknown",
    account: Option.none(),
    host: Option.none(),
    detail: Option.none(),
  }),
  refineUnknownRemote: ({ context, auth }) =>
    auth.stdout.includes(`Logged in to ${context.provider.name}`)
      ? { kind: kind(claims), name: `${claims} Self-Hosted`, baseUrl: context.provider.baseUrl }
      : null,
});

const managedCli = (
  claims: string,
  refine: SourceControlManagedCliDiscoverySpec["refineUnknownRemote"],
): SourceControlManagedCliDiscoverySpec => ({
  type: "managed-cli",
  kind: kind(claims),
  label: claims,
  installHint: `Install ${claims}.`,
  probe: () => Effect.die("unused"),
  refineUnknownRemote: refine,
});

const onPath = (command: string) => `/usr/bin/${command}`;

function makeRegistry(input: {
  readonly discovery?: ReadonlyArray<SourceControlProviderDiscoverySpec>;
  readonly run?: SourceControlHost.SourceControlHost["Service"]["process"]["run"];
}) {
  const discovery = input.discovery ?? [claimingCli("gitlab")];
  return SourceControlProviderRegistry.makeWithProviders(
    PROVIDERS.map((provider) => ({
      kind: provider.kind,
      provider,
      discovery: discovery.find((spec) => spec.kind === provider.kind) ?? {
        type: "api",
        kind: provider.kind,
        label: provider.kind,
        installHint: "unused",
        probeAuth: Effect.succeed({
          status: "unknown",
          account: Option.none(),
          host: Option.none(),
          detail: Option.none(),
        }),
      },
    })),
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        VcsDriverRegistry.layer.pipe(
          Layer.provide(VcsProcess.layer),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
        TestSourceControlHost.layer({
          process: {
            run: input.run ?? (() => Effect.succeed(TestSourceControlHost.processOutput(""))),
          },
        }),
        ServerSettings.layerTest(),
        ServerConfig.layerTest(process.cwd(), {
          prefix: "che-source-control-registry-test-",
        }).pipe(Layer.provide(NodeServices.layer)),
      ),
    ),
  );
}

it.effect("prefers the matching host over a competing CLI claim", () =>
  Effect.gen(function* () {
    const remoteUrl = "https://codeberg.org/team/project.git";
    const registry = yield* makeRegistry({
      discovery: [
        claimingCli("gitlab"),
        managedCli("forgejo", ({ context }) =>
          Effect.sync(() => {
            return { kind: kind("forgejo"), name: "Codeberg", baseUrl: context.provider.baseUrl };
          }),
        ),
      ],
      run: () =>
        Effect.succeed(
          TestSourceControlHost.processOutput("  ✓ Logged in to codeberg.org as user\n"),
        ),
    });

    const handle = yield* registry.resolveHandle({
      cwd: "/repo",
      context: {
        provider: { kind: kind("unknown"), name: "codeberg.org", baseUrl: "https://codeberg.org" },
        remoteName: "origin",
        remoteUrl,
      },
    });

    assert.strictEqual(handle.provider.kind, "forgejo");
  }),
);

it.effect("routes linked subjects only to trusted HTTPS hosts without user info", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({});
    for (const [url, host] of [
      ["https://github.com/team/project/issues/1", "github"],
      ["https://gitlab.com/team/sub/project/-/merge_requests/2", "gitlab"],
    ] as const) {
      const lookup = yield* registry.resolveLink({ cwd: "/unrelated", url: new URL(url) });
      assert.ok(lookup);
      assert.deepStrictEqual(yield* lookup, { title: `${host} subject`, body: null });
    }
    for (const url of [
      "https://example.test/team/project/issues/1",
      "http://github.com/team/project/issues/1",
      "https://user:secret@github.com/team/project/issues/1",
    ]) {
      assert.strictEqual(
        yield* registry.resolveLink({ cwd: "/unrelated", url: new URL(url) }),
        undefined,
        url,
      );
    }
  }),
);

const resolveUnknown = (
  registry: SourceControlProviderRegistry.SourceControlProviderRegistry["Service"],
  repository: string,
) =>
  registry.resolveHandle({
    cwd: `/${repository}`,
    context: {
      provider: {
        kind: kind("unknown"),
        name: "git.example.internal",
        baseUrl: "https://git.example.internal",
      },
      remoteName: "origin",
      remoteUrl: `git@Git.Example.Internal:team/${repository}.git`,
    },
  });

it.effect("resolves a previously unknown remote after sign-in", () =>
  Effect.gen(function* () {
    let signedIn = false;
    const registry = yield* makeRegistry({
      discovery: [
        {
          ...claimingCli("gitlab"),
          parseAuth: () => ({
            status: signedIn ? "authenticated" : "unauthenticated",
            account: Option.none(),
            host: Option.none(),
            detail: Option.none(),
          }),
        },
      ],
      run: () => {
        return Effect.succeed(
          TestSourceControlHost.processOutput(
            signedIn ? "  ✓ Logged in to git.example.internal as user\n" : "",
          ),
        );
      },
    });
    yield* registry.discover;
    assert.strictEqual((yield* resolveUnknown(registry, "a")).provider.kind, "unknown");

    signedIn = true;
    yield* registry.discover;
    assert.strictEqual((yield* resolveUnknown(registry, "c")).provider.kind, "gitlab");
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);

it.effect("answers discovery without waiting on a hosting API that stalls", () =>
  Effect.gen(function* () {
    const registry = yield* makeRegistry({
      discovery: [
        claimingCli("gitlab"),
        {
          type: "api",
          kind: kind("bitbucket"),
          label: "Bitbucket",
          installHint: "unused",
          probeAuth: Effect.never,
        },
      ],
    });
    const discovering = yield* registry.discover.pipe(Effect.forkChild);
    yield* TestClock.adjust("3 seconds");
    const items = yield* Fiber.join(discovering);
    const bitbucket = items.find((item) => item.kind === "bitbucket");
    assert.strictEqual(bitbucket?.status, "available");
    assert.strictEqual(bitbucket?.auth.status, "unknown");
    assert.strictEqual(items.find((item) => item.kind === "gitlab")?.status, "available");
  }).pipe(Effect.provideService(SpawnExecutableResolution, onPath)),
);
