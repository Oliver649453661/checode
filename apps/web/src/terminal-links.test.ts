import { describe, expect, it } from "vite-plus/test";

import {
  collectWrappedTerminalLinkLine,
  extractTerminalLinks,
  isTerminalUrl,
  resolveTerminalLinkTarget,
  type TerminalBufferLineLike,
} from "./terminal-links";

function createBufferLine(text: string, isWrapped = false): TerminalBufferLineLike {
  return {
    isWrapped,
    translateToString: (trimRight = false) => (trimRight ? text.replace(/\s+$/u, "") : text),
  };
}

describe("extractTerminalLinks", () => {
  it.each([
    ["see https://example.com/foo(bar).", ["https://example.com/foo(bar)"]],
    ["(https://example.com/a(b(c)))", ["https://example.com/a(b(c))"]],
    ["**https://example.com**", ["https://example.com"]],
    ["[docs](https://example.com/a?b=1#c) more", ["https://example.com/a?b=1#c"]],
    ["on http://[::1]:3000/", ["http://[::1]:3000/"]],
    ["https://example.com/a。次", ["https://example.com/a"]],
    ["See “https://example.com/docs” for details", ["https://example.com/docs"]],
    ["See “https://example.com/Theo’s-page” here", ["https://example.com/Theo’s-page"]],
    ["see [(https://example.com/docs).]", ["https://example.com/docs"]],
    ["see [https://example.com/a)b(c).]", ["https://example.com/a)b(c)"]],
    [
      "[see https://example.com/?q[0]=1](https://example.com/wiki/Foo_(bar))",
      ["https://example.com/?q[0]=1", "https://example.com/wiki/Foo_(bar)"],
    ],
  ])("finds the URLs in %j", (line, urls) => {
    const links = extractTerminalLinks(line);
    expect(links.map((link) => link.text)).toEqual(urls);
    expect(links.every((link) => link.kind === "url" && isTerminalUrl(link.text))).toBe(true);
  });

  it("extracts a URL label and local path destination from a Markdown link", () => {
    expect(extractTerminalLinks("[https://example.com](./src/main.ts:12)")).toEqual([
      { kind: "url", text: "https://example.com", start: 1, end: 20 },
      { kind: "path", text: "./src/main.ts:12", start: 22, end: 38 },
    ]);
  });

  it.each([
    ["modified:   src/config/url.zig", ["src/config/url.zig"]],
    ["Edit src/main.ts.", ["src/main.ts"]],
    ["Loading /usr/share/foo...", ["/usr/share/foo"]],
    [String.raw`cat src/my\ file.ts:2`, ["src/my file.ts:2"]],
    [String.raw`cat 'src/my\ file.ts'`, [String.raw`src/my\ file.ts`, "src/my"]],
    [String.raw`copy C:\foo\ bar.ts`, [String.raw`C:\foo`]],
    [String.raw`\\server\share\a.ts`, [String.raw`\\server\share\a.ts`]],
    [String.raw`  --> \\?\C:\repo\src\main.rs:4:5`, [String.raw`\\?\C:\repo\src\main.rs:4:5`]],
    [String.raw`error: \\?\UNC\srv\share\repo\a.rs:2`, [String.raw`\\?\UNC\srv\share\repo\a.rs:2`]],
    ["cd ../..", ["../.."]],
    ["cat ~/.config/app `./b.txt`", ["~/.config/app", "./b.txt"]],
    ["(@scope/pkg/src/a.ts, docs/b.md)", ["@scope/pkg/src/a.ts", "docs/b.md"]],
    ["src/app/(home)/[[...slug]]/page.tsx", ["src/app/(home)/[[...slug]]/page.tsx"]],
    ["src/routes/{-$locale}/about.tsx:3:5", ["src/routes/{-$locale}/about.tsx:3:5"]],
    ["app/(home,search)/[user].tsx:3:5", ["app/(home,search)/[user].tsx:3:5"]],
    ["(home)/page.tsx", ["(home)/page.tsx"]],
    ["app/@modal/(.)photo/[id]/page.tsx:3:5", ["app/@modal/(.)photo/[id]/page.tsx:3:5"]],
    ["app/a/b/(..)(..)photo/page.tsx:3:5", ["app/a/b/(..)(..)photo/page.tsx:3:5"]],
    ["src/routes/[id=integer]/+page.ts:3:5", ["src/routes/[id=integer]/+page.ts:3:5"]],
    ["file:///repo/app/(home)/page.tsx", ["file:///repo/app/(home)/page.tsx"]],
    ["routes/$id.tsx", ["routes/$id.tsx"]],
    ["گزارش‌ها/界.md", ["گزارش‌ها/界.md"]],
    ["see ~/Docs/Theo’s/plan.md:3", ["~/Docs/Theo’s/plan.md:3"]],
    ["see ‘/tmp/dir/notes.md’ now", ["/tmp/dir/notes.md"]],
    ["**see (/src/*.ts)** and `/tmp/*`", ["/src/*.ts", "/tmp/*"]],
    ["src/lib.rs:/// Returns the sum", ["src/lib.rs"]],
    [String.raw`C:\repo\a.ts:3`, [String.raw`C:\repo\a.ts:3`]],
    ["a.c++:12:3", ["a.c++:12:3"]],
    ['"bad!" at src/a.ts "(note)"', ["src/a.ts"]],
    ["./Photos(3)", ["./Photos"]],
    ['see "src/my contact@support.vue:12:3".', ["src/my contact@support.vue:12:3", "src/my"]],
    [
      String.raw`{"msg":"Failed to load \"src/my app.ts:12:4\" from disk"}`,
      ["src/my app.ts:12:4", "src/my", "app.ts:12:4"],
    ],
    [`{"msg":"ENOENT: no such file, open '/tmp/my file.txt'"}`, ["/tmp/my file.txt", "/tmp/my"]],
  ])("finds the paths in %j", (line, paths) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual(paths);
  });

  it.each([
    ["src/a.ts:3:7 - error", "src/a.ts:3:7"],
    ["src/a.ts:12:const x = 1", "src/a.ts:12"],
    ["src/a.ts:const x = 1", "src/a.ts"],
    ["src/a.ts(3,7): error", "src/a.ts:3:7"],
    ["a.ts:3:7: error", "a.ts:3:7"],
    ["src/foo.cpp(10): error C2065: 'x'", "src/foo.cpp:10"],
    ["/home/me/game/main.odin(12:5) Error: Undeclared", "/home/me/game/main.odin:12:5"],
    ["    at main (/repo/a.js:2:9)", "/repo/a.js:2:9"],
    ["    at file:///repo/a%20b.mjs:2:9", "file:///repo/a%20b.mjs#L2C9"],
    ["    at file:///tmp/what's-new/main.mjs:2:9", "file:///tmp/what's-new/main.mjs#L2C9"],
    ["    at main (file:///tmp/esm/boom.mjs#v1:2:9)", "file:///tmp/esm/boom.mjs#L2C9"],
    ["    at main (file:///c%3A/my%20app/boom.mjs:10:15)", "file:///c:/my%20app/boom.mjs#L10C15"],
    ['  File "main.py", line 12, in f', "main.py:12"],
    ['"src/a.ts":42:7', "src/a.ts:42:7"],
    ["./run.sh: line 3: foo", "./run.sh:3"],
    ["team’s.sh: line 3: foo: command not found", "team’s.sh:3"],
    ["in /srv/index.php on line 4", "/srv/index.php:4"],
    ["ERROR in ./src/index.js 5:0-30", "./src/index.js:5"],
    ["ERROR in /repo/src/App.tsx 12:4-14:2", "/repo/src/App.tsx:12"],
    ["ERROR in ./src/index.js 5:0-30 later", "./src/index.js"],
    ["src/main.js (1:9)", "src/main.js:1"],
    ["src/main.js (1:9) later", "src/main.js"],
    ['[!] RollupError: src/main.js (1:9): "nope" is not exported', "src/main.js:1"],
    ["src/Main.hs:(10,5)-(12,3)", "src/Main.hs:10:5"],
    ["Makefile:2: *** missing separator.", "Makefile:2"],
    ["[ERROR] /repo/src/App.java:[10,5] cannot find symbol", "/repo/src/App.java:10:5"],
    ["[ERROR] /repo/src/App.java:[10] cannot find symbol", "/repo/src/App.java:10"],
    ["   at App.Main() in /repo/Program.cs:line 29", "/repo/Program.cs:29"],
    ["./deploy.fish (line 12): ", "./deploy.fish:12"],
    ["see ./deploy.fish (line 12", "./deploy.fish"],
    ["Build file '/repo/build.gradle' line: 12", "/repo/build.gradle:12"],
    ["  src/styles/partials/_mix.scss 1:19  m()", "src/styles/partials/_mix.scss:1:19"],
    ["compiled src/styles/main.scss 2:6 times", "src/styles/main.scss"],
    ["./deploy.ksh[4]: f: line 2: foo: not found", "./deploy.ksh:4"],
    ["src/a.ts-12-  const x = 1;", "src/a.ts:12"],
    ["/repo/build.v1-2-debug/src/a.cs:12:3", "/repo/build.v1-2-debug/src/a.cs:12:3"],
    ["/repo/a.ts-12-backup:hello", "/repo/a.ts-12-backup"],
    ["SyntaxError: /repo/src/App.jsx: Unexpected token (10:5)", "/repo/src/App.jsx:10"],
    [
      "[plugin:vite:react-babel] /repo/src/App.jsx: Missing semicolon. (3:4)",
      "/repo/src/App.jsx:3",
    ],
    ["SyntaxError: /repo/src/App.jsx: Unexpected token (10:5) later", "/repo/src/App.jsx"],
    ["[error] src/bad.js: SyntaxError: Unexpected token (2:11)", "src/bad.js:2:11"],
    ["[error] bad.js: SyntaxError: Unexpected token (2:11)", "bad.js:2:11"],
    ["troff:ls.1:3: warning: macro 'foo' not defined", "ls.1:3"],
    ["mandoc: ls.1:3:2: ERROR: skipping unknown macro", "ls.1:3:2"],
  ])("reads the position next to the path in %j", (line, text) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual([text]);
  });

  it("offers grep -C context line location before the literal token", () => {
    expect(extractTerminalLinks("./src/a.ts-12-const x = 1;").map((link) => link.text)).toEqual([
      "./src/a.ts:12",
      "./src/a.ts-12-const",
    ]);
  });

  it("captures Node stack frames with colons and spaces before inner splits", () => {
    const target = "/tmp/queue:old/source dir/index.js:14:6";
    for (const frame of [`    at load (${target})`, `at ${target}`]) {
      expect(extractTerminalLinks(frame).map((link) => link.text)[0]).toBe(target);
    }
  });

  it("unescapes JSON-escaped Windows paths while preserving spans and ignoring bogus UNC slices", () => {
    const line = String.raw`{"path":"C:\\Users\\alice\\app.ts"}`;
    const start = line.indexOf("C:");
    const end = line.indexOf(".ts") + 3;
    expect(extractTerminalLinks(line)).toEqual([
      { kind: "path", text: String.raw`C:\Users\alice\app.ts`, start, end },
    ]);

    const spaced = String.raw`{"path":"C:\\Users\\alice\\my app.ts"}`;
    expect(extractTerminalLinks(spaced)).toEqual([
      {
        kind: "path",
        text: String.raw`C:\Users\alice\my app.ts`,
        start: spaced.indexOf("C:"),
        end: spaced.indexOf(".ts") + 3,
      },
    ]);

    const withPos = String.raw`"C:\\Users\\alice\\app.ts":12:3`;
    expect(extractTerminalLinks(withPos)).toEqual([
      { kind: "path", text: String.raw`C:\Users\alice\app.ts:12:3`, start: 1, end: 25 },
    ]);

    const unc = String.raw`{"path":"\\\\server\\share\\a.ts"}`;
    expect(extractTerminalLinks(unc)).toEqual([
      {
        kind: "path",
        text: String.raw`\\server\share\a.ts`,
        start: unc.indexOf("\\\\"),
        end: unc.indexOf(".ts") + 3,
      },
    ]);

    // Unquoted C:\\Users must not produce a bogus \\Users UNC root.
    expect(extractTerminalLinks(String.raw`C:\\Users`)).toEqual([]);
  });

  it("normalizes file:// hashes and preserves query strings without truncating pathnames", () => {
    expect(extractTerminalLinks("file:///repo/a.ts#L10:5").map((link) => link.text)).toEqual([
      "file:///repo/a.ts#L10C5",
    ]);
    expect(extractTerminalLinks("file:///repo/a.ts#L10C5").map((link) => link.text)).toEqual([
      "file:///repo/a.ts#L10C5",
    ]);
    expect(extractTerminalLinks("file:///repo/a.ts#L10").map((link) => link.text)).toEqual([
      "file:///repo/a.ts#L10",
    ]);
    expect(extractTerminalLinks("file:///repo/a.ts?v=1#L10:5").map((link) => link.text)).toEqual([
      "file:///repo/a.ts?v=1#L10C5",
    ]);
    expect(extractTerminalLinks("file:///repo/a.ts:10:5?v=1").map((link) => link.text)).toEqual([
      "file:///repo/a.ts?v=1#L10C5",
    ]);
    expect(extractTerminalLinks("file:///repo/a.ts?v=1").map((link) => link.text)).toEqual([
      "file:///repo/a.ts?v=1",
    ]);
  });

  it.each([
    ["deploy job.sh: line 3: missing_tool: command not found", "deploy job.sh:3"],
    ["app: my app/main.c:3: main: Assertion `1 + 1 == 3' failed.", "my app/main.c:3"],
    ["In file included from release src/main.c:1:", "release src/main.c:1"],
    ["Breakpoint 1 at 0x112d: file my app/main.c, line 2.", "my app/main.c:2"],
    ["psql:my app/setup.sql:2: ERROR:  syntax error", "my app/setup.sql:2"],
  ])("offers the spaced diagnostic path in %j first", (line, expected) => {
    expect(extractTerminalLinks(line)[0]?.text).toBe(expected);
  });

  it.each([
    ["open 'my dir/a.txt'", ["my dir/a.txt", "dir/a.txt"]],
    ['"src/my file.ts":42:7', ["src/my file.ts:42:7", "src/my"]],
    [
      String.raw`r"C:\my dir\a.txt"`,
      [String.raw`C:\my dir\a.txt`, String.raw`C:\my`, String.raw`dir\a.txt`],
    ],
    [
      "packages/my app/src/a.ts:12:3",
      ["packages/my app/src/a.ts:12:3", "packages/my", "app/src/a.ts:12:3"],
    ],
    ["My App/src/a.ts:12:3", ["My App/src/a.ts:12:3", "App/src/a.ts:12:3"]],
    ["/My App/src/a.test.ts:3 bad", ["/My App/src/a.test.ts:3", "/My", "App/src/a.test.ts:3"]],
    [
      String.raw`C:\My App\a.ts:3 bad`,
      [String.raw`C:\My App\a.ts:3`, String.raw`C:\My`, String.raw`App\a.ts:3`],
    ],
    ["cp /bin/foo src/b.ts", ["/bin/foo src/b.ts", "/bin/foo", "src/b.ts"]],
  ])("offers the spaced path in %j before the paths inside it", (line, paths) => {
    expect(extractTerminalLinks(line).map((link) => link.text)).toEqual(paths);
  });

  it.each([
    "// a comment",
    "s3://bucket/key.txt",
    "at s3://bucket/Theo’s/key",
    "git@github.com:acme/widgets.git",
    "GET /api/v1/users HTTP/1.1",
    "GET /api/v1/users?foo=bar",
    "Node.js is fast",
    "see README.md, Node.js v22 on 127.0.0.1:3000",
    "  notes.txt 3:10  saved",
    "troff:<standard input>:3: warning: macro 'foo' not defined",
    "at 12:30:45",
    "README",
  ])("finds no link in %j", (line) => {
    expect(extractTerminalLinks(line)).toEqual([]);
  });

  it("scans a 20 KB unclosed quote in linear time without backtracking", () => {
    const line = `"${"a/".repeat(10_000)}`;
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- ReDoS regression guard verifying 20 KB unclosed quote stays < 20ms
    const start = performance.now();
    extractTerminalLinks(line);
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- ReDoS regression guard verifying 20 KB unclosed quote stays < 20ms
    expect(performance.now() - start).toBeLessThan(20);
  });

  it("extracts UNC and POSIX PowerShell prompts with spaces", () => {
    expect(extractTerminalLinks("PS \\\\server\\share\\My Folder> dir")).toEqual([
      { kind: "path", text: "\\\\server\\share\\My Folder", start: 3, end: 27 },
    ]);
    expect(extractTerminalLinks("PS /Users/my user/proj> ls")).toEqual([
      { kind: "path", text: "/Users/my user/proj", start: 3, end: 22 },
    ]);
  });

  it("scans long TitleCase lines with slashes in linear time without quadratic backtracking", () => {
    const line = `${"Foo ".repeat(5_000)}a/b.ts`;
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- ReDoS regression guard verifying 20 KB TitleCase line stays < 50ms
    const start = performance.now();
    const links = extractTerminalLinks(line);
    expect(links.some((link) => link.text === "a/b.ts")).toBe(true);
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- ReDoS regression guard verifying 20 KB TitleCase line stays < 50ms
    expect(performance.now() - start).toBeLessThan(50);
  });

  it("scans 60 KB URLs with unbalanced trailing parens in linear time", () => {
    const expected = `https://example.com/${"a".repeat(30_000)}`;
    const line = `${expected}${")".repeat(30_000)}`;
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- O(N) guard verifying 60 KB trailing ))) stays < 50ms
    const start = performance.now();
    const links = extractTerminalLinks(line);
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- O(N) guard verifying 60 KB trailing ))) stays < 50ms
    expect(performance.now() - start).toBeLessThan(50);
    expect(links).toEqual([{ kind: "url", text: expected, start: 0, end: expected.length }]);
  });

  it("scans 60 KB shell-escaped spaces in linear time", () => {
    const line = "a\\ ".repeat(20_000);
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- O(N) guard verifying 60 KB shell-escaped spaces stays < 50ms
    const start = performance.now();
    const links = extractTerminalLinks(line);
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- O(N) guard verifying 60 KB shell-escaped spaces stays < 50ms
    expect(performance.now() - start).toBeLessThan(50);
    expect(links).toEqual([]);
  });

  it("scans 60 KB reserved scheme URLs and paths in O(N log R) time", () => {
    const line = `${"s3://a/b ".repeat(5_000)}${"a/b.ts ".repeat(5_000)}`;
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- O(N log R) guard verifying 60 KB reserved+paths stays < 100ms
    const start = performance.now();
    const links = extractTerminalLinks(line);
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- O(N log R) guard verifying 60 KB reserved+paths stays < 100ms
    expect(performance.now() - start).toBeLessThan(100);
    expect(links.some((link) => link.text === "a/b.ts")).toBe(true);
    expect(links.some((link) => link.text.includes("s3://"))).toBe(false);
  });

  it("skips 60 KB plain prose via the fast-path guard", () => {
    const line = "hello world ".repeat(5_000);
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- Fast-path guard verifying 60 KB prose stays < 20ms
    const start = performance.now();
    const links = extractTerminalLinks(line);
    // oxlint-disable-next-line checode/no-wall-clock-in-tests -- Fast-path guard verifying 60 KB prose stays < 20ms
    expect(performance.now() - start).toBeLessThan(20);
    expect(links).toEqual([]);
  });
});

describe("collectWrappedTerminalLinkLine", () => {
  it("reconstructs a wrapped line from any physical row", () => {
    const firstSegment = "see https://example.com/a";
    const secondSegment = "/bc?x=1";
    const lines = [
      createBufferLine("prompt> "),
      createBufferLine(firstSegment),
      createBufferLine(secondSegment, true),
      createBufferLine("done"),
    ];

    const fromFirstRow = collectWrappedTerminalLinkLine(2, (index) => lines[index]);
    const fromWrappedRow = collectWrappedTerminalLinkLine(3, (index) => lines[index]);

    expect(fromFirstRow).toEqual({
      text: `${firstSegment}${secondSegment}`,
      segments: [
        {
          bufferLineNumber: 2,
          text: firstSegment,
          startIndex: 0,
          endIndex: firstSegment.length,
        },
        {
          bufferLineNumber: 3,
          text: secondSegment,
          startIndex: firstSegment.length,
          endIndex: firstSegment.length + secondSegment.length,
        },
      ],
    });
    expect(fromWrappedRow).toEqual(fromFirstRow);
  });
});

describe("resolvePathLinkTarget", () => {
  it("preserves a TypeScript compiler location", () => {
    const links = extractTerminalLinks("src/main.ts(42,7): error TS2322: Type mismatch");
    expect(links).toEqual([{ kind: "path", text: "src/main.ts:42:7", start: 0, end: 11 }]);
    expect(resolveTerminalLinkTarget(links[0]?.text ?? "", "/repo")).toBe("/repo/src/main.ts:42:7");
  });
});
