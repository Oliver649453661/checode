import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as CheProjectFileLoader from "./CheProjectFileLoader.ts";

const layerTest = ProjectFaviconResolver.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(CheProjectFileLoader.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "checode-project-favicon-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.layer(layerTest)("ProjectFaviconResolverLive", (it) => {
  it.effect("does not resolve a che.json iconPath outside the workspace root", () =>
    Effect.gen(function* () {
      const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
      const parent = yield* makeTempDir;
      const cwd = `${parent}/app`;
      yield* writeTextFile(parent, "secret.svg", "<svg>secret</svg>");
      yield* writeTextFile(cwd, "che.json", '{ "iconPath": "../secret.svg" }');

      const resolved = yield* resolver.resolvePath(cwd);

      expect(resolved).toBeNull();
    }),
  );

  it.effect("skips icon metadata paths outside the workspace", () =>
    Effect.gen(function* () {
      const resolver = yield* ProjectFaviconResolver.ProjectFaviconResolver;
      const path = yield* Path.Path;
      const root = yield* makeTempDir;
      const cwd = path.join(root, "parent", "workspace");
      yield* writeTextFile(root, "outside.svg", "<svg>two-levels-up</svg>");
      yield* writeTextFile(root, "parent/outside.svg", "<svg>one-level-up</svg>");
      yield* writeTextFile(
        cwd,
        "index.html",
        '<link rel="icon" href="../../outside.svg"><link rel="icon" href="/%2e%2e%2f%2e%2e%2foutside.svg">',
      );
      yield* writeTextFile(cwd, "src/index.html", '<link rel="icon" href="../../outside.svg">');

      const resolved = yield* resolver.resolvePath(cwd);

      expect(resolved).toBeNull();
    }),
  );
});
