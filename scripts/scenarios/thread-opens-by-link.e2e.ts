import { expect } from "e2e";

import { test, WEB } from "./che.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ che, app, screen }) => {
    const project = await che.project("demo");
    const thread = await che.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await che.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
