import { scopeThreadRef } from "@cheche/client-runtime/environment";
import {
  makeThreadRequestsResolvedAnnouncer,
  type PendingThreadRequests,
} from "@cheche/client-runtime/state/thread-requests";
import { AsyncResult, Atom } from "effect/reactivity";
import * as Option from "effect/Option";
import { useEffect } from "react";
import {
  type ComposerContextRecord,
  ComposerContextId,
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
} from "@cheche/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, render, stubGlobal } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { rememberCopiedComposerAttachments } from "../../lib/copiedComposerAttachments";
import {
  questionAttachmentDraftId,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { assetEnvironment } from "../../state/assets";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails } from "../../state/threads";
import { toastManager } from "../ui/toast";
import { pendingDraftWork } from "./pendingDraftWork";
import { useComposerContextImport } from "./useComposerContextImport";

type ImportInput = Parameters<typeof useComposerContextImport>[0];
type Importer = ReturnType<typeof useComposerContextImport>;

function Harness({ input, ready }: { input: ImportInput; ready: (value: Importer) => void }) {
  const importer = useComposerContextImport(input);
  useEffect(() => ready(importer));
  return null;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((fulfill) => {
    resolve = fulfill;
  });
  return { promise, resolve };
}

it.each([
  { kind: "image", edit: "delete" },
  { kind: "file", edit: "undo" },
  { kind: "image", edit: "reload" },
  { kind: "image", edit: "question-close" },
] as const)("settles a delayed $kind import after $edit", async ({ kind, edit }) => {
  using _connection = vi
    .spyOn(environmentSession, "preparedConnectionValueAtom")
    .mockReturnValue(Atom.make(Option.some({ httpBaseUrl: "http://localhost" })) as never);
  using _assetUrl = vi
    .spyOn(assetEnvironment, "createUrl")
    .mockReturnValue(Atom.make(AsyncResult.success({ relativeUrl: "/file" })) as never);
  const isQuestion = edit.startsWith("question");
  const thread = scopeThreadRef(
    EnvironmentId.make("clipboard-target"),
    ThreadId.make(`clipboard-${kind}-${edit}`),
  );
  const requestId = RuntimeRequestId.make("request");
  const question = {
    id: "question",
    header: "Question",
    question: "What did you see?",
    options: [],
    multiSelect: false,
  };
  const request = {
    requestId,
    createdAt: "2026-01-01T00:00:00.000Z",
    questions: [question],
    responseCapability: "live",
    dismissible: false,
  } satisfies PendingThreadRequests["userInputs"][number];
  const requests = Atom.make<PendingThreadRequests | null>({
    approvals: [],
    userInputs: [request],
  });
  const target = isQuestion
    ? questionAttachmentDraftId(thread.environmentId, thread.threadId, requestId, question.id)
    : DraftId.make(`clipboard-${kind}-${edit}`);
  using _requests = vi
    .spyOn(environmentThreadDetails, "pendingRequestsAtom")
    .mockImplementation((ref) => {
      expect(ref).toEqual(thread);
      return requests;
    });
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => {
      store.clearComposerContent(target);
      store.clearComposerContent(thread);
    },
  };
  const sourceEnvironmentId = EnvironmentId.make("clipboard-source");
  rememberCopiedComposerAttachments(sourceEnvironmentId, new Map());
  using _copy = {
    [Symbol.dispose]: () => rememberCopiedComposerAttachments(sourceEnvironmentId, new Map()),
  };
  using toast = vi.spyOn(toastManager, "add");
  const downloaded = deferred<Response>();
  const requested = deferred<void>();
  const settled = deferred<void>();
  const input = {
    environmentId: thread.environmentId,
    linkedEnvironments: new Map(),
    activeThread: undefined,
    activeThreadId: isQuestion ? thread.threadId : null,
    composerDraftTarget: target,
    attachmentDraftTarget: target,
    attachmentTargetKey: target,
    questionAttachmentTarget: isQuestion ? target : null,
    pendingUserInputs: isQuestion ? [request] : [],
    composerContextRecords: new Map(),
    composerImages: [],
    pendingThreadImportsRef: { current: new Map() },
    addComposerFilesToDraft: (files: Parameters<typeof store.addFiles>[1]) =>
      store.addFiles(target, files, { appendReference: !isQuestion }),
  } satisfies ImportInput;
  let importer!: Importer;
  await using screen = await render(
    <Harness
      input={input}
      ready={(value) => {
        importer = value;
      }}
    />,
  );
  const end = pendingDraftWork.end.bind(pendingDraftWork);
  using _settled = vi.spyOn(pendingDraftWork, "end").mockImplementation((key) => {
    end(key);
    settled.resolve();
  });
  using _fetch = stubGlobal("fetch", () => {
    requested.resolve();
    return downloaded.promise;
  });
  using reader = vi.spyOn(FileReader.prototype, "readAsDataURL");
  const contextId = ComposerContextId.make(`${kind}_source`);
  const attachmentFields = {
    version: 1 as const,
    contextId,
    label: "notes.txt",
    attachmentId: "source-attachment",
    name: "notes.txt",
    mimeType: kind === "file" ? "text/plain" : "image/png",
    sizeBytes: 5,
  };
  const attachment = (
    kind === "file"
      ? { ...attachmentFields, kind: "file" as const }
      : {
          ...attachmentFields,
          kind: "image" as const,
          source: {
            kind: "snap-shot" as const,
            appName: "Finder",
            windowTitle: "Downloads",
            capturedAt: "2026-01-01T00:00:00.000Z",
            accessibleText: "Downloads",
          },
        }
  ) satisfies ComposerContextRecord;
  let pastedPrompt = "";
  await act(async () => {
    const remapped = importer.importContextRecords([attachment], sourceEnvironmentId);
    pastedPrompt = formatInlineContextReference({
      kind,
      contextId: remapped.get(contextId)!,
      label: "notes.txt",
    });
    if (isQuestion) pastedPrompt = "Question answer";
    store.setPrompt(target, pastedPrompt);
    await requested.promise;
  });
  expect(pendingDraftWork.has(target)).toBe(true);
  await act(() => {
    if (edit === "delete" || edit === "undo") {
      store.setPrompt(target, "Keep this edit");
    }
    if (edit === "undo") {
      store.setPrompt(target, pastedPrompt);
    }
  });
  if (edit === "reload") {
    await screen.unmount();
  }
  const closeQuestion = () => {
    appAtomRegistry.set(requests, { approvals: [], userInputs: [] });
    const announce = makeThreadRequestsResolvedAnnouncer(thread.environmentId, thread.threadId);
    announce([{ id: requestId, status: "pending" }]);
    announce([{ id: requestId, status: "cancelled" }]);
  };
  if (edit === "question-close") closeQuestion();
  await act(async () => {
    downloaded.resolve(new Response("notes", { headers: { "Content-Type": attachment.mimeType } }));
    await settled.promise;
  });
  expect(pendingDraftWork.has(target)).toBe(false);
  expect(toast).not.toHaveBeenCalled();
  if (kind === "image" && (edit === "delete" || edit === "question-close")) {
    expect(reader).not.toHaveBeenCalled();
  }
  if (isQuestion) expect(useQuestionAttachmentPreparation.getState().counts[target] ?? 0).toBe(0);
  if (edit === "reload") {
    const inMemoryFile = store.getComposerDraft(target)?.images[0]?.file;
    await useComposerDraftStore.persist.rehydrate();
    const restored = store.getComposerDraft(target)?.images[0]?.file;
    expect(restored).not.toBe(inMemoryFile);
    expect(await restored?.text()).toBe("notes");
  }
  if (edit === "question-close") {
    expect(store.getComposerDraft(target)).toBeNull();
    expect(store.getComposerDraft(thread)?.images ?? []).toEqual([]);
    return;
  }
  const draft = store.getComposerDraft(target)!;
  expect(draft.prompt).toBe(edit === "delete" ? "Keep this edit" : pastedPrompt);
  const attachments = kind === "file" ? draft.files : draft.images;
  expect(attachments.map((file) => file.name)).toEqual(
    edit === "undo" || edit === "reload" || isQuestion ? ["notes.txt"] : [],
  );
});
