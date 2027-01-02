import { EnvironmentId } from "@cheche/contracts";
import { expect, it, vi } from "vite-plus/test";

import { projectEnvironment } from "../state/projects";
import { getFileMetadataQueryAtom } from "./useFileMetadata";

const environmentId = EnvironmentId.make("env-a");

it.each([
  ["report:42", "/workspace", "/workspace/report:42"],
  ["/workspace/report:42", undefined, "/workspace/report:42"],
])("stats the literal chip path %s in %s", (path, cwd, expected) => {
  using _spy = vi
    .spyOn(projectEnvironment, "fileMetadata")
    .mockImplementation(({ input }) => input.path as never);
  expect(getFileMetadataQueryAtom(environmentId, path, cwd, null, true)).toBe(expected);
});

it("still strips line positions from terminal link references", () => {
  using _spy = vi
    .spyOn(projectEnvironment, "fileMetadata")
    .mockImplementation(({ input }) => input.path as never);
  expect(getFileMetadataQueryAtom(environmentId, "report:42", "/workspace")).toBe(
    "/workspace/report",
  );
});
