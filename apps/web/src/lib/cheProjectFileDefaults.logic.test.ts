import { EnvironmentId, type ProjectReadFileResult } from "@cheche/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { peekCheProjectFile, readCheProjectFile } from "./cheProjectFileDefaults";

const environmentId = EnvironmentId.make("environment-1");

function cheJson(contents: string): ProjectReadFileResult {
  return { relativePath: "che.json", contents, byteLength: contents.length, truncated: false };
}

function stubProjectFile() {
  const query = Atom.make<AsyncResult.AsyncResult<ProjectReadFileResult, never>>(
    AsyncResult.initial(),
  );
  const optimistic = Atom.make<{ data: ProjectReadFileResult } | null>(null);
  vi.spyOn(projectEnvironment, "readFile").mockReturnValue(query as never);
  vi.spyOn(projectEnvironment, "optimisticFile").mockReturnValue(optimistic as never);
  return query;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("peekCheProjectFile", () => {
  it.each([
    [
      "after a read",
      AsyncResult.success(cheJson('{"defaultThreadEnvMode":"local"}')),
      { defaultThreadEnvMode: "local" },
    ],
    [
      "while a refresh is in flight",
      AsyncResult.waiting(AsyncResult.success(cheJson('{"defaultThreadEnvMode":"local"}'))),
      undefined,
    ],
  ])("returns the cached file %s", (_, result, expected) => {
    const query = stubProjectFile();
    appAtomRegistry.set(query, result);
    expect(peekCheProjectFile(environmentId, "/repo")).toEqual(expected);
  });
});

describe("readCheProjectFile", () => {
  const cached = cheJson('{"defaultThreadEnvMode":"worktree"}');

  it.each([
    [
      "takes a refresh that finds no file",
      AsyncResult.success({ ...cached, contents: "", exists: false }),
      null,
    ],
    [
      "keeps the last file when a refresh fails",
      AsyncResult.failure<ProjectReadFileResult, never>(Cause.die("read failed"), {
        previousSuccess: Option.some(AsyncResult.success(cached)),
      }),
      { defaultThreadEnvMode: "worktree" },
    ],
  ])("%s", async (_, settled, expected) => {
    const query = stubProjectFile();
    appAtomRegistry.set(query, AsyncResult.waiting(AsyncResult.success(cached)));
    const read = readCheProjectFile(environmentId, "/repo");
    appAtomRegistry.set(query, settled);
    await expect(read).resolves.toEqual(expected);
  });
});
