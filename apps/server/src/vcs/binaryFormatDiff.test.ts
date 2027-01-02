import { describe, expect, it } from "vite-plus/test";

import { collapseBinaryFormatPatches } from "./binaryFormatDiff.ts";

describe("collapseBinaryFormatPatches", () => {
  it("collapses binary format hunks, strips trailing tab, and keeps subsequent text patches", () => {
    const patch = [
      "diff --git a/Watch Later.pdf b/Watch Later.pdf",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/Watch Later.pdf\t",
      "@@ -0,0 +1,2 @@",
      "+%PDF-1.4",
      "+diff --git looks like a header only without the plus",
      "diff --git a/notes.txt b/notes.txt",
      "index 2222222..3333333 100644",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "",
    ].join("\n");

    expect(collapseBinaryFormatPatches(patch)).toBe(
      [
        "diff --git a/Watch Later.pdf b/Watch Later.pdf",
        "new file mode 100644",
        "index 0000000..1111111",
        "Binary files /dev/null and b/Watch Later.pdf differ",
        "diff --git a/notes.txt b/notes.txt",
        "index 2222222..3333333 100644",
        "--- a/notes.txt",
        "+++ b/notes.txt",
        "@@ -1 +1 @@",
        "-old",
        "+new",
        "",
      ].join("\n"),
    );
  });

  it("keeps the trailing newline and truncation marker when a binary file is last", () => {
    const deleted =
      "diff --git a/old.png b/old.png\ndeleted file mode 100644\nindex 111..000\n--- a/old.png\n+++ /dev/null\n@@ -1 +0,0 @@\n-PNG\n";
    expect(collapseBinaryFormatPatches(deleted)).toBe(
      "diff --git a/old.png b/old.png\ndeleted file mode 100644\nindex 111..000\nBinary files a/old.png and /dev/null differ\n",
    );

    const truncated =
      "diff --git a/scan.pdf b/scan.pdf\nnew file mode 100644\nindex 000..111\n--- /dev/null\n+++ b/scan.pdf\n@@ -0,0 +1,9 @@\n+%PDF-1.4\n\n[truncated]";
    expect(collapseBinaryFormatPatches(truncated)).toBe(
      "diff --git a/scan.pdf b/scan.pdf\nnew file mode 100644\nindex 000..111\nBinary files /dev/null and b/scan.pdf differ\n\n[truncated]",
    );
  });

  it("skips header-like hunk lines until the next complete file boundary", () => {
    const text = [
      "diff --git a/notes b/notes",
      "--- a/notes",
      "+++ b/notes",
      "@@ -1 +1 @@",
      "--- a/fake.png",
      "+++ b/fake.png",
      "diff --combined notes",
      "--- a/also-fake.pdf",
      "+++ b/also-fake.pdf",
      "diff --git a/real.pdf b/real.pdf",
    ].join("\n");
    const patch = text + "\n--- a/real.pdf\n+++ b/real.pdf\n@@ -1 +1 @@\n-old\n+new";
    expect(collapseBinaryFormatPatches(patch)).toBe(
      text + "\nBinary files a/real.pdf and b/real.pdf differ",
    );
  });
});
