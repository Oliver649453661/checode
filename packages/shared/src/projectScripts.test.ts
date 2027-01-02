import { describe, expect, it } from "vite-plus/test";

import { projectScriptTerminalInput } from "./projectScripts.ts";

describe("projectScriptTerminalInput", () => {
  it("prefixes a single-line command and ends it with CR", () => {
    expect(projectScriptTerminalInput("pnpm dev")).toBe(" pnpm dev\r");
  });

  it("converts LF and CRLF newlines in multiline commands to CR for PowerShell", () => {
    expect(projectScriptTerminalInput("echo one\necho two")).toBe(" echo one\recho two\r");
    expect(projectScriptTerminalInput("echo one\r\necho two\r\n")).toBe(" echo one\recho two\r\r");
  });
});
