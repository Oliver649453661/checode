import { getFiletypeFromFileName } from "@pierre/diffs/utils/getFiletypeFromFileName";
import {
  parse,
  type Command,
  type DoubleQuotedChild,
  type HereDoc,
  type Word,
  type WordPart,
} from "unbash";
import { isPowerShellValueOption } from "./commandLabel.ts";
import {
  withEmbeddedScripts,
  type EmbeddedScript,
  type SyntaxToken,
} from "./embeddedScriptTokens.ts";

export { withEmbeddedScripts, type EmbeddedScript, type SyntaxToken };

type CommandWrapper = "env" | "sudo";

interface MappedText {
  readonly text: string;
  readonly starts: ReadonlyArray<number>;
  readonly ends: ReadonlyArray<number>;
}

interface Interpreter {
  readonly language: string;
  readonly inline: (flag: string) => boolean;
  readonly optionalInline?: ReadonlySet<string>;
  readonly shortFlags?: RegExp;
  readonly valueOptions?: Pick<ReadonlySet<string>, "has">;
  readonly scriptFileOptions?: Pick<ReadonlySet<string>, "has">;
  /** A script file named `-` is read from stdin. */
  readonly stdinScriptFile?: boolean;
  readonly stdin: "always" | "without-script-file" | "never";
  readonly positionalScript?: number;
  readonly repeatable?: boolean;
  readonly subcommand?: string;
  /** PowerShell matches parameters case-insensitively; the lists above are lowercase. */
  readonly ignoreCase?: boolean;
}

const MAX_DEPTH = 4;

const flagIn =
  (...flags: string[]) =>
  (flag: string) =>
    flags.includes(flag);

// Match abbreviated PowerShell -Command/-File/-EncodedCommand flags as powershell.exe/pwsh do.
function powerShellScriptParameter(flag: string): "command" | "file" | "encodedcommand" | null {
  if (!flag.startsWith("-")) return null;
  const key = flag.slice(1).toLowerCase();
  if (key.length === 0) return null;
  if ("command".startsWith(key)) return "command";
  if ("file".startsWith(key)) return "file";
  if (key === "ec" || "encodedcommand".startsWith(key)) return "encodedcommand";
  return null;
}

const SHELL_PROGRAMS: ReadonlySet<string> = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "fish",
]);

const FISH_LONG_OPTION_WITH_VALUE =
  /^--(?:init-command|debug(?:-stack-frames|-output)?|profile(?:-startup)?|features)$/;

// Keep the word index and offset so highlighting can map the dequoted script back to its source.
function shellInvocation(shell: string, tokens: readonly string[], start = 0) {
  let inline = false;
  let stdin = false;
  const script = (index: number, offset = 0) => ({ index, offset, stdin: false });
  const operand = (index: number) =>
    inline
      ? script(index)
      : {
          index: null,
          offset: 0,
          stdin: stdin || tokens[index] === undefined || tokens[index] === "-",
        };
  for (let i = start; i < tokens.length; i++) {
    const option = tokens[i]!;
    if (option === "--" || option === "-") return operand(i + 1);
    if (!/^[-+]/.test(option)) return operand(i);
    if (shell === "fish") {
      if (option === "--command") return script(i + 1);
      if (option.startsWith("--command=")) return script(i, "--command=".length);
      const [, letter, attached] = /^-[hilnNPv]*([cCdDopf])(.*)$/s.exec(option) ?? [];
      if (letter === "c")
        return attached ? script(i, option.length - attached.length) : script(i + 1);
      if ((letter && !attached) || FISH_LONG_OPTION_WITH_VALUE.test(option)) i++;
      continue;
    }
    if (option.startsWith("--")) {
      if (option === "--command") return script(i + (tokens[i + 1] === "--" ? 2 : 1));
      if ((inline || stdin) && (shell === "bash" || shell === "sh" || shell === "dash"))
        return { index: null, offset: 0, stdin: false };
      if (
        option === "--rcfile" ||
        option === "--init-file" ||
        (shell === "zsh" && option === "--emulate")
      )
        i++;
      continue;
    }
    // zsh and ksh can attach an option name to -o. Letters in the name are not flags.
    const attaches = shell === "zsh" || shell === "ksh";
    const flags = attaches ? option.split("o", 1)[0]! : option;
    if (!/^[-+][a-zA-Z]*$/u.test(flags)) continue;
    if (flags.includes("c") && (shell === "zsh" || flags[0] === "-")) inline = true;
    if (flags.includes("s")) stdin = flags[0] === "-";
    i += attaches ? Number(option === flags + "o") : (flags.match(/[oO]/g)?.length ?? 0);
    if (shell === "zsh" && flags.includes("b")) return operand(i + 1);
  }
  return operand(tokens.length);
}

const COMMAND_WRAPPER_OPTIONS_WITH_VALUE: Record<CommandWrapper, ReadonlySet<string>> = {
  env: new Set(["-a", "--argv0", "-C", "--chdir", "-u", "--unset"]),
  sudo: new Set([
    "-C",
    "--close-from",
    "-D",
    "--chdir",
    "-g",
    "--group",
    "-h",
    "--host",
    "-p",
    "--prompt",
    "-R",
    "--chroot",
    "-r",
    "--role",
    "-T",
    "--command-timeout",
    "-t",
    "--type",
    "-u",
    "--user",
  ]),
};

const COMMAND_WRAPPER_FLAGS: Record<CommandWrapper, ReadonlySet<string>> = {
  env: new Set(["-", "-0", "--null", "-i", "--ignore-environment", "--debug", "-v"]),
  sudo: new Set([
    "-A",
    "--askpass",
    "-B",
    "--bell",
    "-b",
    "--background",
    "-E",
    "-H",
    "--set-home",
    "-i",
    "--login",
    "-k",
    "--reset-timestamp",
    "-N",
    "--no-update",
    "-n",
    "--non-interactive",
    "-P",
    "--preserve-groups",
    "-S",
    "--stdin",
    "-s",
    "--shell",
    "--preserve-env",
  ]),
};

interface EmbeddedWordSlice {
  readonly index: number;
  readonly offset: number;
}

const ASSIGNMENTS_ONLY = /^\s*(?:[A-Za-z_]\w*=(?:"[^"\\]*"|'[^'\\]*'|[^\s"'\\])*(?:\s+|$))+$/u;

// An assignment-only split string leaves the executable in the following words.
function splitStringOption(
  value: string | undefined,
  width: number,
  wordIndex: number,
  offset: number,
): number | EmbeddedWordSlice | null {
  if (!value) return null;
  return ASSIGNMENTS_ONLY.test(value) ? width : { index: wordIndex, offset };
}

// Return the number of words consumed, or the word slice carried by env -S.
function wrapperOption(
  wrapper: CommandWrapper,
  token: string,
  next: string | undefined,
  wordIndex: number,
): number | EmbeddedWordSlice | null {
  const values = COMMAND_WRAPPER_OPTIONS_WITH_VALUE[wrapper];
  const flags = COMMAND_WRAPPER_FLAGS[wrapper];
  if (wrapper === "env") {
    if (token === "--split-string") return splitStringOption(next, 2, wordIndex + 1, 0);
    if (token.startsWith("--split-string=")) {
      return splitStringOption(
        token.slice("--split-string=".length),
        1,
        wordIndex,
        "--split-string=".length,
      );
    }
  }
  if (flags.has(token)) return 1;
  if (token.startsWith("--")) {
    if (token.includes("=")) return 1;
    return values.has(token) && next !== undefined ? 2 : null;
  }
  if (token.length < 2) return null;
  for (let i = 1; i < token.length; i++) {
    const flag = `-${token[i]}`;
    if (wrapper === "env" && flag === "-S") {
      return i + 1 === token.length
        ? splitStringOption(next, 2, wordIndex + 1, 0)
        : splitStringOption(token.slice(i + 1), 1, wordIndex, i + 1);
    }
    if (values.has(flag)) return i + 1 < token.length ? 1 : next === undefined ? null : 2;
    if (!flags.has(flag)) return null;
  }
  return 1;
}

const SHELL_COMMAND_WRAPPERS: ReadonlySet<string> = new Set(["builtin", "command", "exec"]);

function shellWrapperTarget(wrapper: string, tokens: readonly string[], start: number) {
  let lookup = false;
  for (let index = start; index < tokens.length; index++) {
    const option = tokens[index];
    if (!option || !option.startsWith("-") || option === "-") return lookup ? "lookup" : index;
    if (option === "--") return lookup ? "lookup" : index + 1;
    if (wrapper === "command") {
      if (!/^-[pvV]+$/u.test(option)) return null;
      if (/[vV]/u.test(option)) lookup = true;
    } else if (wrapper === "exec") {
      if (/^-[cl]*a$/u.test(option)) {
        index += 1;
      } else if (!/^-[cl]+$|^-[cl]*a.+/u.test(option)) return null;
    } else return null;
  }
  return lookup ? "lookup" : null;
}

const TIMEOUT_OPTION =
  /^(?:-(?:[fpv]+|[fpv]*[ks].+)|--(?:foreground|preserve-status|verbose)|--(?:kill-after|signal)=.+)$/u;
const TIME_OPTION =
  /^(?:-(?:[ahlpqv]+|[ahlpqv]*[fo].+)|--(?:append|portability|quiet|verbose)|--(?:format|output)=.+)$/su;
const SHELL_REDIRECTION_OPERATOR =
  /^((?:(?:\d+|\*|\{[A-Za-z_][A-Za-z0-9_]*\})?(?:<<<|<<-|<<|<>|>>|>\||<&|>&|<|>))|&>>|&>)(.*)$/su;

function scriptWrappedCommand(
  tokens: ReadonlyArray<string>,
  index: number,
): number | EmbeddedWordSlice | null {
  let fileIndex = 0;
  for (let i = index + 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith("--command=")) {
      return { index: i, offset: "--command=".length };
    }
    if (/^(?:-[adefkpqr]*c|--command)$/u.test(token)) {
      return i + 1 < tokens.length ? { index: i + 1, offset: 0 } : null;
    }
    const attachedCommand = /^-[adefkpqr]*c(.+)$/su.exec(token);
    if (attachedCommand) {
      return { index: i, offset: token.length - attachedCommand[1]!.length };
    }
    if (/^(?:-[adefkpqr]+|--(?:append|flush|force|quiet|return))$/u.test(token)) continue;
    if (token.startsWith("-") || SHELL_REDIRECTION_OPERATOR.test(token)) return null;
    if (fileIndex) return fileIndex > index + 1 ? i : null;
    fileIndex = i;
  }
  return null;
}

// macOS has no `timeout`, so agents write `perl -e 'alarm shift; exec @ARGV' 30 CMD`.
const PERL_TIMEOUT = /^\s*alarm[\s(]+(shift|\d+)\)?\s*;\s*exec\s+@ARGV[\s;]*$/u;

function wrappedCommand(
  wrapper: string,
  tokens: ReadonlyArray<string>,
  index: number,
): number | EmbeddedWordSlice | null {
  if (wrapper === "bundle") {
    return tokens[index + 1] === "exec" && tokens[index + 2] !== undefined ? index + 2 : null;
  }

  if (wrapper === "nohup") {
    let targetIndex = index + 1;
    if (tokens[targetIndex] === "--") targetIndex += 1;
    const target = tokens[targetIndex];
    return target && !target.startsWith("-") ? targetIndex : null;
  }

  if (wrapper === "nice") {
    let targetIndex = index + 1;
    while (targetIndex < tokens.length) {
      const option = tokens[targetIndex]!;
      if (option === "--") return tokens[targetIndex + 1] ? targetIndex + 1 : null;
      if (!option.startsWith("-")) return targetIndex;
      if (option === "-n" || option === "--adjustment") {
        if (!/^[+-]?\d+$/u.test(tokens[targetIndex + 1] ?? "")) return null;
        targetIndex += 2;
      } else if (/^(?:(?:-n|--adjustment=)[+-]?|--?)\d+$/u.test(option)) targetIndex += 1;
      else return null;
    }
    return null;
  }

  if (wrapper === "time" || wrapper === "gtime") {
    let targetIndex = index + 1;
    while (targetIndex < tokens.length) {
      const option = tokens[targetIndex]!;
      const redirection = SHELL_REDIRECTION_OPERATOR.exec(option);
      if (redirection) {
        targetIndex += redirection[2] ? 1 : 2;
        continue;
      }
      if (option === "--") return tokens[targetIndex + 1] ? targetIndex + 1 : null;
      if (!option.startsWith("-")) return targetIndex;
      if (/^(?:-[ahlpqv]*[fo]|--(?:format|output))$/u.test(option)) targetIndex += 2;
      else if (TIME_OPTION.test(option)) targetIndex += 1;
      else return null;
    }
    return null;
  }

  if (wrapper === "script") return scriptWrappedCommand(tokens, index);

  if (wrapper === "perl") {
    const seconds = tokens[index + 1] === "-e" && PERL_TIMEOUT.exec(tokens[index + 2] ?? "")?.[1];
    if (!seconds) return null;
    const target = index + (seconds === "shift" ? 4 : 3);
    return tokens[target] === undefined ? null : target;
  }

  if (wrapper === "arch") {
    let target = index + 1;
    while (tokens[target]?.startsWith("-")) {
      const option = tokens[target++]!;
      if (option === "--") break;
      if (option === "-arch" || option === "-d" || option === "-e") target++;
      else if (!/^-(?:arm64|arm64e|i386|x86_64|c)$/u.test(option)) return null;
    }
    return tokens[target] ? target : null;
  }

  if (wrapper === "timeout" || wrapper === "gtimeout") {
    let targetIndex = index + 1;
    while (targetIndex < tokens.length) {
      const option = tokens[targetIndex]!;
      if (option === "--") {
        targetIndex += 1;
        break;
      }
      if (!option.startsWith("-")) break;
      if (/^(?:-[fpv]*[ks]|--(?:kill-after|signal))$/u.test(option)) targetIndex += 2;
      else if (TIMEOUT_OPTION.test(option)) targetIndex += 1;
      else return null;
    }
    return /^(?:\d+(?:\.\d*)?|\.\d+)[smhd]?$/u.test(tokens[targetIndex] ?? "") &&
      tokens[targetIndex + 1] !== undefined
      ? targetIndex + 1
      : null;
  }

  return null;
}

const PYTHON: Interpreter = {
  language: "python",
  // Bundles like -uc and -IBc; -W and -X take a value, so a c after them is that value.
  inline: flagIn("-c"),
  shortFlags: /^-(?!-)[bBdEiIOPqRsStuvx]*/u,
  valueOptions: new Set(["-W", "-X", "--check-hash-based-pycs"]),
  scriptFileOptions: new Set(["-m"]),
  stdin: "without-script-file",
};

const SQL_SHELL = {
  language: "sql",
  valueOptions: new Set([
    "-d",
    "-h",
    "-u",
    "-U",
    "--dbname",
    "--host",
    "--user",
    "--username",
    "-separator",
    "-newline",
    "-nullvalue",
    "-init",
  ]),
  stdin: "always",
  repeatable: true,
} satisfies Omit<Interpreter, "inline">;

const INTERPRETERS: Record<string, Interpreter> = {
  node: {
    language: "javascript",
    inline: flagIn("-e", "--eval", "-pe"),
    optionalInline: new Set(["-p", "--print"]),
    valueOptions: new Set([
      "-r",
      "--require",
      "--import",
      "--loader",
      "-C",
      "--conditions",
      "--input-type",
      "--env-file",
      "--env-file-if-exists",
      "--experimental-loader",
      "--title",
      "--inspect-port",
      "--dns-result-order",
      "--heapsnapshot-signal",
      "--icu-data-dir",
      "--test-name-pattern",
      "--test-reporter",
      "--trace-event-file-pattern",
      "--v8-pool-size",
      "--disable-warning",
      "--unhandled-rejections",
      "--redirect-warnings",
    ]),
    stdin: "without-script-file",
  },
  bun: {
    language: "typescript",
    inline: flagIn("-e", "--eval", "-p", "--print"),
    // `--inspect` and its variants take their optional URL only as `--inspect=url`.
    valueOptions: new Set([
      "-r",
      "--preload",
      "--require",
      "--import",
      "-c",
      "--config",
      "--cwd",
      "--env-file",
      "--conditions",
      "--port",
      "--install",
      "--shell",
      "--title",
      "--fetch-preconnect",
      "--max-http-header-size",
      "--dns-result-order",
      "--unhandled-rejections",
      "--console-depth",
      "--user-agent",
      "--elide-lines",
      "--cpu-prof-name",
      "--cpu-prof-dir",
      "--cpu-prof-interval",
      "--heap-prof-name",
      "--heap-prof-dir",
      "--cron-title",
      "--cron-period",
      "-d",
      "--define",
      "-l",
      "--loader",
      "--tsconfig-override",
      "--main-fields",
      "--extension-order",
      "--drop",
      "--feature",
      "--jsx-factory",
      "--jsx-fragment",
      "--jsx-import-source",
      "--jsx-runtime",
    ]),
    stdin: "never",
  },
  deno: {
    language: "typescript",
    inline: () => false,
    // `--env-file` takes its optional path only as `--env-file=path`.
    valueOptions: new Set(["-c", "--config", "--import-map", "--ext"]),
    stdin: "never",
    subcommand: "eval",
  },
  ruby: {
    language: "ruby",
    // Bundles like -ne and -lane; -i, -I, -r, -C and -E take a value, so an e after them is that value.
    inline: flagIn("-e"),
    shortFlags: /^-(?!-)(?:[acdlnpsSUvwy]|0[0-7]{0,3}|W[0-7]?|K[\x20-\x7e]?)*/u,
    valueOptions: new Set([
      "-r",
      "-I",
      "-C",
      "-E",
      "--encoding",
      "--external-encoding",
      "--internal-encoding",
      "--enable",
      "--disable",
    ]),
    stdin: "without-script-file",
    repeatable: true,
  },
  perl: {
    language: "perl",
    // Bundles like -pe and -0777ne; in -pie or -Me the e is the value of -i or -M.
    inline: flagIn("-e", "-E"),
    shortFlags: /^-(?!-)(?:[acdfgnpsStTuUwWX]|0[0-7]{0,3}|l0?[0-7]{0,3})*/u,
    // -M and -m take their module only attached (`-Mstrict`).
    valueOptions: new Set(["-I"]),
    stdin: "without-script-file",
    repeatable: true,
  },
  osascript: {
    language: "applescript",
    inline: flagIn("-e"),
    valueOptions: new Set(["-l", "-s"]),
    stdin: "without-script-file",
    repeatable: true,
  },
  pwsh: {
    language: "powershell",
    inline: (flag) => powerShellScriptParameter(flag) === "command",
    valueOptions: { has: isPowerShellValueOption },
    scriptFileOptions: {
      has: (flag) => {
        const parameter = powerShellScriptParameter(flag);
        return parameter === "file" || parameter === "encodedcommand";
      },
    },
    stdin: "never",
    ignoreCase: true,
  },
  psql: {
    ...SQL_SHELL,
    inline: flagIn("-c", "--command"),
    // Bundles like -Atc and -Xtf; a c or f after -d, -h, -U and the like is that option's value.
    shortFlags: /^-(?!-)[aAbeEHlnqsStwWxXz01]*/u,
    scriptFileOptions: new Set(["-f", "--file"]),
    stdinScriptFile: true,
  },
  mysql: {
    ...SQL_SHELL,
    inline: flagIn("-e", "--execute"),
    // Bundles like -Ne and -sNe; an e after -D, -h, -u and the like is that option's value.
    shortFlags: /^-(?!-)[AbBcCEfGHinNoqrstUvVwWX]*/u,
  },
  sqlite3: { ...SQL_SHELL, inline: flagIn("-cmd"), positionalScript: 1 },
  duckdb: {
    ...SQL_SHELL,
    inline: flagIn("-c", "-cmd", "-s"),
    scriptFileOptions: new Set(["-f"]),
    positionalScript: 1,
  },
};
INTERPRETERS.powershell = INTERPRETERS.pwsh!;
INTERPRETERS.mariadb = INTERPRETERS.mysql!;

const JXA: Interpreter = { ...INTERPRETERS.osascript!, language: "javascript" };

/** `osascript -l JavaScript` runs JXA; the last `-l` option wins, and the name is case-sensitive. */
function isJxa(args: ReadonlyArray<Word>): boolean {
  let language = "AppleScript";
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!.value;
    if (value === "-l") language = args[++index]?.value ?? language;
    else if (value.startsWith("-l")) language = value.slice(2);
    else if (value === "-e" || value === "-s") index += 1;
    else if (!value.startsWith("-") || value === "-" || value === "--") break;
  }
  return language === "JavaScript";
}

const DELIMITER_LANGUAGES: Record<string, string> = {
  py: "python",
  python: "python",
  js: "javascript",
  javascript: "javascript",
  ts: "typescript",
  typescript: "typescript",
  sql: "sql",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "shellscript",
  bash: "shellscript",
  shell: "shellscript",
  rb: "ruby",
  ruby: "ruby",
  html: "html",
  css: "css",
  md: "markdown",
  markdown: "markdown",
  xml: "xml",
  diff: "diff",
  patch: "diff",
};

/** Returns nothing for commands that do not parse cleanly. */
export function embeddedScripts(command: string): EmbeddedScript[] {
  if (!command.includes("\r\n")) return scriptsIn({ text: command }, 0);
  // unbash reads \r as part of a word, so parse CRLF as LF; each LF spans its CRLF.
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < command.length; index += 1) {
    if (command[index] === "\r" && command[index + 1] === "\n") continue;
    starts.push(command[index] === "\n" && command[index - 1] === "\r" ? index - 1 : index);
    ends.push(index + 1);
  }
  return scriptsIn({ text: command.replaceAll("\r\n", "\n"), starts, ends }, 0);
}

function scriptsIn(
  source: MappedText | { readonly text: string },
  depth: number,
): EmbeddedScript[] {
  const script = parse(source.text);
  if (script.errors?.length) return [];
  const found: EmbeddedScript[] = [];
  forEachCommand(script.commands, (command) => {
    for (const { language, mapped } of commandScripts(command, source.text)) {
      if (mapped.text.trim() === "") continue;
      const embedded: EmbeddedScript = {
        language,
        text: mapped.text,
        starts:
          "starts" in source ? mapped.starts.map((start) => source.starts[start]!) : mapped.starts,
        ends: "ends" in source ? mapped.ends.map((end) => source.ends[end - 1]!) : mapped.ends,
      };
      found.push(embedded);
      if (language === "shellscript" && depth + 1 < MAX_DEPTH) {
        found.push(...scriptsIn(embedded, depth + 1));
      }
    }
  });
  return found;
}

function isNode(value: unknown): value is { readonly type: string } {
  return typeof value === "object" && value !== null && "type" in value;
}

function forEachCommand(
  node: unknown,
  visit: (command: Command) => void,
  seen = new WeakSet<object>(),
): void {
  if (Array.isArray(node)) {
    for (const child of node) forEachCommand(child, visit, seen);
    return;
  }
  if (!isNode(node) || seen.has(node)) return;
  seen.add(node);
  switch (node.type) {
    case "Command":
      visit(node as Command);
      break;
    case "CommandExpansion":
    case "ProcessSubstitution":
    case "ArithmeticCommandExpansion": {
      const { script } = node as Extract<WordPart, { type: "CommandExpansion" }>;
      if (script && !script.errors?.length && script.source === undefined) {
        forEachCommand(script.commands, visit, seen);
      }
      return;
    }
  }
  // unbash builds children like Word.parts and Assignment.value in lazy getters, which
  // Object.values skips; its node classes list them all in toJSON.
  const { toJSON } = node as { toJSON?: () => object };
  for (const value of Object.values(toJSON ? toJSON.call(node) : node)) {
    if (typeof value === "object") forEachCommand(value, visit, seen);
  }
}

function programName(word: Word): string {
  // Bash reads `C:\Python312\python.exe` unquoted as escapes; Windows meant a path.
  const path = /\\/u.test(word.text) ? word.text.replace(/^["']|["']$/gu, "") : word.value;
  return (path.split(/[\\/]/u).at(-1) ?? "").toLowerCase().replace(/\.exe$/u, "");
}

function interpreterFor(name: string): Interpreter | undefined {
  if (/^python(?:\d+(?:\.\d+)?)?$|^pypy3?$|^py$/u.test(name)) return PYTHON;
  return Object.hasOwn(INTERPRETERS, name) ? INTERPRETERS[name] : undefined;
}

function resolveProgram(
  words: ReadonlyArray<Word>,
  tokens: readonly string[],
): { readonly index: number; readonly wrappedShell?: EmbeddedWordSlice } {
  let index = 0;
  while (index < words.length) {
    const name = programName(words[index]!);
    if (name === "env" || name === "sudo") {
      index++;
      let options = true;
      while (index < words.length) {
        const token = words[index]!.value;
        if (/^[A-Za-z_]\w*=/.test(token)) index++;
        else if (options && token === "--") {
          options = false;
          index++;
        } else if (options && token.startsWith("-")) {
          const option = wrapperOption(name, token, words[index + 1]?.value, index);
          if (typeof option !== "number") {
            return option === null
              ? { index: words.length }
              : { index: words.length, wrappedShell: option };
          }
          index += option;
        } else break;
      }
    } else {
      const target = SHELL_COMMAND_WRAPPERS.has(name)
        ? shellWrapperTarget(name, tokens, index + 1)
        : wrappedCommand(name, tokens, index);
      if (typeof target !== "number") {
        return target !== null && typeof target === "object"
          ? { index, wrappedShell: target }
          : { index };
      }
      index = target;
    }
  }
  return { index };
}

function commandScripts(
  command: Command,
  source: string,
): Array<{ language: string; mapped: MappedText }> {
  if (!command.name) return [];
  const words = [command.name, ...command.args.filter((arg): arg is Word => arg.type === "Word")];
  const tokens = words.map((word) => word.value);
  const { index, wrappedShell } = resolveProgram(words, tokens);
  const scripts: Array<{ language: string; mapped: MappedText }> = [];

  let stdinLanguage: string | undefined;
  let writtenLanguage: string | undefined;
  if (wrappedShell !== undefined) {
    const word = words[wrappedShell.index];
    const mapped = word && wordText(word, source);
    if (mapped) {
      scripts.push({ language: "shellscript", mapped: sliceMapped(mapped, wrappedShell.offset) });
    }
  } else {
    const program = words[index];
    if (!program) return [];
    const name = programName(program);
    const args = words.slice(index + 1);
    const interpreter = name === "osascript" && isJxa(args) ? JXA : interpreterFor(name);

    if (SHELL_PROGRAMS.has(name)) {
      const language = name === "fish" ? "fish" : "shellscript";
      const invocation = shellInvocation(name, tokens, index + 1);
      const word = invocation.index === null ? undefined : words[invocation.index];
      const mapped = word && wordText(word, source);
      if (mapped) scripts.push({ language, mapped: sliceMapped(mapped, invocation.offset) });
      if (invocation.stdin) stdinLanguage = language;
    } else if (interpreter) {
      const found = interpreterArgs(interpreter, args);
      for (const script of found.scripts) {
        const mapped = wordText(script.word, source);
        if (!mapped) continue;
        scripts.push({ language: interpreter.language, mapped: sliceMapped(mapped, script.start) });
      }
      if (
        interpreter.stdin !== "never" &&
        (found.useStdin || (found.scripts.length === 0 && !found.scriptFromFile))
      )
        stdinLanguage = interpreter.language;
    }

    writtenLanguage = writtenFileLanguage(name, command, args);
  }

  for (const redirect of command.redirects) {
    const toStdin = isDescriptor(redirect.descriptor, 0);
    if (redirect.type === "HereString" && toStdin && stdinLanguage && redirect.target) {
      const mapped = wordText(redirect.target, source);
      if (mapped) scripts.push({ language: stdinLanguage, mapped });
    }
    if (redirect.type === "HereDoc") {
      const language =
        (toStdin ? (stdinLanguage ?? writtenLanguage) : undefined) ?? delimiterLanguage(redirect);
      if (language) scripts.push({ language, mapped: hereDocText(redirect, source) });
    }
  }
  return scripts;
}

function isDescriptor(descriptor: HereDoc["descriptor"], fd: number): boolean {
  return (
    descriptor === undefined || (descriptor.type === "FileDescriptor" && descriptor.value === fd)
  );
}

interface ScriptArgument {
  readonly word: Word;
  readonly start: number;
}

function interpreterArgs(
  interpreter: Interpreter,
  args: ReadonlyArray<Word>,
): { scripts: ScriptArgument[]; scriptFromFile: boolean; useStdin?: boolean } {
  const positionals: Word[] = [];
  const scripts: ScriptArgument[] = [];
  const whole = (word: Word): ScriptArgument => ({ word, start: 0 });
  let optionsEnded = false;
  let scriptFromFile = false;
  let useStdin = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const flag = interpreter.ignoreCase ? arg.value.toLowerCase() : arg.value;
    if (!optionsEnded && flag === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && flag.startsWith("-") && flag !== "-") {
      let [name = flag, value] = flag.startsWith("--") ? flag.split(/=(.*)/su) : [flag];
      const at = interpreter.shortFlags?.exec(flag)?.[0].length;
      if (at && at < flag.length) [name, value] = [`-${flag[at]}`, flag.slice(at + 1) || undefined];
      if (interpreter.scriptFileOptions?.has(name)) {
        if (!interpreter.repeatable) return { scripts, scriptFromFile: true };
        const file = value ?? args[index + 1]?.value;
        if (file === undefined) return { scripts, scriptFromFile: true };
        if (interpreter.stdinScriptFile && file === "-") useStdin = true;
        // SQL shells run `-f` files and `-c` statements alike, in order.
        scriptFromFile = true;
        if (value === undefined) index += 1;
        continue;
      }
      const optionalInline = interpreter.optionalInline?.has(name);
      if (optionalInline || interpreter.inline(name)) {
        const next = args[index + 1];
        if (optionalInline && value === undefined && (!next || next.value.startsWith("-"))) {
          continue;
        }
        if (value !== undefined) scripts.push({ word: arg, start: flag.length - value.length });
        else if (next) scripts.push(whole(next));
        else return { scripts, scriptFromFile: true };
        if (!interpreter.repeatable) return { scripts, scriptFromFile };
        if (value === undefined) index += 1;
        continue;
      }
      if (value === undefined && interpreter.valueOptions?.has(name)) index += 1;
      continue;
    }
    positionals.push(arg);
    if (interpreter.stdin !== "always" && !interpreter.subcommand) break;
  }

  if (interpreter.subcommand) {
    if (positionals[0]?.value !== interpreter.subcommand) return { scripts, scriptFromFile: true };
    return { scripts: positionals.slice(1, 2).map(whole), scriptFromFile: false };
  }
  if (interpreter.positionalScript !== undefined) {
    scripts.push(...positionals.slice(interpreter.positionalScript).map(whole));
  }
  // SQL shells take databases as positional arguments, not script files.
  if (interpreter.stdin === "always" || useStdin) return { scripts, scriptFromFile, useStdin };
  const first = positionals[0];
  return { scripts, scriptFromFile: first !== undefined && first.value !== "-" };
}

function sliceMapped(mapped: MappedText, start: number): MappedText {
  if (start === 0) return mapped;
  return {
    text: mapped.text.slice(start),
    starts: mapped.starts.slice(start),
    ends: mapped.ends.slice(start),
  };
}

function writtenFileLanguage(
  name: string,
  command: Command,
  args: ReadonlyArray<Word>,
): string | undefined {
  let path: string | undefined;
  if (name === "cat") {
    for (const redirect of command.redirects) {
      if (
        redirect.type === "Redirect" &&
        [">", ">>", ">|", "&>", "&>>"].includes(redirect.operator) &&
        isDescriptor(redirect.descriptor, 1)
      ) {
        path = redirect.target?.value;
      }
    }
  } else if (name === "tee") {
    path = args.find((arg) => !arg.value.startsWith("-"))?.value;
  }
  if (!path) return undefined;
  const language = getFiletypeFromFileName(path);
  return language === "text" ? undefined : language;
}

function delimiterLanguage(hereDoc: HereDoc): string | undefined {
  const name = hereDoc.delimiter?.value.toLowerCase();
  return name && Object.hasOwn(DELIMITER_LANGUAGES, name) ? DELIMITER_LANGUAGES[name] : undefined;
}

function hereDocText(hereDoc: HereDoc, source: string): MappedText {
  const { pos, end } = hereDoc.body;
  const starts = Array.from({ length: end - pos }, (_, index) => pos + index);
  return {
    text: source.slice(pos, end),
    starts,
    ends: starts.map((start) => start + 1),
  };
}

// Preserve literal expansions; return undefined for unmappable spellings.
function wordText(word: Word, source: string): MappedText | undefined {
  const builder = new MappedTextBuilder();
  const parts: ReadonlyArray<WordPart> = word.parts ?? [
    { type: "Literal", pos: word.pos, end: word.end, text: word.text, value: word.value },
  ];
  for (const part of parts) {
    switch (part.type) {
      case "Literal":
        if (!builder.addEscaped(part, false)) return undefined;
        break;
      case "SingleQuoted":
        builder.addRaw(part.value, part.pos + 1);
        break;
      case "DoubleQuoted":
      case "LocaleString":
        for (const child of part.parts) {
          if (!builder.addDoubleQuotedChild(child)) return undefined;
        }
        break;
      case "AnsiCQuoted":
        // $'…' escapes such as \x41 do not map character for character.
        if (part.value !== part.text.slice(2, -1)) return undefined;
        builder.addRaw(part.value, part.pos + 2);
        break;
      default:
        builder.addRaw(source.slice(part.pos, part.end), part.pos);
    }
  }
  return builder.build();
}

class MappedTextBuilder {
  private text = "";
  private readonly starts: number[] = [];
  private readonly ends: number[] = [];

  addRaw(text: string, pos: number) {
    for (let index = 0; index < text.length; index += 1) this.push(text[index]!, pos + index, 1);
  }

  addDoubleQuotedChild(child: DoubleQuotedChild): boolean {
    if (child.type === "Literal") return this.addEscaped(child, true);
    this.addRaw(child.text, child.pos);
    return true;
  }

  addEscaped(literal: { pos: number; text: string; value: string }, doubleQuoted: boolean) {
    const before = this.text.length;
    const { text, pos } = literal;
    for (let index = 0; index < text.length; index += 1) {
      const next = text[index + 1];
      if (
        text[index] === "\\" &&
        next !== undefined &&
        (!doubleQuoted || '$`"\\\n'.includes(next))
      ) {
        // A backslash-newline joins lines and spells nothing.
        if (next !== "\n") this.push(next, pos + index, 2);
        index += 1;
      } else {
        this.push(text[index]!, pos + index, 1);
      }
    }
    return this.text.slice(before) === literal.value;
  }

  build(): MappedText {
    return { text: this.text, starts: this.starts, ends: this.ends };
  }

  private push(character: string, start: number, length: number) {
    this.text += character;
    this.starts.push(start);
    this.ends.push(start + length);
  }
}
