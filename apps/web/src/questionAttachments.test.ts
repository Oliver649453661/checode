import {
  makeThreadRequestsResolvedAnnouncer,
  userInputDraftKey,
} from "@cheche/client-runtime/state/thread-requests";
import { ApprovalRequestId, EnvironmentId, RuntimeRequestId, ThreadId } from "@cheche/contracts";
import { threadContextRecord } from "@cheche/shared/composerContextReferences";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { useComposerDraftStore } from "./composerDraftStore";
import { readAttachmentUpload, useAttachmentUploadStore } from "./lib/attachmentUploadQueue";
import { formatInlineContextReference } from "./lib/composerContextReferences";
import { threadContextReference } from "./lib/composerContextRecords";
import {
  questionAttachmentDraftId,
  changeQuestionAttachmentPreparation,
  clearQuestionAttachmentDraft,
  holdQuestionAttachmentPreparation,
  setQuestionAttachmentsAside,
  usePendingUserInputAnswers,
  useQuestionAttachmentPreparation,
} from "./questionAttachments";

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const requestId = ApprovalRequestId.make("request-1");

const makeImage = (id: string, name: string, previewUrl: string) => ({
  type: "image" as const,
  id,
  name,
  mimeType: "image/png",
  sizeBytes: 5,
  previewUrl,
  file: new File([id], name, { type: "image/png" }),
});

const makeFile = (id: string, name: string, contents: string) => ({
  type: "file" as const,
  id,
  name,
  mimeType: "text/plain",
  sizeBytes: contents.length,
  file: new File([contents], name, { type: "text/plain" }),
});

beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
  useQuestionAttachmentPreparation.setState({ counts: {} });
  usePendingUserInputAnswers.setState({}, true);
});

it("keeps question files separate from the normal draft and other questions", () => {
  using revoke = vi.spyOn(URL, "revokeObjectURL");
  const store = useComposerDraftStore.getState();
  const first = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const second = questionAttachmentDraftId(environmentId, threadId, requestId, "second");
  store.setPrompt({ environmentId, threadId }, "Unsent prompt");
  const image = makeImage("image-1", "image.png", "blob:question-image");
  store.addImages(first, [image]);
  store.addFiles(second, [makeFile("file-1", "spec.txt", "spec")]);
  useAttachmentUploadStore.setState({
    uploadsByImageId: {
      [image.id]: { status: "uploading", environmentId, progress: 0.5 },
    },
  });
  changeQuestionAttachmentPreparation(first, 1);
  expect(store.getComposerDraft(first)?.images).toHaveLength(1);
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  clearQuestionAttachmentDraft(first);
  expect(store.getComposerDraft(first)).toBeNull();
  expect(store.getComposerDraft(second)?.files).toHaveLength(1);
  expect(store.getComposerDraft({ environmentId, threadId })?.prompt).toBe("Unsent prompt");
  expect(useQuestionAttachmentPreparation.getState().counts[first]).toBeUndefined();
  expect(readAttachmentUpload(image.id)).toBeUndefined();
  expect(revoke).toHaveBeenCalledWith(image.previewUrl);
});

it("keeps a download held before its attachments were set aside out of the next answer", () => {
  const key = questionAttachmentDraftId(environmentId, threadId, requestId, "first");
  const stale = holdQuestionAttachmentPreparation(key);
  expect(
    setQuestionAttachmentsAside(key, { environmentId, threadId }, { environmentId, threadId }),
  ).toEqual([]);
  const current = holdQuestionAttachmentPreparation(key);

  expect(stale.owns()).toBe(false);
  stale.release();
  expect(useQuestionAttachmentPreparation.getState().counts[key]).toBe(1);
  expect(current.owns()).toBe(true);
  current.release();
  expect(useQuestionAttachmentPreparation.getState().counts[key] ?? 0).toBe(0);
});

it("clears attachment drafts for requests the thread resolved, wherever they were answered", () => {
  const store = useComposerDraftStore.getState();
  const pending = RuntimeRequestId.make("pending");
  const resolved = RuntimeRequestId.make("resolved");
  const otherThread = ThreadId.make("thread-2");
  const keep = questionAttachmentDraftId(environmentId, threadId, pending, "first");
  const drop = questionAttachmentDraftId(environmentId, threadId, resolved, "first");
  const elsewhere = questionAttachmentDraftId(environmentId, otherThread, resolved, "first");
  for (const key of [keep, drop, elsewhere]) store.setPrompt(key, "Answer context");
  changeQuestionAttachmentPreparation(drop, 1);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(environmentId, threadId, resolved)]: { first: { customAnswer: "Sent" } },
  });

  // The thread's projection synchronizes with only `pending` left, e.g. after
  // `resolved` was answered on another device while no composer showed it.
  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([
    { id: pending, status: "pending" },
    { id: resolved, status: "resolved", answers: { first: "Sent" } },
  ]);

  expect(store.getComposerDraft(keep)?.prompt).toBe("Answer context");
  expect(store.getComposerDraft(drop)).toBeNull();
  expect(store.getComposerDraft(elsewhere)?.prompt).toBe("Answer context");
  expect(useQuestionAttachmentPreparation.getState().counts[drop]).toBeUndefined();
  // An answered question's text was sent, so it does not come back as a draft.
  expect(store.getComposerDraft({ environmentId, threadId })).toBeNull();
  expect(usePendingUserInputAnswers.getState()).toEqual({});
});

// Stop cancels an open question; a provider timeout expires it. Neither sends the answer.
it("returns typed answers and their thread chips to the thread draft when a question is cancelled", () => {
  const store = useComposerDraftStore.getState();
  const request = RuntimeRequestId.make("stopped");
  const reference = threadContextRecord(
    { environmentId, threadId: ThreadId.make("reference-thread") },
    "Reference work",
  );
  const answer = `Purple, like ${formatInlineContextReference(threadContextReference(reference))}`;
  store.setPrompt({ environmentId, threadId }, "Earlier draft");
  const questionDraft = questionAttachmentDraftId(environmentId, threadId, request, "first");
  store.setThreadContexts(questionDraft, [reference]);
  store.addFiles(questionDraft, [makeFile("notes", "notes.txt", "notes")]);
  store.addImages(questionDraft, [makeImage("photo", "photo.png", "blob:photo")]);
  const savedPhoto = {
    id: "photo",
    name: "photo.png",
    mimeType: "image/png",
    sizeBytes: 5,
    dataUrl: "data:image/png;base64,cGhvdG8=",
  };
  void store.syncPersistedAttachments(questionDraft, [savedPhoto]);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(environmentId, threadId, request)]: {
      first: { customAnswer: answer },
      second: { customAnswer: "  " },
      third: { customAnswer: "Also this" },
    },
  });

  makeThreadRequestsResolvedAnnouncer(
    environmentId,
    threadId,
  )([{ id: request, status: "cancelled" }]);

  expect(store.getComposerDraft({ environmentId, threadId })).toMatchObject({
    prompt: `Earlier draft\n\n${answer}\n\nAlso this`,
    threadContexts: [reference],
    files: [expect.objectContaining({ name: "notes.txt" })],
    images: [expect.objectContaining({ id: "photo" })],
    persistedAttachments: [savedPhoto],
  });
  expect(usePendingUserInputAnswers.getState()).toEqual({});
});
