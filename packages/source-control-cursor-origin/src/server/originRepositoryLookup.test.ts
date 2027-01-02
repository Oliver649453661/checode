import { assert, describe, it } from "@effect/vitest";

import { originRepositoryPath, parseOriginRepository } from "./OriginCli.ts";

describe("Origin repository lookup normalization", () => {
  it("normalizes owner/name and Cursor Origin URLs into the API repository path", () => {
    const validInputs = [
      "bedair81/mic-mute-tray",
      "  bedair81/mic-mute-tray.git  ",
      "https://origin.cursor.com/bedair81/mic-mute-tray.git",
      "git@origin.cursor.com:bedair81/mic-mute-tray.git",
      "ssh://git@origin.cursor.com/bedair81/mic-mute-tray.git",
      "https://cursor.com/codebase/bedair81/mic-mute-tray",
      "https://www.cursor.com/codebase/bedair81/mic-mute-tray/",
      "https://cursor.com/codebase/bedair81/mic-mute-tray/tree/main",
      "https://cursor.com/codebase/bedair81/mic-mute-tray/blob/main/README.md",
    ];

    for (const repository of validInputs) {
      const normalized = parseOriginRepository(repository);
      assert.strictEqual(normalized, "bedair81/mic-mute-tray", repository);
      if (normalized !== null) {
        assert.strictEqual(
          originRepositoryPath(normalized),
          "/v1/origin/repos/bedair81/mic-mute-tray",
          repository,
        );
      }
    }
  });
});
