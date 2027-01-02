import { textDirection } from "@cheche/shared/textDirection";

export const DIRECTION_MARK = { ltr: "\u200e", rtl: "\u200f" } as const;

/** Closes a `textDirectionIsolate` mark. */
export const POP_DIRECTIONAL_ISOLATE = "\u2069";

/** Opens a Unicode bidi isolate so a value placed after a label keeps its own reading order. */
export function textDirectionIsolate(text: string): string {
  const direction = textDirection(text);
  return direction === "rtl" ? "\u2067" : direction === "ltr" ? "\u2066" : "\u2068";
}

export function withTextDirectionMark(text: string, direction = textDirection(text)): string {
  const first = /\p{L}/u.exec(text)?.[0];
  return direction && first && textDirection(first) !== direction
    ? DIRECTION_MARK[direction] + text
    : text;
}
