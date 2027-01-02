import { describe, expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { ComposerContextRecord, OrchestrationMessageContext } from "./composerContext.ts";

const decodeRecord = Schema.decodeUnknownOption(ComposerContextRecord);
const decodeContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

const base = { version: 1, contextId: "ctx_1" } as const;

const terminalRecord = {
  ...base,
  kind: "terminal",
  label: "Terminal 1 lines 509-514",
  terminalId: "term-1",
  terminalLabel: "Terminal 1",
  lineStart: 509,
  lineEnd: 514,
  text: "error: boom\n  at main.ts:1",
};
const skillRecord = { ...base, kind: "skill", label: "$pinchtab", name: "pinchtab" };

describe("ComposerContextRecord", () => {
  it("keeps unknown kinds with their payload", () => {
    const decoded = decodeRecord({
      ...base,
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
    expect(Option.getOrThrow(decoded)).toEqual({
      version: 1,
      contextId: "ctx_1",
      kind: "future-thing",
      label: "Future",
      payload: { anything: [1, 2, 3] },
    });
  });
});

describe("OrchestrationMessageContext", () => {
  it("drops undecodable records and keeps valid siblings", () => {
    const context = decodeContext({
      version: 1,
      records: [
        skillRecord,
        { version: 1, kind: "image" },
        { ...terminalRecord, contextId: "ctx_2" },
      ],
    });
    expect(context.records.map((record) => record.kind)).toEqual(["skill", "terminal"]);
  });
});
