import { resolveLocale } from "@cheche/client-runtime/locales";

export const DEFAULT_LOCALE = "en";
export const SUPPORTED_LOCALES: ReadonlyArray<string> = ["en", "zh"];

export function resolveWebLocaleSelection(
  language: string,
  browserLocales: ReadonlyArray<string>,
  // Packaged desktop pins `navigator.languages` to en-US; the OS list matches the native menus.
  systemLocales: ReadonlyArray<string> = [],
) {
  const catalogLocale = resolveLocale(
    language,
    systemLocales.length > 0 ? systemLocales : browserLocales,
    SUPPORTED_LOCALES,
    DEFAULT_LOCALE,
  );
  const keepEnglishRegion =
    catalogLocale === DEFAULT_LOCALE && /^en(?:-|$)/i.test(browserLocales[0] ?? "");
  const formattingLocale = keepEnglishRegion ? undefined : catalogLocale;
  return { catalogLocale, formattingLocale };
}
