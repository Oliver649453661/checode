import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

const escapeDesktopEntryString = (value: string): string =>
  value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");

// Exec values undergo general unescaping then Exec unquoting; escape in reverse order.
export function escapeDesktopEntryExecArgument(value: string): string {
  const quoted = value
    .replaceAll("\\", () => "\\\\")
    .replaceAll("`", () => "\\`")
    .replaceAll("$", () => "\\$")
    .replaceAll('"', () => '\\"')
    .replaceAll("%", () => "%%");
  return escapeDesktopEntryString(`"${quoted}"`);
}

// Legacy xdg-open looks up the first Exec word without unquoting it.
const escapeUrlHandlerExecTarget = (value: string): string =>
  /[ \t\n"'\\><~|&;$*?#()`]/.test(value)
    ? escapeDesktopEntryExecArgument(value)
    : escapeDesktopEntryString(value.replaceAll("%", "%%"));

// The AppImage integration entry owns the window identity; this hidden URL-only entry must not compete with it.
export function renderUrlHandlerDesktopEntry(input: {
  readonly displayName: string;
  readonly execTarget: string;
  readonly scheme: string;
  readonly iconPath?: string;
}): string {
  return [
    "[Desktop Entry]",
    "Type=Application",
    `Name=${escapeDesktopEntryString(input.displayName)}`,
    `Exec=${escapeUrlHandlerExecTarget(input.execTarget)} %U`,
    ...(input.iconPath === undefined ? [] : [`Icon=${escapeDesktopEntryString(input.iconPath)}`]),
    "Terminal=false",
    "NoDisplay=true",
    "StartupNotify=false",
    `MimeType=x-scheme-handler/${input.scheme};`,
    "",
  ].join("\n");
}

function parseUrlHandlerExecTarget(entry: string): string | null {
  const exec = /^Exec=(.*) %U$/mu.exec(entry)?.[1];
  if (exec === undefined) return null;
  const unescaped = exec.replace(/\\([\\nrt])/gu, (_, char: string) =>
    char === "n" ? "\n" : char === "r" ? "\r" : char === "t" ? "\t" : char,
  );
  const quoted = /^"(.*)"$/su.exec(unescaped)?.[1];
  return (
    quoted === undefined ? unescaped : quoted.replace(/\\([\\`$"])/gu, (_, char: string) => char)
  ).replaceAll("%%", "%");
}

export const appImageUrlHandlerPath = (
  applicationsDir: string,
  desktopEntryName: string,
  join: (...segments: ReadonlyArray<string>) => string,
): string => join(applicationsDir, "..", desktopEntryName.replace(/\.desktop$/u, ""), "open-url");

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

// Reach the running AppImage mount through /proc/<pid>/root to avoid setuid fusermount under no_new_privs.
export function renderAppImageUrlHandler(input: {
  readonly appImagePath: string;
  readonly executablePath: string;
  readonly pid: number;
}): string {
  return [
    "#!/bin/sh",
    "# Written by CheCode: opens links in the AppImage without mounting it again.",
    `app=${shellWord(input.appImagePath)}`,
    `exe=${shellWord(input.executablePath)}`,
    `pid=${input.pid}`,
    'if [ -O "/proc/$pid" ] && [ "$(readlink "/proc/$pid/exe")" = "$exe" ]; then',
    '  mount="/proc/$pid/root${exe%/*}"',
    '  APPDIR="$mount" APPIMAGE="$app" "$mount/AppRun" "$@"',
    "  status=$?",
    '  [ "$status" -eq 126 ] || [ "$status" -eq 127 ] || exit "$status"',
    "fi",
    "if ! grep -q '^NoNewPrivs:[[:space:]]*1' /proc/self/status 2>/dev/null; then",
    '  exec "$app" "$@"',
    "fi",
    "tmp=$(mktemp -d) || exit 1",
    'TMPDIR="$tmp" APPIMAGE_EXTRACT_AND_RUN=1 "$app" "$@"',
    "status=$?",
    'rm -rf "$tmp"',
    'exit "$status"',
    "",
  ].join("\n");
}

const APPIMAGE_NAME_VERSION = /\d+\.\d+\.\d+/u;

export function replacedVersionedAppImagePath(input: {
  readonly previousEntry: string;
  readonly appImagePath: string;
}): string | null {
  const previous = parseUrlHandlerExecTarget(input.previousEntry);
  if (previous === null) return null;
  const previousName = previous.slice(previous.lastIndexOf("/") + 1);
  const currentName = input.appImagePath.slice(input.appImagePath.lastIndexOf("/") + 1);
  return previous.startsWith("/") &&
    previous.slice(0, -previousName.length) === input.appImagePath.slice(0, -currentName.length) &&
    APPIMAGE_NAME_VERSION.test(previousName) &&
    !APPIMAGE_NAME_VERSION.test(currentName)
    ? previous
    : null;
}

export class DesktopLinuxUrlHandler extends Context.Service<
  DesktopLinuxUrlHandler,
  {
    readonly register: Effect.Effect<void>;
  }
>()("@cheche/desktop/app/DesktopLinuxUrlHandlerEntry/DesktopLinuxUrlHandler") {}
