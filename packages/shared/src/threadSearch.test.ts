import { expect, it } from "vite-plus/test";
import { findThreadSearchOccurrences } from "./threadSearch.ts";

it("finds non-overlapping occurrences without invalidating Unicode offsets", () => {
  expect(findThreadSearchOccurrences("Deploy the Deployment", "deploy")).toEqual([0, 11]);
  expect(findThreadSearchOccurrences("aaaa", "aa")).toEqual([0, 2]);
  expect(findThreadSearchOccurrences("İİİ needle", "needle")).toEqual([4]);
  expect(findThreadSearchOccurrences('Add "use client" at the top', "“use client”")).toEqual([4]);
  expect(findThreadSearchOccurrences("Add “use client” at the top", '"use client"')).toEqual([4]);
  expect(findThreadSearchOccurrences("Sure, I’ll check", "i'll")).toEqual([6]);
  expect(findThreadSearchOccurrences("İKa. ika.", "ika.")).toEqual([0, 5]);
});
