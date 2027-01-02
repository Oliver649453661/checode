import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolvePrimaryEnvironmentHttpUrl } from ".";

describe("environmentBootstrap", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("uses https descriptor urls when the primary environment uses wss", () => {
    vi.stubGlobal("window", {
      location: new URL("http://localhost/"),
      history: { replaceState: vi.fn() },
    });
    vi.stubEnv("VITE_HTTP_URL", "https://remote.example.com");
    vi.stubEnv("VITE_WS_URL", "wss://remote.example.com");

    expect(resolvePrimaryEnvironmentHttpUrl("/.well-known/che/environment")).toBe(
      "https://remote.example.com/.well-known/che/environment",
    );
  });
});
