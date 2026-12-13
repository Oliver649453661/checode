import { scopeProjectRef, scopeThreadRef } from "@cheche/client-runtime/environment";
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@cheche/contracts";
import { createModelSelection } from "@cheche/shared/model";
import { expect, it } from "vite-plus/test";

import { composerTargetKey, DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  addPreparingComposerImages,
  cancelHeldComposerSend,
  cancelPreparingComposerImages,
  captureComposerSendGuard,
  holdComposerSend,
  getPreparingComposerImages,
  joinPreparedImagesToDraft,
  movedPreparingImageThread,
  movePreparingComposerImagesToThread,
  removePreparingComposerImages,
  returnPreparingComposerImagesFromThread,
  watchComposerSendEdits,
} from "./preparingComposerImages";

function preparingImage(id: string) {
  return { id, name: `${id}.png`, file: new File(["png"], `${id}.png`), hidden: false };
}

it("holds a message send until its images join the draft, and cancels on edit, cancel, or new paste", async () => {
  const draftTarget = scopeThreadRef(EnvironmentId.make("environment-held"), ThreadId.make("held"));
  const target = composerTargetKey(draftTarget);
  const drafts = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(target);
      drafts.clearComposerContent(draftTarget);
    },
  };
  drafts.setPrompt(draftTarget, "check");
  expect(holdComposerSend(draftTarget)).toBeNull();

  // Two pastes compress separately; the first joining the draft is not an edit.
  addPreparingComposerImages(target, [preparingImage("first")]);
  addPreparingComposerImages(target, [preparingImage("second")]);
  const held = holdComposerSend(draftTarget);
  await expect(holdComposerSend(draftTarget)).resolves.toEqual({ status: "cancelled" });
  removePreparingComposerImages(target, new Set(["first"]));
  joinPreparedImagesToDraft(() => drafts.setPrompt(draftTarget, "check first"));
  removePreparingComposerImages(target, new Set(["second"]));
  await expect(held).resolves.toEqual({ status: "ready" });

  for (const cancel of [
    () => drafts.setPrompt(draftTarget, "check again"),
    () =>
      drafts.setProviderModelOptions(draftTarget, ProviderDriverKind.make("codex"), [
        { id: "reasoningEffort", value: "high" },
      ]),
    () => cancelHeldComposerSend(target),
    () => addPreparingComposerImages(target, [preparingImage("added-mid-wait")]),
    () => removePreparingComposerImages(target, new Set(["later"]), { cancelSubmission: true }),
  ]) {
    addPreparingComposerImages(target, [preparingImage("later")]);
    const cancelled = holdComposerSend(draftTarget);
    cancel();
    await expect(cancelled).resolves.toEqual({ status: "cancelled" });
    cancelPreparingComposerImages(target);
  }
});

it("distinguishes draft edits from attachment progress while routing a send", () => {
  const environmentId = EnvironmentId.make("environment-routing");
  const draftTarget = scopeThreadRef(environmentId, ThreadId.make("routing"));
  const target = composerTargetKey(draftTarget);
  const drafts = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(target);
      drafts.clearComposerContent(draftTarget);
    },
  };
  const file = new File(["text"], "notes.txt", { type: "text/plain" });
  drafts.setPrompt(draftTarget, "read these");
  const setEffort = (value: string) =>
    drafts.setProviderModelOptions(draftTarget, ProviderDriverKind.make("codex"), [
      { id: "reasoningEffort", value },
    ]);
  setEffort("medium");
  const finishSameEffortSend = watchComposerSendEdits(draftTarget);
  setEffort("medium");
  expect(finishSameEffortSend()).toBe("ready");

  drafts.addFiles(draftTarget, [
    { type: "file", id: "notes", name: file.name, mimeType: file.type, sizeBytes: file.size, file },
  ]);
  const image = preparingImage("submitted");
  addPreparingComposerImages(target, [image]);
  const finishUnchangedSend = watchComposerSendEdits(draftTarget);
  const uploadPending = captureComposerSendGuard(draftTarget);
  drafts.setPrompt(draftTarget, drafts.getComposerDraft(draftTarget)!.prompt);
  drafts.setFileUpload(draftTarget, "notes", environmentId, "uploaded-notes");
  expect(uploadPending()).toBe(false);
  joinPreparedImagesToDraft(() =>
    drafts.addImages(draftTarget, [
      {
        type: "image",
        id: image.id,
        name: image.name,
        mimeType: "image/png",
        sizeBytes: image.file.size,
        previewUrl: URL.createObjectURL(image.file),
        file: image.file,
      },
    ]),
  );
  removePreparingComposerImages(target, new Set([image.id]));
  expect(finishUnchangedSend()).toBe("ready");

  for (const edit of [
    () => drafts.setPrompt(draftTarget, "replacement"),
    () => setEffort("high"),
    () => addPreparingComposerImages(target, [preparingImage("unsubmitted")]),
  ]) {
    const finishEditedSend = watchComposerSendEdits(draftTarget);
    edit();
    expect(finishEditedSend()).toBe("edited");
  }

  const finishCancelledSend = watchComposerSendEdits(draftTarget);
  drafts.setPrompt(draftTarget, "another edit");
  removePreparingComposerImages(target, new Set(["unsubmitted"]), { cancelSubmission: true });
  expect(finishCancelledSend()).toBe("attachments-cancelled");
});

it("returns images set aside while preparing so they finish in the answer again", () => {
  const thread = scopeThreadRef(EnvironmentId.make("environment-aside"), ThreadId.make("aside"));
  const threadKey = composerTargetKey(thread);
  const answer = "question-answer";
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(answer);
      cancelPreparingComposerImages(threadKey);
    },
  };
  const restored = preparingImage("restored");
  addPreparingComposerImages(answer, [restored]);
  movePreparingComposerImagesToThread(answer, thread);
  addPreparingComposerImages(threadKey, [preparingImage("thread-own")]);

  expect(
    returnPreparingComposerImagesFromThread(thread, answer, new Set(["restored", "thread-own"])),
  ).toEqual(["restored"]);
  expect(getPreparingComposerImages(answer)).toEqual([restored]);
  expect(getPreparingComposerImages(threadKey).map(({ id }) => id)).toEqual(["thread-own"]);
  // Unmarked, its compression joins the answer's draft rather than the thread's.
  expect(movedPreparingImageThread(restored)).toBeUndefined();
});

it("cancels a held draft send when its target machine, branch, workspace mode, or models change", async () => {
  const envA = EnvironmentId.make("environment-held-a");
  const envB = EnvironmentId.make("environment-held-b");
  const projectA = scopeProjectRef(envA, ProjectId.make("project-a"));
  const projectB = scopeProjectRef(envB, ProjectId.make("project-b"));
  const draftId = DraftId.make("draft-held-routing");
  const drafts = useComposerDraftStore.getState();
  using _store = {
    [Symbol.dispose]: () => {
      cancelPreparingComposerImages(draftId);
      drafts.clearDraftThread(draftId);
    },
  };

  for (const mutate of [
    () => drafts.setDraftThreadContext(draftId, { branch: "feature/next" }),
    () => drafts.setDraftThreadContext(draftId, { envMode: "worktree" }),
    () => drafts.setDraftThreadContext(draftId, { projectRef: projectB }),
    () =>
      drafts.setDraftThreadContext(draftId, {
        multipleModelSelections: [
          createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4"),
        ],
      }),
    () => drafts.clearDraftThread(draftId),
  ]) {
    drafts.setProjectDraftThreadId(projectA, draftId, {
      threadId: ThreadId.make("thread-held-routing"),
      branch: "main",
      envMode: "local",
    });
    drafts.setPrompt(draftId, "check image");
    addPreparingComposerImages(draftId, [preparingImage("pending")]);
    const held = holdComposerSend(draftId);
    const setupPending = captureComposerSendGuard(draftId);
    expect(setupPending()).toBe(false);
    mutate();
    expect(setupPending()).toBe(true);
    removePreparingComposerImages(draftId, new Set(["pending"]));
    await expect(held).resolves.toEqual({ status: "cancelled" });
    cancelPreparingComposerImages(draftId);
  }
});
