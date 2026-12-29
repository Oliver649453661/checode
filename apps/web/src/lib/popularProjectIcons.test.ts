import { describe, expect, it } from "vite-plus/test";
import { isPopularProjectIconName } from "./popularProjectIcons";

describe("popularProjectIcons", () => {
  it("resolves curated popular project icons without loading the full Lucide catalog", () => {
    for (const name of ["folder-code", "rocket", "terminal", "database", "git-branch", "bot"]) {
      expect(isPopularProjectIconName(name)).toBe(true);
    }
  });

  it("defers non-curated and prototype keys to the lazy full Lucide catalog", () => {
    expect(isPopularProjectIconName("unicorn")).toBe(false);
    expect(isPopularProjectIconName("zap")).toBe(false);
    expect(isPopularProjectIconName("constructor")).toBe(false);
    expect(isPopularProjectIconName("toString")).toBe(false);
  });
});
