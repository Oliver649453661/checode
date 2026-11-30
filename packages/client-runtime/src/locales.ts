export const SYSTEM_LANGUAGE = "en";

// CheCode strictly retains English (default) and Simplified Chinese only.
const NATIVE_LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: "English",
  zh: "中文（简体）",
};

export function nativeLanguageName(locale: string): string {
  return NATIVE_LANGUAGE_NAMES[locale] ?? locale;
}

/** Saved setting to active locale; defaults strictly to "en" unless an explicit supported locale ("zh") is chosen. */
export function resolveLocale(
  language: string,
  systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback = "en",
): string {
  return resolveLocaleSelection(language, systemLocales, supported, fallback).catalogLocale;
}

/** Strictly honors explicit "en" / "zh" selection; any "system" or unknown value defaults to English ("en"). */
export function resolveLocaleSelection(
  language: string,
  _systemLocales: ReadonlyArray<string>,
  supported: ReadonlyArray<string>,
  fallback = "en",
): { readonly catalogLocale: string; readonly formattingLocale: string } {
  const normalized = language.trim();
  if (normalized === "zh-CN" || normalized === "zh-Hans") {
    if (supported.includes("zh")) return { catalogLocale: "zh", formattingLocale: "zh-CN" };
  }
  if (supported.includes(normalized)) {
    return { catalogLocale: normalized, formattingLocale: normalized };
  }
  return { catalogLocale: fallback, formattingLocale: fallback };
}
