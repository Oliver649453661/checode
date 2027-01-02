import {
  OrchestrationV2ThreadOpens,
  ProviderInstanceId,
  StoredThreadTags,
  ThreadGroup,
} from "@cheche/contracts";
import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as SchemaGetter from "effect/SchemaGetter";

import { makeJsonRowReader } from "./jsonRowReader.ts";

describe("makeJsonRowReader", () => {
  it("reads plain structs with custom fieldReaders", () => {
    const Plain = Schema.Struct({
      id: Schema.String,
      tag: Schema.String,
    });
    const read = makeJsonRowReader(Plain, {
      tag: (value) => (typeof value === "string" ? value.toUpperCase() : undefined),
    });
    expect(read({ id: "1", tag: "ok" })).toEqual({ id: "1", tag: "OK" });
    expect(read({ id: "1", tag: "ok", extra: true })).toBeUndefined();
  });

  it("reads finite numbers, provider instance ids, groups, tags, and opens natively", () => {
    const Row = Schema.Struct({
      score: Schema.Number,
      finite: Schema.Finite,
      instanceId: ProviderInstanceId,
      group: Schema.NullOr(ThreadGroup),
      tags: StoredThreadTags,
      opens: Schema.NullOr(OrchestrationV2ThreadOpens),
    });
    const read = makeJsonRowReader(Row);
    const valid = {
      score: 1.5,
      finite: 42,
      instanceId: "codex",
      group: { id: "pair_1", name: "Pinned pair" },
      tags: ["alpha", "beta"],
      opens: { openedAt: 100, scoredAt: 100, score: 2.5, picks: [{ query: "fix", at: 99 }] },
    };
    expect(read(valid)).toEqual(valid);
    expect(read({ ...valid, score: Number.POSITIVE_INFINITY })).toBeUndefined();
    expect(read({ ...valid, instanceId: "  codex  " })).toBeUndefined();
    expect(read({ ...valid, group: { id: "bad id", name: "x" } })).toBeUndefined();
    expect(read({ ...valid, tags: [1] })).toBeUndefined();
    expect(read({ ...valid, opens: { ...valid.opens, score: -1 } })).toBeUndefined();
    expect(read({ ...valid, opens: { ...valid.opens, extra: true } })).toBeUndefined();
  });

  it("does not bypass top-level struct checks when fieldReaders are provided", () => {
    const Checked = Schema.Struct({
      min: Schema.Int,
      max: Schema.Int,
    }).check(Schema.makeFilter((row) => row.min <= row.max));

    const read = makeJsonRowReader(Checked, {
      min: (value) => (typeof value === "number" ? value : undefined),
    });
    expect(read({ min: 10, max: 2 })).toBeUndefined();
    expect(read({ min: 1, max: 5 })).toBeUndefined();
  });

  it("does not bypass top-level struct encodings when fieldReaders are provided", () => {
    const Target = Schema.Struct({
      value: Schema.String,
    });
    const Encoded = Schema.Struct({
      raw: Schema.String,
    }).pipe(
      Schema.decodeTo(Target, {
        decode: SchemaGetter.transform((input) => ({ value: input.raw.trim() })),
        encode: SchemaGetter.transform((output) => ({ raw: output.value })),
      }),
    );

    const read = makeJsonRowReader(Encoded, {
      value: (value) => (typeof value === "string" ? value : undefined),
    });
    expect(read({ value: "bypassed" })).toBeUndefined();
    expect(read({ raw: "hello" })).toBeUndefined();
  });
});
