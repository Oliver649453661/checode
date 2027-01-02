import { describe, expect, it } from "vite-plus/test";

import { embeddedScripts, withEmbeddedScripts } from "./embeddedScripts.ts";

function scriptsOf(command: string) {
  return embeddedScripts(command).map((script) => {
    script.starts.forEach((start, index) => {
      expect(start).toBeLessThan(script.ends[index]!);
      if (index > 0) expect(start).toBeGreaterThanOrEqual(script.ends[index - 1]!);
    });
    return [
      script.language,
      script.text,
      command.slice(script.starts[0], script.ends.at(-1)),
    ] as const;
  });
}

const pythonScript = `from pathlib import Path
import json

# print every package.json name and version
for p in sorted(Path('.').glob('**/package.json')):
    data = json.loads(p.read_text())
    print(f"{data['name']:16} {data.get('version', '?')}")
`;

describe("embeddedScripts", () => {
  it("finds the script inside a Codex login-shell wrapper and the script inside that", () => {
    const inner = `console.log('interrupt fixture tool started'); setTimeout(() => {}, 30000)`;
    const command = `/bin/bash -lc "node -e \\"${inner}\\""`;
    expect(scriptsOf(command)).toEqual([
      ["shellscript", `node -e "${inner}"`, `node -e \\"${inner}\\"`],
      ["javascript", inner, inner],
    ]);
  });

  it("highlights a heredoc fed to an interpreter in that interpreter's language", () => {
    const command = `python3 - <<'PY'\n${pythonScript}PY`;
    expect(scriptsOf(command)).toEqual([["python", pythonScript, pythonScript]]);
  });

  it.each([
    [`bash -euo pipefail -c 'echo hi'`, "shellscript", "echo hi"],
    [`python3 -c 'print(1)'`, "python", "print(1)"],
    [`node --eval "process.exit(0)"`, "javascript", "process.exit(0)"],
    [`sqlite3 app.db "select * from users"`, "sql", "select * from users"],
    [`env FOO=1 sudo -u bob python3 -c 'print(1)'`, "python", "print(1)"],
    [`timeout 30 python3 -c 'print(1)'`, "python", "print(1)"],
    [`arch -d DEBUG -e FOO=1 -arm64 ruby -e 'puts 1'`, "ruby", "puts 1"],
    [`bundle exec ruby -e 'puts 1'`, "ruby", "puts 1"],
    [`pwsh -SettingsFile s.json -c "Get-Date"`, "powershell", "Get-Date"],
    [`powershell.exe -NoProfile -Comm "Get-Date"`, "powershell", "Get-Date"],
    [`bun -d FOO:3 -l .js:jsx -e 'console.log(FOO)'`, "typescript", "console.log(FOO)"],
    [`zsh +bc 'echo hi'`, "shellscript", "echo hi"],
    [`echo $(( $(python3 -c 'print(1)') + 1 ))`, "python", "print(1)"],
  ])("finds the inline script in %s", (command, language, script) => {
    expect(scriptsOf(command)).toEqual([[language, script, expect.any(String)]]);
  });

  it("extracts nested scripts from env -S and script -c command strings", () => {
    expect(scriptsOf(`env -S "python3 -c 'print(1)'"`)).toEqual([
      ["shellscript", `python3 -c 'print(1)'`, `python3 -c 'print(1)'`],
      ["python", "print(1)", "print(1)"],
    ]);
    expect(scriptsOf(`env --split-string="FOO=1 node -e 'console.log(1)'"`)).toEqual([
      ["shellscript", `FOO=1 node -e 'console.log(1)'`, `FOO=1 node -e 'console.log(1)'`],
      ["javascript", "console.log(1)", "console.log(1)"],
    ]);
    expect(scriptsOf(`script -q -c "python3 -c 'print(1)'" /dev/null`)).toEqual([
      ["shellscript", `python3 -c 'print(1)'`, `python3 -c 'print(1)'`],
      ["python", "print(1)", "print(1)"],
    ]);
    expect(scriptsOf(`script --command="node -e 'console.log(1)'" /dev/null`)).toEqual([
      ["shellscript", `node -e 'console.log(1)'`, `node -e 'console.log(1)'`],
      ["javascript", "console.log(1)", "console.log(1)"],
    ]);
    expect(scriptsOf(`script -qc"python3 -c 'print(1)'" /dev/null`)).toEqual([
      ["shellscript", `python3 -c 'print(1)'`, `python3 -c 'print(1)'`],
      ["python", "print(1)", "print(1)"],
    ]);
  });

  it.each([
    ["the file `cat` writes", `cat > src/app.ts <<'EOF'\nconst a = 1;\nEOF`, "typescript"],
    ["its delimiter", `kubectl apply -f - <<'YAML'\nkind: Pod\nYAML`, "yaml"],
  ])("takes a heredoc's language from %s", (_source, command, language) => {
    expect(scriptsOf(command).map(([lang]) => lang)).toEqual([language]);
  });

  it.each([
    ["a script file", `python3 build.py <<EOF\ndata\nEOF`],
    ["plain commands", `rg -n "foo" src && git status`],
    ["arguments after a bun script", `bun run dev -p 3000`],
    ["arguments after a PowerShell script file", `pwsh ./build.ps1 -c Release`],
    ["abbreviated PowerShell -File flag", `pwsh -fi script.ps1 -c "Get-Date"`],
    ["abbreviated PowerShell -EncodedCommand flag", `pwsh -ec AAAA -c "Get-Date"`],
    ["a zsh script file after `-b` ends options", `zsh -b -c 'echo hi'`],
  ])("finds nothing for %s", (_case, command) => {
    expect(scriptsOf(command)).toEqual([]);
  });
});

describe("withEmbeddedScripts", () => {
  function tokenize(text: string, language: string) {
    if (language === "unknown") throw new Error("Language not found");
    let lineStart = 0;
    return text.split(/\r?\n/u).map((line) => {
      const tokens = [...line.matchAll(/\S+|\s+/gu)].map((match) => ({
        content: match[0],
        offset: lineStart + match.index,
        color: language,
      }));
      lineStart +=
        line.length + (text.slice(lineStart + line.length).match(/^\r?\n/u)?.[0].length ?? 0);
      return tokens;
    });
  }

  function colorsOf(code: string, scripts = embeddedScripts(code)) {
    const lines = withEmbeddedScripts(code, tokenize(code, "shellscript"), scripts, tokenize);
    expect(lines.map((line) => line.map((token) => token.content).join("")).join("\n")).toBe(
      code.replaceAll("\r\n", "\n"),
    );
    return lines.flat().map((token) => [token.content, token.color]);
  }

  it("colors each nested script with its own grammar, keeping the text", () => {
    expect(colorsOf(`bash -lc "python3 -c 'print(1)'"`)).toEqual([
      [`bash -lc "python3 -c '`, "shellscript"],
      ["print(1)", "python"],
      [`'"`, "shellscript"],
    ]);
  });

  it("keeps the surrounding colors where a grammar is missing", () => {
    const code = "cat > x.ts <<'EOF'\r\nbody\r\nEOF";
    const [script] = embeddedScripts(code);
    const characterColors = (scripts: ReturnType<typeof embeddedScripts>) =>
      colorsOf(code, scripts).flatMap(([content, color]) => [...content!].map(() => color));
    expect(characterColors([{ ...script!, language: "unknown" }])).toEqual(characterColors([]));
  });

  it("ignores out-of-bounds or empty-range tokens without clobbering surrounding styles", () => {
    const code = `python3 -c 'print(1)'`;
    const scripts = embeddedScripts(code);
    const lines = withEmbeddedScripts(code, tokenize(code, "shellscript"), scripts, (text) => [
      [
        { content: "print", offset: 0, color: "python" },
        { content: "overflow", offset: text.length + 5, color: "bad-color" },
        { content: "x".repeat(text.length + 3), offset: 0, color: "bad-color-2" },
      ],
    ]);
    expect(lines.flat().map((token) => [token.content, token.color])).toEqual([
      [`python3 -c '`, "shellscript"],
      ["print", "python"],
      [`(1)'`, "shellscript"],
    ]);
  });
});
