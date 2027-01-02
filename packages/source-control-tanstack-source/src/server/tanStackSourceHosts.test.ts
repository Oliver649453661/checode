import { describe, expect, it } from "vite-plus/test";

import { parseTanStackSourceRemote, tanStackSourceRepositoryPath } from "./tanStackSourceHosts.ts";

describe("tanStackSourceRepositoryPath", () => {
  it.each([
    ["@acme/web", "acme/web"],
    ["/@acme/web.git/", "acme/web"],
    ["acme/..", null],
  ])("reads %s as %s", (path, repository) => {
    expect(tanStackSourceRepositoryPath(path)).toBe(repository);
  });
});

describe("parseTanStackSourceRemote", () => {
  it("resolves the clone URL", () => {
    expect(parseTanStackSourceRemote("https://source.tanstack.com/@tanstack/ai.git")).toEqual({
      host: "source.tanstack.com",
      repository: "tanstack/ai",
    });
  });
});
