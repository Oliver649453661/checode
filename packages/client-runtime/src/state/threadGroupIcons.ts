import { type ProjectIconColor, ProjectIconOverride, type ThreadGroup } from "@cheche/contracts";
import { projectMonogram } from "@cheche/shared/projectMonogram";
import * as Schema from "effect/Schema";
import { msg, mFallback, type M } from "gt-i18n";

export const groupIconColorLabels = {
  gray: msg({ context: "colour name, project icon colour" })`Gray`,
  red: msg({ context: "colour name, project icon colour" })`Red`,
  orange: msg({ context: "colour name, project icon colour" })`Orange`,
  amber: msg({ context: "colour name, project icon colour" })`Amber`,
  yellow: msg({ context: "colour name, project icon colour" })`Yellow`,
  lime: msg({ context: "colour name, project icon colour" })`Lime`,
  green: msg({ context: "colour name, project icon colour" })`Green`,
  emerald: msg({ context: "colour name, project icon colour" })`Emerald`,
  teal: msg({ context: "colour name, project icon colour" })`Teal`,
  cyan: msg({ context: "colour name, project icon colour" })`Cyan`,
  sky: msg({ context: "colour name, project icon colour" })`Sky`,
  blue: msg({ context: "colour name, project icon colour" })`Blue`,
  indigo: msg({ context: "colour name, project icon colour" })`Indigo`,
  violet: msg({ context: "colour name, project icon colour" })`Violet`,
  purple: msg({ context: "colour name, project icon colour" })`Purple`,
  fuchsia: msg({ context: "colour name, project icon colour" })`Fuchsia`,
  pink: msg({ context: "colour name, project icon colour" })`Pink`,
  rose: msg({ context: "colour name, project icon colour" })`Rose`,
} as const;

export const groupIconSymbols = [
  { name: "folder-code", symbol: "folder", label: msg({ context: "thread group icon" })`Folder` },
  { name: "terminal", symbol: "terminal", label: msg({ context: "thread group icon" })`Terminal` },
  { name: "star", symbol: "star", label: msg({ context: "thread group icon" })`Star` },
  {
    name: "check",
    symbol: "checkmark.circle",
    label: msg({ context: "thread group icon" })`Checkmark`,
  },
  { name: "cloud", symbol: "cloud", label: msg({ context: "thread group icon" })`Cloud` },
  { name: "globe", symbol: "globe", label: msg({ context: "thread group icon" })`Globe` },
  { name: "hammer", symbol: "hammer", label: msg({ context: "thread group icon" })`Hammer` },
  {
    name: "palette",
    symbol: "paintbrush",
    label: msg({ context: "thread group icon" })`Paintbrush`,
  },
  { name: "file-text", symbol: "doc.text", label: msg({ context: "thread group icon" })`Document` },
  { name: "users", symbol: "person.2", label: msg({ context: "thread group icon" })`People` },
  {
    name: "message-square",
    symbol: "text.bubble",
    label: msg({ context: "thread group icon" })`Chat`,
  },
  {
    name: "wrench",
    symbol: "wrench.and.screwdriver",
    label: msg({ context: "thread group icon" })`Tools`,
  },
  {
    name: "monitor",
    symbol: "desktopcomputer",
    label: msg({ context: "thread group icon" })`Computer`,
  },
  { name: "brain", symbol: "brain", label: msg({ context: "thread group icon" })`Brain` },
  { name: "camera", symbol: "camera", label: msg({ context: "thread group icon" })`Camera` },
  { name: "zap", symbol: "bolt.circle", label: msg({ context: "thread group icon" })`Lightning` },
] as const;

export function filterGroupIconSymbols(search: string, resolve: M = mFallback) {
  const query = search.trim().toLowerCase();
  return groupIconSymbols.filter(
    (entry) => entry.name.includes(query) || resolve(entry.label).toLowerCase().includes(query),
  );
}

export function groupIconDraft(group: ThreadGroup, icon: ProjectIconOverride | undefined) {
  return {
    mode: icon?.kind ?? "lucide",
    color: icon && icon.kind !== "emoji" ? icon.color : ("blue" as ProjectIconColor),
    iconName: icon?.kind === "lucide" ? icon.name : undefined,
    emoji: icon?.kind === "emoji" ? icon.emoji : "",
    letters: icon?.kind === "monogram" ? icon.text : projectMonogram(group.name),
  };
}

const validIcon = Schema.is(ProjectIconOverride);
const oneEmoji =
  /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)$/u;

/** Null is invalid input. Undefined explicitly removes the override. */
function editedGroupIcon(
  draft: ReturnType<typeof groupIconDraft>,
): ProjectIconOverride | undefined | null {
  const { mode: kind, color, iconName } = draft;
  if (kind === "lucide") return iconName ? { kind, color, name: iconName } : undefined;
  const text = draft.letters.trim();
  const emoji = draft.emoji.trim();
  const icon = kind === "emoji" ? { kind, emoji } : { kind, color, text };
  if (!validIcon(icon)) return null;
  const valid =
    kind === "emoji" ? oneEmoji.test(emoji) : Array.from(text.replace(/\p{M}/gu, "")).length <= 2;
  return valid ? icon : null;
}

export function groupIconEdit(draft: ReturnType<typeof groupIconDraft>, saving: boolean) {
  const next = editedGroupIcon(draft);
  if (next === null || saving) return { next, disabled: true } as const;
  return { next, disabled: false } as const;
}

export function savedGroupIcons(
  icons: Readonly<Record<string, ProjectIconOverride>> | undefined,
  id: string,
  next: ProjectIconOverride | undefined,
) {
  const { [id]: _old, ...rest } = icons ?? {};
  return next ? { ...rest, [id]: next } : rest;
}
