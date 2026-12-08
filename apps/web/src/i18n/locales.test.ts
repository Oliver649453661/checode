import { describe, expect, it } from "vite-plus/test";

import { resolveWebLocaleSelection, SUPPORTED_LOCALES } from "./locales";

describe("resolveWebLocaleSelection (en + zh only, default en)", () => {
  it("exposes strictly en and zh", () => {
    expect(SUPPORTED_LOCALES).toEqual(["en", "zh"]);
  });

  it.each([
    ["en", ["en-GB"], "en", undefined],
    ["en", ["zh-CN"], "en", "en"],
    ["system", ["zh-CN"], "en", "en"],
    ["zh", ["en-US"], "zh", "zh"],
    ["ja", ["ja-JP"], "en", "en"],
  ] as const)("%s with browser languages %j", (language, browserLocales, catalog, formatting) => {
    expect(resolveWebLocaleSelection(language, browserLocales)).toEqual({
      catalogLocale: catalog,
      formattingLocale: formatting,
    });
  });

  it("strictly defaults unsupported system or desktop locales to English", () => {
    const pinned = ["en-US", "fr-FR", "fr"];
    expect(resolveWebLocaleSelection("system", pinned, ["fr-FR", "fr"])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("system", pinned, [])).toEqual({
      catalogLocale: "en",
      formattingLocale: undefined,
    });
    expect(resolveWebLocaleSelection("zh", pinned, ["fr-FR"])).toEqual({
      catalogLocale: "zh",
      formattingLocale: "zh",
    });
  });
});
