import { describe, expect, it } from "@effect/vitest";

import { fxSubagentOutcome } from "./adapter.ts";

describe("fx subagent replies", () => {
  it("recovers incomplete Unicode escapes", () => {
    for (const digits of ["", "0", "00", "000"]) {
      expect(fxSubagentOutcome('{"ok":true,"result":"reply\\u' + digits)).toEqual({
        ok: true,
        result: "reply…",
      });
    }
  });

  it.each([
    ['{"ok":true,"result":"hello', { ok: true, result: "hello…" }],
    ['{"ok":false,"result":null}', { ok: false, result: null }],
    ['{"unexpected":"body"}', undefined],
  ])("retains existing normalization for %s", (text, expected) => {
    expect(fxSubagentOutcome(text)).toEqual(expected);
  });
});
