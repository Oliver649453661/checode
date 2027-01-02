import { describe, expect, it } from "vite-plus/test";

import { resolveExternalWebLinkHref } from "./externalLinkContextMenu";

describe("external chat link context menu", () => {
  it("resolves a safe https external web-link href", () => {
    const href = "https://example.com/docs?topic=security#links";
    expect(resolveExternalWebLinkHref(href)).toBe(href);
  });

  it.each([
    "javascript:alert(document.domain)",
    " \nJaVaScRiPt:alert(document.domain)",
    "/relative/path",
  ])("rejects unsafe external web-link href %s", (href) => {
    expect(resolveExternalWebLinkHref(href)).toBeNull();
  });
});
