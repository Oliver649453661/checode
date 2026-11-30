import { resolveLocale } from "@cheche/client-runtime/locales";

import gtConfig from "../../gt.config.json";

export const DEFAULT_LOCALE = "en";
export const SUPPORTED_LOCALES: ReadonlyArray<string> = ["en", "zh"];

export function resolveWebLocaleSelection(language: string, browserLocales: ReadonlyArray<string>) {
  const catalogLocale = resolveLocale(language, browserLocales, SUPPORTED_LOCALES, DEFAULT_LOCALE);
  const keepEnglishRegion =
    catalogLocale === DEFAULT_LOCALE && /^en(?:-|$)/i.test(browserLocales[0] ?? "");
  const formattingLocale = keepEnglishRegion ? undefined : catalogLocale;
  return { catalogLocale, formattingLocale };
}
