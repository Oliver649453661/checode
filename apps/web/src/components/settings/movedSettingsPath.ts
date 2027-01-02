import type { SettingsPath } from "./settingsSearch";

const RENAMED_SETTINGS_PATHS: ReadonlyMap<string, SettingsPath> = new Map([
  ["/settings/integrations", "/settings/browser"],
  ["/settings/storage", "/settings/maintenance"],
  ["/settings/beta", "/settings/labs"],
]);
const SPLIT_SETTINGS_PATHS: ReadonlySet<string> = new Set([
  "/settings/general",
  "/settings/appearance",
  "/settings/source-control",
  "/settings/connections",
  ...RENAMED_SETTINGS_PATHS.keys(),
]);
// Section anchors that moved but are not search results themselves.
const MOVED_SECTION_ANCHORS: ReadonlyMap<string, SettingsPath> = new Map([
  ["authorized-clients", "/settings/access"],
  ["text-generation", "/settings/threads"],
  ["about", "/settings/about"],
]);

/** Where an old settings link now lives. Its anchor finds the page its row moved to. */
export async function movedSettingsPath(
  pathname: string,
  hash: string,
): Promise<SettingsPath | null> {
  if (!SPLIT_SETTINGS_PATHS.has(pathname)) return null;
  let anchored: SettingsPath | null = null;
  if (hash) {
    const { findSettingsSearchPathByAnchor } = await import("./settingsSearch");
    anchored = findSettingsSearchPathByAnchor(hash);
  }
  const to =
    anchored ?? MOVED_SECTION_ANCHORS.get(hash) ?? RENAMED_SETTINGS_PATHS.get(pathname) ?? null;
  return to === pathname ? null : to;
}
