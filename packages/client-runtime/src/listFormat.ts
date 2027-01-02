import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const MAX_CACHED_LIST_FORMATS = 32;
const conjunctionListFormats = new Map<string, Intl.ListFormat>();

function getConjunctionListFormat(locale: string): Intl.ListFormat {
  let formatter = conjunctionListFormats.get(locale);
  if (formatter !== undefined) return formatter;
  formatter = new Intl.ListFormat(locale, { type: "conjunction" });
  if (conjunctionListFormats.size >= MAX_CACHED_LIST_FORMATS) {
    const oldest = conjunctionListFormats.keys().next().value;
    if (oldest !== undefined) conjunctionListFormats.delete(oldest);
  }
  conjunctionListFormats.set(locale, formatter);
  return formatter;
}

/** "A, B, and C" in `locale`. Hermes ships without Intl.ListFormat, so it joins with `resolve`. */
export function formatConjunctionList(
  items: ReadonlyArray<string>,
  locale: string,
  resolve: M = mFallback,
): string {
  if (typeof Intl.ListFormat === "function") {
    return getConjunctionListFormat(locale).format(items);
  }
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) {
    return resolve(
      msg({ context: "list of two" })`${{ first: items[0]! }} and ${{ second: items[1]! }}`,
    );
  }
  let list = resolve(
    msg({
      context: "last two items of a list of three or more",
    })`${{ first: items.at(-2)! }}, and ${{ last: items.at(-1)! }}`,
  );
  for (let index = items.length - 3; index >= 0; index -= 1) {
    list = resolve(
      msg({
        context: "an item followed by the rest of a list",
      })`${{ first: items[index]! }}, ${{ rest: list }}`,
    );
  }
  return list;
}
