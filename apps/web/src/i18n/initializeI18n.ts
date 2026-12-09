import { initializeGT } from "gt-react";

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./locales";

// English is the source text, so it never loads (or emits) a chunk.
async function loadTranslations(locale: string): Promise<unknown> {
  switch (locale) {
    case "zh":
      return (await import("./translations/zh.json")).default;
    default:
      return {};
  }
}

/** Sets up GT's singletons. `<I18nProvider>` names the locale and GT loads its catalog. */
export function initializeI18n(): void {
  initializeGT({
    defaultLocale: DEFAULT_LOCALE,
    locales: [...SUPPORTED_LOCALES],
    loadTranslations,
  });
}
