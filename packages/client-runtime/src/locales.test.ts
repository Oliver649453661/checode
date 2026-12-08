import { describe, expect, it } from "vite-plus/test";

import { resolveLocaleSelection } from "./locales.ts";

const SUPPORTED = ["en", "zh"];

describe("resolveLocaleSelection", () => {
  it.each([
    ["system", ["pt-BR-u-nu-latn", "en-GB"], "en", "en"],
    ["system", ["zh-TW-u-nu-latn", "en-US"], "en", "en"],
    ["zh", ["en-US"], "zh", "zh"],
    ["zh-CN", ["en-US"], "zh", "zh-CN"],
    ["en", ["zh-CN"], "en", "en"],
  ] as const)(
    "language %s with system languages %j",
    (language, systemLocales, catalogLocale, formattingLocale) => {
      expect(resolveLocaleSelection(language, systemLocales, SUPPORTED, "en")).toEqual({
        catalogLocale,
        formattingLocale,
      });
    },
  );
});
