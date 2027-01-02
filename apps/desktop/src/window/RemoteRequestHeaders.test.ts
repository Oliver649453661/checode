import { assert, describe, it } from "@effect/vitest";

import {
  stripDesktopOriginHeaders,
  type MainWindowRequestHeaderPolicy,
} from "./RemoteRequestHeaders.ts";

const packagedPolicy: MainWindowRequestHeaderPolicy = {
  desktopOrigin: "checode://app",
  mainWebContentsId: 42,
  clerkFrontendApiHostname: "clerk.checode.dev",
  isDevelopment: false,
};

describe("RemoteRequestHeaders", () => {
  it("strips Origin and Sec-Fetch-* on outbound main-window HTTP requests", () => {
    const headers = stripDesktopOriginHeaders(packagedPolicy, {
      url: "https://remote.example.com/.well-known/che/environment",
      webContentsId: 42,
      frame: { parent: null },
      requestHeaders: {
        Origin: "checode://app",
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        "sec-fetch-user": "?1",
        Authorization: "Bearer secret",
        DPoP: "proof-jwt",
      },
    });

    assert.deepEqual(headers, {
      Authorization: "Bearer secret",
      DPoP: "proof-jwt",
    });
  });

  it("strips lowercase origin headers and allows null frames for WebSocket upgrades", () => {
    const headers = stripDesktopOriginHeaders(packagedPolicy, {
      url: "wss://remote.example.com/ws",
      webContentsId: 42,
      frame: null,
      requestHeaders: {
        origin: "checode://app",
        "Sec-Fetch-Site": "cross-site",
        Upgrade: "websocket",
      },
    });

    assert.deepEqual(headers, { Upgrade: "websocket" });
  });

  it("preserves headers for Clerk frontend API requests", () => {
    for (const url of [
      "https://clerk.checode.dev/v1/client",
      "https://CLERK.CHECODE.DEV./v1/client",
    ]) {
      assert.isUndefined(
        stripDesktopOriginHeaders(packagedPolicy, {
          url,
          webContentsId: 42,
          frame: { parent: null },
          requestHeaders: {
            Origin: "checode://app",
            "Sec-Fetch-Site": "cross-site",
          },
        }),
      );
    }
  });

  it("ignores sandboxed iframes, subframes, other webContents, and requests without desktop Origin", () => {
    const ignored = [
      { webContentsId: 42, frame: { parent: null }, requestHeaders: { Origin: "null" } },
      { webContentsId: 42, frame: { parent: {} }, requestHeaders: { Origin: "checode://app" } },
      { webContentsId: 99, frame: { parent: null }, requestHeaders: { Origin: "checode://app" } },
      { webContentsId: undefined, frame: null, requestHeaders: { Origin: "checode://app" } },
      {
        webContentsId: 42,
        frame: { parent: null },
        requestHeaders: { "Sec-Fetch-Site": "cross-site" },
      },
    ];
    for (const details of ignored) {
      assert.isUndefined(
        stripDesktopOriginHeaders(packagedPolicy, {
          url: "https://remote.example.com/api/test",
          ...details,
        }),
      );
    }
  });
});
