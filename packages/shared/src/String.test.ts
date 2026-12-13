import { describe, expect, it } from "vite-plus/test";

import { THREAD_SEARCH_QUERY_MAX_LENGTH } from "@cheche/contracts";
import { normalizeThreadSearchQuery, truncate } from "./String.ts";

describe("thread search query limits", () => {
  it("retains complete clusters and trims whitespace at the shared boundary", () => {
    const prefix = "a".repeat(THREAD_SEARCH_QUERY_MAX_LENGTH - 2);
    expect(normalizeThreadSearchQuery("  " + prefix + "👍 ")).toBe(prefix + "👍");
    expect(normalizeThreadSearchQuery(prefix + " 👍x")).toBe(prefix);
    expect(normalizeThreadSearchQuery(prefix + "👍🏻x")).toBe(prefix);
    expect(normalizeThreadSearchQuery(prefix + "👩‍💻x")).toBe(prefix);
    expect(normalizeThreadSearchQuery(prefix + "🇨🇳x")).toBe(prefix);
    expect(normalizeThreadSearchQuery(prefix + "ab\u0301x")).toBe(prefix + "a");
  });
});

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("drops whitespace at the cut before the ellipsis", () => {
    expect(truncate("hello world", 6)).toBe("hello...");
  });
});
