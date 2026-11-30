import { assert, it } from "@effect/vitest";

import {
  repositoryPathFromRemoteUrl,
  transportSafeSourceControlErrorValue,
} from "./SourceControlProvider.ts";

it("removes URL credentials, query parameters, and fragments from error transport values", () => {
  assert.strictEqual(
    transportSafeSourceControlErrorValue(
      "https://user:secret@example.test/org/repo/pull/42?token=secret#discussion",
    ),
    "https://example.test/org/repo/pull/42",
  );
});

it.each([
  ["git@github.com:Cheche/checode.git", "Cheche/checode"],
  ["git@github.com:/Cheche/checode.git", "Cheche/checode"],
  ["github.com:Cheche/checode.git", "Cheche/checode"],
  ["github.com:/Cheche/checode.git", "Cheche/checode"],
  ["gitlab.com:Cheche/platform/checode", "Cheche/platform/checode"],
  ["hg::user@host:Owner/Repo.git", null],
  ["https://github.com/Cheche/checode.git", "Cheche/checode"],
  ["https://github.com/Cheche/checode.git?view=compact", "Cheche/checode"],
  ["https://github.com/Cheche/checode.git#section", "Cheche/checode"],
  ["C:/repos/checode", null],
  ["file:///tmp/Cheche/checode.git", null],
])("reads the repository path of %s", (remoteUrl, expected) => {
  assert.strictEqual(repositoryPathFromRemoteUrl(remoteUrl), expected);
});
