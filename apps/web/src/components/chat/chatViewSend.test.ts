import { scopeThreadRef, scopedThreadKey } from "@cheche/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@cheche/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  partializeComposerDraftStoreState,
  useComposerDraftStore,
  type ComposerImageAttachment,
  type PersistedComposerImageAttachment,
} from "../../composerDraftStore";
import { snapshotComposerSend } from "../ChatView.logic";
import { restoreComposerDraft } from "./chatViewSend";

const TEST_ENV = EnvironmentId.make("env-restore-test");
const THREAD_A = scopeThreadRef(TEST_ENV, ThreadId.make("thread-a"));

function makeImage(id: string): ComposerImageAttachment {
  return {
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 4,
    previewUrl: `blob:${id}`,
    file: new File([new Uint8Array([1, 2, 3, 4])], `${id}.png`, { type: "image/png" }),
  };
}

function makePersisted(
  image: ComposerImageAttachment,
  dataUrl: string,
): PersistedComposerImageAttachment {
  return {
    id: image.id,
    name: image.name,
    mimeType: image.mimeType,
    sizeBytes: image.sizeBytes,
    dataUrl,
  };
}

describe("chatViewSend restoreComposerDraft", () => {
  beforeEach(() => {
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
      backgroundSubmissionThreadKeys: {},
      promotedDraftRedirects: {},
      sendingDraftsByThreadKey: {},
      rewindingThreadKeys: new Set(),
      stickyModelSelectionByProvider: {},
      stickyOptionsByModelByProvider: {},
      stickyActiveProvider: null,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("restores saved persistedAttachments so cross-thread failed-send images survive reload", () => {
    const image = makeImage("img-cross-thread");
    const persisted = makePersisted(image, "data:image/png;base64,AQIDBA==");
    const snapshot = {
      ...snapshotComposerSend({
        prompt: "look at this",
        images: [image],
        files: [],
        terminalContexts: [],
        sendableTerminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
        replyTo: null,
      }),
      persistedAttachments: [persisted],
    };

    const restoredImages = restoreComposerDraft(THREAD_A, snapshot);

    expect(restoredImages).toHaveLength(1);
    const draft = useComposerDraftStore.getState().getComposerDraft(THREAD_A);
    expect(draft?.prompt).toBe("look at this");
    expect(draft?.images.map((item) => item.id)).toEqual([image.id]);
    expect(draft?.persistedAttachments).toEqual([persisted]);
    const serialized = partializeComposerDraftStoreState(useComposerDraftStore.getState());
    expect(serialized.draftsByThreadKey[scopedThreadKey(THREAD_A)]?.attachments).toEqual([
      persisted,
    ]);
  });

  it("serializes restored images that were not yet persisted before the failed send", async () => {
    const image = makeImage("img-unpersisted");
    const expectedDataUrl = "data:image/png;base64,AQIDBA==";

    class MockFileReader {
      result: string | null = null;
      error: Error | null = null;
      private readonly listeners = new Map<string, Array<() => void>>();

      addEventListener(type: string, listener: () => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }

      readAsDataURL() {
        queueMicrotask(() => {
          this.result = expectedDataUrl;
          for (const listener of this.listeners.get("load") ?? []) listener();
        });
      }
    }
    vi.stubGlobal("FileReader", MockFileReader);

    const snapshot = snapshotComposerSend({
      prompt: "instant send",
      images: [image],
      files: [],
      terminalContexts: [],
      sendableTerminalContexts: [],
      previewAnnotations: [],
      reviewComments: [],
      threadContexts: [],
      environmentContexts: [],
      replyTo: null,
    });

    restoreComposerDraft(THREAD_A, snapshot);
    await vi.waitFor(() => {
      const draft = useComposerDraftStore.getState().getComposerDraft(THREAD_A);
      expect(draft?.persistedAttachments).toEqual([makePersisted(image, expectedDataUrl)]);
    });
  });

  it("filters returned and persisted images to only those accepted by addImages", () => {
    const existing = makeImage("img-dup");
    useComposerDraftStore.getState().addImages(THREAD_A, [existing]);

    const duplicate = makeImage("img-dup");
    const fresh = makeImage("img-fresh");
    const snapshot = {
      ...snapshotComposerSend({
        prompt: "retry",
        images: [duplicate, fresh],
        files: [],
        terminalContexts: [],
        sendableTerminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
        replyTo: null,
      }),
      persistedAttachments: [
        makePersisted(duplicate, "data:image/png;base64,ZHVw"),
        makePersisted(fresh, "data:image/png;base64,ZnJlc2g="),
      ],
    };

    const restored = restoreComposerDraft(THREAD_A, snapshot);
    expect(restored.map((item) => item.id)).toEqual([fresh.id]);
  });
});
