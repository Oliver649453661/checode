import { describe, expect, it } from "vite-plus/test";

import {
  decodeThirdPartyLicenseManifest,
  type ThirdPartyLicenseEntry,
} from "./thirdPartyLicenses.js";

const ENTRY: ThirdPartyLicenseEntry = {
  bundles: ["web"],
  kind: "package",
  license: "MIT",
  name: "react",
  noticeText: "React license",
  sourceUrl: "https://react.dev",
  version: "19.2.6",
};

describe("third-party license manifests", () => {
  it("rejects unsafe source links", () => {
    expect(() =>
      decodeThirdPartyLicenseManifest({
        schemaVersion: 1,
        entries: [{ ...ENTRY, sourceUrl: "javascript:alert(1)" }],
      }),
    ).toThrow("invalid shape");
  });
});
