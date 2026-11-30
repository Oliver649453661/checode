import { expect } from "e2e";

import { test, WEB } from "./che.ts";

test("An invalid host filter keeps the Issues page open", WEB, async ({ che, app, browser }) => {
  await che.project("demo");
  await che.open("/issues?host=true");

  await app.screenshot("issues-invalid-host");
  await expect(browser.locator("h1")).toHaveText("Issues");
});
