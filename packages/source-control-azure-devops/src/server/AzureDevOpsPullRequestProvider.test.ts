// @effect-diagnostics nodeBuiltinImport:off -- Builds the stored zip Azure returns from the blobs route.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { VcsProcessExitError } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import type * as SourceControlHost from "@cheche/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as AzureDevOpsCli from "./AzureDevOpsCli.ts";
import * as AzureDevOpsPullRequestCli from "./AzureDevOpsPullRequestCli.ts";
import { make, MAX_DIFF_SPAWNS } from "./AzureDevOpsPullRequestProvider.ts";
import { MAX_DIFF_SLICE_BYTES } from "./azureDevOpsDiff.ts";

const output = TestSourceControlHost.processOutput;
const ITERATION = { id: 3, headCommit: "head", mergeBaseCommit: "base" };

const PULL_REQUEST_JSON = {
  pullRequestId: 7,
  title: "Pull request 7",
  status: "active",
  isDraft: false,
  mergeStatus: "succeeded",
  sourceRefName: "refs/heads/feat/page",
  targetRefName: "refs/heads/main",
  creationDate: "2026-07-01T00:00:00Z",
  url: "https://dev.azure.com/acme/acme/_apis/git/repositories/web/pullRequests/7",
  repository: { name: "web", project: { name: "acme" } },
  _links: { web: { href: "https://dev.azure.com/acme/web/_git/web/pullrequest/7" } },
};

function makeChangeEntry(
  path: string,
  options: {
    readonly changeType?: string;
    readonly objectId?: string | null;
    readonly originalObjectId?: string | null;
  } = {},
) {
  return {
    changeType: options.changeType ?? "edit",
    item: {
      path: `/${path}`,
      ...(options.objectId === null ? {} : { objectId: options.objectId ?? "8f80" }),
      ...(options.originalObjectId === null
        ? {}
        : { originalObjectId: options.originalObjectId ?? "0ca4" }),
    },
  };
}

function storedZip(
  entries: ReadonlyArray<{ readonly name: string; readonly data: string }>,
): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const body = Buffer.from(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(body.length, 22);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(body.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, name, body);
    directory.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralDirectory = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, centralDirectory, end]);
}

function queryParam(args: ReadonlyArray<string>, name: string): string | undefined {
  const prefix = `${name}=`;
  const entry = args.find((arg) => arg.startsWith(prefix));
  return entry === undefined ? undefined : decodeURIComponent(entry.slice(prefix.length));
}

function flagValue(args: ReadonlyArray<string>, flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index === -1 ? undefined : args[index + 1];
}

function makeAzLayer(run: SourceControlHost.SourceControlHost["Service"]["process"]["run"]) {
  const support = Layer.mergeAll(
    TestSourceControlHost.layer({
      process: {
        run: (input) => (input.command === "git" ? Effect.succeed(output("")) : run(input)),
      },
    }),
    NodeServices.layer,
    Layer.succeed(HostProcess.Platform, "linux"),
  );
  return AzureDevOpsPullRequestCli.layer.pipe(
    Layer.provide(AzureDevOpsCli.layer),
    Layer.provide(support),
  );
}

function side(prefix: string, lines: number, width: number): string {
  const pad = "z".repeat(width);
  return `${Array.from({ length: lines }, (_, line) => `${prefix} ${line} ${pad}`).join("\n")}\n`;
}

function jsonOutput(value: unknown) {
  return Effect.succeed(output(JSON.stringify(value)));
}

function exitFailure(input: SourceControlHost.SourceControlProcessInput, detail: string) {
  return Effect.fail(
    new VcsProcessExitError({
      operation: input.operation,
      command: input.command,
      cwd: input.cwd,
      exitCode: 1,
      detail,
    }),
  );
}

const iterationResponse = {
  value: [
    {
      id: ITERATION.id,
      sourceRefCommit: { commitId: ITERATION.headCommit },
      commonRefCommit: { commitId: ITERATION.mergeBaseCommit },
    },
  ],
};

const readSlice = (input: {
  readonly paths: ReadonlyArray<string>;
  readonly lines: number;
  readonly width: number;
  readonly refused?: ReadonlyArray<string>;
  readonly created?: ReadonlyArray<string>;
  readonly cursor?: string;
}) =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const refused = new Set(input.refused ?? []);
    const created = new Set(input.created ?? []);
    const provider = yield* make.pipe(
      Effect.provide(
        makeAzLayer((proc) => {
          const resource = flagValue(proc.args, "--resource");
          if (proc.args[0] === "repos" && proc.args[2] === "show") {
            return jsonOutput(PULL_REQUEST_JSON);
          }
          if (resource === "pullRequestIterations") return jsonOutput(iterationResponse);
          if (resource === "pullRequestIterationChanges") {
            return jsonOutput({
              changeEntries: input.paths.map((path) =>
                makeChangeEntry(path, { changeType: created.has(path) ? "add" : "edit" }),
              ),
            });
          }
          if (resource === "items") {
            const path = (queryParam(proc.args, "path") ?? "").replace(/^\//u, "");
            const commit = queryParam(proc.args, "versionDescriptor.version");
            reads.push(path);
            return Effect.gen(function* () {
              // Yield like a subprocess to exercise concurrency ordering.
              const answersAfter = input.paths.length - input.paths.indexOf(path);
              for (let turn = 0; turn < answersAfter; turn += 1) yield* Effect.yieldNow;
              if (refused.has(path)) return yield* exitFailure(proc, "refused");
              const isOldSide = commit !== ITERATION.headCommit;
              if (isOldSide && created.has(path)) {
                return output(
                  JSON.stringify({ content: "", contentMetadata: { isBinary: false } }),
                );
              }
              return output(
                JSON.stringify({
                  content: side(isOldSide ? "old" : "new", input.lines, input.width),
                  contentMetadata: { isBinary: false },
                }),
              );
            });
          }
          return exitFailure(proc, `unexpected ${proc.args.join(" ")}`);
        }),
      ),
    );

    const slice = yield* provider.getDiff({
      cwd: "/w",
      repository: "acme/web",
      host: "dev.azure.com",
      number: 7,
      ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
    });
    return { slice, reads };
  });

function patchedPaths(patch: string): ReadonlyArray<string> {
  return [...patch.matchAll(/^diff --git a\/(?<path>\S+) b\//gmu)].map(
    (match) => match.groups?.path ?? "",
  );
}

describe("getChangeRequest", () => {
  it.effect(
    "reads the pull request once for overlapping detail and conversation, then its diff",
    () =>
      Effect.gen(function* () {
        let reads = 0;
        const release = yield* Deferred.make<void>();
        const provider = yield* make.pipe(
          Effect.provide(
            makeAzLayer((proc) => {
              if (proc.args[0] === "repos" && proc.args[2] === "show") {
                reads += 1;
                return Deferred.await(release).pipe(Effect.andThen(jsonOutput(PULL_REQUEST_JSON)));
              }
              if (proc.args[0] === "repos" && proc.args[2] === "policy") return jsonOutput([]);
              const resource = flagValue(proc.args, "--resource");
              if (resource === "pullRequestIterations") return jsonOutput(iterationResponse);
              if (resource === "pullRequestIterationChanges") {
                return jsonOutput({ changeEntries: [makeChangeEntry("a.ts")] });
              }
              if (resource === "items") {
                return jsonOutput({
                  content: side("new", 2, 4),
                  contentMetadata: { isBinary: false },
                });
              }
              return jsonOutput({ value: [] });
            }),
          ),
        );
        const input = { cwd: "/w", repository: "acme/web", host: "dev.azure.com", number: 7 };

        // Clients request detail and conversation together; both start before the read returns.
        const detail = yield* Effect.forkChild(provider.getChangeRequest(input), {
          startImmediately: true,
        });
        const activity = yield* Effect.forkChild(provider.getChangeRequestActivity(input), {
          startImmediately: true,
        });
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(detail);
        yield* Fiber.join(activity);
        yield* provider.getDiff(input);

        expect(reads).toBe(1);
      }),
  );
});

describe("policy checks", () => {
  const REPOSITORY = {
    cwd: "/w",
    repository: "acme/web",
    host: "dev.azure.com",
    number: 7,
  };
  const BUILD_TYPE = "0609b952-1397-4640-95ec-e00a01b2c241";
  const evaluation = (status: string) => ({
    status,
    context: { buildId: 1 },
    configuration: {
      url: "https://dev.azure.com/acme/proj/_apis/policy/configurations/54",
      isBlocking: true,
      type: { id: BUILD_TYPE, displayName: "Build" },
      settings: { displayName: "PR validation" },
    },
  });

  const provide = (
    onPolicy: (
      proc: SourceControlHost.SourceControlProcessInput,
    ) => Effect.Effect<SourceControlHost.SourceControlProcessOutput, VcsProcessExitError>,
  ) =>
    make.pipe(
      Effect.provide(
        makeAzLayer((proc) => {
          if (proc.args[0] === "repos" && proc.args[2] === "show") {
            return jsonOutput(PULL_REQUEST_JSON);
          }
          if (proc.args[0] === "repos" && proc.args[2] === "policy") return onPolicy(proc);
          const resource = flagValue(proc.args, "--resource");
          if (resource === "pullRequestIterations") return jsonOutput(iterationResponse);
          if (resource === "pullRequestIterationChanges") return jsonOutput({ changeEntries: [] });
          return jsonOutput({ value: [] });
        }),
      ),
    );

  it.effect("keeps the detail readable when the policies are not", () =>
    Effect.gen(function* () {
      const provider = yield* provide((proc) => exitFailure(proc, "unavailable"));
      const detail = yield* provider.getChangeRequest(REPOSITORY);
      expect(detail.checks).toEqual([]);
    }),
  );

  it.effect("summarizes pending and failure checks as failing", () =>
    Effect.gen(function* () {
      const provider = yield* provide(() =>
        jsonOutput([evaluation("running"), evaluation("rejected")]),
      );
      const summary = yield* provider.getChangeRequestSummary!(REPOSITORY);
      expect(summary.checksState).toBe("failing");
    }),
  );
});

describe("getDiff reads", () => {
  it.effect("holds every reader together to one request's worth of processes", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
      let inFlight = 0;
      let peakInFlight = 0;

      const provider = yield* make.pipe(
        Effect.provide(
          makeAzLayer((proc) => {
            if (proc.args[0] === "repos" && proc.args[2] === "show") {
              return jsonOutput(PULL_REQUEST_JSON);
            }
            const resource = flagValue(proc.args, "--resource");
            if (resource === "pullRequestIterations") return jsonOutput(iterationResponse);
            if (resource === "pullRequestIterationChanges") {
              return jsonOutput({ changeEntries: paths.map((path) => makeChangeEntry(path)) });
            }
            return Effect.gen(function* () {
              inFlight += 1;
              peakInFlight = Math.max(peakInFlight, inFlight);
              // Yield like a subprocess to exercise concurrency.
              yield* Effect.yieldNow;
              yield* Effect.yieldNow;
              inFlight -= 1;
              return output(
                JSON.stringify({
                  content: side("new", 2, 4),
                  contentMetadata: { isBinary: false },
                }),
              );
            });
          }),
        ),
      );

      const readDiff = (number: number) =>
        provider.getDiff({ cwd: "/w", repository: "acme/web", host: "dev.azure.com", number });

      yield* Effect.all([readDiff(7), readDiff(8)], { concurrency: 2 });

      expect(peakInFlight).toBeLessThanOrEqual(MAX_DIFF_SPAWNS);
    }),
  );

  it.effect("reads a slice's files in one blob batch, and per file only what it missed", () =>
    Effect.gen(function* () {
      const id = (digit: string) => digit.repeat(40);
      const aOld = id("1");
      const aNew = id("2");
      const bOld = id("3");
      const bNew = id("4");
      const cOld = id("5");
      const cNew = id("6");
      const goneOld = id("7");
      const addedNew = id("8");
      const paths = ["a.ts", "b.ts", "c.ts", "gone.ts", "added.ts"];
      const changeEntries = [
        makeChangeEntry("a.ts", { objectId: aNew, originalObjectId: aOld }),
        makeChangeEntry("b.ts", { objectId: bNew, originalObjectId: bOld }),
        makeChangeEntry("c.ts", { objectId: cNew, originalObjectId: cOld }),
        makeChangeEntry("gone.ts", {
          changeType: "delete",
          objectId: null,
          originalObjectId: goneOld,
        }),
        makeChangeEntry("added.ts", {
          changeType: "add",
          objectId: addedNew,
          originalObjectId: null,
        }),
      ];
      const newIds = new Set([aNew, bNew, cNew, addedNew]);
      const batches: ReadonlyArray<string>[] = [];
      const reads: string[] = [];

      const provider = yield* make.pipe(
        Effect.provide(
          makeAzLayer((proc) => {
            if (proc.args[0] === "repos" && proc.args[2] === "show") {
              return jsonOutput(PULL_REQUEST_JSON);
            }
            const resource = flagValue(proc.args, "--resource");
            if (resource === "pullRequestIterations") return jsonOutput(iterationResponse);
            if (resource === "pullRequestIterationChanges") return jsonOutput({ changeEntries });
            if (resource === "blobs") {
              const ids = JSON.parse(
                NodeFS.readFileSync(flagValue(proc.args, "--in-file")!, "utf8"),
              ) as string[];
              batches.push(ids);
              // Azure left one side of b.ts out, as it does for a file only it can decode.
              NodeFS.writeFileSync(
                flagValue(proc.args, "--out-file")!,
                storedZip(
                  ids
                    .filter((blobId) => blobId !== bOld)
                    .map((blobId) => ({
                      name: blobId.toLowerCase(),
                      data: side(newIds.has(blobId) ? "new" : "old", 2, 4),
                    })),
                ),
              );
              return Effect.succeed(output(""));
            }
            const path = (queryParam(proc.args, "path") ?? "").replace(/^\//u, "");
            const commit = queryParam(proc.args, "versionDescriptor.version");
            reads.push(`${commit}:${path}`);
            return jsonOutput({
              content: side(commit === ITERATION.headCommit ? "new" : "old", 2, 4),
              contentMetadata: { isBinary: false },
            });
          }),
        ),
      );

      const slice = yield* provider.getDiff({
        cwd: "/w",
        repository: "acme/web",
        host: "dev.azure.com",
        number: 7,
      });

      expect(patchedPaths(slice.patch)).toEqual(paths);
      expect(slice.patch.match(/^@@ /gmu)).toHaveLength(paths.length);
      expect(batches).toEqual([[aOld, aNew, bOld, bNew, cOld, cNew, goneOld, addedNew]]);
      expect(reads.toSorted()).toEqual(["base:b.ts", "head:b.ts"]);
    }),
  );

  it.effect("serves a later slice from the iteration and change list the first one read", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
      let iterationReads = 0;
      let changeReads = 0;

      const provider = yield* make.pipe(
        Effect.provide(
          makeAzLayer((proc) => {
            if (proc.args[0] === "repos" && proc.args[2] === "show") {
              return jsonOutput(PULL_REQUEST_JSON);
            }
            const resource = flagValue(proc.args, "--resource");
            if (resource === "pullRequestIterations") {
              iterationReads += 1;
              return jsonOutput(iterationResponse);
            }
            if (resource === "pullRequestIterationChanges") {
              changeReads += 1;
              return jsonOutput({ changeEntries: paths.map((path) => makeChangeEntry(path)) });
            }
            const commit = queryParam(proc.args, "versionDescriptor.version");
            return jsonOutput({
              content: side(commit === ITERATION.headCommit ? "new" : "old", 100, 900),
              contentMetadata: { isBinary: false },
            });
          }),
        ),
      );
      const readDiff = (cursor?: string) =>
        provider.getDiff({
          cwd: "/w",
          repository: "acme/web",
          host: "dev.azure.com",
          number: 7,
          ...(cursor === undefined ? {} : { cursor }),
        });

      const first = yield* readDiff();
      const second = yield* readDiff(first.nextCursor ?? undefined);

      expect(patchedPaths(second.patch)).toEqual(["c.ts", "d.ts"]);
      expect(iterationReads).toBe(1);
      expect(changeReads).toBe(1);
    }),
  );

  it.effect("keeps the patch in the order the change was listed, whoever answered first", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"];
      const read = yield* readSlice({ paths, lines: 2, width: 4 });

      expect(patchedPaths(read.slice.patch)).toEqual(paths);
      expect(read.slice.nextCursor).toBeNull();
    }),
  );

  it.effect("leaves a file the host refused listed without its hunks, in its place", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts"];
      const read = yield* readSlice({ paths, lines: 2, width: 4, refused: ["b.ts"] });

      expect(patchedPaths(read.slice.patch)).toEqual(paths);
      expect(read.slice.truncated).toBe(true);
      expect(read.slice.patch).toContain("+++ b/b.ts\ndiff --git a/c.ts");
      expect(read.slice.patch.match(/^@@ /gmu)).toHaveLength(2);
    }),
  );
});

describe("what one diff slice spends", () => {
  it.effect("stops on the byte ceiling without carrying what it read past it", () =>
    Effect.gen(function* () {
      const paths = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
      const read = yield* readSlice({ paths, lines: 100, width: 900 });

      expect(read.slice.patch.length).toBeGreaterThan(MAX_DIFF_SLICE_BYTES);
      expect(patchedPaths(read.slice.patch)).toEqual(["a.ts", "b.ts"]);
      expect(read.slice.nextCursor).toBe(`${ITERATION.id}:2`);
      expect(new Set(read.reads)).toEqual(new Set(["a.ts", "b.ts", "c.ts", "d.ts"]));
    }),
  );
});
