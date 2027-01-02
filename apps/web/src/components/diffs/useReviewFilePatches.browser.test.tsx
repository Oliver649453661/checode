import { RegistryContext } from "@effect/atom-react";
import type { ReviewDiffPreviewSource } from "@cheche/contracts";
import { EnvironmentId } from "@cheche/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";
import { reviewEnvironment } from "~/state/review";

import { useReviewFilePatches } from "./useReviewFilePatches";

type PatchAtom = Atom.Writable<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>;

function setupPatches() {
  const patches = new Map<string, PatchAtom>();
  const counter = { lookups: 0 };
  const spy = vi
    .spyOn(reviewEnvironment, "diffFilePatch")
    .mockImplementation(
      (target: { input: { cacheKey: string; request: { file: { path: string } } } }) => {
        counter.lookups++;
        const key = JSON.stringify([target.input.cacheKey, target.input.request.file.path]);
        let atom = patches.get(key);
        if (!atom) {
          atom = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
            AsyncResult.initial(),
          );
          patches.set(key, atom);
        }
        return atom as ReturnType<typeof reviewEnvironment.diffFilePatch>;
      },
    );
  const registry = AtomRegistry.make();
  return {
    patches,
    registry,
    get lookups() {
      return counter.lookups;
    },
    [Symbol.dispose]() {
      spy.mockRestore();
      registry.dispose();
    },
  };
}

function source(paths: string[], hash: string): ReviewDiffPreviewSource {
  return {
    id: "working-tree",
    kind: "working-tree",
    title: "Uncommitted",
    baseRef: "HEAD",
    headRef: null,
    diff: "",
    diffHash: hash,
    truncated: false,
    patchesDeferred: true,
    files: paths.map((path) => ({ path, previousPath: null, additions: 1, deletions: 1 })),
  };
}

function Probe({
  source,
  theme = "dark",
  onFiles,
}: {
  source: ReviewDiffPreviewSource;
  theme?: "light" | "dark";
  onFiles?: (files: ReadonlyArray<{ readonly hunks: ReadonlyArray<unknown> }>) => void;
}) {
  const files = useReviewFilePatches({
    environmentId: EnvironmentId.make("environment"),
    cwd: "/project",
    source,
    baseRef: "HEAD",
    ignoreWhitespace: false,
    theme,
    previewInput: { cwd: "/project", metadataOnly: true },
    preview: null,
  });
  onFiles?.(files.renderableFiles);
  return (
    <>
      <button onClick={() => files.requestFile("f.txt")}>Open f</button>
      <button onClick={() => files.loadNextFiles()}>Load next</button>
      <output>Pending files: {files.remainingFileCount}</output>
      {files.renderableFiles.map((file) => (
        <div key={`${file.name}:${file.type}`}>
          <span>
            {file.name}:{file.hunks.length ? "loaded" : "pending"}
          </span>
          <span>{file.type}</span>
        </div>
      ))}
    </>
  );
}

it("retains automatic and explicitly opened files through metadata insertion, refresh failure and retry", async () => {
  using ctx = setupPatches();
  const { patches, registry } = ctx;
  const tracked = source(["b.txt", "c.txt", "d.txt", "e.txt", "f.txt"], "tracked");
  const view = (source: ReviewDiffPreviewSource) => (
    <RegistryContext.Provider value={registry}>
      <Probe source={source} />
    </RegistryContext.Provider>
  );
  await using screen = await render(view(tracked));
  await userEvent.click(screen.getByRole("button", { name: "Open f" }));
  const atom = [...patches].find(([key]) => JSON.parse(key)[1] === "f.txt")![1];
  const loaded = AsyncResult.success({
    ...tracked,
    diff: "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-old\n+new\n",
    files: tracked.files!.filter((f) => f.path === "f.txt"),
  });
  await act(() => registry.set(atom, loaded));
  await expect.element(screen.getByText("f.txt:loaded")).toBeVisible();
  const automatic = [...patches].find(([key]) => JSON.parse(key)[1] === "e.txt")![1];
  await act(() =>
    registry.set(
      automatic,
      AsyncResult.success({
        ...loaded.value,
        diff: loaded.value.diff.replaceAll("f.txt", "e.txt"),
        files: tracked.files!.filter((file) => file.path === "e.txt"),
      }),
    ),
  );
  await expect.element(screen.getByText("e.txt:loaded")).toBeVisible();
  const complete = source(["a-new.txt", ...tracked.files!.map((f) => f.path)], "complete");
  await screen.rerender(
    view({
      ...complete,
      files: complete.files!.map((file) =>
        file.path === "a-new.txt" ? { ...file, changeType: "new" } : file,
      ),
    }),
  );
  await expect.element(screen.getByText("a-new.txt:pending")).toBeVisible();
  await expect.element(screen.getByText("new", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("e.txt:loaded")).toBeVisible();
  await expect.element(screen.getByText("f.txt:loaded")).toBeVisible();
  await act(() =>
    registry.set(
      atom,
      AsyncResult.fail(new Error("refresh failed"), { previousSuccess: Option.some(loaded) }),
    ),
  );
  await expect.element(screen.getByText("f.txt:loaded")).toBeVisible();
  await act(() => registry.set(atom, loaded));
  await expect.element(screen.getByText("f.txt:loaded")).toBeVisible();
});

it("loads a long diff batch by batch with one patch lookup and one placeholder per file", async () => {
  using ctx = setupPatches();
  const { patches, registry } = ctx;
  const paths = Array.from({ length: 40 }, (_, index) => `long-${39 - index}.txt`);
  const large = source(paths, "large");
  const placeholders = new Set<object>();
  const view = (theme: "light" | "dark") => (
    <RegistryContext.Provider value={registry}>
      <Probe
        source={large}
        theme={theme}
        onFiles={(files) => {
          for (const file of files) if (!file.hunks.length) placeholders.add(file);
        }}
      />
    </RegistryContext.Provider>
  );
  await using screen = await render(view("dark"));
  for (let remaining = paths.length; remaining > 0; remaining -= 4) {
    for (const [key, atom] of patches) {
      if (registry.get(atom)._tag !== "Initial") continue;
      const path = JSON.parse(key)[1] as string;
      const diff = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-old\n+new\n`;
      await act(() =>
        registry.set(
          atom,
          AsyncResult.success({ ...source([path], path), diff, patchesDeferred: false }),
        ),
      );
    }
    await expect.element(screen.getByText(`Pending files: ${remaining - 4}`)).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Load next" }));
  }
  await screen.rerender(view("light"));
  await expect
    .poll(() =>
      [...screen.container.querySelectorAll("div > span:first-child")].map(
        (node) => node.textContent,
      ),
    )
    .toEqual(paths.toReversed().map((path) => `${path}:loaded`));
  expect(ctx.lookups, "diffFilePatch lookups").toBe(paths.length);
  expect(placeholders.size, "pending placeholder objects").toBe(paths.length);
});
