import { EnvironmentId, ThreadId } from "@cheche/contracts";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@cheche/shared/composerContextReferences";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const writeCacheFile = vi.hoisted(() => vi.fn(async (_path: string, _value: string) => {}));
vi.mock("../platform/native.ts", () => ({
  chePlatform: () => ({
    readCacheFile: async () =>
      JSON.stringify({
        version: 1,
        drafts: {
          "env:broken": { text: 17 },
          "env:idle~queued-edit~run-1": {
            text: "Unsaved edit [notes.txt](che-context://v1/file/att-1)",
          },
          "env:typing": { text: "Unsent draft" },
          "env:typing~queued-edit~run-2": { text: "Other unsaved edit" },
        },
      }),
    writeCacheFile,
  }),
}));
vi.mock("./registry.ts", () => ({ appAtomRegistry: AtomRegistry.make() }));

const {
  addComposerDraftRecord,
  appendUnsentAnswers,
  draftLoaders,
  queuedEditDraftKey,
  clearComposerDraft,
  composerDraftContext,
  migrateComposerDraft,
  readComposerDraft,
  restoreComposerDraft,
  setComposerDraftText,
  waitForComposerDraftsLoaded,
} = await import("./composerDrafts.ts");

const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };

it("sends the renamed thread's record for a chip written before the rename", () => {
  const before = threadContextRecord(ref, "Old title");
  addComposerDraftRecord("renamed", before);
  const text = `see ${formatComposerContextReference(before)}`;

  const after = threadContextRecord(ref, "New title");
  addComposerDraftRecord("renamed", after);

  expect(composerDraftContext("renamed", text)).toEqual([after]);
});

it("does not send a record whose chip sits inside a fenced code block", () => {
  const record = threadContextRecord(ref, "Title");
  addComposerDraftRecord("fenced", record);
  const text = `\`\`\`\n${formatComposerContextReference(record)}\n\`\`\``;

  expect(composerDraftContext("fenced", text)).toEqual([]);
});

it("keeps the follow-up typed while a failed send was pending", () => {
  setComposerDraftText("pending", "Check the build");
  clearComposerDraft("pending");
  setComposerDraftText("pending", "Also check the logs");

  restoreComposerDraft("pending", "Check the build", []);

  expect(readComposerDraft("pending").text).toBe("Check the build\n\nAlso check the logs");
});

it("returns an edit left open at quit to its thread's composer only when that is empty", async () => {
  await waitForComposerDraftsLoaded();

  // The queued message keeps its attachment, so its chip stays behind.
  expect(readComposerDraft("env:idle").text).toBe("Unsaved edit ");
  expect(readComposerDraft("env:idle~queued-edit~run-1").text).toBe("");
  expect(readComposerDraft("env:typing").text).toBe("Unsent draft");
  expect(readComposerDraft("env:typing~queued-edit~run-2").text).toBe("");
});

it("migrates plain text across environments, flattening old context chips and cleaning up the old key", () => {
  const record = threadContextRecord(ref, "Auth thread");
  addComposerDraftRecord("env-a:draft-1", record);
  setComposerDraftText(
    "env-a:draft-1",
    `Follow up on ${formatComposerContextReference(record)} please`,
  );

  migrateComposerDraft("env-a:draft-1", "env-b:draft-1");

  expect(readComposerDraft("env-a:draft-1")).toEqual({ text: "", records: [] });
  expect(readComposerDraft("env-b:draft-1")).toEqual({
    text: "Follow up on Auth thread please",
    records: [],
  });
});

it("returns dismissed answers to a mounted whitespace-only draft without leading blank lines", async () => {
  const key = "env:whitespace";
  setComposerDraftText(key, "   \n");
  const load = vi.fn((text: string) => setComposerDraftText(key, text));
  draftLoaders.set(key, load);
  try {
    await appendUnsentAnswers(key, ["first", "second"]);
    expect(load).toHaveBeenCalledWith("first\n\nsecond");
  } finally {
    draftLoaders.delete(key);
  }
});

it("appends to the latest thread draft without replacing a mounted queued edit", async () => {
  const key = "env:answer";
  const edit = queuedEditDraftKey(key, "run");
  const load = vi.fn();
  draftLoaders.set(edit, load);
  try {
    const pending = appendUnsentAnswers(key, ["answer"]);
    setComposerDraftText(key, "next message  ");
    await pending;
    expect(readComposerDraft(key).text).toBe("next message\n\nanswer");
    expect(load).not.toHaveBeenCalled();
  } finally {
    draftLoaders.delete(edit);
  }
});

it("preserves an unreadable entry without losing valid edits on save", async () => {
  await waitForComposerDraftsLoaded();
  expect(readComposerDraft("env:broken").text).toBe("");
  setComposerDraftText("env:new", "new text");
  await vi.waitFor(() => expect(writeCacheFile).toHaveBeenCalled());
  expect(JSON.parse(writeCacheFile.mock.calls.at(-1)![1])).toMatchObject({
    drafts: { "env:new": { text: "new text" }, "env:typing": { text: "Unsent draft" } },
    unreadableDrafts: [{ key: "env:broken", draft: { text: 17 } }],
  });
});
