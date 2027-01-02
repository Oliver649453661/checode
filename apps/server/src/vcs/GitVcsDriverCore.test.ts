// @effect-diagnostics nodeBuiltinImport:off - realpathSync.native resolves Windows 8.3 short names, which the Effect realPath does not.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import { afterAll, vi } from "vite-plus/test";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  ReviewDiffPreviewInput,
  VcsListRefsResult,
  VcsRef,
  type ReviewDiffFileContentsInput,
  type WorktreeSubmodules,
} from "@cheche/contracts";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";
import * as ServerConfig from "../config.ts";
import * as CheckoutCloner from "./CheckoutCloner.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { isNonRepositoryGitStderr, makeGitVcsDriverCore } from "./GitVcsDriverCore.ts";
import { VcsAutomaticFetchInterval } from "./VcsAutomaticFetchInterval.ts";

const encodeGitCommandError = Schema.encodeEffect(Schema.fromJsonString(GitCommandError));
const decodeVcsRef = Schema.decodeUnknownSync(VcsRef);
const decodeVcsListRefsResult = Schema.decodeUnknownSync(VcsListRefsResult);
const decodeReviewDiffPreviewInput = Schema.decodeEffect(ReviewDiffPreviewInput);
const layerBase = ServerConfig.layerTest(process.cwd(), {
  prefix: "che-git-vcs-driver-test-",
}).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
const layerTest = GitVcsDriver.layer.pipe(Layer.provideMerge(layerBase));

const makeGitHandle = (
  options: {
    readonly exitCode?: number;
    readonly stdout?: string | Uint8Array;
    readonly stderr?: string | Uint8Array;
    readonly stdoutStream?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
    readonly stderrStream?: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
    readonly exitCodeEffect?: Effect.Effect<
      ChildProcessSpawner.ExitCode,
      PlatformError.PlatformError
    >;
    readonly isRunning?: Effect.Effect<boolean>;
    readonly kill?: () => Effect.Effect<void>;
  } = {},
) => {
  const code = ChildProcessSpawner.ExitCode(options.exitCode ?? 0);
  const toStream = (value: string | Uint8Array | undefined) =>
    value === undefined || (typeof value === "string" && value.length === 0)
      ? Stream.empty
      : typeof value === "string"
        ? Stream.encodeText(Stream.make(value))
        : Stream.make(value);
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: options.exitCodeEffect ?? Effect.succeed(code),
    exitStatus: Effect.succeed({ _tag: "Exited", code }),
    isRunning: options.isRunning ?? Effect.succeed(false),
    kill: options.kill ?? (() => Effect.void),
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: options.stdoutStream ?? toStream(options.stdout),
    stderr: options.stderrStream ?? toStream(options.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
};
const makeNonRepositoryHandle = () =>
  makeGitHandle({ exitCode: 128, stderr: "fatal: not a git repository" });
const makeSuccessfulHandle = (stdout: string) => makeGitHandle({ stdout });
const makeFailedHandle = (stderr: string) => makeGitHandle({ exitCode: 1, stderr });
const makeDriverWithSpawner = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  makeGitVcsDriverCore().pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  );
const makeSpyDriver = () =>
  Effect.gen(function* () {
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawnedArgs: Array<ReadonlyArray<string>> = [];
    const driver = yield* makeDriverWithSpawner(
      ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) spawnedArgs.push(command.args.map(String));
        return delegate.spawn(command);
      }),
    );
    return { driver, spawnedArgs, delegate };
  });
const makeDriverReleasingLock = (
  matches: (args: ReadonlyArray<string>) => boolean,
  lockPath: string,
) =>
  Effect.gen(function* () {
    const failures = yield* Ref.make(0);
    const fs = yield* FileSystem.FileSystem;
    const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
    const driver = yield* makeDriverWithSpawner(
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const handle = yield* delegate.spawn(command);
          if (!ChildProcess.isStandardCommand(command) || !matches(command.args.map(String)))
            return handle;
          return ChildProcessSpawner.makeHandle({
            ...handle,
            exitCode: handle.exitCode.pipe(
              Effect.tap((exitCode) =>
                exitCode === 0
                  ? Effect.void
                  : Ref.update(failures, (c) => c + 1).pipe(
                      Effect.andThen(fs.remove(lockPath, { force: true })),
                      Effect.orDie,
                    ),
              ),
            ),
          });
        }),
      ),
    );
    return { driver, failures };
  });
const makeTmpDir = (
  prefix = "git-vcs-driver-test-",
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  });
const writeTextFile = (
  cwd: string,
  relativePath: string,
  contents: string,
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = path.join(cwd, relativePath);
    yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fs.writeFileString(filePath, contents);
  });
const writeExecutableScript = (dir: string, relativePath: string, contents: string) =>
  Effect.gen(function* () {
    yield* writeTextFile(dir, relativePath, contents);
    yield* (yield* FileSystem.FileSystem).chmod((yield* Path.Path).join(dir, relativePath), 0o755);
  });
const makeContentsInput = (
  cwd: string,
  overrides: Partial<Omit<ReviewDiffFileContentsInput, "cwd">> = {},
): ReviewDiffFileContentsInput => ({
  cwd,
  sourceKind: "working-tree",
  changeType: "change",
  baseRef: "HEAD",
  headRef: null,
  oldPath: "README.md",
  newPath: "README.md",
  ...overrides,
});
const git = (
  cwd: string,
  args: ReadonlyArray<string>,
  env?: NodeJS.ProcessEnv,
): Effect.Effect<string, GitCommandError, GitVcsDriver.GitVcsDriver> =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (d) =>
    d.execute({
      operation: "GitVcsDriver.test.git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    }),
  ).pipe(Effect.map((r) => r.stdout.trim()));
const gitWithStdin = (cwd: string, args: ReadonlyArray<string>, stdin: string) =>
  Effect.flatMap(GitVcsDriver.GitVcsDriver, (d) =>
    d.execute({ operation: "GitVcsDriver.test.git", cwd, args, stdin, timeoutMs: 10_000 }),
  ).pipe(Effect.map((r) => r.stdout.trim()));
const [, gitMajor, gitMinor] =
  /(\d+)\.(\d+)/u.exec(NodeChildProcess.execFileSync("git", ["--version"], { encoding: "utf8" })) ??
  [];
const gitAtLeast = (minor: number) =>
  Number(gitMajor) > 2 || (Number(gitMajor) === 2 && Number(gitMinor) >= minor);
const withGitFileProtocol = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(HostProcess.Environment, (env) =>
    effect.pipe(
      Effect.provideService(HostProcess.Environment, { ...env, GIT_ALLOW_PROTOCOL: "file" }),
    ),
  );

let repoTemplate: string | undefined;
afterAll(() => {
  if (repoTemplate) NodeFS.rmSync(repoTemplate, { recursive: true, force: true });
});
const commitInitialRepo = (cwd: string, initArgs: ReadonlyArray<string> = []) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* git(cwd, ["init", ...initArgs]);
    yield* fs.writeFileString(
      path.join(cwd, ".git", "config"),
      "[user]\n\temail = test@test.com\n\tname = Test\n[maintenance]\n\tauto = false\n",
      { flag: "a" },
    );
    yield* writeTextFile(cwd, "README.md", "# test\n");
    yield* git(cwd, ["add", "."]);
    yield* git(cwd, ["commit", "-m", "initial commit"]);
  });
const initRepoWithCommit = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const empty = !(yield* fs.exists(cwd)) || (yield* fs.readDirectory(cwd)).length === 0;
    if (empty) {
      if (!repoTemplate) {
        const template = yield* fs.makeTempDirectory({ prefix: "git-vcs-driver-template-" });
        yield* commitInitialRepo(template);
        repoTemplate = template;
      }
      yield* fs.copy(repoTemplate, cwd);
    } else yield* commitInitialRepo(cwd);
    return {
      initialBranch: (yield* fs.readFileString(path.join(cwd, ".git", "HEAD")))
        .trim()
        .replace(/^ref: refs\/heads\//, ""),
    };
  });
const makeRepo = (prefix = "git-vcs-driver-test-") =>
  Effect.gen(function* () {
    const cwd = yield* makeTmpDir(prefix);
    const { initialBranch } = yield* initRepoWithCommit(cwd);
    return {
      cwd,
      initialBranch,
      driver: yield* GitVcsDriver.GitVcsDriver,
      fs: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
    };
  });
const commitFiles = (
  cwd: string,
  files: Readonly<Record<string, string>>,
  message: string,
  addArgs?: ReadonlyArray<string>,
) =>
  Effect.gen(function* () {
    for (const [relativePath, contents] of Object.entries(files))
      yield* writeTextFile(cwd, relativePath, contents);
    yield* git(cwd, ["add", ...(addArgs ?? Object.keys(files))]);
    yield* git(cwd, ["commit", "-m", message]);
  });
const addBareRemote = (cwd: string, name = "origin", pushBranch?: string) =>
  Effect.gen(function* () {
    const remote = yield* makeTmpDir("git-remote-");
    yield* git(remote, ["init", "--bare"]);
    yield* git(cwd, ["remote", "add", name, remote]);
    if (pushBranch !== undefined) yield* git(cwd, ["push", "-u", name, pushBranch]);
    return remote;
  });
const cloneBehindRemote = (withRemoteCommit = true) =>
  Effect.gen(function* () {
    const repo = yield* makeRepo();
    const remote = yield* addBareRemote(repo.cwd, "origin", repo.initialBranch);
    const updater = yield* makeTmpDir("git-vcs-driver-updater-");
    yield* git(updater, ["clone", remote, "."]);
    yield* git(updater, ["config", "user.email", "test@test.com"]);
    yield* git(updater, ["config", "user.name", "Test"]);
    let remoteHead = yield* git(repo.cwd, ["rev-parse", "HEAD"]);
    if (withRemoteCommit) {
      yield* commitFiles(updater, { "remote.txt": "remote\n" }, "remote commit");
      yield* git(updater, ["push", "origin", repo.initialBranch]);
      remoteHead = yield* git(updater, ["rev-parse", "HEAD"]);
    }
    return { ...repo, remote, updater, remoteHead };
  });
const makeRepoWithPush = Effect.fn(function* (branch = "topic") {
  const repo = yield* makeRepo();
  yield* git(repo.cwd, ["checkout", "-b", branch]);
  const remote = yield* addBareRemote(repo.cwd);
  const ran = NodePath.join(yield* makeTmpDir("git-hook-ran-"), "ran");
  return {
    ...repo,
    cwd: NodeFS.realpathSync(repo.cwd),
    remote,
    ran,
    push: (digest: string | null) =>
      repo.driver
        .pushCurrentBranch(repo.cwd, null)
        .pipe(
          Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "approved-push", digest }),
        ),
    hooksRun: () => (NodeFS.existsSync(ran) ? NodeFS.readFileSync(ran, "utf8") : ""),
  };
});

describe("isNonRepositoryGitStderr", () => {
  it.each([
    "fatal: not a git repository (or any of the parent directories): .git",
    "fatal: gitfile does not point to a valid repository: /tmp/worktrees/feature/.git",
  ])("classifies %j as a non-repository", (stderr) =>
    assert.isTrue(isNonRepositoryGitStderr(stderr)),
  );
});

it.effect("runs background Git in its own lane so user commands never queue behind it", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const starts = yield* Queue.unbounded<string>();
    const driver = yield* makeDriverWithSpawner(
      ChildProcessSpawner.make((command) =>
        Queue.offer(
          starts,
          ChildProcess.isStandardCommand(command) ? String(command.args[0]) : "",
        ).pipe(
          Effect.as(
            makeGitHandle({
              stdout: "ok",
              exitCodeEffect: Deferred.await(gate).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
            }),
          ),
        ),
      ),
    );
    const run = (arg: string) =>
      driver.execute({ operation: "test.gitLane", cwd: "/repo", args: [arg] });
    const bg = yield* Effect.forEach(Array.from({ length: 12 }), () => run("background"), {
      concurrency: "unbounded",
    }).pipe(Effect.provideService(GitVcsDriver.BackgroundGitWork, true), Effect.forkChild);
    const fg = yield* Effect.forEach(Array.from({ length: 4 }), () => run("foreground"), {
      concurrency: "unbounded",
    }).pipe(Effect.forkChild);
    assert.deepStrictEqual([...(yield* Queue.takeN(starts, 6))].toSorted(), [
      "background",
      "background",
      "foreground",
      "foreground",
      "foreground",
      "foreground",
    ]);
    assert.equal(yield* Queue.size(starts), 0);
    yield* Deferred.succeed(gate, undefined);
    assert.deepEqual([(yield* Fiber.join(bg)).length, (yield* Fiber.join(fg)).length], [12, 4]);
  }).pipe(Effect.provide(layerBase)),
);

describe("Git output collection", () => {
  const byteChunks = (text: string) =>
    Stream.fromIterable(Array.from(new TextEncoder().encode(text), (byte) => Uint8Array.of(byte)));
  const makeDriver = (output: { stdout?: string; stderr?: string }) =>
    makeDriverWithSpawner(
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          makeGitHandle({
            stdoutStream: byteChunks(output.stdout ?? ""),
            stderrStream: byteChunks(output.stderr ?? ""),
          }),
        ),
      ),
    );

  it.effect(
    "returns split UTF-8 and NUL output consistently and caps output without callbacks",
    () =>
      Effect.gen(function* () {
        const stdout = "a\\b\0雪\nlast ";
        const stderr = "Receiving é\r\nUpdating 雪\rdone";
        const driver = yield* makeDriver({ stdout, stderr });
        const input = { operation: "test.chunkedGitOutput", cwd: "/repo", args: ["status"] };
        const expected = {
          exitCode: 0,
          stdout,
          stderr,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
        assert.deepEqual(yield* driver.execute(input), expected);
        const outLines: string[] = [];
        const errLines: string[] = [];
        assert.deepEqual(
          yield* driver.execute({
            ...input,
            progress: {
              onStdoutLine: (l) => Effect.sync(() => void outLines.push(l)),
              onStderrLine: (l) => Effect.sync(() => void errLines.push(l)),
            },
          }),
          expected,
        );
        assert.deepEqual(
          [outLines, errLines],
          [
            ["a\\b\0雪", "last "],
            ["Receiving é", "Updating 雪", "done"],
          ],
        );

        const cappedDriver = yield* makeDriver({ stderr: "é雪\rdone" });
        const cappedInput = {
          operation: "test.cappedGitOutput",
          cwd: "/repo",
          args: ["status"],
          maxOutputBytes: 3,
        };
        const truncated = yield* cappedDriver.execute({
          ...cappedInput,
          appendTruncationMarker: true,
        });
        assert.deepInclude(truncated, { stderr: "é\uFFFD", stderrTruncated: true });
        const error = yield* cappedDriver.execute(cappedInput).pipe(Effect.flip);
        assert.equal(error.outputLength, 4);
        assert.include(error.detail, "exceeded 3 bytes");
      }).pipe(Effect.provide(layerBase)),
  );
});

it.effect.each(["root", "worktree"] as const)(
  "skips clean filters while the %s index is locked and resumes after unlock",
  (location) =>
    Effect.gen(function* () {
      const { cwd: repository, driver, fs, path } = yield* makeRepo();
      const cwd = location === "worktree" ? yield* makeTmpDir() : repository;
      if (location === "worktree") yield* git(repository, ["worktree", "add", "--detach", cwd]);
      yield* git(cwd, ["config", "filter.probe.clean", "echo clean >> .filter-runs; cat"]);
      yield* commitFiles(
        cwd,
        {
          ".gitattributes": "asset.bin filter=probe\n",
          ".gitignore": ".filter-runs\n",
          "asset.bin": "original\n",
        },
        "filtered asset",
        ["."],
      );
      NodeFS.utimesSync(path.join(cwd, "asset.bin"), 1, 1);
      const runsPath = path.join(cwd, ".filter-runs");
      yield* fs.remove(runsPath, { force: true });
      const lockPath = `${path.resolve(cwd, yield* git(cwd, ["rev-parse", "--git-path", "index"]))}.lock`;
      yield* fs.writeFileString(lockPath, "");
      for (let poll = 0; poll < 3; poll++) {
        const result = yield* driver.statusDetailsLocal(cwd).pipe(Effect.result);
        assert.isTrue(
          Result.isFailure(result) && result.failure.detail.includes("index is locked"),
        );
      }
      assert.isFalse(yield* fs.exists(runsPath));
      yield* fs.remove(lockPath);
      assert.isFalse((yield* driver.statusDetailsLocal(cwd)).hasWorkingTreeChanges);
      assert.include(yield* fs.readFileString(runsPath), "clean");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("invalidates sibling worktree refs and status after checkout hook changes refs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { driver, spawnedArgs } = yield* makeSpyDriver();
      const { cwd, initialBranch, path } = yield* makeRepo();
      const siblingPath = path.join(yield* makeTmpDir("git-worktrees-"), "sibling");
      yield* git(cwd, ["worktree", "add", "-b", "cache-sibling", siblingPath, "HEAD"]);
      assert.isTrue(
        (yield* driver.listRefs({ cwd: siblingPath, refresh: true })).refs.find(
          (r) => r.name === "cache-sibling",
        )?.current,
      );
      assert.isFalse((yield* driver.statusDetailsLocal(siblingPath)).hasOriginRemote);
      yield* driver.listRefs({ cwd, refresh: true });
      yield* git(cwd, ["checkout", "-b", "creator-current"]);
      yield* writeExecutableScript(
        cwd,
        ".git/hooks/post-checkout",
        "#!/bin/sh\ngit remote add origin https://example.invalid/repo.git || exit 2\ngit update-ref refs/remotes/origin/cache-sibling HEAD || exit 2\ngit symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/cache-sibling || exit 2\n",
      );
      const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "created");
      spawnedArgs.length = 0;
      yield* driver.createWorktree({
        cwd,
        path: worktreePath,
        refName: initialBranch,
        newRefName: "feature/cache-created",
      });
      assert.deepStrictEqual(
        spawnedArgs.filter((args) => args.includes("--git-common-dir")),
        [["rev-parse", "--git-common-dir"]],
      );
      assert.isFalse(spawnedArgs.some((args) => args.includes("symbolic-ref")));
      assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, "creator-current");
      const siblingRefs = yield* driver.listRefs({ cwd: siblingPath });
      assert.equal(
        NodeFS.realpathSync.native(
          siblingRefs.refs.find((r) => r.name === "feature/cache-created")!.worktreePath!,
        ),
        NodeFS.realpathSync.native(worktreePath),
      );
      assert.isTrue(siblingRefs.hasPrimaryRemote);
      assert.deepInclude(yield* driver.statusDetailsLocal(siblingPath), {
        hasOriginRemote: true,
        isDefaultBranch: true,
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect.each(["detached", "aliased-root", "aliased-nested"] as const)(
  "refuses worktrees from folders the repository does not track, checked from %s",
  (location) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { driver, spawnedArgs } = yield* makeSpyDriver();
        const { cwd, initialBranch, fs, path } = yield* makeRepo();
        if (location === "detached") yield* git(cwd, ["checkout", "--detach"]);
        const isNested = location === "aliased-nested";
        const physicalCwd = isNested ? path.join(cwd, "nested") : cwd;
        yield* fs.makeDirectory(physicalCwd, { recursive: true });
        const creationCwd = location.startsWith("aliased-")
          ? path.join(yield* makeTmpDir("git-alias-"), "link")
          : physicalCwd;
        if (location.startsWith("aliased-"))
          NodeFS.symlinkSync(physicalCwd, creationCwd, "junction");
        const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cold");
        const created = yield* driver
          .createWorktree({
            cwd: creationCwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "feature/cold",
          })
          .pipe(Effect.result);
        if (isNested) {
          assert.isTrue(
            Result.isFailure(created) &&
              created.failure.message.includes(creationCwd) &&
              created.failure.message.includes(NodeFS.realpathSync.native(cwd)),
          );
          assert.isFalse(yield* fs.exists(worktreePath));
          assert.isEmpty(yield* git(cwd, ["branch", "--list", "feature/cold"]));
          return;
        }
        assert.isTrue(Result.isSuccess(created));
        assert.equal(spawnedArgs.filter((a) => a.includes("--git-common-dir")).length, 1);
        assert.isFalse(
          spawnedArgs.some((a) => a.includes("--show-toplevel") || a.includes("symbolic-ref")),
        );
        assert.equal(
          (yield* driver.statusDetailsLocal(creationCwd)).branch,
          location === "detached" ? null : initialBranch,
        );
        assert.isTrue(
          (yield* driver.listRefs({ cwd: worktreePath })).refs.find(
            (r) => r.name === "feature/cold",
          )?.current,
        );
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "reads the project's own repository when GIT_DIR is inherited and follows external checkouts",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
        const { cwd: other } = yield* makeRepo();
        yield* git(other, ["switch", "-c", "other-repository"]);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        vi.stubEnv("GIT_DIR", path.join(other, ".git"));
        assert.equal((yield* driver.statusDetailsLocal(cwd)).branch, initialBranch);
        assert.isFalse(
          (yield* driver.listRefs({ cwd })).refs.some((r) => r.name === "other-repository"),
        );

        yield* git(cwd, ["branch", "feature/outside"]);
        yield* driver.listRefs({ cwd });
        yield* driver.getReviewDiffPreview({ cwd });
        yield* git(cwd, ["switch", "feature/outside"]);
        assert.isTrue(
          (yield* driver.listRefs({ cwd })).refs.find((r) => r.name === "feature/outside")?.current,
        );
        assert.equal(
          (yield* driver.getReviewDiffPreview({ cwd })).sources.find(
            (e) => e.kind === "branch-range",
          )!.headRef,
          "feature/outside",
        );
        yield* fs.remove(cwd, { recursive: true });
        assert.isEmpty((yield* driver.getReviewDiffPreview({ cwd })).sources);
      }),
    ).pipe(Effect.provide(layerTest)),
);

it.effect("re-resolves branch base on included config change and after remote lookup error", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawnedArgs: Array<ReadonlyArray<string>> = [];
      let failRemoteLookup = false;
      const driver = yield* makeDriverWithSpawner(
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return delegate.spawn(command);
          spawnedArgs.push(command.args.map(String));
          return failRemoteLookup && command.args.includes("remote")
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "ChildProcess",
                  method: "spawn",
                }),
              )
            : delegate.spawn(command);
        }),
      );
      const { cwd } = yield* makeRepo();
      yield* git(cwd, ["checkout", "-b", "feature/x"]);
      yield* commitFiles(cwd, { "feature.txt": "feature\n" }, "feature");
      const lookups = () => {
        const count = spawnedArgs.filter((args) =>
          args.includes("branch.feature/x.che-merge-base-ref"),
        ).length;
        spawnedArgs.length = 0;
        return count;
      };
      yield* driver.statusDetailsLocal(cwd);
      lookups();
      NodeFS.utimesSync(`${cwd}/.git/refs/heads`, 1_893_456_000, 1_893_456_000);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 0);
      const includedConfig = `${yield* makeTmpDir()}/included.gitconfig`;
      yield* git(cwd, ["config", "include.path", includedConfig]);
      yield* driver.statusDetailsLocal(cwd);
      lookups();
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "branch.feature/x.che-merge-base",
        "main",
      ]);
      yield* driver.statusDetailsLocal(cwd);
      assert.equal(lookups(), 1);
      yield* git(cwd, [
        "config",
        "--file",
        includedConfig,
        "--unset",
        "branch.feature/x.che-merge-base",
      ]);
      failRemoteLookup = true;
      yield* driver.getReviewDiffPreview({ cwd });
      failRemoteLookup = false;
      lookups();
      yield* driver.getReviewDiffPreview({ cwd });
      yield* driver.getReviewDiffPreview({ cwd });
      assert.equal(lookups(), 1);
    }),
  ).pipe(Effect.provide(layerTest)),
);

describe("pullCurrentBranch", () => {
  const runWithClaimedStatusFetch = (
    mode: "pulled" | "diverged" | "interrupted" | "upstream-only",
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, updater, remoteHead, remote, fs } = yield* cloneBehindRemote();
        // Copy the clean starting state before staging a divergence or a ref lock.
        const blockers: string[] = [];
        for (let i = 0; i < 4; i++) {
          const copy = yield* makeTmpDir();
          const origin = yield* makeTmpDir("git-vcs-driver-remote-");
          yield* fs.copy(cwd, copy);
          yield* fs.copy(remote, origin);
          yield* git(copy, ["remote", "set-url", "origin", origin]);
          blockers.push(NodeFS.realpathSync.native(copy));
        }
        if (mode === "upstream-only") {
          yield* git(updater, ["push", "origin", "HEAD:refs/heads/other"]);
          yield* writeTextFile(cwd, ".git/refs/remotes/origin/other.lock", "");
        }
        if (mode === "diverged")
          yield* commitFiles(cwd, { "local.txt": "local\n" }, "local commit");
        const targetPath = NodeFS.realpathSync.native(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const [
          release,
          blockersStarted,
          targetEntered,
          targetFetchStarted,
          pullBeforeFetch,
          releasePull,
        ] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        let running = 0;
        let targetFetches = 0;
        let waiterSucceeded = false;
        let targetFetchExitCode: number | undefined;
        const driver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (
                ChildProcess.isStandardCommand(command) &&
                mode === "interrupted" &&
                NodeFS.realpathSync.native(String(command.options.cwd)) === targetPath &&
                command.args[0] === "rev-parse" &&
                command.args[1] === "HEAD" &&
                command.args.length === 2
              ) {
                yield* Deferred.succeed(pullBeforeFetch, undefined);
                yield* Deferred.await(releasePull);
              }
              const handle = yield* delegate.spawn(command);
              if (
                !ChildProcess.isStandardCommand(command) ||
                !(mode === "pulled"
                  ? command.args.includes("fetch")
                  : command.args.includes("--dry-run"))
              )
                return handle;
              const commandCwd = String(command.options.cwd);
              if (commandCwd === targetPath) {
                targetFetches++;
                yield* Deferred.succeed(targetFetchStarted, undefined);
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: handle.exitCode.pipe(
                    Effect.tap((code) =>
                      Effect.sync(() => {
                        targetFetchExitCode = code;
                      }),
                    ),
                  ),
                });
              }
              if (blockers.includes(commandCwd)) {
                if (++running === 4) yield* Deferred.succeed(blockersStarted, undefined);
                yield* Deferred.await(release);
              }
              return handle;
            }),
          ),
        );
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "GitVcsDriver.fetchRemoteForStatus.wait") {
              const attr = span.attribute.bind(span);
              span.attribute = (k, v) => {
                attr(k, v);
                if (k === "statusFetch.joining") Deferred.doneUnsafe(targetEntered, Effect.void);
              };
              const end = span.end.bind(span);
              span.end = (t, exit) => {
                waiterSucceeded = Exit.isSuccess(exit);
                end(t, exit);
              };
            }
            return span;
          },
        });
        yield* Effect.gen(function* () {
          const pending = yield* Effect.forEach(blockers, (b) =>
            driver.statusDetailsRemote(b).pipe(Effect.forkChild),
          );
          yield* Deferred.await(blockersStarted);
          const status = yield* driver
            .statusDetailsRemote(cwd)
            .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(targetEntered);
          if (mode === "pulled") {
            assert.equal((yield* driver.pullCurrentBranch(cwd)).status, "pulled");
            assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
            assert.isTrue(waiterSucceeded);
            assert.equal((yield* Fiber.join(status)).behindCount, 0);
            assert.equal(targetFetches, 0);
            yield* Deferred.succeed(release, undefined);
            yield* Effect.forEach(pending, Fiber.join, { discard: true });
            return;
          }
          if (mode === "interrupted") {
            const pull = yield* driver.pullCurrentBranch(cwd).pipe(Effect.forkChild);
            yield* Deferred.await(pullBeforeFetch);
            yield* Fiber.interrupt(pull);
            const exit = yield* Fiber.await(pull);
            assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
          } else if (mode === "upstream-only") {
            assert.equal((yield* driver.pullCurrentBranch(cwd)).status, "pulled");
            yield* (yield* FileSystem.FileSystem).remove(
              `${cwd}/.git/refs/remotes/origin/other.lock`,
            );
          } else {
            assert.equal(
              (yield* Effect.flip(driver.pullCurrentBranch(cwd))).operation,
              "GitVcsDriver.pullCurrentBranch.pull",
            );
          }
          assert.equal(targetFetches, 0);
          yield* Deferred.succeed(release, undefined);
          yield* Deferred.await(targetFetchStarted);
          assert.isTrue((yield* Fiber.join(status)).isRepo && waiterSucceeded);
          assert.deepEqual([targetFetches, targetFetchExitCode], [1, 0]);
          if (mode === "upstream-only")
            assert.equal(yield* git(cwd, ["rev-parse", "refs/remotes/origin/other"]), remoteHead);
          yield* Effect.forEach(pending, Fiber.join, { discard: true });
        }).pipe(
          Effect.ensuring(
            Effect.all([
              Deferred.succeed(release, undefined),
              Deferred.succeed(releasePull, undefined),
            ]),
          ),
        );
      }),
    ).pipe(Effect.provide(layerTest));

  it.effect.each(["pulled", "diverged", "interrupted", "upstream-only"] as const)(
    "handles claimed status fetch when Pull is %s",
    runWithClaimedStatusFetch,
  );

  it.effect("waits for a running status fetch before starting Pull without scanning the tree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { cwd, remoteHead } = yield* cloneBehindRemote();
        const targetPath = NodeFS.realpathSync.native(cwd);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const [fetchStarted, releaseFetch, pullResolvedCommonDir, pullStarted] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const events: string[] = [];
        const pullArgs: Array<ReadonlyArray<string>> = [];
        const driver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command)) return yield* delegate.spawn(command);
              const target = NodeFS.realpathSync.native(String(command.options.cwd)) === targetPath;
              if (target && (yield* Deferred.isDone(pullResolvedCommonDir)))
                pullArgs.push(command.args.map(String));
              if (target && command.args.includes("pull")) {
                events.push("pull-spawn");
                yield* Deferred.succeed(pullStarted, undefined);
              }
              const handle = yield* delegate.spawn(command);
              if (target && command.args.includes("fetch")) {
                yield* Deferred.succeed(fetchStarted, undefined);
                yield* Deferred.await(releaseFetch);
                yield* handle.exitCode;
                events.push("fetch-exit");
              }
              return handle;
            }),
          ),
        );
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (options.name === "resolveGitCommonDir") {
              const end = span.end.bind(span);
              span.end = (t, exit) => {
                end(t, exit);
                Deferred.doneUnsafe(pullResolvedCommonDir, Effect.void);
              };
            }
            return span;
          },
        });
        yield* Effect.gen(function* () {
          yield* driver.statusDetailsRemote(cwd).pipe(Effect.forkChild);
          yield* Deferred.await(fetchStarted);
          const pull = yield* driver
            .pullCurrentBranch(cwd)
            .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));
          yield* Deferred.await(pullResolvedCommonDir);
          assert.isFalse(yield* Deferred.isDone(pullStarted));
          yield* Deferred.succeed(releaseFetch, undefined);
          assert.equal((yield* Fiber.join(pull)).status, "pulled");
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
          assert.deepEqual(events, ["fetch-exit", "fetch-exit", "pull-spawn"]);
          assert.deepEqual(
            pullArgs.filter((a) => a.includes("status") || a.includes("--numstat")),
            [],
          );
        }).pipe(Effect.ensuring(Deferred.succeed(releaseFetch, undefined)));
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("pulls with missing tracking ref, unrelated lock, and oversized stdout", () =>
    Effect.gen(function* () {
      const { cwd, updater, initialBranch, remoteHead, fs } = yield* cloneBehindRemote();
      yield* git(cwd, ["update-ref", "-d", `refs/remotes/origin/${initialBranch}`]);
      yield* git(cwd, ["tag", initialBranch]);
      yield* git(updater, ["push", "origin", "HEAD:refs/heads/other"]);
      const lock = ".git/refs/remotes/origin/other.lock";
      yield* writeTextFile(cwd, lock, "");
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const padding = new Uint8Array(1_000_001).fill(0x20);
      const driver = yield* makeDriverWithSpawner(
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(command);
            return ChildProcess.isStandardCommand(command) &&
              command.args.includes("pull") &&
              command.args.includes("--ff-only")
              ? ChildProcessSpawner.makeHandle({
                  ...handle,
                  stdout: Stream.concat(handle.stdout, Stream.make(padding)),
                })
              : handle;
          }),
        ),
      );
      assert.deepEqual(yield* driver.pullCurrentBranch(cwd), {
        status: "pulled",
        refName: initialBranch,
        upstreamRef: `origin/${initialBranch}`,
      });
      assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
      assert.isTrue(yield* fs.exists(`${cwd}/${lock}`));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("disables fsmonitor and untracked cache for branch refresh status", () =>
    Effect.gen(function* () {
      const { cwd, initialBranch, remoteHead } = yield* cloneBehindRemote();
      yield* git(cwd, ["fetch", "origin", initialBranch]);
      yield* writeTextFile(cwd, "untracked.txt", "local work");
      const { driver, spawnedArgs } = yield* makeSpyDriver();
      assert.isFalse(
        (yield* driver.refreshCheckedOutBranch({ cwd, targetCommit: remoteHead })).moved,
      );
      assert.deepEqual(
        spawnedArgs.filter((a) => a.includes("status")),
        [
          [
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
            "status",
            "--porcelain",
          ],
        ],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["pull", "read-tree"] as const)(
    "lets a slow %s checkout finish past 30 seconds",
    (subcommand) =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { cwd, remoteHead } = yield* cloneBehindRemote();
        yield* git(cwd, ["fetch", "origin"]);
        const [started, release] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const driver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const handle = yield* delegate.spawn(command);
              if (!ChildProcess.isStandardCommand(command) || command.args[0] !== subcommand)
                return handle;
              yield* Deferred.succeed(started, undefined);
              return ChildProcessSpawner.makeHandle({
                ...handle,
                exitCode: Deferred.await(release).pipe(Effect.andThen(handle.exitCode)),
              });
            }),
          ),
        );
        const moving = yield* (
          subcommand === "pull"
            ? Effect.asVoid(driver.pullCurrentBranch(cwd))
            : Effect.asVoid(driver.refreshCheckedOutBranch({ cwd, targetCommit: remoteHead }))
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        yield* TestClock.adjust("60 seconds");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(moving);
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), remoteHead);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["before", "during"] as const)(
    "moves only the expected branch when another is switched in %s refresh",
    (when) =>
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const { cwd, initialBranch, remoteHead, driver: external } = yield* cloneBehindRemote();
        yield* git(cwd, ["fetch", "origin"]);
        const originalHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["branch", "separate-work"]);
        const [started, release] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const driver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const handle = yield* delegate.spawn(command);
              if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "read-tree")
                return handle;
              yield* Deferred.succeed(started, undefined);
              return ChildProcessSpawner.makeHandle({
                ...handle,
                exitCode: Deferred.await(release).pipe(Effect.andThen(handle.exitCode)),
              });
            }),
          ),
        );
        const switchCmd = external.execute({
          operation: "GitVcsDriver.test.switch",
          cwd,
          args: ["switch", "separate-work"],
          allowNonZeroExit: true,
          timeoutMs: 10_000,
        });
        if (when === "before") yield* switchCmd;
        const moving = yield* driver
          .refreshCheckedOutBranch({ cwd, branch: initialBranch, targetCommit: remoteHead })
          .pipe(Effect.forkChild({ startImmediately: true }));
        if (when === "during") {
          yield* Deferred.await(started);
          assert.notEqual((yield* switchCmd).exitCode, 0);
        }
        yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.join(moving)).moved, when === "during");
        assert.equal(yield* git(cwd, ["rev-parse", "separate-work"]), originalHead);
        assert.equal(
          yield* git(cwd, ["rev-parse", initialBranch]),
          when === "during" ? remoteHead : originalHead,
        );
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "");
      }).pipe(Effect.provide(layerTest)),
  );
});

it.effect(
  "lists external worktrees and branches inside the ref refresh window and filters other worktrees",
  () =>
    Effect.gen(function* () {
      const { cwd, driver, path } = yield* makeRepo();
      const worktree = path.join(cwd, "another checkout");
      const movedWorktree = path.join(cwd, "moved checkout");
      yield* git(cwd, ["branch", "feature"]);
      yield* git(cwd, ["branch", "feature-free"]);
      const list = driver.listRefs({ cwd, refresh: true, query: "feature" });
      yield* list;
      yield* git(cwd, ["worktree", "add", worktree, "feature"]);
      assert.equal((yield* list).refs[0]?.worktreePath, worktree);
      const available = yield* driver.listRefs({
        cwd,
        query: "feature",
        excludeOtherWorktrees: true,
        limit: 1,
        refresh: true,
      });
      assert.deepEqual(
        available.refs.map((r) => r.name),
        ["feature-free"],
      );
      assert.isNull(available.nextCursor);
      yield* git(cwd, ["worktree", "move", worktree, movedWorktree]);
      assert.equal((yield* list).refs[0]?.worktreePath, movedWorktree);
      yield* git(cwd, ["worktree", "remove", movedWorktree]);
      assert.isNull((yield* list).refs[0]?.worktreePath);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
);

it.effect("lists only current working tree roots of the requested repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* makeTmpDir();
      const [checkout, metadata, bare, missing, prunable, unrelated, replaced] = [
        "checkout",
        "metadata",
        "bare",
        "missing",
        "prunable",
        "unrelated",
        "replaced",
      ].map((n) => path.join(root, n));
      const subdirectory = path.join(checkout!, "subdirectory");
      const adminDir = path.join(metadata!, "worktrees", "linked");
      for (const folder of [checkout!, bare!, prunable!, unrelated!, subdirectory, replaced!])
        yield* fs.makeDirectory(folder);
      yield* fs.makeDirectory(adminDir, { recursive: true });
      yield* fs.writeFileString(path.join(adminDir, "gitdir"), `${path.join(checkout!, ".git")}\n`);
      const driver = yield* makeDriverWithSpawner(
        ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command)) return Effect.die("expected Git command");
          if (command.args.includes("worktree")) {
            return Effect.succeed(
              makeSuccessfulHandle(
                [
                  `worktree ${bare}\0bare`,
                  `worktree ${metadata}\0HEAD deadbeef`,
                  `worktree ${missing}\0locked`,
                  `worktree ${prunable}\0prunable reason`,
                  `worktree ${unrelated}\0HEAD deadbeef`,
                  `worktree ${subdirectory}\0HEAD deadbeef`,
                  `worktree ${replaced}\0HEAD deadbeef\0locked`,
                  `worktree ${checkout}\0detached`,
                ].join("\0\0") + "\0\0",
              ),
            );
          }
          if (command.args.includes("--git-common-dir"))
            return Effect.succeed(
              makeSuccessfulHandle(
                command.options.cwd === unrelated ? `${unrelated}\n` : `${metadata}\n`,
              ),
            );
          if (command.args.includes("--show-toplevel"))
            return Effect.succeed(
              makeSuccessfulHandle(
                `${command.options.cwd === metadata}\ntrue\n${command.options.cwd === subdirectory ? checkout : command.options.cwd}\n`,
              ),
            );
          if (command.args.includes("--absolute-git-dir"))
            return Effect.succeed(makeSuccessfulHandle(`${adminDir}\n`));
          return Effect.die("unexpected Git command");
        }),
      );
      assert.deepEqual(yield* driver.listWorktreePaths(checkout!), [checkout!]);
    }),
  ).pipe(Effect.provide(layerBase)),
);

it.effect.each([
  {
    name: "HTTPS credentials",
    stderr: "fatal: Authentication failed for",
    expected: "could not authenticate",
    attempts: 1,
  },
  {
    name: "reference lock",
    stderr: "error: cannot lock ref 'refs/remotes/origin/main': is at abc but expected def",
    expected: "could not update a local reference",
    attempts: 2,
  },
  {
    name: "broken local ref",
    stderr: "fatal: bad object refs/remotes/origin/dev 2",
    expected: "broken local ref",
    attempts: 1,
  },
  {
    name: "unknown failure",
    stderr: "fatal: unexpected remote failure",
    expected: "git fetch origin failed",
    attempts: 1,
  },
] as const)("reports $name during fetch without retaining remote output", (scenario) =>
  Effect.gen(function* () {
    const secret = "secret-fetch-token";
    const stderr = `${scenario.stderr}\nhttps://user:${secret}@example.com/private?token=${secret}`;
    const attempts = yield* Ref.make(0);
    const driver = yield* makeDriverWithSpawner(
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command))
            return yield* Effect.die("expected Git command");
          if (command.args[0] !== "fetch") return makeNonRepositoryHandle();
          assert.deepEqual(command.args, ["fetch", "--quiet", "--", "origin"]);
          assert.deepInclude(command.options.env, { LANGUAGE: "C", GIT_TERMINAL_PROMPT: "0" });
          yield* Ref.update(attempts, (c) => c + 1);
          return makeGitHandle({ exitCode: 128, stdout: secret, stderr });
        }),
      ),
    );
    const error = yield* driver
      .fetchRemote({ cwd: yield* makeTmpDir(), remoteName: "origin" })
      .pipe(Effect.flip);
    assert.include(error.detail, scenario.expected);
    assert.notInclude(error.message, secret);
    assert.notInclude(yield* encodeGitCommandError(error), secret);
    assert.notProperty(error, "stderr");
    assert.notProperty(error, "args");
    assert.equal(yield* Ref.get(attempts), scenario.attempts);
  }).pipe(Effect.provide(layerBase)),
);

it.effect("retries a fetch that lost a ref update to another Git process", () =>
  Effect.gen(function* () {
    const attempts = yield* Ref.make(0);
    const driver = yield* makeDriverWithSpawner(
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command))
            return yield* Effect.die("expected Git command");
          if (command.args[0] !== "fetch") return makeNonRepositoryHandle();
          return (yield* Ref.updateAndGet(attempts, (c) => c + 1)) > 1
            ? makeSuccessfulHandle("")
            : makeFailedHandle(
                "error: fetching ref refs/remotes/origin/main failed: incorrect old value provided",
              );
        }),
      ),
    );
    yield* driver.fetchRemote({ cwd: yield* makeTmpDir(), remoteName: "origin", refName: "main" });
    assert.equal(yield* Ref.get(attempts), 2);
  }).pipe(Effect.provide(layerBase)),
);

it.effect.each([
  {
    name: "machine Git config",
    trustedConfig: [
      "system",
      "core.sshcommand",
      "global",
      'core.sshcommand\nowner-ssh -F "owner config"',
      "global",
      "ssh.variant\nssh",
    ],
    legacy: "legacy-ssh",
    expected: ['owner-ssh -F "owner config"', "ssh"],
  },
  {
    name: "legacy SSH path",
    trustedConfig: [],
    legacy: "ssh directory/client",
    expected: ["'ssh directory/client'", "auto"],
  },
  {
    name: "valueless SSH setting",
    trustedConfig: ["global", "core.sshcommand\nconfigured-ssh", "command", "core.sshcommand"],
    legacy: undefined,
    expected: null,
  },
])("uses $name for background fetch and remote HEAD refresh", (scenario) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { cwd, initialBranch } = yield* makeRepo();
      yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repository"]);
      yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
      yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const networkCommands: Array<ChildProcess.StandardCommand> = [];
      const driver = yield* makeDriverWithSpawner(
        ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) {
            if (command.args.includes("--show-scope")) {
              return Effect.succeed(
                makeSuccessfulHandle(
                  [
                    ...scenario.trustedConfig,
                    "local",
                    "core.sshcommand\nlocal-ssh",
                    "worktree",
                    "ssh.variant\nplink",
                    "",
                  ].join("\0"),
                ),
              );
            }
            if (command.args.includes("set-head") || command.args.includes("fetch")) {
              networkCommands.push(command);
              return Effect.succeed(
                makeGitHandle(
                  command.args.includes("--dry-run") ? { stderr: "remote refs changed\n" } : {},
                ),
              );
            }
          }
          return delegate.spawn(command);
        }),
      );
      const hostEnv = yield* HostProcess.Environment;
      yield* driver.statusDetailsRemote(cwd).pipe(
        Effect.andThen(driver.fetchRemote({ cwd, remoteName: "origin" })),
        Effect.provideService(HostProcess.Environment, {
          ...hostEnv,
          GIT_SSH_COMMAND: undefined,
          GIT_SSH: scenario.legacy,
          GIT_SSH_VARIANT: undefined,
        }),
      );
      assert.deepEqual(
        networkCommands.map((c) => (c.args.includes("set-head") ? "set-head" : "fetch")),
        scenario.expected === null
          ? ["fetch", "set-head"]
          : ["fetch", "fetch", "set-head", "fetch", "set-head"],
      );
      if (scenario.expected !== null) {
        for (const cmd of networkCommands.slice(0, 3)) {
          assert.equal(cmd.options.env?.GIT_SSH_COMMAND, scenario.expected[0]);
          assert.equal(cmd.options.env?.GIT_SSH_VARIANT, scenario.expected[1]);
        }
      }
      for (const cmd of networkCommands.slice(-2)) {
        assert.isUndefined(cmd.options.env?.GIT_SSH_COMMAND);
        assert.isUndefined(cmd.options.env?.GIT_SSH_VARIANT);
      }
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "does not fetch for status when automatic fetch interval is zero and allows slow worktree checkout past 5m",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fetches: Array<ReadonlyArray<string>> = [];
        const driver = yield* makeGitVcsDriverCore().pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) => {
              if (ChildProcess.isStandardCommand(command) && command.args.includes("fetch"))
                fetches.push(command.args.map(String));
              return delegate.spawn(command);
            }),
          ),
          Effect.provideService(VcsAutomaticFetchInterval, Effect.succeed(Duration.zero)),
        );
        const { cwd, initialBranch } = yield* makeRepo();
        yield* addBareRemote(cwd, "origin", initialBranch);
        yield* driver.statusDetails(cwd);
        assert.equal(
          (yield* driver.statusDetailsRemote(cwd)).upstreamRef,
          `origin/${initialBranch}`,
        );
        assert.deepStrictEqual(fetches, []);

        const [started, finished] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const slowDriver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args.includes("worktree") &&
            !command.args.includes("-h")
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.as(
                    makeGitHandle({
                      exitCodeEffect: Deferred.await(finished).pipe(
                        Effect.as(ChildProcessSpawner.ExitCode(0)),
                      ),
                      stderrStream: Stream.encodeText(Stream.make("Updating files: 40% (1/2)\n")),
                    }),
                  ),
                )
              : Effect.succeed(makeSuccessfulHandle("")),
          ),
        );
        const worktreePath = (yield* Path.Path).join(yield* makeTmpDir(), "worktree");
        const creation = yield* slowDriver
          .createWorktree({
            cwd,
            refName: "main",
            newRefName: "che/slow-checkout",
            path: worktreePath,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("6 minutes");
        yield* Deferred.succeed(finished, undefined);
        assert.deepInclude((yield* Fiber.join(creation)).worktree, {
          path: worktreePath,
          refName: "che/slow-checkout",
        });
      }),
    ).pipe(Effect.provide(layerTest)),
);

describe("rejected git refs", () => {
  const remoteUrl = "https://user:token-123@git.example.invalid/org/secret-repo.git";
  const failedPush = `error: failed to push some refs to '${remoteUrl}'`;
  it.effect.each([
    {
      stderr: [
        `To ${remoteUrl}`,
        " ! [remote rejected] private-branch -> private-branch (workflow scope)",
        failedPush,
      ],
      reason: "push_rejected_by_remote" as const,
      detail: "The remote rejected the push.",
    },
    {
      stderr: [
        `To ${remoteUrl}`,
        " ! [rejected] private-branch -> private-branch (non-fast-forward)",
        failedPush,
      ],
      reason: "push_rejected_non_fast_forward" as const,
      detail: "Pull or rebase",
    },
  ])("names $reason without quoting stderr", ({ stderr, reason, detail }) =>
    Effect.gen(function* () {
      const driver = yield* makeDriverWithSpawner(
        ChildProcessSpawner.make(() => Effect.succeed(makeFailedHandle(stderr.join("\n")))),
      );
      const error = yield* driver
        .execute({ operation: "test.rejectedRef", cwd: "/repo", args: ["push", "origin", "HEAD"] })
        .pipe(Effect.flip);
      assert.deepInclude(error, { reason });
      assert.include(error.detail, detail);
      for (const secret of ["token-123", "secret-repo", "private-branch", "workflow scope"])
        assert.notInclude(error.message, secret);
    }).pipe(Effect.provide(layerBase)),
  );
});

it.layer(layerTest)("GitVcsDriver core integration", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "kills a timed-out git command that ignores SIGTERM",
    () =>
      Effect.gen(function* () {
        const { cwd, driver, fs, path } = yield* makeRepo();
        const markerPath = path.join(yield* makeTmpDir(), "outlived-timeout");
        const trapped = yield* Deferred.make<void>();
        const command = yield* driver
          .execute({
            operation: "GitVcsDriver.test.ignoresSigterm",
            cwd,
            args: [
              "-c",
              `alias.hang=!trap '' TERM; echo trapped; sleep 3; touch '${markerPath}'`,
              "hang",
            ],
            progress: {
              onStdoutLine: (line) =>
                line === "trapped" ? Deferred.succeed(trapped, undefined) : Effect.void,
            },
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(trapped);
        yield* Fiber.interrupt(command);
        assert.isFalse(yield* fs.exists(markerPath));
      }),
  );

  describe("structured errors", () => {
    it.effect("redacts args/stderr, names missing repo/ref, and recovers missing cwd", () =>
      Effect.gen(function* () {
        const { cwd, driver, path } = yield* makeRepo();
        const secret = "secret-token-value";
        const redacted = yield* driver
          .execute({
            operation: "test.redacted",
            cwd,
            args: ["status", `--unknown-option=${secret}`],
          })
          .pipe(Effect.flip);
        assert.notInclude(redacted.detail, secret);
        assert.notProperty(redacted, "args");
        assert.notProperty(redacted, "stderr");

        const missingRepo = yield* makeTmpDir();
        const notRepo = yield* driver
          .execute({
            operation: "test.notRepo",
            cwd: missingRepo,
            args: ["rev-parse", "HEAD"],
            env: { LC_ALL: "C" },
          })
          .pipe(Effect.flip);
        assert.equal(notRepo.reason, "not_a_repository");

        const refErr = yield* driver
          .createWorktree({
            cwd,
            refName: "private/deleted-base",
            newRefName: "che/new-thread",
            path: path.join(cwd, "worktree"),
          })
          .pipe(Effect.flip);
        assert.deepInclude(refErr, { reason: "ref_not_found", detail: "git branch failed" });
        assert.notInclude(yield* encodeGitCommandError(refErr), "private/deleted-base");

        const missingCwd = path.join(yield* makeTmpDir(), "missing");
        const [localStatus, remoteStatus, refs] = yield* Effect.all([
          driver.statusDetails(missingCwd),
          driver.statusDetailsRemote(missingCwd, { refreshUpstream: false }),
          driver.listRefs({ cwd: missingCwd }),
        ]);
        assert.deepEqual(
          [localStatus.isRepo, remoteStatus.isRepo, refs.isRepo, refs.refs],
          [false, false, false, []],
        );
      }),
    );

    it.effect("lets a slow remote branch checkout finish without blocking config writes", () =>
      Effect.gen(function* () {
        const { cwd } = yield* makeRepo();
        yield* addBareRemote(cwd);
        yield* git(cwd, ["push", "origin", "HEAD:refs/heads/feature"]);
        yield* git(cwd, ["fetch", "origin"]);
        const [started, release] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const driver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              const handle = yield* delegate.spawn(command);
              if (!ChildProcess.isStandardCommand(command) || command.args[0] !== "checkout")
                return handle;
              yield* Deferred.succeed(started, undefined);
              return ChildProcessSpawner.makeHandle({
                ...handle,
                exitCode: Deferred.await(release).pipe(Effect.andThen(handle.exitCode)),
              });
            }),
          ),
        );
        const switching = yield* driver
          .switchRef({ cwd, refName: "origin/feature" })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(started);
        yield* TestClock.adjust("60 seconds");
        yield* driver.createRef({ cwd, refName: "other" });
        yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.join(switching)).refName, "feature");
        assert.equal(
          yield* git(cwd, ["rev-parse", "--abbrev-ref", "feature@{upstream}"]),
          "origin/feature",
        );
      }),
    );

    it.effect.each([
      {
        sshMessage: "git@example.invalid: Permission denied (publickey).",
        expectedReason: "authentication_failed" as const,
      },
      {
        sshMessage: "Host key verification failed.",
        expectedReason: "host_key_unverified" as const,
      },
    ])(
      "names $expectedReason rather than an unreachable remote",
      ({ sshMessage, expectedReason }) =>
        Effect.gen(function* () {
          const { cwd, driver, path } = yield* makeRepo();
          const parent = path.dirname(cwd);
          yield* git(cwd, ["remote", "add", "origin", "git@example.invalid:owner/repo.git"]);
          const fakeSsh = path.join(parent, "fake-ssh");
          yield* writeExecutableScript(
            parent,
            "fake-ssh",
            `#!/bin/sh\necho "${sshMessage}" >&2\nexit 255\n`,
          );
          const error = yield* driver
            .execute({
              operation: "test.sshRefusal",
              cwd,
              args: ["fetch", "origin"],
              env: {
                LC_ALL: "C",
                GIT_SSH_COMMAND: `sh '${fakeSsh.replaceAll("\\", "/").replaceAll("'", "'\\''")}'`,
              },
            })
            .pipe(Effect.flip);
          assert.equal(error.reason, expectedReason);
        }),
    );
  });

  describe("review diff previews", () => {
    const makePatchRaceDriver = Effect.fnUntraced(function* () {
      const race: {
        current:
          | { readonly before: Effect.Effect<void>; readonly after: Effect.Effect<void> }
          | undefined;
      } = { current: undefined };
      const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
      const driver = yield* makeDriverWithSpawner(
        ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            const hooks =
              ChildProcess.isStandardCommand(command) && command.args.includes("--patch")
                ? race.current
                : undefined;
            if (!hooks) return yield* delegate.spawn(command);
            yield* hooks.before;
            const handle = yield* delegate.spawn(command);
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(Effect.tap(() => hooks.after)),
            });
          }),
        ),
      );
      return { driver, race };
    });

    it.effect("diffs a root commit against the empty tree but rejects a shallow boundary", () =>
      Effect.gen(function* () {
        const { cwd: upstream, driver } = yield* makeRepo();
        const emptyDir = yield* makeTmpDir("git-vcs-driver-empty-");
        yield* writeTextFile(emptyDir, "empty", "");
        const emptyFile = NodePath.join(emptyDir, "empty");
        const emptyTree = yield* git(upstream, ["hash-object", "-t", "tree", emptyFile]);
        const root = yield* git(upstream, ["rev-parse", "HEAD"]);
        const rootSource = (yield* driver.getReviewDiffPreview({ cwd: upstream, commitSha: root }))
          .sources[0]!;
        assert.equal(rootSource.baseRef, emptyTree);
        assert.include(rootSource.diff, "+# test");
        assert.isTrue(
          (yield* driver.getReviewDiffPreview({
            cwd: upstream,
            commitSha: root,
            metadataOnly: true,
          })).sources[0]!.patchesDeferred,
        );
        yield* writeTextFile(upstream, "README.md", "# boundary\n");
        yield* git(upstream, ["commit", "-am", "boundary"]);
        const sha = yield* git(upstream, ["rev-parse", "HEAD"]);
        const cwd = yield* makeTmpDir();
        yield* git(upstream, ["clone", "--depth=1", NodeURL.pathToFileURL(upstream).href, cwd], {
          GIT_CONFIG_GLOBAL: emptyFile,
          GIT_CONFIG_NOSYSTEM: "1",
        });
        for (const req of [
          driver.getReviewDiffPreview({ cwd, commitSha: sha }),
          driver.getReviewDiffFileContents(
            makeContentsInput(cwd, {
              sourceKind: "commit",
              changeType: "new",
              headRef: sha,
              baseRef: emptyTree,
            }),
          ),
        ]) {
          assert.include(
            (yield* Effect.asVoid<unknown, GitCommandError, never>(req).pipe(Effect.flip)).detail,
            "parent",
          );
        }
      }),
    );

    it.effect(
      "lists at most 100 branch commits newest first and previews merge commits against first parent",
      () =>
        Effect.gen(function* () {
          const { cwd, initialBranch, driver } = yield* makeRepo();
          yield* git(cwd, ["checkout", "-b", "feature/commits"]);
          const parent = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* gitWithStdin(
            cwd,
            ["fast-import", "--quiet"],
            Array.from(
              { length: 102 },
              (_, i) =>
                `commit refs/heads/feature/commits\ncommitter Test <test@test.com> ${1_700_000_000 + i} +0000\ndata ${`feature ${i}`.length}\nfeature ${i}\n${i === 0 ? `from ${parent}\n` : ""}`,
            ).join(""),
          );
          const listed = yield* driver.getReviewBranchCommits({ cwd, baseRef: initialBranch });
          assert.deepEqual(
            [
              listed.truncated,
              listed.commits.length,
              listed.commits[0]?.subject,
              listed.commits[99]?.subject,
            ],
            [true, 100, "feature 101", "feature 2"],
          );

          yield* git(cwd, ["checkout", "-b", "feature/side", initialBranch]);
          yield* commitFiles(cwd, { "README.md": "# side commit\n" }, "side change");
          yield* git(cwd, ["checkout", "-b", "feature/merge", initialBranch]);
          yield* commitFiles(cwd, { "feature.txt": "feature\n" }, "feature change");
          const firstParent = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["merge", "--no-ff", "--no-edit", "feature/side"]);
          const mergeSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          const source = (yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            commitSha: mergeSha,
          })).sources.find((c) => c.kind === "commit")!;
          assert.deepEqual(
            [source.baseRef, source.files?.map((f) => f.path)],
            [firstParent, ["README.md"]],
          );
          assert.deepStrictEqual(
            yield* driver.getReviewDiffFileContents(
              makeContentsInput(cwd, {
                sourceKind: "commit",
                baseRef: source.baseRef,
                headRef: source.headRef,
              }),
            ),
            { oldContents: "# test\n", newContents: "# side commit\n" },
          );
        }),
    );

    it.effect("loads nested relative files and survives untracked budget overflow or failure", () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
        yield* git(cwd, ["checkout", "-b", "feature/nested"]);
        yield* commitFiles(cwd, { "nested/tracked.txt": "committed\n" }, "nested", ["."]);
        yield* writeTextFile(cwd, "nested/tracked.txt", "changed\n");
        yield* writeTextFile(cwd, "untracked.txt", "new\n");
        const nestedCwd = path.join(cwd, "nested");
        const preview = yield* driver.getReviewDiffPreview({
          cwd: nestedCwd,
          baseRef: initialBranch,
        });
        assert.deepStrictEqual(
          preview.sources
            .find((s) => s.kind === "working-tree")!
            .files!.map((f) => f.path)
            .toSorted(),
          ["nested/tracked.txt", "untracked.txt"],
        );
        if (symlinksSupported) {
          const alias = path.join(yield* makeTmpDir(), "alias");
          yield* fs.symlink(nestedCwd, alias);
          assert.deepStrictEqual(
            (yield* driver.getReviewDiffPreview({ cwd: alias, baseRef: initialBranch })).sources
              .find((s) => s.kind === "working-tree")!
              .files!.map((f) => f.path)
              .toSorted(),
            ["nested/tracked.txt", "untracked.txt"],
          );
        }

        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const untrackedDriver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args[0] === "ls-files" &&
            command.args.includes("--others")
              ? Effect.succeed(makeNonRepositoryHandle())
              : delegate.spawn(command),
          ),
        );
        const fallback = (yield* untrackedDriver.getReviewDiffPreview({
          cwd,
          metadataOnly: true,
        })).sources.find((e) => e.kind === "working-tree")!;
        assert.isTrue(fallback.truncated && fallback.diff.includes("+changed"));
      }),
    );

    it.effect.each(["signal", "taskkill"] as const)(
      "reads only a stopped bounded patch when untracked files exceed budget (%s)",
      (killedExit) =>
        Effect.gen(function* () {
          const { cwd } = yield* makeRepo();
          yield* writeTextFile(cwd, "README.md", "# tracked change\n");
          const untracked = Array.from({ length: 5001 }, (_, i) => `u-${i}.txt\0`).join("");
          const chunk = new TextEncoder().encode(`+${"x".repeat(1023)}`);
          let emitted = 0;
          let killed = false;
          let numstatReads = 0;
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const driver = yield* makeDriverWithSpawner(
            ChildProcessSpawner.make((command) => {
              if (ChildProcess.isStandardCommand(command)) {
                if (command.args.includes("--numstat")) numstatReads++;
                if (command.args.includes("ls-files") && command.args.includes("--others"))
                  return Effect.succeed(makeSuccessfulHandle(untracked));
                if (command.args.includes("--patch")) {
                  return Effect.succeed(
                    makeGitHandle({
                      exitCodeEffect: Effect.suspend(() =>
                        killed && killedExit === "taskkill"
                          ? Effect.succeed(ChildProcessSpawner.ExitCode(1))
                          : killed
                            ? Effect.fail(
                                PlatformError.systemError({
                                  _tag: "Unknown",
                                  module: "ChildProcess",
                                  method: "exitCode",
                                }),
                              )
                            : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                      ),
                      kill: () =>
                        Effect.sync(() => {
                          killed = true;
                        }),
                      stdoutStream: Stream.fromEffectRepeat(
                        Effect.sync(() => {
                          emitted++;
                          return chunk;
                        }),
                      ).pipe(Stream.takeWhile(() => !killed && emitted <= 1024)),
                    }),
                  );
                }
              }
              return delegate.spawn(command);
            }),
          );
          const source = (yield* driver.getReviewDiffPreview({
            cwd,
            metadataOnly: true,
            sourceKind: "working-tree",
          })).sources[0]!;
          assert.isTrue(source.truncated && killed && numstatReads === 0 && emitted < 1024);
          assert.isAtMost(source.diff.length, 120_064);
        }),
    );

    it.effect(
      "returns incomplete tracked preview while untracked discovery is held and supports completionDelta",
      () =>
        Effect.gen(function* () {
          const { cwd, driver, fs, path } = yield* makeRepo();
          yield* writeTextFile(cwd, "README.md", "changed\n");
          const tracked1 = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          assert.isTrue(tracked1.incomplete && Boolean(tracked1.completionToken));
          assert.equal(
            (yield* driver.getReviewDiffPreview({
              cwd,
              sourceKind: "working-tree",
              metadataOnly: true,
              completionToken: tracked1.completionToken!,
              completionDelta: true,
            })).completionMode,
            "unchanged",
          );

          yield* writeTextFile(cwd, "untracked.txt", "new line\n");
          const tracked2 = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          const appended = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: tracked2.completionToken!,
            completionDelta: true,
          });
          assert.equal(appended.completionMode, "append-files");
          assert.deepStrictEqual(
            appended.sources[0]!.files?.map((f) => f.path),
            ["untracked.txt"],
          );

          yield* commitFiles(cwd, { "origin.txt": "1\n2\n3\n4\n" }, "origin");
          yield* fs.remove(path.join(cwd, "origin.txt"));
          yield* writeTextFile(cwd, "renamed.txt", "1\n2\n3\n4\n");
          const tracked3 = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            trackedOnly: true,
            metadataOnly: true,
          });
          const fallback = yield* driver.getReviewDiffPreview({
            cwd,
            sourceKind: "working-tree",
            metadataOnly: true,
            completionToken: tracked3.completionToken!,
            completionDelta: true,
          });
          assert.isUndefined(fallback.completionMode);
          assert.isTrue(
            fallback.sources[0]!.files?.some(
              (f) => f.path === "renamed.txt" && f.previousPath === "origin.txt",
            ),
          );
        }),
    );

    it.effect(
      "attaches stable fingerprints, omits them on races/clean-filters/worktree-gitlinks, and preserves commit gitlinks",
      () =>
        withGitFileProtocol(
          Effect.gen(function* () {
            const { cwd, driver: gitDriver, fs } = yield* makeRepo();
            yield* commitFiles(cwd, { "a.txt": "base\n" }, "Add a");
            yield* writeTextFile(cwd, "a.txt", "111\n");
            const write = (rel: string, text: string) =>
              fs.writeFileString(NodePath.join(cwd, rel), text).pipe(Effect.orDie);
            const { driver, race } = yield* makePatchRaceDriver();
            const readFp = (rel: string) =>
              driver
                .getReviewDiffPreview({
                  cwd,
                  sourceKind: "working-tree",
                  metadataOnly: true,
                  includeFileFingerprints: true,
                })
                .pipe(
                  Effect.map((p) => p.sources[0]!.files?.find((f) => f.path === rel)?.fingerprint),
                );
            const readPatch = () =>
              driver
                .getReviewDiffPreview({
                  cwd,
                  includeFileFingerprints: true,
                  file: {
                    sourceKind: "working-tree",
                    path: "a.txt",
                    previousPath: null,
                    changeType: "change",
                  },
                })
                .pipe(
                  Effect.map((r) => ({
                    diff: r.sources[0]!.diff,
                    fingerprint: r.sources[0]!.files?.[0]?.fingerprint,
                  })),
                );
            const aFirst = yield* readFp("a.txt");
            assert.isDefined(aFirst);
            assert.equal((yield* readPatch()).fingerprint, aFirst);
            race.current = { before: write("a.txt", "BBB\n"), after: write("a.txt", "111\n") };
            assert.isUndefined((yield* readPatch()).fingerprint);
            race.current = { before: write(".gitattributes", "a.txt -diff\n"), after: Effect.void };
            assert.isUndefined((yield* readPatch()).fingerprint);
            race.current = undefined;
            yield* fs.remove(NodePath.join(cwd, ".gitattributes"));

            const { cwd: subRepo } = yield* makeRepo("git-sub-fp-");
            yield* commitFiles(subRepo, { "sub.txt": "v1\n" }, "v1");
            yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(subRepo).href, "sub"]);
            yield* git(cwd, ["commit", "-m", "Add sub"]);
            const subPath = NodePath.join(cwd, "sub");
            yield* git(subPath, ["config", "user.email", "t@t.com"]);
            yield* git(subPath, ["config", "user.name", "T"]);
            yield* commitFiles(subPath, { "sub.txt": "v2\n" }, "v2");
            yield* git(cwd, ["add", "sub"]);
            assert.isUndefined(yield* readFp("sub"));
            yield* git(cwd, ["commit", "-m", "Bump sub"]);
            const commitSub = (yield* gitDriver.getReviewDiffPreview({
              cwd,
              commitSha: yield* git(cwd, ["rev-parse", "HEAD"]),
              metadataOnly: true,
              includeFileFingerprints: true,
            })).sources[0]!.files?.find((f) => f.path === "sub");
            assert.match(commitSub?.fingerprint ?? "", /^160000:160000:/);
          }),
        ),
    );

    it.effect(
      "preserves patch format, binary PDFs, sparse untracked, split/racy indexes, large stats, and special paths",
      () =>
        Effect.gen(function* () {
          const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
          yield* git(cwd, ["config", "diff.noprefix", "true"]);
          yield* git(cwd, ["config", "diff.mnemonicPrefix", "true"]);
          yield* git(cwd, ["checkout", "-b", "feature/paths"]);
          yield* commitFiles(
            cwd,
            { "before.ts": "1\n2\n3\n4\n5\n", "mode-only.sh": "echo\n", "removed.txt": "r\n" },
            "base",
          );
          yield* git(cwd, ["mv", "README.md", "renamed.md"]);
          yield* git(cwd, ["rm", "removed.txt"]);
          yield* writeTextFile(cwd, "[literal].txt", "lit\n");
          yield* writeTextFile(cwd, "binary.dat", "bin\0dat");
          yield* git(cwd, ["add", "."]);
          yield* git(cwd, ["update-index", "--chmod=+x", "mode-only.sh"]);
          yield* git(cwd, ["commit", "-m", "paths"]);
          const branch = (yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
            ignoreWhitespace: false,
          })).sources.find((s) => s.kind === "branch-range")!;
          assert.include(branch.diff, "diff --git a/README.md b/renamed.md");
          assert.include(branch.diff, "new file mode 100755");
          const request = yield* decodeReviewDiffPreviewInput({
            cwd,
            baseRef: initialBranch,
            mergeBase: branch.mergeBase!,
            file: { path: "[literal].txt", previousPath: null, sourceKind: "branch-range" },
          });
          assert.deepStrictEqual(
            (yield* driver.getReviewDiffPreview(request)).sources
              .find((s) => s.kind === "branch-range")!
              .files?.map((f) => f.path),
            ["[literal].txt"],
          );

          const pdfHeader = "%PDF-1.4\n" + "1 0 obj << /Type /Catalog >> endobj\n".repeat(250);
          yield* fs.writeFile(
            path.join(cwd, "doc.pdf"),
            new Uint8Array([
              ...new TextEncoder().encode(pdfHeader),
              ...new Uint8Array(4000).map((_, i) => (i % 40 === 39 ? 10 : i % 7)),
            ]),
          );
          assert.deepStrictEqual(
            (yield* driver.getReviewDiffPreview({ cwd })).sources
              .find((s) => s.kind === "working-tree")!
              .files?.map((f) => [f.path, f.additions, f.deletions]),
            [["doc.pdf", 0, 0]],
          );
          yield* fs.remove(path.join(cwd, "doc.pdf"));

          yield* git(cwd, ["config", "core.splitIndex", "true"]);
          yield* git(cwd, ["update-index", "--split-index"]);
          const indexHashBefore = yield* git(cwd, [
            "hash-object",
            yield* git(cwd, ["rev-parse", "--git-path", "index"]),
          ]);
          yield* fs.rename(path.join(cwd, "before.ts"), path.join(cwd, "after.ts"));
          yield* writeTextFile(cwd, "after.ts", "1\n2\nTHREE\n4\n5\n");
          const wt = (yield* driver.getReviewDiffPreview({ cwd })).sources.find(
            (s) => s.kind === "working-tree",
          )!;
          assert.deepStrictEqual(wt.files, [
            {
              path: "after.ts",
              previousPath: "before.ts",
              changeType: "rename-changed",
              additions: 1,
              deletions: 1,
            },
          ]);
          assert.strictEqual(
            yield* git(cwd, ["hash-object", yield* git(cwd, ["rev-parse", "--git-path", "index"])]),
            indexHashBefore,
          );
        }),
    );

    it.effect(
      "keeps complete stats beyond combined patch limit and handles racy/unborn/nested/encoding cases",
      () =>
        Effect.gen(function* () {
          const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
          const large = "a long line of changed content for the diff preview\n".repeat(4000);
          yield* git(cwd, ["checkout", "-b", "feature/large"]);
          yield* commitFiles(cwd, { "a-large.txt": large, "z-last.txt": "last\n" }, "large", ["."]);
          const branch = (yield* driver.getReviewDiffPreview({
            cwd,
            baseRef: initialBranch,
          })).sources.find((s) => s.kind === "branch-range")!;
          assert.isTrue(branch.truncated);
          assert.deepStrictEqual(
            branch.files?.map((f) => [f.path, f.additions]),
            [
              ["a-large.txt", 4000],
              ["z-last.txt", 1],
            ],
          );
          assert.isTrue(
            (yield* driver.getReviewDiffPreview({
              cwd,
              baseRef: initialBranch,
              sourceKind: "branch-range",
              metadataOnly: true,
            })).sources[0]!.patchesDeferred,
          );

          const unborn = yield* makeTmpDir();
          yield* git(unborn, ["init"]);
          yield* writeTextFile(unborn, "staged.txt", "s\n");
          yield* git(unborn, ["add", "staged.txt"]);
          yield* writeTextFile(unborn, "untracked.txt", "u\n");
          assert.deepStrictEqual(
            (yield* driver.getReviewDiffPreview({ cwd: unborn })).sources
              .find((s) => s.kind === "working-tree")!
              .files?.map((f) => f.path),
            ["staged.txt", "untracked.txt"],
          );

          const output = path.join(yield* makeTmpDir(), "out");
          yield* driver
            .getReviewDiffFileContents(makeContentsInput(cwd, { baseRef: `--output=${output}` }))
            .pipe(Effect.flip);
          assert.isFalse(yield* fs.exists(`${output}:README.md`));
        }),
    );

    it.effect.each([
      {
        label: "GBK Chinese",
        beforeHex: "2f2f20b3f5cabcd6d0cec4d7a2cacd0a696e742061203d20313b0a",
        afterHex: "2f2f20d0deb8c4baf3b5c4d6d0cec4d7a2cacd0a696e742061203d20323b0a",
        oldLine: "-// 初始中文注释",
        newLine: "+// 修改后的中文注释",
      },
      {
        label: "CP949 Korean",
        beforeHex: "2f2f20b9e8c1a4b9f8c8a320c1d6bcae0a696e742061203d20313b0a",
        afterHex: "2f2f20b0c7c1b620b4e3b4e7c0da20baafb0e60a696e742061203d20323b0a",
        oldLine: "-// 배정번호 주석",
        newLine: "+// 건조 담당자 변경",
      },
    ])("decodes $label files in review diff", (s) =>
      Effect.gen(function* () {
        const { cwd, driver } = yield* makeRepo();
        const writeMain = (hex: string) =>
          Effect.sync(() =>
            NodeFS.writeFileSync(NodePath.join(cwd, "main.c"), Buffer.from(hex, "hex")),
          );
        yield* writeMain(s.beforeHex);
        yield* git(cwd, ["add", "main.c"]);
        yield* git(cwd, ["commit", "-m", s.label]);
        yield* writeMain(s.afterHex);
        const diff = (yield* driver.getReviewDiffPreview({ cwd })).sources
          .map((x) => x.diff)
          .join("\n");
        assert.include(diff, s.oldLine);
        assert.include(diff, s.newLine);
      }),
    );

    it.effect(
      "honors configured/tracked/default/rebased bases for Changes and loads full contents",
      () =>
        Effect.gen(function* () {
          const { cwd, driver } = yield* makeRepo();
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* addBareRemote(cwd, "origin", "main");
          yield* addBareRemote(cwd, "upstream");
          yield* commitFiles(cwd, { "upstream.txt": "up\n" }, "up");
          yield* git(cwd, ["push", "-u", "upstream", "main"]);
          yield* git(cwd, ["checkout", "-b", "feature/base"]);
          yield* commitFiles(cwd, { "feature.txt": "feat\n" }, "feat");
          yield* git(cwd, ["config", "branch.feature/base.che-merge-base", "main"]);
          assert.deepStrictEqual(
            (yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true })).branchChanges,
            { baseRef: "upstream/main", insertions: 1, deletions: 0 },
          );
          assert.deepStrictEqual(
            yield* driver.getReviewDiffFileContents(
              makeContentsInput(cwd, {
                sourceKind: "branch-range",
                baseRef: "upstream/main",
                headRef: "feature/base",
                oldPath: "feature.txt",
                newPath: "feature.txt",
                changeType: "new",
              }),
            ),
            { oldContents: "", newContents: "feat\n" },
          );

          yield* git(cwd, ["config", "--unset", "branch.feature/base.che-merge-base"]);
          yield* git(cwd, [
            "config",
            "branch.feature/base.gh-merge-base",
            "refs/remotes/upstream/main",
          ]);
          yield* git(cwd, ["update-ref", "refs/heads/upstream/main", "HEAD~2"]);
          assert.equal(
            (yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true })).branchChanges
              ?.baseRef,
            "refs/remotes/upstream/main",
          );
        }),
    );
  });

  describe("repository status", () => {
    it.effect("rejects bare repo planted in folder and preserves index metadata on refresh", () =>
      Effect.gen(function* () {
        const { cwd, driver, fs, path } = yield* makeRepo();
        const planted = path.join(cwd, "planted");
        yield* writeTextFile(planted, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(planted, "objects/info/keep", "");
        yield* writeTextFile(planted, "refs/heads/keep", "");
        yield* writeTextFile(
          planted,
          "config",
          '[core]\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
        );
        yield* Effect.exit(driver.statusDetailsLocal(planted));
        assert.isFalse(yield* fs.exists(path.join(planted, "fsmonitor-runs")));

        yield* commitFiles(cwd, { "tracked.txt": "same\n" }, "tracked");
        yield* fs.utimes(path.join(cwd, "tracked.txt"), 1_000_000_000, 1_000_000_000);
        yield* git(cwd, ["config", "core.untrackedCache", "true"]);
        yield* writeTextFile(cwd, "untracked.txt", "new\n");
        yield* git(cwd, ["status"], { GIT_OPTIONAL_LOCKS: "1" });
        const indexPath = path.join(cwd, ".git", "index");
        yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.strictEqual(yield* git(cwd, ["diff-files", "--name-only"]), "");
        assert.include(Buffer.from(yield* fs.readFile(indexPath)).toString("latin1"), "UNTR");
      }),
    );

    it.effect("counts many untracked files cleanly while keeping oversized files out of diff", () =>
      Effect.gen(function* () {
        const { cwd, driver, fs, path } = yield* makeRepo();
        yield* git(cwd, ["branch", "-M", "main"]);
        yield* git(cwd, ["checkout", "-b", "feature/many"]);
        yield* Effect.forEach(
          Array.from({ length: 1_001 }, (_, i) => `bulk[1]/${i}.txt`),
          (f) => writeTextFile(cwd, f, "one\ntwo\n"),
          { concurrency: 32, discard: true },
        );
        const status = yield* driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
        assert.deepStrictEqual(status.branchChanges, {
          baseRef: "main",
          insertions: 2_002,
          deletions: 0,
        });
        assert.deepStrictEqual(
          status.workingTree.files.map((f) => f.path),
          ["bulk[1]/"],
        );

        yield* writeTextFile(cwd, "large.data", "");
        yield* fs.truncate(path.join(cwd, "large.data"), 257 * 1024 * 1024);
        assert.notInclude(
          (yield* driver.getReviewDiffPreview({ cwd, metadataOnly: true })).sources[0]!.diff,
          "large.data",
        );
      }),
    );

    it.effect("commits renamed/non-ASCII files and selected nested files cleanly", () =>
      Effect.gen(function* () {
        const { cwd, driver } = yield* makeRepo();
        yield* commitFiles(
          cwd,
          { "src/old.ts": "1\n2\n", "café notes.md": "d\n", "other.txt": "o\n" },
          "add",
          ["."],
        );
        yield* git(cwd, ["mv", "src/old.ts", "src/new.ts"]);
        yield* writeTextFile(cwd, "café notes.md", "d\ne\n");
        yield* writeTextFile(cwd, "other.txt", "o2\n");
        const status = yield* driver.statusDetails(cwd);
        yield* driver.commit(cwd, "Select", "", {
          stage: { filePaths: ["café notes.md", "src/new.ts", "src/old.ts"] },
        });
        assert.equal(status.workingTree.rootPath, NodeFS.realpathSync.native(cwd));
        assert.equal(yield* git(cwd, ["status", "--porcelain"]), "M other.txt");
      }),
    );

    it.effect(
      "reports default-branch delta, unborn HEAD, cached divergence, and skips FETCH_HEAD/auto-gc",
      () =>
        Effect.gen(function* () {
          const { cwd, initialBranch, driver, path } = yield* cloneBehindRemote();
          const fetchHead = path.join(cwd, ".git", "FETCH_HEAD");
          assert.equal(
            (yield* driver.statusDetailsRemote(cwd, { refreshUpstream: false })).behindCount,
            0,
          );
          assert.equal((yield* driver.statusDetailsRemote(cwd)).behindCount, 1);
          assert.isFalse(NodeFS.existsSync(fetchHead));

          yield* git(cwd, ["checkout", "-b", "feature/delta"]);
          yield* commitFiles(cwd, { "f.txt": "f\n" }, "feat");
          assert.deepInclude(yield* driver.statusDetails(cwd), {
            hasUpstream: false,
            aheadCount: 1,
            aheadOfDefaultCount: 1,
          });
          yield* git(cwd, ["push", "-u", "origin", "feature/delta"]);
          assert.deepInclude(yield* driver.statusDetails(cwd), {
            hasUpstream: true,
            aheadCount: 0,
            aheadOfDefaultCount: 1,
          });

          const unborn = yield* makeTmpDir();
          yield* driver.initRepo({ cwd: unborn });
          assert.deepInclude(
            yield* driver.statusDetailsRemote(unborn, { refreshUpstream: false }),
            { isRepo: true, hasUpstream: false, aheadCount: 0 },
          );
          assert.equal(initialBranch.length > 0, true);
        }),
    );

    it.effect("scopes linked worktree poll inputs and detects ref snapshot changes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTmpDir();
        const linked = yield* makeTmpDir();
        yield* commitInitialRepo(cwd, ["--initial-branch=main"]);
        yield* git(cwd, ["remote", "add", "origin", cwd]);
        const initial = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "next"]);
        const next = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/main", initial]);
        yield* git(cwd, ["update-ref", "refs/remotes/origin/feature", initial]);
        yield* git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
        yield* git(cwd, ["worktree", "add", "-b", "feature", linked, next]);
        yield* git(linked, ["branch", "--set-upstream-to=origin/feature"]);
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const poll1 = (yield* driver.readStatusPoll(linked, "feature", false))!;
        const snap1 = yield* driver.readRefSnapshot(linked);
        yield* git(cwd, ["update-ref", "refs/che/checkpoints/thread/turn", next]);
        assert.notEqual(yield* driver.readRefSnapshot(linked), snap1);
        assert.equal(
          (yield* driver.readStatusPoll(linked, "feature", false))!.inputStamp,
          poll1.inputStamp,
        );
        yield* git(cwd, ["update-ref", "refs/remotes/origin/feature", next]);
        assert.equal(
          (yield* driver.readStatusPoll(linked, "feature", false))!.details.aheadCount,
          0,
        );
        assert.isNull(yield* driver.readRefSnapshot(yield* makeTmpDir()));
      }),
    );

    it.effect("makes background upstream status fetches non-interactive", () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
        const sshLogPath = path.join(yield* makeTmpDir("git-ssh-env-"), "ssh-env.txt");
        const sshWrapper = yield* path.fromFileUrl(
          new URL("./testing/GitVcsDriverCore.fixture.sh", import.meta.url),
        );
        yield* git(cwd, ["remote", "add", "origin", "ssh://example.invalid/repo.git"]);
        yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
        yield* git(cwd, ["branch", "--set-upstream-to", `origin/${initialBranch}`]);
        yield* driver.statusDetails(cwd).pipe(
          Effect.provideService(HostProcess.Environment, {
            ...(yield* HostProcess.Environment),
            GIT_SSH_COMMAND: `'${sshWrapper.replaceAll("'", `'\\''`)}'`,
            GCM_INTERACTIVE: "always",
            GIT_ASKPASS: "git-askpass",
            GIT_TERMINAL_PROMPT: "1",
            SSH_ASKPASS: "ssh-askpass",
            SSH_ASKPASS_REQUIRE: "force",
            Che_TEST_SSH_ASKPASS_LOG: sshLogPath,
          }),
        );
        assert.deepEqual((yield* fs.readFileString(sshLogPath)).trim().split(/\r?\n/), [
          "GCM_INTERACTIVE=never",
          "GIT_ASKPASS=",
          "GIT_TERMINAL_PROMPT=0",
          "SSH_ASKPASS=",
          "SSH_ASKPASS_REQUIRE=never",
        ]);
      }),
    );

    it.effect(
      "returns refreshed upstream status while geometrically repacking fetched objects",
      (ctx) =>
        Effect.gen(function* () {
          if (!gitAtLeast(41)) return ctx.skip("Needs Git 2.41+");
          const { cwd, initialBranch } = yield* makeRepo();
          yield* addBareRemote(cwd, "origin", initialBranch);
          for (let i = 0; i < 51; i++) {
            yield* git(cwd, ["commit", "--allow-empty", "-m", `c${i}`]);
            yield* git(cwd, ["repack", "-d", "-q"]);
          }
          const [started, release] = yield* Effect.all([
            Deferred.make<void>(),
            Deferred.make<void>(),
          ]);
          const exits = yield* Queue.unbounded<number>();
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const driver = yield* makeDriverWithSpawner(
            ChildProcessSpawner.make((command) =>
              Effect.gen(function* () {
                if (
                  !ChildProcess.isStandardCommand(command) ||
                  !command.args.includes("--geometric=2")
                )
                  return yield* delegate.spawn(command);
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
                const handle = yield* delegate.spawn(command);
                return ChildProcessSpawner.makeHandle({
                  ...handle,
                  exitCode: handle.exitCode.pipe(Effect.tap((c) => Queue.offer(exits, c))),
                });
              }),
            ),
          );
          yield* git(cwd, ["push", "origin", "HEAD"]);
          yield* git(cwd, ["reset", "--hard", "HEAD~1"]);
          yield* git(cwd, ["update-ref", `refs/remotes/origin/${initialBranch}`, "HEAD"]);
          const status = yield* driver.statusDetailsRemote(cwd).pipe(Effect.forkChild);
          yield* Deferred.await(started);
          assert.equal((yield* Fiber.join(status)).behindCount, 1);
          yield* Deferred.succeed(release, undefined);
          assert.equal(yield* Queue.take(exits), 0);
          yield* git(cwd, ["fsck", "--strict"]);
        }),
    );
  });

  describe("refName operations", () => {
    it.effect("lists root/upstream/remote metadata and marks origin default ref", () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, driver, path } = yield* makeRepo();
        const remote = yield* addBareRemote(cwd, "origin", initialBranch);
        yield* git(cwd, ["remote", "set-head", "origin", initialBranch]);
        yield* git(cwd, ["remote", "add", "team/upstream", remote]);
        yield* git(cwd, ["push", "team/upstream", "HEAD:refs/heads/feature/a"]);
        yield* git(cwd, ["branch", "--track", "feature/a", "team/upstream/feature/a"]);
        const complete = yield* driver.listRefs({ cwd, includeMatchingRemoteRefs: true });
        assert.deepEqual(decodeVcsListRefsResult(complete), complete);
        assert.equal(
          decodeVcsRef(complete.refs.find((r) => r.name === "feature/a")!).upstreamRef,
          "refs/remotes/team/upstream/feature/a",
        );
        yield* git(cwd, ["checkout", "-b", "feature/only-local"]);
        yield* git(cwd, ["branch", "-D", initialBranch]);
        assert.isTrue(
          (yield* driver.listRefs({ cwd, refresh: true })).refs.find(
            (r) => r.name === `origin/${initialBranch}`,
          )?.isDefault,
        );
        const aliasCwd = path.join(yield* makeTmpDir(), "alias");
        NodeFS.symlinkSync(cwd, aliasCwd, "junction");
        assert.isTrue((yield* driver.listRefs({ cwd: aliasCwd })).isAtRepositoryRoot);
      }),
    );

    it.effect(
      "handles exact/flattened renames, collisions, dirty matching files, and option-like refs",
      () =>
        Effect.gen(function* () {
          const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
          yield* driver.createRef({ cwd, refName: "Julius/ABC-123" });
          assert.equal(
            (yield* driver
              .renameBranch({
                cwd,
                oldBranch: initialBranch,
                newBranch: "Julius/ABC-123",
                exactName: true,
              })
              .pipe(Effect.exit))._tag,
            "Failure",
          );
          yield* git(cwd, ["branch", "che"]);
          yield* git(cwd, ["checkout", "-b", "che-abcd1234"]);
          yield* git(cwd, ["branch", "che-fix-login"]);
          assert.equal(
            (yield* driver.renameBranch({
              cwd,
              oldBranch: "che-abcd1234",
              newBranch: "che/fix-login",
            })).branch,
            "che-fix-login-1",
          );

          yield* git(cwd, ["checkout", initialBranch]);
          yield* writeTextFile(cwd, "obsolete-branch", "dirty\n");
          assert.isTrue(
            Result.isFailure(
              yield* driver.switchRef({ cwd, refName: "obsolete-branch" }).pipe(Effect.result),
            ),
          );
          assert.equal(yield* fs.readFileString(path.join(cwd, "obsolete-branch")), "dirty\n");

          const worktrees = yield* makeTmpDir("git-worktrees-");
          for (const [refName, newRefName] of [
            ["--detach", undefined],
            ["-M", "renamed"],
            ["keep", "-D"],
            ["keep", "@{-1}"],
          ] as const) {
            yield* driver
              .createWorktree({
                cwd,
                path: path.join(worktrees, "wt"),
                refName,
                ...(newRefName ? { newRefName } : {}),
              })
              .pipe(Effect.flip);
          }
          assert.isFalse(yield* fs.exists(path.join(worktrees, "wt")));
          assert.equal(yield* git(cwd, ["branch", "--show-current"]), initialBranch);
        }),
    );

    it.effect("refuses a remote switch that collides with a local branch", () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, driver } = yield* makeRepo();
        yield* addBareRemote(cwd, "upstream");
        yield* git(cwd, ["push", "upstream", "HEAD:refs/heads/feature"]);
        yield* git(cwd, ["fetch", "upstream"]);
        yield* git(cwd, ["checkout", "--no-track", "-b", "feature"]);
        yield* git(cwd, ["commit", "--allow-empty", "-m", "local"]);
        const featureHead = yield* git(cwd, ["rev-parse", "feature"]);
        yield* git(cwd, ["checkout", initialBranch]);
        assert.isTrue(
          Result.isFailure(
            yield* driver.switchRef({ cwd, refName: "upstream/feature" }).pipe(Effect.result),
          ),
        );
        assert.equal(yield* git(cwd, ["rev-parse", "feature"]), featureHead);
        assert.equal((yield* driver.switchRef({ cwd, refName: "feature" })).refName, "feature");
      }),
    );
  });

  describe("worktree operations", () => {
    it.effect.each(["main", "linked"] as const)(
      "removes worktree and branch when cancelled before claim (%s)",
      (checkout) =>
        Effect.gen(function* () {
          const { cwd: repo, initialBranch, driver, fs, path } = yield* makeRepo();
          const cwd =
            checkout === "main"
              ? repo
              : NodePath.join(yield* makeTmpDir("git-linked-"), "checkout");
          if (checkout === "linked") {
            yield* git(repo, ["config", "worktree.useRelativePaths", "true"]);
            yield* git(repo, ["worktree", "add", "--detach", cwd]);
          }
          const worktreePath = path.join(yield* makeTmpDir("git-worktrees-"), "cancelled ü");
          const connected = Promise.withResolvers<void>();
          const sockets = new Set<NodeNet.Socket>();
          const server = yield* Effect.acquireRelease(
            Effect.sync(() =>
              NodeNet.createServer((s) => {
                s.on("error", () => {});
                sockets.add(s);
                connected.resolve();
              }),
            ),
            (s) =>
              Effect.sync(() => {
                for (const sock of sockets) sock.destroy();
                s.close();
              }),
          );
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                server.once("error", reject);
                server.listen(0, "127.0.0.1", resolve);
              }),
          );
          const addr = server.address();
          if (!addr || typeof addr === "string") return;
          const gate = path.join(cwd, "hook-gate.cjs");
          yield* fs.writeFileString(
            gate,
            `require('node:net').connect(${addr.port}, '127.0.0.1').on('connect', () => process.stderr.write('Updating files: 50% (1/1000)\\n')).resume();`,
          );
          yield* writeExecutableScript(
            repo,
            ".git/hooks/post-checkout",
            `#!/bin/sh\nexec "${process.execPath.replaceAll("\\", "/")}" "${gate.replaceAll("\\", "/")}"\n`,
          );
          const hookStarted = yield* Deferred.make<void>();
          let claims = 0;
          const input = {
            cwd,
            path: worktreePath,
            refName: initialBranch,
            newRefName: "che/cancel",
          };
          const cancelled = yield* driver
            .createWorktree(input, {
              progress: {
                onCheckoutProgress: ({ total }) =>
                  total === 1000 ? Deferred.succeed(hookStarted, undefined) : Effect.void,
                onWorktreeClaimed: () => Effect.sync(() => void claims++),
              },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(hookStarted);
          yield* Effect.promise(() => connected.promise);
          yield* Fiber.interrupt(cancelled);
          assert.equal(claims, 0);
          assert.equal(yield* git(cwd, ["branch", "--list", "che/cancel"]), "");
          assert.isFalse(yield* fs.exists(worktreePath));

          yield* fs.remove(path.join(repo, ".git/hooks/post-checkout"));
          const claimed = yield* Deferred.make<void>();
          const retry = yield* driver
            .createWorktree(input, {
              progress: { onWorktreeClaimed: () => Deferred.succeed(claimed, undefined) },
            })
            .pipe(Effect.forkChild);
          yield* Deferred.await(claimed);
          yield* Fiber.interrupt(retry);
          assert.equal(yield* git(worktreePath, ["branch", "--show-current"]), "che/cancel");
        }),
    );

    it.effect(
      "honors includeIf.onbranch, parallel checkout, >1 MB stderr, commit base, and cleans failed add branch",
      () =>
        Effect.gen(function* () {
          const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
          const occupied = yield* makeTmpDir("git-worktrees-");
          yield* writeTextFile(occupied, "existing.txt", "occupied\n");
          assert.isTrue(
            Result.isFailure(
              yield* driver
                .createWorktree({
                  cwd,
                  path: occupied,
                  refName: initialBranch,
                  newRefName: "che/collide",
                })
                .pipe(Effect.result),
            ),
          );
          assert.equal(yield* git(cwd, ["branch", "--list", "che/collide"]), "");

          const commit = yield* git(cwd, ["rev-parse", "HEAD"]);
          const revPath = path.join(yield* makeTmpDir(), "rev");
          yield* driver.createWorktree({
            cwd,
            path: revPath,
            refName: commit,
            newRefName: "feature/rev",
            baseRefName: commit,
          });
          assert.isNull(yield* driver.readConfigValue(cwd, "branch.feature/rev.che-merge-base"));

          yield* writeExecutableScript(
            cwd,
            ".git/hooks/post-checkout",
            "#!/bin/sh\nhead -c 1100000 /dev/zero | tr '\\0' x >&2\nexit 0\n",
          );
          const noisy = path.join(yield* makeTmpDir(), "noisy");
          assert.isTrue(
            Result.isSuccess(
              yield* driver
                .createWorktree(
                  { cwd, path: noisy, refName: initialBranch, newRefName: "che/noisy" },
                  { progress: { onCheckoutProgress: () => Effect.void } },
                )
                .pipe(Effect.result),
            ),
          );
          yield* fs.remove(path.join(cwd, ".git/hooks/post-checkout"));

          yield* commitFiles(
            cwd,
            { ".gitattributes": "asset.txt filter=cond\n", "asset.txt": "original\n" },
            "asset",
            ["-A"],
          );
          yield* writeTextFile(
            cwd,
            ".git/cond",
            '[filter "cond"]\n  smudge = sed s/original/filtered/g\n',
          );
          yield* git(cwd, ["config", "includeIf.onbranch:feature/*.path", "cond"]);
          const condPath = path.join(yield* makeTmpDir(), "cond");
          const freshDriver = yield* makeGitVcsDriverCore().pipe(
            Effect.provideService(CheckoutCloner.CheckoutCloner, () =>
              Effect.die("Unexpected cache"),
            ),
          );
          yield* freshDriver.createWorktree(
            { cwd, refName: initialBranch, path: condPath, newRefName: "feature/cond" },
            { fastCheckout: true },
          );
          assert.equal(
            (yield* fs.readFileString(path.join(condPath, "asset.txt"))).trim(),
            "filtered",
          );
        }),
    );

    it.effect(
      "serializes parallel worktree creation/renames and deduplicates generated branch names",
      () =>
        Effect.gen(function* () {
          const { cwd, initialBranch, driver, path } = yield* makeRepo();
          yield* addBareRemote(cwd, "origin", initialBranch);
          const worktrees = yield* makeTmpDir("git-worktrees-");
          const branches = ["che/aaaa1111", "che/bbbb2222", "che/cccc3333"];
          yield* Effect.forEach(
            branches,
            (b) =>
              driver.createWorktree({
                cwd,
                path: path.join(worktrees, b.replace("/", "-")),
                refName: `origin/${initialBranch}`,
                newRefName: b,
                baseRefName: `origin/${initialBranch}`,
              }),
            { concurrency: "unbounded" },
          );
          const renamed = yield* Effect.forEach(
            branches,
            (b) =>
              driver.renameBranch({
                cwd: path.join(worktrees, b.replace("/", "-")),
                oldBranch: b,
                newBranch: "feat/add-search",
              }),
            { concurrency: "unbounded" },
          );
          assert.deepStrictEqual(renamed.map((r) => r.branch).toSorted(), [
            "feat/add-search",
            "feat/add-search-1",
            "feat/add-search-2",
          ]);
        }),
    );

    it.effect(
      "supports submodule modes, resumes stopped clones, and tolerates unreachable submodules",
      () =>
        withGitFileProtocol(
          Effect.gen(function* () {
            const { cwd: nestedRepo } = yield* makeRepo("git-nested-");
            yield* commitFiles(nestedRepo, { "NESTED.md": "# n\n" }, "n");
            const { cwd: innerRepo } = yield* makeRepo("git-inner-");
            yield* writeTextFile(innerRepo, "INNER.md", "# i\n");
            yield* git(innerRepo, [
              "submodule",
              "add",
              NodeURL.pathToFileURL(nestedRepo).href,
              "nested",
            ]);
            yield* git(innerRepo, ["add", "."]);
            yield* git(innerRepo, ["commit", "-m", "inner"]);
            const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
            yield* git(cwd, ["submodule", "add", NodeURL.pathToFileURL(innerRepo).href, "inner"]);
            yield* git(cwd, ["commit", "-m", "sub"]);
            const worktreesDir = yield* makeTmpDir("git-worktrees-");
            for (const [fileMode, branch, submodules, inner, nested] of [
              ["recursive", "rec", null, true, true],
              ["top-level", "top", null, true, false],
              ["recursive", "off", "none", false, false],
              ["none", "che-off", null, false, false],
            ] as ReadonlyArray<
              readonly [WorktreeSubmodules, string, WorktreeSubmodules | null, boolean, boolean]
            >) {
              yield* writeTextFile(cwd, "che.json", `{ "worktreeSubmodules": "${fileMode}" }`);
              yield* git(cwd, ["add", "che.json"]);
              yield* git(cwd, ["commit", "--allow-empty", "-m", branch]);
              const wt = path.join(worktreesDir, branch);
              yield* driver.createWorktree(
                { cwd, path: wt, refName: initialBranch, newRefName: branch },
                { submodules },
              );
              assert.deepEqual(
                [
                  yield* fs.exists(path.join(wt, "inner", "INNER.md")),
                  yield* fs.exists(path.join(wt, "inner", "nested", "NESTED.md")),
                ],
                [inner, nested],
              );
            }
            const rec = path.join(worktreesDir, "rec");
            yield* fs.remove(path.join(rec, "inner", "nested", "NESTED.md"));
            yield* fs.remove(
              path.resolve(
                path.join(rec, "inner", "nested"),
                yield* git(path.join(rec, "inner", "nested"), ["rev-parse", "--git-path", "index"]),
              ),
            );
            yield* driver.updateWorktreeSubmodules(rec);
            assert.isTrue(yield* fs.exists(path.join(rec, "inner", "nested", "NESTED.md")));
          }),
        ),
    );

    it.effect("honors custom worktrees dir, sparse patterns, and locked config tolerance", () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
        const worktreesDir = yield* makeTmpDir("custom-wt-");
        const created = yield* driver.createWorktree(
          { cwd, path: null, refName: initialBranch, newRefName: "feature/custom-dir" },
          { worktreesDirectory: worktreesDir },
        );
        assert.equal(
          path.dirname(created.worktree.path),
          path.join(worktreesDir, path.basename(cwd)),
        );
        assert.match(
          (yield* driver
            .createWorktree(
              { cwd, path: null, refName: initialBranch, newRefName: "feature/rel" },
              { worktreesDirectory: "rel/wt" },
            )
            .pipe(Effect.flip)).detail,
          /absolute folder/,
        );

        yield* commitFiles(
          cwd,
          {
            "src/app.ts": "export {};\n",
            "assets/big.bin": "b\n",
            "sparse.txt": "/*\n!/assets/\n",
            "che.json": '{ "worktreeSparsePatternsPath": "./sparse.txt" }',
          },
          "sparse",
          ["."],
        );
        const sparseWt = path.join(worktreesDir, "sparse");
        yield* driver.createWorktree({
          cwd: path.join(cwd, "src"),
          path: sparseWt,
          refName: initialBranch,
          newRefName: "feature/sparse",
        });
        assert.deepEqual(
          [
            yield* fs.exists(path.join(sparseWt, "src/app.ts")),
            yield* fs.exists(path.join(sparseWt, "assets/big.bin")),
          ],
          [true, false],
        );

        yield* writeTextFile(cwd, ".git/config.lock", "");
        const lockedWt = path.join(worktreesDir, "locked-cfg");
        yield* TestClock.withLive(
          driver.createWorktree({
            cwd,
            path: lockedWt,
            refName: initialBranch,
            newRefName: "feature/locked-cfg",
            baseRefName: initialBranch,
          }),
        );
        assert.isNull(
          yield* driver.readConfigValue(lockedWt, "branch.feature/locked-cfg.che-merge-base"),
        );
        assert.isTrue(yield* fs.exists(path.join(cwd, ".git/config.lock")));
      }),
    );

    it.effect(
      "protects junction targets, keeps refused/detached checkouts, blocks foreign removal, and prunes stale",
      () =>
        Effect.gen(function* () {
          const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
          const { cwd: otherRepo } = yield* makeRepo();
          yield* commitFiles(cwd, { ".gitignore": "node_modules\n" }, "ignore");
          const outside = yield* makeTmpDir("wt-link-target-");
          yield* writeTextFile(outside, "keep.txt", "keep\n");
          const wtRoot = yield* makeTmpDir("git-worktrees-");
          const wt = path.join(wtRoot, "linked");
          yield* driver.createWorktree({
            cwd,
            path: wt,
            refName: initialBranch,
            newRefName: "feature/linked",
          });
          const link = path.join(wt, "node_modules");
          NodeFS.symlinkSync(outside, link, "junction");
          yield* writeTextFile(wt, "notes.txt", "draft\n");

          assert.isTrue(
            Result.isFailure(yield* Effect.result(driver.removeWorktree({ cwd, path: wt }))),
          );
          assert.isTrue(NodeFS.lstatSync(link).isSymbolicLink());
          assert.isTrue(
            Result.isFailure(
              yield* Effect.result(
                driver.removeWorktree({ cwd: otherRepo, path: wt, force: true }),
              ),
            ),
          );
          assert.isTrue(NodeFS.existsSync(path.join(wt, ".git")));

          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const rollbackDriver = yield* makeDriverWithSpawner(
            ChildProcessSpawner.make((cmd) =>
              ChildProcess.isStandardCommand(cmd) && cmd.args.join(" ").includes("worktree remove")
                ? Effect.succeed(makeNonRepositoryHandle())
                : delegate.spawn(cmd),
            ),
          );
          assert.isTrue(
            Result.isFailure(
              yield* Effect.result(rollbackDriver.removeWorktree({ cwd, path: wt, force: true })),
            ),
          );
          assert.equal(NodeFS.readFileSync(path.join(wt, "notes.txt"), "utf8"), "draft\n");

          yield* driver.removeWorktree({ cwd: wt, path: wt, force: true });
          assert.isFalse(NodeFS.existsSync(wt));
          assert.equal(yield* fs.readFileString(path.join(outside, "keep.txt")), "keep\n");

          const stale = path.join(wtRoot, "stale");
          yield* driver.createWorktree({
            cwd,
            path: stale,
            refName: initialBranch,
            newRefName: "feature/stale",
          });
          yield* fs.remove(stale, { recursive: true });
          yield* driver.removeWorktree({ cwd, path: path.join(wtRoot, "never-registered") });
          assert.notInclude(yield* git(cwd, ["worktree", "list", "--porcelain"]), "stale");
        }),
    );
  });

  describe("remote operations", () => {
    it.effect.each(["ordinary", "restricted"] as const)(
      "sets fetched upstream and retries config lock with %s refspecs",
      (cfg) =>
        Effect.gen(function* () {
          const { cwd, initialBranch, fs, path } = yield* makeRepo();
          const remote = yield* addBareRemote(cwd);
          if (cfg === "restricted") {
            yield* git(cwd, ["config", "--unset-all", "remote.origin.fetch"]);
            yield* git(cwd, [
              "config",
              "--add",
              "remote.origin.fetch",
              `+refs/heads/${initialBranch}:refs/remotes/origin/${initialBranch}`,
            ]);
          }
          yield* git(cwd, ["push", remote, "HEAD:refs/heads/feature/example"]);
          const lockPath = path.join(cwd, ".git", "config.lock");
          yield* fs.writeFileString(lockPath, "");
          const { driver, failures } = yield* makeDriverReleasingLock(
            cfg === "restricted"
              ? (a) => a[0] === "config" && a[1] === "--add"
              : (a) => a.includes("--set-upstream-to"),
            lockPath,
          );
          yield* driver.fetchRemoteTrackingBranch({
            cwd,
            remoteName: "origin",
            remoteBranch: "feature/example",
          });
          yield* git(cwd, [
            "checkout",
            "--no-track",
            "-b",
            "review/example",
            "origin/feature/example",
          ]);
          yield* TestClock.withLive(
            driver.setBranchUpstream({
              cwd,
              branch: "review/example",
              remoteName: "origin",
              remoteBranch: "feature/example",
            }),
          );
          assert.equal(yield* Ref.get(failures), 1);
          assert.equal(
            yield* git(cwd, ["rev-parse", "--abbrev-ref", "review/example@{upstream}"]),
            "origin/feature/example",
          );
        }),
    );

    it.effect(
      "ensureRemote preserves spaces across CRLF, deduplicates parallel calls, and reuses ssh/https variants",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          const fetchUrl = " ../team repos/shared (fetch) [blob:none].git ";
          yield* git(cwd, ["init"]);
          yield* git(cwd, ["remote", "add", "origin", fetchUrl]);
          const live = yield* GitVcsDriver.GitVcsDriver;
          const listing = yield* live.execute({ cwd, args: ["remote", "-v"], operation: "test" });
          const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
          const crlfDriver = yield* makeDriverWithSpawner(
            ChildProcessSpawner.make((cmd) =>
              ChildProcess.isStandardCommand(cmd) &&
              cmd.args[0] === "remote" &&
              cmd.args[1] === "-v"
                ? Effect.succeed(makeSuccessfulHandle(listing.stdout.replace(/\r?\n/g, "\r\n")))
                : delegate.spawn(cmd),
            ),
          );
          assert.equal(
            yield* crlfDriver.ensureRemote({ cwd, preferredName: "origin", url: fetchUrl }),
            "origin",
          );

          const { cwd: repo, driver } = yield* makeRepo();
          yield* git(repo, ["remote", "add", "origin", "https://github.com/org/checode.git"]);
          for (const url of [
            "git@github.com:org/checode.git",
            "ssh://git@github.com:22/org/checode",
          ]) {
            assert.equal(
              yield* driver.ensureRemote({ cwd: repo, preferredName: "origin", url }),
              "origin",
            );
          }
          assert.equal(
            yield* driver.ensureRemote({
              cwd: repo,
              preferredName: "origin",
              url: "https://github.com/other/checode.git",
            }),
            "origin-1",
          );
          const input = {
            cwd: repo,
            preferredName: "fork",
            url: "https://github.com/fork/checode.git",
          };
          assert.deepEqual(
            yield* Effect.all([driver.ensureRemote(input), driver.ensureRemote(input)], {
              concurrency: "unbounded",
            }),
            ["fork", "fork"],
          );
        }),
    );

    it.effect("explains missing local remote and handles option-like remote names safely", () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, driver, fs, path } = yield* makeRepo();
        yield* git(cwd, ["remote", "add", "origin", `${cwd}/private-missing`]);
        const err = yield* driver.fetchRemote({ cwd, remoteName: "origin" }).pipe(Effect.flip);
        assert.include(err.detail, "could not access the remote repository");
        assert.notInclude(err.detail, "private-missing");
        yield* git(cwd, ["remote", "remove", "origin"]);

        const remote = yield* makeTmpDir("git-remote-");
        const remoteName = "--upload-pack=touch${IFS}che-marker;false";
        yield* git(remote, ["init", "--bare"]);
        yield* git(cwd, [
          "push",
          remote,
          `HEAD:refs/heads/${initialBranch}`,
          "HEAD:refs/pull/7/head",
        ]);
        yield* git(cwd, ["config", `remote.${remoteName}.url`, remote]);
        assert.equal(yield* driver.resolvePrimaryRemoteName(cwd), remoteName);
        yield* driver.fetchRemote({ cwd, remoteName });
        assert.equal(
          (yield* driver.fetchRefCommit({ cwd, ref: "refs/pull/7/head" })).commitSha,
          yield* git(cwd, ["rev-parse", "HEAD"]),
        );
        assert.isFalse(yield* fs.exists(path.join(cwd, "che-marker")));
      }),
    );

    it.effect(
      "fetches worktree base, pushes with upstream/pushRemote/expectedBranch guards, and republishes deleted upstream",
      () =>
        Effect.gen(function* () {
          const { cwd, remote, driver } = yield* makeRepoWithPush("feature/push");
          yield* commitFiles(cwd, { "f.txt": "f\n" }, "feat", ["-A"]);
          assert.include(
            (yield* driver
              .pushCurrentBranch(cwd, null, { expectedBranch: "other" })
              .pipe(Effect.flip)).detail,
            "no longer checked out",
          );
          assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
            status: "pushed",
            branch: "feature/push",
            setUpstream: true,
          });
          assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
            status: "skipped_up_to_date",
          });
          yield* git(cwd, ["push", "origin", "--delete", "feature/push"]);
          yield* commitFiles(cwd, { "f2.txt": "f2\n" }, "f2", ["-A"]);
          assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
            status: "pushed",
            branch: "feature/push",
          });
          assert.equal(
            yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );

          const fork = yield* addBareRemote(cwd, "fork");
          yield* git(cwd, ["config", "branch.feature/push.pushRemote", "fork"]);
          yield* commitFiles(cwd, { "f3.txt": "f3\n" }, "f3", ["-A"]);
          assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
            status: "pushed",
            upstreamBranch: "fork/feature/push",
            pushRemote: "fork",
          });
          assert.equal(
            yield* git(fork, ["--git-dir=.", "rev-parse", "refs/heads/feature/push"]),
            yield* git(cwd, ["rev-parse", "HEAD"]),
          );
        }),
    );

    it.effect(
      "publishes feature/x tracking dev without updating base and preserves recorded base key",
      () =>
        Effect.gen(function* () {
          const { cwd, driver } = yield* makeRepo();
          yield* git(cwd, ["branch", "-M", "main"]);
          const remote = yield* addBareRemote(cwd, "origin", "main");
          yield* git(cwd, ["checkout", "--no-track", "-b", "dev"]);
          yield* git(cwd, ["push", "-u", "origin", "dev"]);
          const devSha = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* git(cwd, ["checkout", "--track", "-b", "feature/x", "refs/remotes/origin/dev"]);
          yield* git(cwd, ["config", "branch.feature/x.che-merge-base", "release/v2"]);
          yield* commitFiles(cwd, { "feature.txt": "f\n" }, "feat", ["-A"]);
          assert.deepInclude(yield* driver.pushCurrentBranch(cwd, null), {
            status: "pushed",
            branch: "feature/x",
            upstreamBranch: "origin/feature/x",
            setUpstream: true,
          });
          assert.equal(yield* git(remote, ["--git-dir=.", "rev-parse", "refs/heads/dev"]), devSha);
          assert.equal(yield* driver.readBranchBase(cwd, "feature/x"), "release/v2");
        }),
    );

    it.effect("enforces approved push hooks for files, git config commands, and husky shims", () =>
      Effect.gen(function* () {
        const repo = yield* makeRepoWithPush();
        const hook = NodePath.join(repo.cwd, ".husky", "pre-push");
        yield* git(repo.cwd, ["config", "core.hooksPath", ".husky"]);
        NodeFS.mkdirSync(NodePath.dirname(hook), { recursive: true });
        const writeHook = (label: string) =>
          NodeFS.writeFileSync(hook, `#!/bin/sh\necho ${label} >> '${repo.ran}'\n`, {
            mode: 0o755,
          });
        writeHook("first");
        const approved = yield* repo.driver.pushHooks(repo.cwd);
        writeHook("second");
        for (const digest of [approved!.digest, null]) {
          assert.instanceOf(
            (yield* repo.push(digest).pipe(Effect.flip)).cause,
            GitVcsDriver.PushHooksUnapprovedError,
          );
        }
        assert.equal(repo.hooksRun(), "");
        const current = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepInclude(yield* repo.push(current!.digest), { status: "pushed" });
        assert.equal(repo.hooksRun(), "second\n");

        yield* git(repo.cwd, ["config", "--unset", "core.hooksPath"]);
        yield* git(repo.cwd, ["config", "hook.checks.command", `echo cfg >> '${repo.ran}'`]);
        yield* git(repo.cwd, ["config", "--add", "hook.checks.event", "pre-push"]);
        yield* commitFiles(repo.cwd, { "cfg.txt": "cfg\n" }, "cfg", ["-A"]);
        assert.instanceOf(
          (yield* repo.push(null).pipe(Effect.flip)).cause,
          GitVcsDriver.PushHooksUnapprovedError,
        );
        const cfgHooks = yield* repo.driver.pushHooks(repo.cwd);
        assert.deepEqual(cfgHooks?.commands, [
          { name: "checks", command: `echo cfg >> '${repo.ran}'` },
        ]);
        yield* repo.driver
          .pushCurrentBranch(repo.cwd, null)
          .pipe(Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }));
        assert.equal(repo.hooksRun(), "second\n");
      }),
    );
  });

  describe("commit context", () => {
    it.effect(
      "prepares and commits literal selected files without mutating staged sibling or conflicts",
      () =>
        Effect.gen(function* () {
          const { cwd, driver } = yield* makeRepo();
          yield* writeTextFile(cwd, "selected[1].txt", "lit\n");
          yield* writeTextFile(cwd, "selected1.txt", "glob\n");
          yield* writeTextFile(cwd, "README.md", "next\n");
          yield* git(cwd, ["add", "README.md"]);
          yield* writeTextFile(cwd, "README.md", "editing\n");
          assert.include(
            (yield* driver.prepareCommitContext(cwd, ["selected[1].txt"]))?.stagedSummary ?? "",
            "selected[1].txt",
          );
          assert.equal(yield* git(cwd, ["diff", "--cached", "--name-only"]), "README.md");
          yield* driver.commit(cwd, "Add literal", "", {
            stage: { filePaths: ["selected[1].txt"] },
          });
          assert.equal(
            yield* git(cwd, ["show", "--pretty=", "--name-only", "HEAD"]),
            "selected[1].txt",
          );
          assert.equal(yield* git(cwd, ["show", ":README.md"]), "next");
          assert.include(yield* git(cwd, ["status", "--porcelain"]), "?? selected1.txt");
        }),
    );

    it.effect("rejects selected-file commits during a merge or cherry-pick without mutation", () =>
      Effect.gen(function* () {
        const { cwd, initialBranch, driver, path } = yield* makeRepo();
        yield* git(cwd, ["checkout", "-b", "feature"]);
        yield* commitFiles(cwd, { "README.md": "feature\n", "feature.txt": "f\n" }, "Feature", [
          ".",
        ]);
        const featureHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* git(cwd, ["checkout", initialBranch]);
        yield* commitFiles(cwd, { "README.md": "main\n" }, "Main", ["README.md"]);
        const mainHead = yield* git(cwd, ["rev-parse", "HEAD"]);
        yield* driver.execute({
          operation: "test.merge",
          cwd,
          args: ["merge", "--no-commit", "--no-ff", "feature"],
          allowNonZeroExit: true,
        });
        assert.isTrue(
          Result.isFailure(
            yield* driver
              .commit(cwd, "Partial", "", { stage: { filePaths: ["feature.txt"] } })
              .pipe(Effect.result),
          ),
        );
        assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), mainHead);
        yield* writeTextFile(cwd, "README.md", "resolved\n");
        yield* driver.commit(cwd, "Finish merge", "", { stage: {} });
        assert.equal(
          yield* git(cwd, ["show", "-s", "--format=%P", "HEAD"]),
          `${mainHead} ${featureHead}`,
        );
        assert.isFalse(
          NodeFS.existsSync(
            path.join(yield* git(cwd, ["rev-parse", "--absolute-git-dir"]), "MERGE_HEAD"),
          ),
        );
      }),
    );

    it.effect(
      "reports commit hook exit codes, preserves staged index on rejection, and handles unborn repos",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTmpDir();
          yield* initRepoWithCommit(cwd);
          const head = yield* git(cwd, ["rev-parse", "HEAD"]);
          yield* writeExecutableScript(cwd, ".git/hooks/pre-commit", "#!/bin/sh\nexit 0\n");
          yield* writeExecutableScript(cwd, ".git/hooks/commit-msg", "#!/bin/sh\nexit 3\n");
          yield* writeTextFile(cwd, "a.txt", "staged\n");
          yield* git(cwd, ["add", "a.txt"]);
          yield* writeTextFile(cwd, "a.txt", "unstaged\n");
          const events: string[] = [];
          const driver = yield* GitVcsDriver.GitVcsDriver;
          const result = yield* driver
            .commit(cwd, "Rejected", "", {
              stage: { filePaths: ["a.txt"] },
              progress: {
                onHookStarted: (n) => Effect.sync(() => void events.push(`start ${n}`)),
                onHookFinished: ({ hookName, exitCode }) =>
                  Effect.sync(() => void events.push(`finish ${hookName} ${exitCode}`)),
              },
            })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(result));
          assert.deepEqual(events, [
            "start pre-commit",
            "finish pre-commit 0",
            "start commit-msg",
            "finish commit-msg 3",
          ]);
          assert.equal(yield* git(cwd, ["rev-parse", "HEAD"]), head);
          assert.equal(yield* git(cwd, ["show", ":a.txt"]), "staged");

          const unborn = yield* makeTmpDir();
          yield* driver.initRepo({ cwd: unborn });
          yield* git(unborn, ["config", "user.email", "t@t.com"]);
          yield* git(unborn, ["config", "user.name", "T"]);
          yield* writeTextFile(unborn, "initial.txt", "hello\n");
          assert.include(
            (yield* driver.prepareCommitContext(unborn, ["initial.txt"]))?.stagedSummary ?? "",
            "initial.txt",
          );
          assert.isFalse(NodeFS.existsSync(`${unborn}/.git/index`));
          yield* driver.commit(unborn, "Init", "", { stage: { filePaths: ["initial.txt"] } });
          assert.equal(yield* git(unborn, ["show", "HEAD:initial.txt"]), "hello");
        }),
    );
  });
});

describe("Windows long path configuration", () => {
  it.effect("enables long paths for every Git command on Windows", () =>
    Effect.gen(function* () {
      const layer = GitVcsDriver.layer.pipe(
        Layer.provideMerge(layerBase),
        Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
      );
      const cwd = yield* makeTmpDir("git-longpath-");
      const readInCwd = (key: string) =>
        Effect.flatMap(GitVcsDriver.GitVcsDriver, (d) =>
          d.execute({
            operation: "test.readCfg",
            cwd,
            args: ["config", "--get", key],
            env: {
              GIT_CONFIG_COUNT: "2",
              GIT_CONFIG_KEY_0: "user.name",
              GIT_CONFIG_VALUE_0: "inherited-name",
              GIT_CONFIG_KEY_1: "core.longpaths",
              GIT_CONFIG_VALUE_1: "false",
            },
          }),
        ).pipe(
          Effect.map((r) => r.stdout.trim()),
          Effect.provide(layer),
          Effect.scoped,
        );
      assert.deepEqual(
        [yield* readInCwd("core.longpaths"), yield* readInCwd("user.name")],
        ["true", "inherited-name"],
      );
    }).pipe(Effect.scoped, Effect.provide(layerBase)),
  );
});

it.layer(layerTest)("concurrent fetch coalescing and transient lock retries", (it) => {
  it.effect(
    "coalesces identical fetchRemote calls and retries createBranch only on .lock errors",
    () =>
      Effect.gen(function* () {
        const { cwd, initialBranch } = yield* makeRepo("git-fetch-singleflight-");
        yield* addBareRemote(cwd, "origin", initialBranch);
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        const [fetchStarted, releaseFetch] = yield* Effect.all([
          Deferred.make<void>(),
          Deferred.make<void>(),
        ]);
        let fetchSpawns = 0;
        const fetchDriver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (ChildProcess.isStandardCommand(command) && command.args[0] === "fetch") {
                fetchSpawns++;
                yield* Deferred.succeed(fetchStarted, undefined);
                yield* Deferred.await(releaseFetch);
              }
              return yield* delegate.spawn(command);
            }),
          ),
        );
        yield* fetchDriver.listRefs({ cwd });
        const fetches = yield* Effect.forEach(Array.from({ length: 8 }), () =>
          fetchDriver
            .fetchRemote({ cwd, remoteName: "origin", refName: `origin/${initialBranch}` })
            .pipe(Effect.forkChild({ startImmediately: true })),
        );
        yield* Deferred.await(fetchStarted);
        yield* Deferred.succeed(releaseFetch, undefined);
        yield* Fiber.joinAll(fetches);
        assert.strictEqual(fetchSpawns, 1);

        let branchAttempts = 0;
        const lockDriver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) &&
            command.args[0] === "branch" &&
            ++branchAttempts <= 2
              ? Effect.succeed(
                  makeGitHandle({
                    exitCode: 128,
                    stderr: "fatal: Unable to create '/repo/.git/packed-refs.lock': File exists.\n",
                  }),
                )
              : delegate.spawn(command),
          ),
        );
        yield* TestClock.withLive(
          lockDriver.createBranch({
            cwd,
            branch: "feature/lock-retried",
            startPoint: initialBranch,
          }),
        );
        assert.strictEqual(branchAttempts, 3);

        let casAttempts = 0;
        const casDriver = yield* makeDriverWithSpawner(
          ChildProcessSpawner.make((command) =>
            ChildProcess.isStandardCommand(command) && command.args[0] === "branch"
              ? Effect.sync(() => {
                  casAttempts++;
                }).pipe(
                  Effect.as(
                    makeGitHandle({
                      exitCode: 128,
                      stderr:
                        "error: cannot lock ref 'refs/heads/feature/cas': is at aaaa but expected bbbb\n",
                    }),
                  ),
                )
              : delegate.spawn(command),
          ),
        );
        yield* Effect.flip(
          casDriver.createBranch({ cwd, branch: "feature/cas", startPoint: initialBranch }),
        );
        assert.strictEqual(casAttempts, 1);
      }),
  );

  it.effect(
    "caches remote absence, statusPaths across temp indexes, and branch totals without redundant subprocesses",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { driver, spawnedArgs } = yield* makeSpyDriver();
          const { cwd, fs, path } = yield* makeRepo();
          yield* git(cwd, ["branch", "-M", "main"]);
          yield* commitFiles(cwd, { "a.txt": "line1\n", "tracked.txt": "orig\n" }, "seed");
          yield* writeTextFile(cwd, "notes.txt", "one\ntwo\n");
          const status = () => driver.statusDetailsLocal(cwd, { includeBranchChanges: true });
          const ins = () => status().pipe(Effect.map((s) => s.branchChanges?.insertions));
          const noSpawn = (...tokens: ReadonlyArray<string>) =>
            assert.deepStrictEqual(
              tokens.filter((t) => spawnedArgs.some((a) => a.includes(t))),
              [],
            );

          // Local-only repo on default branch: caches remote absence, statusPaths, and untracked totals.
          const base = { baseRef: null, insertions: 2, deletions: 0 };
          spawnedArgs.length = 0;
          const poll1 = yield* status();
          assert.deepStrictEqual([poll1.hasOriginRemote, poll1.branchChanges], [false, base]);
          noSpawn("--diff-filter=D", "refs/heads/main");
          spawnedArgs.length = 0;
          const poll2 = yield* status();
          assert.deepStrictEqual([poll2.hasOriginRemote, poll2.branchChanges], [false, base]);
          noSpawn("--git-path", "remote", "show-ref", "ls-files", "--intent-to-add", "diff-index");

          // External `.git/config` change invalidates remote absence; untracked edits invalidate totals.
          yield* git(cwd, ["remote", "add", "origin", "https://example.invalid/repo.git"]);
          assert.isTrue((yield* driver.statusDetailsLocal(cwd)).hasOriginRemote);
          yield* writeTextFile(cwd, "notes.txt", "one\ntwo\nthree\n");
          assert.strictEqual(yield* ins(), 3);

          // Untracked directory caches across polls (skipping temp index + diff-index) and invalidates on edit.
          yield* writeTextFile(cwd, "dir/sub.txt", "alpha\n");
          assert.strictEqual(yield* ins(), 4);
          spawnedArgs.length = 0;
          assert.strictEqual(yield* ins(), 4);
          noSpawn("--intent-to-add", "diff-index");
          yield* writeTextFile(cwd, "dir/sub.txt", "alpha\nbeta\n");
          assert.strictEqual(yield* ins(), 5);

          // Staged deletion + rename reuse porcelain v2 without spawning `--diff-filter=D`.
          yield* git(cwd, ["rm", "--cached", "tracked.txt"]);
          yield* git(cwd, ["mv", "a.txt", "b.txt"]);
          yield* writeTextFile(cwd, "a.txt", "new untracked at old rename path\n");
          spawnedArgs.length = 0;
          assert.isDefined((yield* status()).branchChanges);
          noSpawn("--diff-filter=D");

          // Feature branch caches totals (only HEAD working-tree diff-index runs) and invalidates on edit.
          yield* git(cwd, ["reset", "--hard", "HEAD"]);
          for (const rel of ["notes.txt", "dir", "b.txt"])
            yield* fs.remove(path.join(cwd, rel), { recursive: true, force: true });
          yield* git(cwd, ["checkout", "-b", "feature/memo"]);
          yield* commitFiles(cwd, { "feat.txt": "f1\n" }, "feat");
          yield* writeTextFile(cwd, "feat.txt", "f1\nf2\n");
          const feat = { baseRef: "main", insertions: 2, deletions: 0 };
          assert.deepStrictEqual((yield* status()).branchChanges, feat);
          spawnedArgs.length = 0;
          assert.deepStrictEqual((yield* status()).branchChanges, feat);
          assert.isFalse(spawnedArgs.some((a) => a.includes("diff-index") && a.includes("main")));
          assert.equal(spawnedArgs.filter((a) => a.includes("diff-index")).length, 1);
          yield* writeTextFile(cwd, "feat.txt", "f1\nf2\nf3\n");
          assert.strictEqual(yield* ins(), 3);

          // Large untracked file backoff returns undefined without merge-base/show-ref/ls-files subprocesses.
          yield* writeTextFile(cwd, "huge.bin", "");
          yield* fs.truncate(path.join(cwd, "huge.bin"), 257 * 1024 * 1024);
          assert.isUndefined((yield* status()).branchChanges);
          spawnedArgs.length = 0;
          assert.isUndefined((yield* status()).branchChanges);
          noSpawn("merge-base", "show-ref", "ls-files");
        }),
      ).pipe(Effect.provide(layerTest)),
  );
});
