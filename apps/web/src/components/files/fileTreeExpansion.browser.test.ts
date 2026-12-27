import { expect, it } from "vite-plus/test";

import {
  areAllDirectoriesExpanded,
  coalesceReentrantCalls,
  createPanelTree,
  directoryPathsToLoad,
  pathsForExpansionWrite,
  setAllDirectoriesExpanded,
} from "./fileTreeExpansion";

const siblings = Array.from({ length: 105 }, (_, i) => `d${i}/`);

function fixture(paths: string[] = siblings) {
  const model = createPanelTree({ paths, initialExpansion: "closed" });
  function open(path: string) {
    const item = model.getItem(path);
    if (!item || !("expand" in item)) throw new Error(`Missing directory ${path}`);
    item.expand();
  }
  return { model, open, [Symbol.dispose]: () => model.cleanUp() };
}

it("observes a second directory opened by an earlier listener in the same notification", () => {
  using tree = fixture();
  const { model, open } = tree;
  const pending = new Set<string>();
  let notices = 0;
  model.subscribe(() => {
    if (++notices === 2) open("d2/");
  });
  const loaded = new Set<string>();
  const changes: string[][] = [];
  model.subscribe(() => {
    const previous = loaded.size;
    for (const path of directoryPathsToLoad(model, siblings, pending)) {
      const item = model.getItem(path);
      if (item && "isExpanded" in item && item.isExpanded()) loaded.add(path);
    }
    if (loaded.size !== previous) changes.push([...loaded]);
  });
  setAllDirectoriesExpanded(model, siblings, true);
  expect(notices).toBe(siblings.length);
  expect(changes).toHaveLength(siblings.length - 1);
  expect(changes[1]).toEqual(["d0/", "d1/", "d2/"]);
  expect(changes.at(-1)).toEqual(siblings);
});

it("finishes the current scan in order when loading a directory opens a sibling", () => {
  using tree = fixture();
  const { model, open } = tree;
  const pending = new Set<string>();
  const visits: string[][] = [];
  model.subscribe(
    coalesceReentrantCalls(() => {
      const scan: string[] = [];
      visits.push(scan);
      for (const path of directoryPathsToLoad(model, siblings, pending)) {
        scan.push(path);
        if (visits.length === 2 && path === "d1/") open("d2/");
      }
    }),
  );
  setAllDirectoriesExpanded(model, siblings, true);
  expect(visits[1]).toEqual(siblings.slice(1));
  expect(visits[2]).toEqual(siblings);
});

it("keeps insertion order through the storage limit, then prefers shallower folders", () => {
  const paths = ["root/", "root/z/", "root/a/", ...siblings];
  using tree = fixture(paths);
  const { model } = tree;
  const pending = new Set<string>();
  const expanded = new Set<string>();
  const writes: (readonly string[])[] = [];
  const allExpanded: boolean[] = [];
  let visited = 0;
  model.subscribe(() => {
    allExpanded.push(areAllDirectoriesExpanded(model, paths));
    for (const path of directoryPathsToLoad(model, paths, pending)) {
      visited++;
      const item = model.getItem(path);
      if (item && "isExpanded" in item && item.isExpanded()) expanded.add(path);
      else expanded.delete(path);
    }
    writes.push(pathsForExpansionWrite(model, expanded, pending));
  });
  setAllDirectoriesExpanded(model, paths, true);
  expect(visited).toBeLessThan(paths.length * 3);
  expect(allExpanded).toEqual(paths.map((_, i) => i === paths.length - 1));
  expect(writes[99]).toEqual(paths.slice(0, 100));
  expect(writes[100]).toEqual(["root/", ...siblings.slice(0, 98), "root/z/"]);
  expect(writes.at(-1)).toEqual(["root/", ...siblings.slice(0, 99)]);
  expect(areAllDirectoriesExpanded(model, paths)).toBe(true);
  setAllDirectoriesExpanded(model, paths, false);
  expect(writes.at(-1)).toEqual([]);
  expect(allExpanded.slice(paths.length)).toEqual(paths.map(() => false));
  expect(areAllDirectoriesExpanded(model, paths)).toBe(false);
});

it("resynchronizes when a selection callback interrupts a nested path reset", () => {
  const model = createPanelTree({
    paths: [...siblings, "x.ts", "y.ts"],
    initialSelectedPaths: ["x.ts", "y.ts"],
    initialExpansion: "closed",
    onSelectionChange: () => {
      throw new Error("selection interrupted");
    },
  });
  try {
    let notices = 0;
    model.subscribe(() => {
      if (++notices === 2) {
        expect(() =>
          model.resetPaths([...siblings, "x.ts"], { initialExpandedPaths: siblings.slice(0, 3) }),
        ).toThrow("selection interrupted");
      }
    });
    const loaded = new Set<string>();
    const pending = new Set<string>();
    model.subscribe(() => {
      for (const path of directoryPathsToLoad(model, siblings, pending)) {
        const item = model.getItem(path);
        if (item && "isExpanded" in item && item.isExpanded()) loaded.add(path);
      }
    });
    setAllDirectoriesExpanded(model, siblings, true);
    expect([...loaded]).toEqual(siblings);
  } finally {
    model.cleanUp();
  }
});
