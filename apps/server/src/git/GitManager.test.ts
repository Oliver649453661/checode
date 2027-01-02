import {
  ProjectId,
  PullRequestOperationError,
  SourceControlProviderError as SourceControlProviderFailure,
  SourceControlProviderKind,
  TextGenerationError,
  ThreadId,
  type ChangeRequest,
  type GitPreparePullRequestThreadInput,
  type PullRequestActionInput,
  type PullRequestDetail,
} from "@cheche/contracts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import type {
  SourceControlProvider,
  SourceControlRefSelector,
} from "@cheche/source-control-core/server/SourceControlProvider";
import * as SourceControlRateLimit from "@cheche/source-control-core/server/SourceControlRateLimit";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";

const isPushHooksUnapproved = Schema.is(GitManager.GitPushHooksUnapprovedError);
const PROJECT_ID = ProjectId.make("project-1");
const DEFAULT_PR_URL_BASE = "https://github.com/cheche/codething-mvp/pull";

type FakeChangeRequest = Omit<ChangeRequest, "provider" | "state" | "updatedAt"> & {
  readonly state?: ChangeRequest["state"];
  readonly updatedAt?: string;
};
const fakePr = (
  number: number,
  headRefName: string,
  overrides: Partial<FakeChangeRequest> = {},
): FakeChangeRequest => ({
  number,
  title: `PR #${number}`,
  url: `${DEFAULT_PR_URL_BASE}/${number}`,
  baseRefName: "main",
  headRefName,
  state: "open",
  ...overrides,
});

interface FakeProviderScenario {
  kind?: string;
  createsDraftChangeRequests?: boolean;
  privateRemote?: { readonly url: string; readonly repository: string };
  prListSequence?: ReadonlyArray<ReadonlyArray<FakeChangeRequest>>;
  prListByHeadSelector?: Record<string, ReadonlyArray<FakeChangeRequest>>;
  prListSequenceByHeadSelector?: Record<string, ReadonlyArray<ReadonlyArray<FakeChangeRequest>>>;
  prListOtherwise?: ReadonlyArray<FakeChangeRequest>;
  prListByRepository?: Record<string, ReadonlyArray<FakeChangeRequest>>;
  defaultBranch?: string;
  pullRequest?: FakeChangeRequest;
  repositoryCloneUrls?: Record<string, { url: string; sshUrl: string }>;
  failWith?: string;
  failAfterCalls?: number;
  syncCheckoutWithPullHead?: boolean;
  headBranchProbe?: SourceControlProvider["Service"]["headBranchProbe"] | null;
}
type FakeProviderCall =
  | {
      readonly operation: "listChangeRequests";
      readonly headSelector: string;
      readonly state: string;
      readonly limit: number | undefined;
    }
  | {
      readonly operation: "createChangeRequest";
      readonly source: SourceControlRefSelector | undefined;
      readonly baseRefName: string;
      readonly headSelector: string;
      readonly title: string;
      readonly draft: unknown;
      readonly private?: boolean;
    }
  | { readonly operation: "getChangeRequest"; readonly reference: string }
  | {
      readonly operation: "checkoutChangeRequest";
      readonly reference: string;
      readonly force: boolean;
    }
  | { readonly operation: "getRepositoryCloneUrls"; readonly repository: string }
  | { readonly operation: "getDefaultBranch" };
const listed = (calls: ReadonlyArray<FakeProviderCall>) =>
  calls.flatMap((c) => (c.operation === "listChangeRequests" ? [c] : []));
const created = (calls: ReadonlyArray<FakeProviderCall>) =>
  calls.flatMap((c) =>
    c.operation === "createChangeRequest"
      ? [{ baseRefName: c.baseRefName, headSelector: c.headSelector }]
      : [],
  );

function writeFile(dir: string, relPath: string, content: string): string {
  const fullPath = NodePath.join(dir, relPath);
  NodeFS.mkdirSync(NodePath.dirname(fullPath), { recursive: true });
  NodeFS.writeFileSync(fullPath, content);
  return fullPath;
}
function runGitSync(cwd: string, args: readonly string[]): void {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr?.trim() || "unknown error"}`);
}
const makeTempDir = (
  prefix = "checode-git-manager-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix }));
const runGit = (cwd: string, args: readonly string[], allowNonZeroExit = false) =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (git) =>
    git.execute({ operation: "GitManager.test.runGit", cwd, args, allowNonZeroExit }),
  ).pipe(Effect.map((r) => ({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr })));
const gitStdout = (cwd: string, args: readonly string[]) =>
  runGit(cwd, args).pipe(Effect.map((r) => r.stdout.trim()));
const revParse = (cwd: string, rev: string) => gitStdout(cwd, ["rev-parse", rev]);
const currentBranch = (cwd: string) => gitStdout(cwd, ["branch", "--show-current"]);
const remoteHead = (cwd: string, remote: string, branch: string) =>
  runGit(cwd, ["ls-remote", remote, `refs/heads/${branch}`]).pipe(
    Effect.map((r) => r.stdout.split("\t")[0] ?? ""),
  );
const commitFile = (cwd: string, relPath: string, content: string, message = relPath) =>
  Effect.gen(function* () {
    writeFile(cwd, relPath, content);
    yield* runGit(cwd, ["add", relPath]);
    yield* runGit(cwd, ["commit", "-m", message]);
  });

class GitFixtureTemplates extends Context.Service<
  GitFixtureTemplates,
  { readonly repo: string; readonly bareRemote: string }
>()("che/git/GitManager.test/GitFixtureTemplates") {}
const layerGitFixtureTemplates = Layer.effect(
  GitFixtureTemplates,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const repo = yield* makeTempDir("checode-git-template-");
    yield* runGit(repo, ["init", "--initial-branch=main", "--template="]);
    yield* runGit(repo, ["config", "user.email", "test@example.com"]);
    yield* runGit(repo, ["config", "user.name", "Test User"]);
    yield* runGit(repo, ["config", "core.autocrlf", "false"]);
    yield* fs.writeFileString(NodePath.join(repo, "README.md"), "hello\n");
    yield* runGit(repo, ["add", "README.md"]);
    yield* runGit(repo, ["commit", "-m", "Initial commit"]);
    const bareRemote = yield* makeTempDir("checode-git-remote-template-");
    yield* runGit(bareRemote, ["init", "--bare", "--template="]);
    yield* fs.makeDirectory(NodePath.join(bareRemote, "hooks"), { recursive: true });
    return { repo, bareRemote };
  }),
);
const initRepo = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const templates = yield* GitFixtureTemplates;
    for (const entry of [".git", "README.md"])
      yield* fs.copy(NodePath.join(templates.repo, entry), NodePath.join(cwd, entry));
  });
const createBareRemote = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const templates = yield* GitFixtureTemplates;
    const remoteDir = yield* makeTempDir("checode-git-remote-");
    yield* fs.copy(templates.bareRemote, remoteDir, { overwrite: true });
    return remoteDir;
  });
const setupRepo = (
  options: {
    readonly origin?: boolean;
    readonly pushMain?: boolean;
    readonly fork?: string;
    readonly branch?: string;
    readonly pushBranch?: boolean;
    readonly setUpstream?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const repoDir = yield* makeTempDir();
    yield* initRepo(repoDir);
    const originDir = options.origin ? yield* createBareRemote() : undefined;
    if (originDir) {
      yield* runGit(repoDir, ["remote", "add", "origin", originDir]);
      if (options.pushMain) yield* runGit(repoDir, ["push", "-u", "origin", "main"]);
    }
    const forkDir = options.fork ? yield* createBareRemote() : undefined;
    if (forkDir && options.fork) yield* runGit(repoDir, ["remote", "add", options.fork, forkDir]);
    if (options.branch) {
      yield* runGit(repoDir, ["checkout", "-b", options.branch]);
      if (options.pushBranch)
        yield* runGit(repoDir, [
          "push",
          ...(options.setUpstream === false ? [] : ["-u"]),
          options.fork ?? "origin",
          options.branch,
        ]);
    }
    return { repoDir, originDir: originDir!, forkDir: forkDir! };
  });
const rewriteRemote = (
  cwd: string,
  remoteName: string,
  visibleUrl: string,
  localRemotePath: string,
) =>
  runGit(cwd, ["config", `remote.${remoteName}.url`, visibleUrl]).pipe(
    Effect.andThen(runGit(cwd, ["config", `url.${localRemotePath}.insteadOf`, visibleUrl])),
  );

function createTextGeneration(
  overrides: Partial<TextGeneration.TextGeneration["Service"]> = {},
): TextGeneration.TextGeneration["Service"] {
  const impl: TextGeneration.TextGeneration["Service"] = {
    generateCommitMessage: (input) =>
      Effect.succeed({
        subject: "Implement stacked git actions",
        body: "",
        ...(input.includeBranch ? { branch: "feature/implement-stacked-git-actions" } : {}),
      }),
    generatePrContent: () =>
      Effect.succeed({
        title: "Add stacked git actions",
        body: "## Summary\n- Add stacked git workflow",
      }),
    generateBranchName: () => Effect.succeed({ branch: "update-workflow" }),
    generateThreadTitle: () => Effect.succeed({ title: "Update workflow" }),
    generateReviewGuide: () => Effect.succeed({ stops: [] }),
    generateTranscriptionPostProcessing: () =>
      Effect.succeed({ transcription: "processed transcript" }),
    ...overrides,
  };
  const wrap = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
    effect.pipe(
      Effect.mapError(
        (cause) =>
          new TextGenerationError({
            operation,
            detail: "fake text generation failed",
            ...(cause !== undefined ? { cause } : {}),
          }),
      ),
    );
  return {
    generateCommitMessage: (input) =>
      wrap("generateCommitMessage", impl.generateCommitMessage(input)),
    generatePrContent: (input) => wrap("generatePrContent", impl.generatePrContent(input)),
    generateBranchName: (input) => wrap("generateBranchName", impl.generateBranchName(input)),
    generateThreadTitle: (input) => wrap("generateThreadTitle", impl.generateThreadTitle(input)),
    generateReviewGuide: impl.generateReviewGuide,
    generateTranscriptionPostProcessing: impl.generateTranscriptionPostProcessing,
  };
}

function createFakeSourceControlProvider(scenario: FakeProviderScenario = {}): {
  service: SourceControlProvider["Service"];
  calls: FakeProviderCall[];
} {
  const kind = SourceControlProviderKind.make(scenario.kind ?? "github");
  const prListQueue = [...(scenario.prListSequence ?? [])];
  const prListQueueByHead = new Map(
    Object.entries(scenario.prListSequenceByHeadSelector ?? {}).map(([k, v]) => [k, [...v]]),
  );
  const calls: FakeProviderCall[] = [];
  const record = (cwd: string, call: FakeProviderCall) =>
    Effect.suspend(() => {
      calls.push(call);
      return scenario.failWith && calls.length > (scenario.failAfterCalls ?? 0)
        ? Effect.fail(
            new SourceControlProviderFailure({
              provider: kind,
              operation: call.operation,
              cwd,
              detail: scenario.failWith,
            }),
          )
        : Effect.void;
    });
  const toChangeRequest = (s: FakeChangeRequest): ChangeRequest => ({
    ...s,
    provider: kind,
    state: s.state ?? "open",
    closedAt: s.closedAt ?? null,
    mergedAt: s.mergedAt ?? null,
    updatedAt:
      s.updatedAt === undefined ? Option.none() : Option.some(DateTime.makeUnsafe(s.updatedAt)),
  });
  const checkout = (cwd: string, force: boolean) => {
    const headBranch = scenario.pullRequest?.headRefName;
    if (!headBranch) return;
    const exists =
      NodeChildProcess.spawnSync(
        "git",
        ["show-ref", "--verify", "--quiet", `refs/heads/${headBranch}`],
        { cwd },
      ).status === 0;
    if (scenario.syncCheckoutWithPullHead) {
      runGitSync(cwd, ["fetch", "origin", `refs/pull/${scenario.pullRequest?.number}/head`]);
      if (exists) {
        runGitSync(cwd, ["checkout", headBranch]);
        runGitSync(
          cwd,
          force ? ["reset", "--hard", "FETCH_HEAD"] : ["merge", "--ff-only", "FETCH_HEAD"],
        );
      } else runGitSync(cwd, ["checkout", "-b", headBranch, "FETCH_HEAD"]);
    } else runGitSync(cwd, exists ? ["checkout", headBranch] : ["checkout", "-b", headBranch]);
  };
  return {
    service: {
      kind,
      createsDraftChangeRequests: scenario.createsDraftChangeRequests ?? true,
      ...(scenario.privateRemote
        ? { privateChangeRequestRemote: () => Effect.succeed(scenario.privateRemote!) }
        : {}),
      ...(scenario.headBranchProbe === null
        ? {}
        : {
            headBranchProbe:
              scenario.headBranchProbe ??
              (({ headSelectors, ownerHeadSelector }) => ({
                headSelectors: ownerHeadSelector
                  ? [ownerHeadSelector]
                  : headSelectors.filter((s) => !s.includes(":")),
                limit: 100,
              })),
          }),
      listChangeRequests: (input) =>
        record(input.cwd, {
          operation: "listChangeRequests",
          headSelector: input.headSelector,
          state: input.state,
          limit: input.limit,
        }).pipe(
          Effect.map(() =>
            (input.repository !== undefined
              ? (scenario.prListByRepository?.[input.repository] ?? [])
              : (prListQueueByHead.get(input.headSelector)?.shift() ??
                scenario.prListByHeadSelector?.[input.headSelector] ??
                prListQueue.shift() ??
                scenario.prListOtherwise ??
                [])
            ).map(toChangeRequest),
          ),
        ),
      createChangeRequest: (input) =>
        record(input.cwd, {
          operation: "createChangeRequest",
          source: input.source,
          baseRefName: input.baseRefName,
          headSelector: input.headSelector,
          title: input.title,
          draft: "draft" in input ? input.draft : undefined,
          ...(input.private === undefined ? {} : { private: input.private }),
        }),
      getDefaultBranch: (input) =>
        record(input.cwd, { operation: "getDefaultBranch" }).pipe(
          Effect.map(() => (scenario.defaultBranch ?? "main").trim() || null),
        ),
      getChangeRequest: (input) =>
        record(input.cwd, { operation: "getChangeRequest", reference: input.reference }).pipe(
          Effect.map(() =>
            toChangeRequest(scenario.pullRequest ?? fakePr(101, "feature/pull-request")),
          ),
        ),
      getRepositoryCloneUrls: (input) =>
        record(input.cwd, {
          operation: "getRepositoryCloneUrls",
          repository: input.repository,
        }).pipe(
          Effect.flatMap(() => {
            const urls =
              scenario.repositoryCloneUrls?.[
                input.host ? `${input.host}/${input.repository}` : input.repository
              ] ??
              (input.host === "github.com"
                ? scenario.repositoryCloneUrls?.[input.repository]
                : undefined);
            return urls
              ? Effect.succeed({ nameWithOwner: input.repository, ...urls })
              : Effect.fail(
                  new SourceControlProviderFailure({
                    provider: kind,
                    operation: "getRepositoryCloneUrls",
                    cwd: input.cwd,
                    detail: `Unexpected lookup: ${input.repository}`,
                  }),
                );
          }),
        ),
      createRepository: (input) =>
        Effect.fail(
          new SourceControlProviderFailure({
            provider: kind,
            operation: "createRepository",
            cwd: input.cwd,
            detail: `Unexpected create: ${input.repository}`,
          }),
        ),
      checkoutChangeRequest: (input) =>
        record(input.cwd, {
          operation: "checkoutChangeRequest",
          reference: input.reference,
          force: input.force ?? false,
        }).pipe(
          Effect.flatMap(() =>
            Effect.try({
              try: () => checkout(input.cwd, input.force ?? false),
              catch: (cause) =>
                new SourceControlProviderFailure({
                  provider: kind,
                  operation: "checkoutChangeRequest",
                  cwd: input.cwd,
                  detail: "Host checkout failed.",
                  cause,
                }),
            }),
          ),
        ),
    },
    calls,
  };
}

const readTemplate = Effect.fnUntraced(function* (input: {
  readonly cwd: string;
  readonly treeish: string;
}) {
  const result = yield* (yield* GitVcsDriver.GitVcsDriver)
    .execute({
      operation: "GitManager.test.readTemplate",
      cwd: input.cwd,
      args: ["show", `${input.treeish}:.github/pull_request_template.md`],
      allowNonZeroExit: true,
    })
    .pipe(Effect.orDie);
  const template = result.stdout.trim();
  return result.exitCode === 0 && template.length > 0 ? Option.some(template) : Option.none();
});
const runStackedAction = (
  manager: GitManager.GitManager["Service"],
  input: {
    cwd: string;
    action: "commit" | "push" | "create_pr" | "commit_push" | "commit_push_pr";
    actionId?: string;
    commitMessage?: string;
    featureBranch?: boolean;
    expectedBranch?: string;
    filePaths?: readonly string[];
  },
  options?: Parameters<GitManager.GitManager["Service"]["runStackedAction"]>[1],
) => manager.runStackedAction({ ...input, actionId: input.actionId ?? "test-action-id" }, options);
const createPr = (
  manager: GitManager.GitManager["Service"],
  cwd: string,
  overrides: Partial<Parameters<GitManager.GitManager["Service"]["createPullRequest"]>[0]> = {},
) =>
  manager.createPullRequest({
    cwd,
    projectId: PROJECT_ID,
    title: "Feature",
    body: "Body",
    ...overrides,
  });
const preparePullRequestThread = (
  manager: GitManager.GitManager["Service"],
  input: GitPreparePullRequestThreadInput,
) => manager.preparePullRequestThread(input);

function makeManager(input?: {
  providerScenario?: FakeProviderScenario;
  pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  sourceControlProvider?: SourceControlProvider["Service"];
  providersByKind?: Readonly<Record<string, SourceControlProvider["Service"]>>;
  textGeneration?: Partial<TextGeneration.TextGeneration["Service"]>;
  setupScriptRunner?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"];
  gitSpawnGate?: {
    readonly matches: (args: ReadonlyArray<string>) => boolean;
    readonly reached: Deferred.Deferred<void>;
    readonly release: Deferred.Deferred<void>;
  };
  onRemoteRead?: () => void;
}) {
  const { service: fakeProvider, calls: providerCalls } = createFakeSourceControlProvider(
    input?.providerScenario,
  );
  const base = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const cfg = ServerConfig.layerTest(process.cwd(), { prefix: "che-git-manager-test-" });
  const watches = input?.gitSpawnGate !== undefined || input?.onRemoteRead !== undefined;
  const spawnerLayer = watches
    ? Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
          ChildProcessSpawner.make((command) => {
            const args =
              command._tag === "StandardCommand" &&
              NodePath.parse(command.command).name.toLowerCase() === "git"
                ? command.args.map(String)
                : null;
            if (args?.length === 1 && args[0] === "remote") input?.onRemoteRead?.();
            if (!args || !input?.gitSpawnGate?.matches(args)) return spawner.spawn(command);
            return spawner
              .spawn(command)
              .pipe(
                Effect.tap((h) =>
                  h.exitCode.pipe(
                    Effect.andThen(Deferred.succeed(input.gitSpawnGate!.reached, undefined)),
                    Effect.andThen(Deferred.await(input.gitSpawnGate!.release)),
                  ),
                ),
              );
          }),
        ),
      ).pipe(Layer.provide(base))
    : Layer.empty;
  const vcsLayer = (watches ? Layer.fresh(GitVcsDriver.layer) : GitVcsDriver.layer).pipe(
    Layer.provide(spawnerLayer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(base),
    Layer.provideMerge(cfg),
  );
  const scRegistry = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    Effect.map(Effect.context<GitVcsDriver.GitVcsDriver>(), (ctx) => {
      const provider = input?.sourceControlProvider ?? {
        ...fakeProvider,
        readChangeRequestTemplate: (t: { cwd: string; treeish: string }) =>
          readTemplate(t).pipe(Effect.provideContext(ctx)),
      };
      return SourceControlProviderRegistry.SourceControlProviderRegistry.of({
        resolveLink: (linkInput) => Effect.succeed(provider.resolveLink?.(linkInput)),
        get: (kind) => Effect.succeed(input?.providersByKind?.[kind] ?? provider),
        resolveHandle: (h) => {
          const other = h.context?.provider.kind
            ? input?.providersByKind?.[h.context.provider.kind]
            : undefined;
          return Effect.succeed(
            other ? { provider: other, context: h.context ?? null } : { provider, context: null },
          );
        },
        resolve: () => Effect.succeed(provider),
        discover: Effect.succeed([]),
      });
    }),
  );
  const managerLayer = Layer.mergeAll(
    Layer.succeed(TextGeneration.TextGeneration, createTextGeneration(input?.textGeneration)),
    Layer.succeed(
      PullRequestService.PullRequestService,
      (input?.pullRequests ?? {}) as PullRequestService.PullRequestService["Service"],
    ),
    Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed([]),
    } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      input?.setupScriptRunner ?? {
        runForThread: () => Effect.succeed({ status: "no-script" as const }),
      },
    ),
    ServerSettings.ServerSettingsService.layerTest(),
  ).pipe(Layer.provideMerge(scRegistry), Layer.provideMerge(vcsLayer), Layer.provideMerge(base));
  const storesLayer = Layer.merge(ProjectionStore.layer, ProjectStore.layer).pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  return Effect.gen(function* () {
    const stores = yield* Layer.build(storesLayer);
    return {
      manager: yield* GitManager.make.pipe(
        Effect.provide(managerLayer),
        Effect.provideContext(stores),
      ),
      providerCalls,
    };
  });
}

const layerBase = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const layerGitManagerTest = layerGitFixtureTemplates.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "che-git-manager-test-" }).pipe(
      Layer.provide(layerBase),
    ),
  ),
  Layer.provideMerge(layerBase),
);
const layerRegistry = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
  Layer.provide(layerGitManagerTest),
);

it.layer(layerGitManagerTest)("GitManager", (it) => {
  it.effect(
    "invalidates in-flight PR reads, caches settled PRs 15m, and handles deleted/repointed/failing hosts",
    () =>
      Effect.gen(function* () {
        const { repoDir, originDir } = yield* setupRepo({
          origin: true,
          pushMain: true,
          branch: "feature/racing",
          pushBranch: true,
        });
        yield* runGit(repoDir, ["push", "origin", "HEAD:refs/heads/feature/raced-head"]);
        const gate = {
          matches: (a: ReadonlyArray<string>) =>
            a[0] === "for-each-ref" && a.at(-1) === "refs/heads/feature/racing",
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const racing = yield* makeManager({
          gitSpawnGate: gate,
          providerScenario: {
            prListByHeadSelector: {
              "feature/racing": [fakePr(237, "feature/racing")],
              "feature/raced-head": [fakePr(238, "feature/raced-head")],
            },
          },
        });
        const lookup = racing.manager.branchPullRequest({ cwd: repoDir, branch: "feature/racing" });
        const inFlight = yield* Effect.forkChild(lookup);
        yield* Deferred.await(gate.reached);
        yield* runGit(repoDir, ["branch", "--set-upstream-to=origin/feature/raced-head"]);
        yield* racing.manager.invalidateStatus(repoDir);
        yield* Deferred.succeed(gate.release, undefined);
        yield* Fiber.join(inFlight);
        expect((yield* lookup)?.number).toBe(238);

        const pr = (n: number, state: "open" | "merged") =>
          fakePr(n, "feature/settled", { state, updatedAt: `2026-04-0${n}T15:00:00Z` });
        let remoteReads = 0;
        const settled = yield* makeManager({
          onRemoteRead: () => {
            remoteReads++;
          },
          providerScenario: {
            prListSequence: [[pr(1, "merged")], [pr(1, "merged")]],
            prListOtherwise: [pr(2, "open")],
          },
        });
        const settledLookup = settled.manager.branchPullRequest({
          cwd: repoDir,
          branch: "feature/settled",
        });
        expect((yield* settledLookup)?.state).toBe("merged");
        expect((yield* settledLookup)?.state).toBe("merged");
        remoteReads = 0;
        yield* settled.manager.branchPullRequest(
          { cwd: repoDir, branch: "feature/settled" },
          { confirmTerminal: false },
        );
        expect(remoteReads).toBe(0);
        yield* TestClock.adjust("14 minutes");
        expect((yield* settledLookup)?.state).toBe("merged");
        yield* TestClock.adjust("6 minutes");
        expect((yield* settledLookup)?.number).toBe(2);

        yield* rewriteRemote(repoDir, "origin", "git@github.com:old/repo.git", originDir);
        const repointed = yield* makeManager({
          providerScenario: {
            prListSequence: [
              [
                fakePr(219, "feature/raced-head", {
                  url: "https://github.com/old/repo/pull/219",
                  state: "merged",
                }),
              ],
              [],
            ],
          },
        });
        expect(
          (yield* repointed.manager.branchPullRequest({ cwd: repoDir, branch: "feature/racing" }))
            ?.state,
        ).toBe("merged");
        yield* rewriteRemote(
          repoDir,
          "origin",
          "git@github.com:new/repo.git",
          yield* createBareRemote(),
        );
        expect(
          yield* repointed.manager.branchPullRequest({ cwd: repoDir, branch: "feature/racing" }),
        ).toBeNull();

        const failing = yield* makeManager({ providerScenario: { failWith: "signed out" } });
        const failLookup = (opts?: { refresh?: boolean; retryFailure?: boolean }) =>
          failing.manager
            .branchPullRequest({ cwd: repoDir, branch: "feature/racing" }, opts)
            .pipe(Effect.flip);
        expect((yield* failLookup())._tag).toBe("SourceControlProviderError");
        expect((yield* failLookup({ refresh: true }))._tag).toBe("SourceControlProviderError");
        expect(listed(failing.providerCalls)).toHaveLength(1);
        expect((yield* failLookup({ refresh: true, retryFailure: true }))._tag).toBe(
          "SourceControlProviderError",
        );
        expect(listed(failing.providerCalls)).toHaveLength(2);
      }),
  );

  it.effect(
    "reads PR detail again when pushed past cached head and handles deleted/squash-merged status",
    () =>
      Effect.gen(function* () {
        const { repoDir } = yield* setupRepo({ origin: true, pushMain: true, fork: "team/fork" });
        let hostHead = yield* revParse(repoDir, "HEAD");
        let held: PullRequestDetail | undefined;
        let hostReads = 0;
        const detailMgr = yield* makeManager({
          pullRequests: {
            detail: () =>
              Effect.map(
                Clock.currentTimeMillis,
                (observedAt) =>
                  (held ??=
                    (++hostReads,
                    {
                      state: "open",
                      headBranch: "feature",
                      headSha: hostHead,
                      observedAt,
                    } as unknown as PullRequestDetail)),
              ),
            invalidate: () => Effect.sync(() => void (held = undefined)),
          },
        });
        const readHead = TestClock.adjust("1 second").pipe(
          Effect.andThen(
            detailMgr.manager.pullRequestDetail({
              cwd: repoDir,
              reference: { projectId: PROJECT_ID, repository: "acme/app", number: 1 },
            }),
          ),
          Effect.map((d) => d.headSha),
        );
        yield* runGit(repoDir, ["checkout", "-b", "feature", hostHead]);
        yield* runGit(repoDir, ["push", "team/fork", "feature"]);
        expect(yield* readHead).toBe(hostHead);
        yield* runGit(repoDir, ["commit", "--allow-empty", "-m", "pushed"]);
        yield* runGit(repoDir, ["push", "team/fork", "feature"]);
        hostHead = yield* revParse(repoDir, "HEAD");
        expect([yield* readHead, hostReads]).toEqual([hostHead, 2]);

        yield* runGit(repoDir, ["checkout", "main"]);
        yield* runGit(repoDir, ["checkout", "-b", "squash-feature"]);
        yield* commitFile(repoDir, "squash.txt", "1\n2\n", "Feature work");
        yield* runGit(repoDir, ["push", "-u", "origin", "squash-feature"]);
        const headSha = yield* revParse(repoDir, "HEAD");
        const squash = yield* gitStdout(repoDir, [
          "commit-tree",
          "HEAD^{tree}",
          "-p",
          "origin/main",
          "-m",
          "Feature (#217)",
        ]);
        yield* runGit(repoDir, ["push", "origin", `${squash}:refs/heads/main`]);
        yield* runGit(repoDir, ["push", "origin", "--delete", "squash-feature"]);
        yield* runGit(repoDir, ["fetch", "--prune", "origin"]);
        const merged = yield* makeManager({
          providerScenario: {
            prListSequence: [[fakePr(217, "squash-feature", { headSha, state: "merged" })]],
          },
        });
        expect(yield* merged.manager.status({ cwd: repoDir })).toMatchObject({
          hasUpstream: false,
          aheadCount: 0,
          aheadOfDefaultCount: 0,
          pr: { state: "merged" },
        });
      }),
  );

  it.each([
    [
      "https://github.example.com/team/repository/pull/42?tab=files",
      "github.example.com/team/repository",
    ],
    ["https://github.example.com/team/repository/issues/42", null],
  ] as const)("reads PR repository key from %s", (url, expected) =>
    expect(GitManager.pullRequestRepositoryKey(url)).toBe(expected),
  );

  it.effect(
    "matches Enterprise/GitLab forks, prefers open over merged, keeps sticky PR, and hides default merged PR",
    () =>
      Effect.gen(function* () {
        const branch = "feature/NestedGroups";
        const { repoDir, originDir, forkDir } = yield* setupRepo({
          origin: true,
          pushMain: true,
          fork: "fork",
          branch,
          pushBranch: true,
        });
        yield* rewriteRemote(
          repoDir,
          "origin",
          "git@gitlab.com:Group/Upstream/Repository.git",
          originDir,
        );
        yield* rewriteRemote(repoDir, "fork", "git@gitlab.com:Group/Subgroup/Fork.git", forkDir);
        const gl = yield* makeManager({
          providerScenario: {
            kind: "gitlab",
            headBranchProbe: null,
            prListOtherwise: [
              fakePr(2, branch, {
                url: "https://gitlab.com/Group/Upstream/Repository/-/merge_requests/2",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "Group/Other/Fork",
                headRepositoryOwnerLogin: "Group",
              }),
              fakePr(1, branch, {
                url: "https://gitlab.com/Group/Upstream/Repository/-/merge_requests/1",
                isCrossRepository: true,
                headRepositoryNameWithOwner: "Group/Subgroup/Fork",
                headRepositoryOwnerLogin: "Group",
              }),
            ],
          },
        });
        expect(yield* gl.manager.branchPullRequest({ cwd: repoDir, branch })).toMatchObject({
          number: 1,
          repositoryKey: "gitlab.com/group/upstream/repository",
        });

        const { repoDir: stickyRepo } = yield* setupRepo({
          origin: true,
          pushMain: true,
          branch: "feature/sticky",
          pushBranch: true,
        });
        const sticky = yield* makeManager({
          providerScenario: {
            prListSequence: [
              [
                fakePr(45, "feature/sticky", {
                  state: "merged",
                  updatedAt: "2026-02-01T10:00:00Z",
                }),
                fakePr(46, "feature/sticky", { updatedAt: "2026-01-30T10:00:00Z" }),
              ],
            ],
            failWith: "signed out",
            failAfterCalls: 1,
          },
        });
        expect((yield* sticky.manager.status({ cwd: stickyRepo })).pr).toMatchObject({
          number: 46,
          state: "open",
        });
        yield* sticky.manager.invalidateStatus(stickyRepo);
        expect((yield* sticky.manager.status({ cwd: stickyRepo })).pr?.number).toBe(46);

        const { repoDir: mainRepo } = yield* setupRepo();
        const hidden = yield* makeManager({
          providerScenario: {
            prListSequence: [[fakePr(23, "main", { baseRefName: "other", state: "merged" })]],
          },
        });
        expect((yield* hidden.manager.status({ cwd: mainRepo })).pr).toBeNull();
      }),
  );

  it.effect("isolates fork lookup refs and never inherits a merged default upstream PR", () =>
    Effect.gen(function* () {
      const { repoDir, originDir } = yield* setupRepo({ origin: true, pushMain: true });
      yield* runGit(repoDir, [
        "remote",
        "add",
        "upstream",
        "git@github.com:cheche/codething-mvp.git",
      ]);
      yield* runGit(repoDir, ["remote", "set-head", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/from-main", "origin/main"]);
      const none = yield* makeManager({
        providerScenario: { prListSequence: [[fakePr(54, "main", { state: "merged" })]] },
      });
      expect((yield* none.manager.status({ cwd: repoDir })).pr).toBeNull();
      expect(listed(none.providerCalls)).toHaveLength(0);

      for (const name of ["checode/new-thread", "feature/published", "feature/fork-merged"])
        yield* runGit(repoDir, ["branch", "--track", name, "origin/main"]);
      yield* runGit(repoDir, ["push", "origin", "feature/published", "feature/fork-merged"]);
      yield* rewriteRemote(
        repoDir,
        "origin",
        "git@github.com:contributor/codething-mvp.git",
        originDir,
      );
      const { service } = createFakeSourceControlProvider({
        prListByRepository: {
          "contributor/codething-mvp": [
            fakePr(12, "feature/fork-merged", {
              url: "https://github.com/contributor/codething-mvp/pull/12",
              state: "merged",
              isCrossRepository: false,
              headRepositoryNameWithOwner: "contributor/codething-mvp",
              headRepositoryOwnerLogin: "contributor",
            }),
          ],
        },
        prListByHeadSelector: {
          "feature/published": [
            fakePr(224, "feature/published", {
              isCrossRepository: true,
              headRepositoryNameWithOwner: "contributor/codething-mvp",
              headRepositoryOwnerLogin: "contributor",
            }),
          ],
        },
      });
      const { manager } = yield* makeManager({
        sourceControlProvider: {
          ...service,
          createsChangeRequestsIn: ({ repository }) =>
            Effect.succeed(repository === "cheche/codething-mvp"),
        },
      });
      expect(
        yield* manager.branchPullRequest({ cwd: repoDir, branch: "checode/new-thread" }),
      ).toBeNull();
      expect(
        (yield* manager.branchPullRequest({ cwd: repoDir, branch: "feature/published" }))?.number,
      ).toBe(224);
      expect(
        yield* manager.branchPullRequest(
          { cwd: repoDir, branch: "feature/fork-merged" },
          { refresh: true, includeHeadRepository: true },
        ),
      ).toMatchObject({ number: 12, state: "merged" });
    }),
  );

  it.effect(
    "commits, skips reverted work, preserves staging on generation failure, and guards branch moves",
    () =>
      Effect.gen(function* () {
        const { repoDir } = yield* setupRepo({ origin: true, pushMain: true });
        writeFile(repoDir, "README.md", "hello\nworld\n");
        const ok = yield* makeManager();
        expect(
          yield* runStackedAction(ok.manager, {
            cwd: repoDir,
            action: "commit_push",
            featureBranch: true,
          }),
        ).toMatchObject({
          branch: { status: "created", name: "feature/implement-stacked-git-actions" },
          commit: { status: "created" },
          push: { status: "pushed" },
        });

        writeFile(repoDir, "README.md", "staged\n");
        yield* runGit(repoDir, ["add", "README.md"]);
        writeFile(repoDir, "README.md", "hello\nworld\n");
        const head = yield* revParse(repoDir, "HEAD");
        expect(
          (yield* runStackedAction(ok.manager, {
            cwd: repoDir,
            action: "commit",
            commitMessage: "None",
          })).commit.status,
        ).toBe("skipped_no_changes");
        expect([
          yield* revParse(repoDir, "HEAD"),
          (yield* runGit(repoDir, ["show", ":README.md"])).stdout,
        ]).toEqual([head, "staged\n"]);

        const gitDriver = yield* GitVcsDriver.GitVcsDriver;
        const failGen = yield* makeManager({
          textGeneration: {
            generateCommitMessage: () =>
              Effect.gen(function* () {
                yield* runGit(repoDir, ["add", "README.md"]).pipe(
                  Effect.provideService(GitVcsDriver.GitVcsDriver, gitDriver),
                  Effect.orDie,
                );
                return yield* new TextGenerationError({
                  operation: "generateCommitMessage",
                  detail: "failed",
                });
              }),
          },
        });
        writeFile(repoDir, "README.md", "new\n");
        expect(
          Result.isFailure(
            yield* runStackedAction(failGen.manager, { cwd: repoDir, action: "commit" }).pipe(
              Effect.result,
            ),
          ),
        ).toBe(true);
        expect(yield* revParse(repoDir, "HEAD")).toBe(head);

        yield* runGit(repoDir, ["reset", "HEAD", "--", "README.md"]);
        yield* runGit(repoDir, ["branch", "other"]);
        writeFile(repoDir, "moved.txt", "m\n");
        const moved = yield* makeManager({
          textGeneration: {
            generateCommitMessage: () =>
              Effect.sync(() => {
                NodeChildProcess.execFileSync("git", ["switch", "--quiet", "other"], {
                  cwd: repoDir,
                });
                return { subject: "Moved", body: "" };
              }),
          },
        });
        expect(
          (yield* runStackedAction(moved.manager, {
            cwd: repoDir,
            action: "commit_push",
            expectedBranch: "feature/implement-stacked-git-actions",
          }).pipe(Effect.flip)).message,
        ).toContain("no longer checked out");
        expect(yield* gitStdout(repoDir, ["diff", "--cached", "--name-only"])).toBe("");
      }),
  );

  it.effect(
    "pushes dirty worktree cleanly, refuses base branch PR without origin/HEAD, and targets non-main defaults",
    () =>
      Effect.gen(function* () {
        const { repoDir, originDir } = yield* setupRepo({ origin: true });
        yield* runGit(repoDir, ["branch", "-m", "main", "develop"]);
        yield* runGit(repoDir, ["push", "-u", "origin", "develop"]);
        const developBefore = yield* remoteHead(repoDir, "origin", "develop");
        writeFile(repoDir, "c.txt", "c\n");
        const baseRefused = yield* makeManager({
          providerScenario: { defaultBranch: "develop", prListSequence: [[], []] },
        });
        expect(
          (yield* runStackedAction(baseRefused.manager, {
            cwd: repoDir,
            action: "commit_push_pr",
          }).pipe(Effect.flip)).message,
        ).toContain("develop is the base branch");
        expect(yield* remoteHead(repoDir, "origin", "develop")).toBe(developBefore);

        yield* runGit(repoDir, ["checkout", "-b", "checode/feature", "--track", "origin/develop"]);
        const prMgr = yield* makeManager({
          providerScenario: {
            defaultBranch: "develop",
            prListSequence: [[], [fakePr(506, "checode/feature", { baseRefName: "develop" })]],
          },
        });
        expect(
          (yield* runStackedAction(prMgr.manager, { cwd: repoDir, action: "commit_push_pr" })).pr
            .status,
        ).toBe("created");
        expect(yield* remoteHead(repoDir, "origin", "develop")).toBe(developBefore);
        expect(created(prMgr.providerCalls)).toContainEqual({
          baseRefName: "develop",
          headSelector: "checode/feature",
        });

        writeFile(repoDir, ".vercel/project.json", "{}\n");
        yield* commitFile(repoDir, "d.txt", "d\n");
        expect(
          yield* runStackedAction(prMgr.manager, { cwd: repoDir, action: "push" }),
        ).toMatchObject({
          commit: { status: "skipped_not_requested" },
          push: { status: "pushed" },
        });
        expect(yield* gitStdout(repoDir, ["status", "--porcelain"])).toContain("?? .vercel/");
        expect(yield* remoteHead(repoDir, originDir, "checode/feature")).toBe(
          yield* revParse(repoDir, "HEAD"),
        );
      }),
  );

  it.each([
    { prCross: false, prRepo: "cheche/codething-mvp", ctxCross: true, expected: false },
    { prCross: true, prRepo: "cheche/codething-mvp", ctxCross: true, expected: true },
    { prCross: true, prRepo: "justsomelegs/checode", ctxCross: false, expected: true },
  ])(
    "matchesBranchHeadContext cross=$prCross/$ctxCross",
    ({ prCross, prRepo, ctxCross, expected }) => {
      const owner = prRepo.split("/")[0]!;
      expect(
        GitManager.matchesBranchHeadContext(
          {
            number: 1,
            title: "PR",
            url: `${DEFAULT_PR_URL_BASE}/1`,
            baseRefName: "main",
            headRefName: "topic",
            state: "open",
            updatedAt: Option.none(),
            isCrossRepository: prCross,
            headRepositoryNameWithOwner: prRepo,
            headRepositoryOwnerLogin: owner,
          },
          {
            headBranch: "topic",
            headRepositoryNameWithOwner: prRepo,
            headRepositoryOwnerLogin: owner,
            isCrossRepository: ctxCross,
          },
        ),
      ).toBe(expected);
    },
  );

  it.effect("enforces push hook approval on createPullRequest and supports off mode", () =>
    Effect.gen(function* () {
      const { repoDir } = yield* setupRepo({ origin: true, pushMain: true });
      yield* runGit(repoDir, ["config", "core.hooksPath", ".husky"]);
      yield* runGit(repoDir, ["checkout", "-b", "feature/hooked"]);
      yield* commitFile(repoDir, "first.txt", "first\n");
      NodeFS.mkdirSync(NodePath.join(repoDir, ".husky"));
      const ran = NodePath.join(yield* makeTempDir("checode-hook-ran-"), "ran");
      const writeHook = (label: string) =>
        NodeFS.writeFileSync(
          NodePath.join(repoDir, ".husky", "pre-push"),
          `#!/bin/sh\necho ${label} >> '${ran}'\n`,
          { mode: 0o755 },
        );
      const hooksRun = () =>
        NodeFS.existsSync(ran)
          ? [...new Set(NodeFS.readFileSync(ran, "utf8").split("\n").filter(Boolean))]
          : [];
      const { manager } = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
      writeHook("first");
      const firstRefusal = yield* createPr(manager, repoDir, {
        pushHooks: { approvedDigest: null },
      }).pipe(Effect.flip, Effect.filterOrElse(isPushHooksUnapproved, Effect.die));
      expect(hooksRun()).toEqual([]);
      expect(yield* remoteHead(repoDir, "origin", "feature/hooked")).toBe("");
      writeHook("edited");
      const secondRefusal = yield* createPr(manager, repoDir, {
        pushHooks: { approvedDigest: firstRefusal.digest },
      }).pipe(Effect.flip, Effect.filterOrElse(isPushHooksUnapproved, Effect.die));
      expect(secondRefusal.digest).not.toBe(firstRefusal.digest);
      yield* createPr(manager, repoDir, { pushHooks: "off" });
      expect(hooksRun()).toEqual([]);
      expect(yield* remoteHead(repoDir, "origin", "feature/hooked")).not.toBe("");
      yield* commitFile(repoDir, "second.txt", "second\n");
      yield* createPr(manager, repoDir, { pushHooks: { approvedDigest: secondRefusal.digest } });
      expect(hooksRun()).toEqual(["edited"]);
    }),
  );

  it.effect(
    "createPullRequest pushes before opening, drafts safely, reports push after rate limit, and isolates private PRs",
    () =>
      Effect.gen(function* () {
        const {
          repoDir,
          originDir,
          forkDir: companionDir,
        } = yield* setupRepo({ origin: true, pushMain: true, fork: "companion" });
        yield* runGit(repoDir, ["remote", "remove", "companion"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/unpushed"]);
        yield* commitFile(repoDir, "first.txt", "first\n");
        const open = fakePr(7, "feature/unpushed");
        const fresh = yield* makeManager({
          providerScenario: { prListSequence: [[], [open]] },
          pullRequests: { summary: () => Effect.succeed({ isDraft: false } as never) },
        });
        yield* createPr(fresh.manager, repoDir, { draft: true });
        expect(yield* remoteHead(repoDir, "origin", "feature/unpushed")).toBe(
          yield* revParse(repoDir, "HEAD"),
        );
        expect(
          fresh.providerCalls.flatMap((c) =>
            c.operation === "createChangeRequest" ? [c.draft] : [],
          ),
        ).toEqual([true]);

        const actions: PullRequestActionInput[] = [];
        const retried = yield* makeManager({
          providerScenario: { prListSequence: [[open]] },
          pullRequests: {
            summary: () => Effect.succeed({ isDraft: false } as never),
            runAction: (a) => Effect.sync(() => void actions.push(a)),
          },
        });
        yield* createPr(retried.manager, repoDir, { draft: true });
        expect(actions).toMatchObject([
          { repository: "cheche/codething-mvp", number: 7, action: "draft" },
        ]);

        const noDrafts = yield* makeManager({
          providerScenario: { prListSequence: [[], [open]], createsDraftChangeRequests: false },
          pullRequests: {
            runAction: () =>
              Effect.fail(
                new PullRequestOperationError({ operation: "runAction", detail: "no drafts" }),
              ),
          },
        });
        expect(yield* createPr(noDrafts.manager, repoDir, { draft: true })).toMatchObject({
          status: "created",
          notDrafted: expect.stringContaining("no drafts"),
        });

        yield* commitFile(repoDir, "limited.txt", "l\n");
        const { service: gh } = createFakeSourceControlProvider();
        const limited = yield* makeManager({
          sourceControlProvider: {
            ...gh,
            listChangeRequests: (i) =>
              Effect.flatMap(
                SourceControlRateLimit.Interactive,
                (x) => (
                  expect(x).toBe(true),
                  Effect.fail(
                    new SourceControlProviderFailure({
                      provider: gh.kind,
                      operation: "listChangeRequests",
                      cwd: i.cwd,
                      detail: "rate limited",
                    }),
                  )
                ),
              ),
          },
        });
        expect(yield* Effect.flip(createPr(limited.manager, repoDir))).toMatchObject({
          _tag: "GitPullRequestNotOpenedError",
          message: expect.stringContaining("Pushed feature/unpushed"),
        });

        yield* runGit(repoDir, ["checkout", "-b", "sec/fix", "main"]);
        yield* commitFile(repoDir, "fix.txt", "fix\n");
        const privateRemote = { url: companionDir, repository: "cheche/codething-mvp.private" };
        const priv = yield* makeManager({
          providerScenario: {
            privateRemote,
            prListSequence: [
              [],
              [fakePr(9, "sec/fix", { headRepositoryNameWithOwner: privateRemote.repository })],
            ],
          },
        });
        expect(yield* createPr(priv.manager, repoDir, { private: true })).toMatchObject({
          status: "created",
          number: 9,
        });
        expect(yield* remoteHead(repoDir, companionDir, "sec/fix")).toBe(
          yield* revParse(repoDir, "HEAD"),
        );
        expect(yield* remoteHead(repoDir, originDir, "sec/fix")).toBe("");
        expect(yield* gitStdout(repoDir, ["config", "--get", "branch.sec/fix.pushRemote"])).toBe(
          "cheche",
        );
      }),
  );

  it.effect(
    "createPullRequest resolves named worktree head branch, pushDefault fork, and preserves dirty work",
    () =>
      Effect.gen(function* () {
        const { repoDir, originDir, forkDir } = yield* setupRepo({
          origin: true,
          pushMain: true,
          fork: "fork",
        });
        const siblingDir = NodePath.join(yield* makeTempDir("checode-git-sib-"), "wt");
        yield* runGit(repoDir, ["worktree", "add", "-b", "feature/sibling", siblingDir]);
        yield* commitFile(siblingDir, "s.txt", "s\n");
        yield* runGit(repoDir, ["branch", "feature/idle", "feature/sibling"]);
        const mgr = yield* makeManager({ providerScenario: { prListSequence: [[], []] } });
        yield* createPr(mgr.manager, repoDir, { headBranch: "feature/sibling" });
        expect(yield* remoteHead(repoDir, "origin", "feature/sibling")).toBe(
          yield* revParse(siblingDir, "HEAD"),
        );
        expect(
          (yield* createPr(mgr.manager, repoDir, { headBranch: "feature/idle" }).pipe(Effect.flip))
            .message,
        ).toContain("not checked out");

        yield* runGit(repoDir, ["checkout", "-b", "topic"]);
        yield* commitFile(repoDir, "t.txt", "t\n");
        yield* rewriteRemote(
          repoDir,
          "origin",
          "git@github.com:cheche/codething-mvp.git",
          originDir,
        );
        yield* rewriteRemote(repoDir, "fork", "git@github.com:octocat/codething-mvp.git", forkDir);
        yield* runGit(repoDir, ["config", "remote.pushDefault", "fork"]);
        const viaFork = yield* makeManager();
        expect((yield* createPr(viaFork.manager, repoDir)).status).toBe("created");
        expect(created(viaFork.providerCalls)).toEqual([
          { baseRefName: "main", headSelector: "octocat:topic" },
        ]);

        writeFile(repoDir, "dirty.txt", "d\n");
        const statusBefore = (yield* runGit(repoDir, ["status", "--porcelain"])).stdout;
        let patch = "";
        const dirty = yield* makeManager({
          textGeneration: {
            generatePrContent: (i) => (
              (patch = i.diffPatch),
              Effect.succeed({ title: "T", body: "B" })
            ),
          },
          providerScenario: { prListSequence: [[], [fakePr(201, "topic")]] },
        });
        expect(
          (yield* runStackedAction(dirty.manager, { cwd: repoDir, action: "create_pr" })).pr.status,
        ).toBe("created");
        expect(patch).not.toContain("dirty.txt");
        expect((yield* runGit(repoDir, ["status", "--porcelain"])).stdout).toBe(statusBefore);
      }),
  );

  it.effect.each(["github", "gitlab"] as const)(
    "creates fork requests with provider-specific source identity (%s)",
    (kind) =>
      Effect.gen(function* () {
        const sourceRepository =
          kind === "gitlab" ? "octocat/subgroup/renamed-fork" : "octocat/renamed-fork";
        const { repoDir, forkDir } = yield* setupRepo({ fork: "fork-seed" });
        yield* runGit(repoDir, [
          "remote",
          "add",
          "origin",
          `git@${kind}.com:cheche/codething-mvp.git`,
        ]);
        yield* runGit(repoDir, ["checkout", "-b", "statemachine"]);
        yield* commitFile(repoDir, "changes.txt", "change\n");
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "statemachine"]);
        yield* runGit(repoDir, ["checkout", "-b", "checode/pr-91/statemachine"]);
        yield* runGit(repoDir, ["branch", "--set-upstream-to", "fork-seed/statemachine"]);
        yield* rewriteRemote(
          repoDir,
          "fork-seed",
          `git@${kind}.com:${sourceRepository}.git`,
          forkDir,
        );
        const { manager, providerCalls } = yield* makeManager({
          providerScenario: {
            kind,
            prListSequenceByHeadSelector: {
              statemachine: [
                [],
                [
                  fakePr(188, "statemachine", {
                    isCrossRepository: true,
                    headRepositoryNameWithOwner: sourceRepository,
                    headRepositoryOwnerLogin: "octocat",
                  }),
                ],
              ],
            },
          },
        });
        expect(
          (yield* runStackedAction(manager, { cwd: repoDir, action: "commit_push_pr" })).pr,
        ).toMatchObject({ status: "created", number: 188 });
        expect(providerCalls.find((c) => c.operation === "createChangeRequest")).toMatchObject({
          baseRefName: "main",
          headSelector: "octocat:statemachine",
          source:
            kind === "gitlab"
              ? { repository: sourceRepository, refName: "statemachine" }
              : undefined,
        });
      }),
  );

  it.effect(
    "generates PR content from selected/rebased base and avoids reusing unrelated fork PRs",
    () =>
      Effect.gen(function* () {
        const { repoDir, originDir } = yield* setupRepo({ origin: true, pushMain: true });
        yield* runGit(originDir, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/main"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const wt = NodePath.join(yield* makeTempDir("checode-git-wt-"), "feature");
        yield* driver.createWorktree({
          cwd: repoDir,
          path: wt,
          refName: "main",
          newRefName: "feature/rb",
          baseRefName: "main",
        });
        yield* commitFile(wt, "feature.txt", "feature\n", "Feature commit");
        const peer = yield* makeTempDir("checode-git-peer-");
        yield* runGit(peer, ["clone", originDir, "."]);
        yield* runGit(peer, ["config", "user.email", "p@example.com"]);
        yield* runGit(peer, ["config", "user.name", "P"]);
        writeFile(peer, "remote.txt", "remote\n");
        writeFile(peer, ".github/pull_request_template.md", "Updated template");
        yield* runGit(peer, ["add", "."]);
        yield* runGit(peer, ["commit", "-m", "Base advance"]);
        yield* runGit(peer, ["push", "origin", "main"]);
        yield* runGit(wt, ["fetch", "origin"]);
        yield* runGit(wt, ["rebase", "origin/main"]);
        yield* runGit(wt, ["push", "-u", "origin", "feature/rb"]);
        let generated: TextGeneration.PrContentGenerationInput | undefined;
        const { manager } = yield* makeManager({
          providerScenario: {
            prListSequence: [
              [
                fakePr(1661, "feature/rb", {
                  isCrossRepository: true,
                  headRepositoryNameWithOwner: "other/repo",
                  headRepositoryOwnerLogin: "other",
                }),
              ],
              [fakePr(188, "feature/rb", { isCrossRepository: false })],
            ],
          },
          textGeneration: {
            generatePrContent: (i) => ((generated = i), Effect.succeed({ title: "T", body: "B" })),
          },
        });
        expect(
          (yield* runStackedAction(manager, { cwd: wt, action: "create_pr" })).pr,
        ).toMatchObject({ status: "created", number: 188 });
        expect(generated?.diffPatch).toContain("+feature");
        expect(generated?.diffPatch).not.toContain("remote.txt");
        expect(generated?.changeRequestTemplate).toBe("Updated template");
      }),
  );

  it.effect("fetches TanStack Source pull request URLs and pull refs in a GitHub checkout", () =>
    Effect.gen(function* () {
      const {
        repoDir,
        originDir,
        forkDir: sourceDir,
      } = yield* setupRepo({ origin: true, fork: "unused" });
      yield* runGit(repoDir, ["remote", "remove", "unused"]);
      yield* rewriteRemote(repoDir, "origin", "https://github.com/acme/web.git", originDir);
      yield* runGit(repoDir, ["push", "origin", "main"]);
      yield* runGit(repoDir, ["checkout", "-b", "github-pr-42"]);
      yield* commitFile(repoDir, "github.txt", "unrelated\n");
      yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/42/head"]);
      yield* runGit(repoDir, ["checkout", "-b", "source-pr-42", "main"]);
      yield* commitFile(repoDir, "source.txt", "source head\n");
      const expectedHead = yield* revParse(repoDir, "HEAD");
      const sourceUrl = "https://source.tanstack.com/@acme/web.git";
      yield* runGit(repoDir, ["config", `url.${sourceDir}.insteadOf`, sourceUrl]);
      yield* runGit(repoDir, ["push", sourceUrl, "HEAD:refs/pull/42/head"]);
      yield* runGit(repoDir, ["checkout", "main"]);
      yield* runGit(repoDir, ["branch", "-D", "github-pr-42", "source-pr-42"]);
      const url = "https://source.tanstack.com/@acme/web/pull/42";
      const source = createFakeSourceControlProvider({
        kind: "tanstack-source",
        pullRequest: fakePr(42, "refs/pull/42/head", {
          url,
          isCrossRepository: true,
          headRepositoryNameWithOwner: "fork/web",
          headRepositoryOwnerLogin: "fork",
        }),
        repositoryCloneUrls: {
          "source.tanstack.com/acme/web": { url: sourceUrl, sshUrl: sourceUrl },
          "source.tanstack.com/fork/web": { url: sourceUrl, sshUrl: sourceUrl },
        },
      });
      const { manager, providerCalls } = yield* makeManager({
        providersByKind: { "tanstack-source": source.service },
      });
      expect(
        (yield* manager.resolvePullRequest({ cwd: repoDir, reference: url })).pullRequest.url,
      ).toBe(url);
      expect(providerCalls).toEqual([]);
      const wt = yield* preparePullRequestThread(manager, {
        cwd: repoDir,
        reference: url,
        mode: "worktree",
      });
      expect(yield* revParse(wt.worktreePath ?? repoDir, "HEAD")).toBe(expectedHead);
    }),
  );

  const setUpLocalCheckoutPr = Effect.fnUntraced(function* (
    sync = true,
    gitSpawnGate?: NonNullable<Parameters<typeof makeManager>[0]>["gitSpawnGate"],
  ) {
    const { repoDir } = yield* setupRepo({
      origin: true,
      pushMain: true,
      branch: "feature/pr-safe",
    });
    yield* commitFile(repoDir, "pr.txt", "first\n");
    const firstCommit = yield* revParse(repoDir, "HEAD");
    yield* commitFile(repoDir, "pr.txt", "second\n");
    const pullHead = yield* revParse(repoDir, "HEAD");
    yield* runGit(repoDir, ["push", "origin", "HEAD:refs/pull/91/head"]);
    yield* runGit(repoDir, ["reset", "--hard", firstCommit]);
    const { manager, providerCalls } = yield* makeManager({
      ...(gitSpawnGate ? { gitSpawnGate } : {}),
      providerScenario: {
        pullRequest: fakePr(91, "feature/pr-safe", { headSha: pullHead }),
        syncCheckoutWithPullHead: sync,
      },
    });
    return { repoDir, manager, providerCalls, firstCommit, pullHead };
  });

  it.effect(
    "local PR checkout excludes concurrent mutations and protects dirty/diverged/ahead branches",
    () =>
      Effect.gen(function* () {
        const gate = {
          matches: (a: ReadonlyArray<string>) =>
            a[0] === "rev-parse" && a[1] === "--verify" && a[2] === "HEAD^{commit}",
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        const { repoDir, manager, pullHead } = yield* setUpLocalCheckoutPr(false, gate);
        const nestedCwd = NodePath.join(repoDir, "nested");
        NodeFS.mkdirSync(nestedCwd, { recursive: true });
        yield* runGit(repoDir, ["checkout", "main"]);
        const vcsRegistry = Context.get(
          yield* Layer.build(layerRegistry),
          VcsDriverRegistry.VcsDriverRegistry,
        );
        const handle = yield* vcsRegistry.resolve({ cwd: repoDir });
        const git = yield* GitVcsDriver.GitVcsDriver;
        const events: string[] = [];
        const workflows = yield* Effect.forEach([0, 1], () =>
          GitWorkflowService.make.pipe(
            Effect.provideService(GitManager.GitManager, manager),
            Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, {
              ...vcsRegistry,
              resolve: () => Effect.succeed(handle),
            }),
            Effect.provideService(GitVcsDriver.GitVcsDriver, {
              ...git,
              switchRef: (i) =>
                Effect.sync(() => events.push("switch")).pipe(Effect.andThen(git.switchRef(i))),
            }),
          ),
        );
        const preparing = yield* Effect.forkChild(
          workflows[0]!.preparePullRequestThread({ cwd: repoDir, reference: "91", mode: "local" }),
        );
        yield* Deferred.await(gate.reached);
        const switching = yield* Effect.forkChild(
          workflows[1]!.switchRef({ cwd: nestedCwd, refName: "main" }),
          { startImmediately: true },
        );
        expect(events).toEqual([]);
        yield* Deferred.succeed(gate.release, undefined);
        expect(yield* Fiber.join(preparing)).toMatchObject({
          branch: "feature/pr-safe",
          isOnPullRequestHead: true,
        });
        yield* Fiber.join(switching);
        expect([
          events,
          yield* currentBranch(repoDir),
          yield* revParse(repoDir, "feature/pr-safe"),
        ]).toEqual([["switch"], "main", pullHead]);

        const dirty = yield* setUpLocalCheckoutPr();
        writeFile(dirty.repoDir, "README.md", "unsaved\n");
        expect(
          (yield* preparePullRequestThread(dirty.manager, {
            cwd: dirty.repoDir,
            reference: "91",
            mode: "local",
          }).pipe(Effect.flip)).message,
        ).toContain("uncommitted changes");
        expect(yield* revParse(dirty.repoDir, "HEAD")).toBe(dirty.firstCommit);

        const diverged = yield* setUpLocalCheckoutPr();
        yield* commitFile(diverged.repoDir, "mine.txt", "mine\n");
        const localCommit = yield* revParse(diverged.repoDir, "HEAD");
        yield* runGit(diverged.repoDir, ["checkout", "main"]);
        expect(
          (yield* preparePullRequestThread(diverged.manager, {
            cwd: diverged.repoDir,
            reference: "91",
            mode: "local",
          }).pipe(Effect.flip)).message,
        ).toContain("Host checkout failed");
        expect(yield* revParse(diverged.repoDir, "feature/pr-safe")).toBe(localCommit);

        const ahead = yield* setUpLocalCheckoutPr();
        yield* runGit(ahead.repoDir, ["reset", "--hard", ahead.pullHead]);
        yield* commitFile(ahead.repoDir, "mine.txt", "mine\n");
        const aheadHead = yield* revParse(ahead.repoDir, "HEAD");
        yield* runGit(ahead.repoDir, ["checkout", "main"]);
        expect(
          yield* preparePullRequestThread(ahead.manager, {
            cwd: ahead.repoDir,
            reference: "91",
            mode: "local",
          }),
        ).toMatchObject({ branch: "feature/pr-safe", isOnPullRequestHead: false });
        expect(yield* revParse(ahead.repoDir, "HEAD")).toBe(aheadHead);
      }),
  );

  it.effect.each([
    { localBranch: "ahead", expectedHead: "local", isOnPullRequestHead: false },
    { localBranch: "behind", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "rewritten", expectedHead: "pull request", isOnPullRequestHead: true },
    { localBranch: "settled-head", expectedHead: "local", isOnPullRequestHead: true },
    { localBranch: "settled-moved", expectedHead: "local", isOnPullRequestHead: false },
  ] as const)(
    "moves an existing PR branch into a new worktree only when safe ($localBranch)",
    ({ localBranch, expectedHead, isOnPullRequestHead }) =>
      Effect.gen(function* () {
        const { repoDir, originDir } = yield* setupRepo({ origin: true, pushMain: true });
        const settledHead = yield* revParse(repoDir, "HEAD");
        yield* runGit(repoDir, ["checkout", "-b", "feature/pr-existing"]);
        yield* commitFile(repoDir, "existing.txt", "pushed\n");
        yield* runGit(repoDir, ["push", "-u", "origin", "feature/pr-existing"]);
        if (localBranch === "ahead") yield* commitFile(repoDir, "mine.txt", "mine\n");
        else if (localBranch === "rewritten") {
          const stale = yield* revParse(repoDir, "HEAD");
          yield* runGit(repoDir, ["checkout", "-b", "rw"]);
          writeFile(repoDir, "existing.txt", "rewritten\n");
          yield* runGit(repoDir, ["add", "existing.txt"]);
          yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten"]);
          yield* runGit(repoDir, ["push", "--force", "origin", "rw:feature/pr-existing"]);
          yield* runGit(repoDir, ["update-ref", "refs/remotes/origin/feature/pr-existing", stale]);
        } else if (localBranch !== "settled-moved") {
          yield* runGit(repoDir, ["checkout", "-b", "author"]);
          yield* commitFile(repoDir, "authored.txt", "a\n");
          yield* runGit(repoDir, ["push", "origin", "author:feature/pr-existing"]);
        }
        const localHead = yield* revParse(repoDir, "feature/pr-existing");
        const pullHead = yield* remoteHead(repoDir, "origin", "feature/pr-existing");
        yield* runGit(repoDir, ["checkout", "main"]);
        const { manager } = yield* makeManager({
          providerScenario: {
            pullRequest: fakePr(88, "feature/pr-existing", {
              state: localBranch.startsWith("settled") ? "merged" : "open",
              headSha:
                localBranch === "settled-moved"
                  ? settledHead
                  : localBranch === "settled-head"
                    ? localHead
                    : pullHead,
              isCrossRepository: false,
              headRepositoryNameWithOwner: "cheche/codething-mvp",
              headRepositoryOwnerLogin: "cheche",
            }),
            repositoryCloneUrls: { "cheche/codething-mvp": { url: originDir, sshUrl: originDir } },
          },
        });
        const result = yield* preparePullRequestThread(manager, {
          cwd: repoDir,
          reference: "88",
          mode: "worktree",
        });
        const head = expectedHead === "local" ? localHead : pullHead;
        expect([
          yield* revParse(repoDir, "feature/pr-existing"),
          yield* revParse(result.worktreePath!, "HEAD"),
        ]).toEqual([head, head]);
        expect(result).toMatchObject({ branch: "feature/pr-existing", isOnPullRequestHead });
      }),
  );

  it.effect(
    "protects reused PR worktrees with local commits or edits, resets clean force-pushed ones, and isolates fork collisions",
    () =>
      Effect.gen(function* () {
        const setupReused = (branch: string, file: string) =>
          Effect.gen(function* () {
            const { repoDir } = yield* setupRepo({ origin: true, pushMain: true, branch });
            yield* commitFile(repoDir, file, "first\n");
            yield* runGit(repoDir, ["push", "-u", "origin", branch]);
            yield* runGit(repoDir, ["checkout", "main"]);
            const worktreePath = NodePath.join(
              repoDir,
              "..",
              `${branch.replaceAll("/", "-")}-${NodePath.basename(repoDir)}`,
            );
            yield* runGit(repoDir, ["worktree", "add", worktreePath, branch]);
            return { repoDir, worktreePath };
          });
        const rewrite = (repoDir: string, branch: string, file: string) =>
          Effect.gen(function* () {
            const staleHead = yield* revParse(repoDir, branch);
            yield* runGit(repoDir, ["checkout", "-b", `${branch.replaceAll("/", "-")}-rw`, branch]);
            writeFile(repoDir, file, "rewritten\n");
            yield* runGit(repoDir, ["add", file]);
            yield* runGit(repoDir, ["commit", "--amend", "-m", "Rewritten"]);
            yield* runGit(repoDir, ["push", "--force", "origin", `HEAD:${branch}`]);
            const rewrittenHead = yield* revParse(repoDir, "HEAD");
            yield* runGit(repoDir, ["update-ref", `refs/remotes/origin/${branch}`, staleHead]);
            yield* runGit(repoDir, ["checkout", "main"]);
            return { staleHead, rewrittenHead };
          });

        const clean = yield* setupReused("feature/pr-fp", "fp.txt");
        const { rewrittenHead } = yield* rewrite(clean.repoDir, "feature/pr-fp", "fp.txt");
        const cleanMgr = yield* makeManager({
          providerScenario: { pullRequest: fakePr(86, "feature/pr-fp") },
        });
        expect(
          (yield* preparePullRequestThread(cleanMgr.manager, {
            cwd: clean.repoDir,
            reference: "86",
            mode: "worktree",
          })).isOnPullRequestHead,
        ).toBe(true);
        expect(yield* revParse(clean.worktreePath, "HEAD")).toBe(rewrittenHead);

        const dirty = yield* setupReused("feature/pr-dirty", "d.txt");
        const { staleHead } = yield* rewrite(dirty.repoDir, "feature/pr-dirty", "d.txt");
        writeFile(dirty.worktreePath, "d.txt", "edit\n");
        const setupCalls: unknown[] = [];
        const dirtyMgr = yield* makeManager({
          providerScenario: { pullRequest: fakePr(89, "feature/pr-dirty") },
          setupScriptRunner: {
            runForThread: (i) =>
              Effect.sync(() => (setupCalls.push(i), { status: "no-script" as const })),
          },
        });
        expect(
          (yield* preparePullRequestThread(dirtyMgr.manager, {
            cwd: dirty.repoDir,
            reference: "89",
            mode: "worktree",
            threadId: ThreadId.make("t-dirty"),
          })).isOnPullRequestHead,
        ).toBe(false);
        expect([yield* revParse(dirty.worktreePath, "HEAD"), setupCalls]).toEqual([staleHead, []]);

        const { repoDir, forkDir } = yield* setupRepo({
          origin: true,
          pushMain: true,
          fork: "fork-seed",
        });
        yield* runGit(repoDir, ["checkout", "-b", "fork-main-col"]);
        yield* commitFile(repoDir, "contributor.txt", "c\n");
        yield* runGit(repoDir, ["push", "-u", "fork-seed", "fork-main-col:main"]);
        yield* runGit(repoDir, ["checkout", "-b", "feature/root", "main"]);
        const mainWt = NodePath.join(repoDir, "..", `local-main-${NodePath.basename(repoDir)}`);
        yield* runGit(repoDir, ["worktree", "add", mainWt, "main"]);
        const mainBefore = yield* revParse(repoDir, "main");
        const contribMgr = yield* makeManager({
          providerScenario: {
            pullRequest: fakePr(94, "main", {
              isCrossRepository: true,
              headRepositoryNameWithOwner: "octocat/codething-mvp",
              headRepositoryOwnerLogin: "octocat",
            }),
            repositoryCloneUrls: { "octocat/codething-mvp": { url: forkDir, sshUrl: forkDir } },
          },
        });
        const forkResult = yield* preparePullRequestThread(contribMgr.manager, {
          cwd: repoDir,
          reference: "94",
          mode: "worktree",
        });
        expect(forkResult).toMatchObject({
          branch: "checode/pr-94/main",
          isOnPullRequestHead: true,
        });
        expect([
          yield* revParse(repoDir, "main"),
          yield* revParse(mainWt, "HEAD"),
          NodeFS.existsSync(NodePath.join(mainWt, "contributor.txt")),
        ]).toEqual([mainBefore, mainBefore, false]);

        const rootRepo = yield* setupRepo({ branch: "feature/root-only" });
        const rootMgr = yield* makeManager({
          providerScenario: { pullRequest: fakePr(79, "feature/root-only") },
        });
        expect(
          (yield* preparePullRequestThread(rootMgr.manager, {
            cwd: rootRepo.repoDir,
            reference: "79",
            mode: "worktree",
          }).pipe(Effect.flip)).message,
        ).toContain("already checked out in the main repo");
      }),
  );
});
