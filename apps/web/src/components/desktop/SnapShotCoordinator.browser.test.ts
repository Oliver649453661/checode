import { scopeThreadRef } from "@cheche/client-runtime/environment";
import { type DesktopBridge, EnvironmentId, ThreadId } from "@cheche/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { hydrateImagesFromPersisted, useComposerDraftStore } from "../../composerDraftStore";
import {
  beginSnapShotAnimation,
  dismissAllSnapShotAnimations,
  getPendingSnapShotAnimations,
  scheduleSnapShotAnimationDestination,
} from "../../lib/snapShotAnimation";
import {
  questionAttachmentDraftId,
  trackOpenQuestionAttachmentDraft,
} from "../../questionAttachments";
import {
  deliverSnapShot,
  resolveSnapShotAttachmentTarget,
  resolveSnapShotDeliveryTarget,
} from "./SnapShotCoordinator";

const environmentId = EnvironmentId.make("snap-shot-environment");
const capture = {
  id: "12345678-1234-1234-1234-123456789abc",
  name: "window.png",
  mimeType: "image/png" as const,
  sizeBytes: 3,
  dataUrl: "data:image/png;base64,AQID",
  source: {
    kind: "snap-shot" as const,
    capturedAt: "2026-09-01T00:00:00.000Z",
    appName: "Editor",
    windowTitle: "main.ts",
  },
};

function makeBridge() {
  const acknowledgeSnapShot = vi.fn(async () => undefined);
  const bridge = {
    readSnapShot: async () => capture,
    acknowledgeSnapShot,
  } as unknown as DesktopBridge;
  return { bridge, acknowledgeSnapShot };
}

function setup(): Disposable {
  localStorage.clear();
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
  });
  return {
    [Symbol.dispose]() {
      dismissAllSnapShotAnimations();
      localStorage.clear();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    },
  };
}

describe("open question delivery", () => {
  it("attaches a capture to the open question draft and leaves the thread draft alone", async () => {
    using _env = setup();
    const threadRef = scopeThreadRef(environmentId, ThreadId.make("question-thread"));
    const first = questionAttachmentDraftId(environmentId, threadRef.threadId, "request-1", "q1");
    const second = questionAttachmentDraftId(environmentId, threadRef.threadId, "request-1", "q2");
    const pins = new Map();
    const untrack = trackOpenQuestionAttachmentDraft(threadRef, {
      draftId: first,
      requestKeys: [first, second],
    });
    try {
      const { bridge, acknowledgeSnapShot } = makeBridge();
      await deliverSnapShot(bridge, capture, () =>
        resolveSnapShotAttachmentTarget(pins, capture.id, threadRef),
      );
      const store = useComposerDraftStore.getState();
      expect(store.getComposerDraft(first)?.images.map(({ id }) => id)).toEqual([capture.id]);
      expect(store.getComposerDraft(threadRef)?.images ?? []).toHaveLength(0);
      expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(capture.id);
      const repeat = hydrateImagesFromPersisted([{ ...capture, id: "repeat" }]);
      expect(store.addImages(first, repeat)).toEqual([]);
      expect(store.getComposerDraft(first)?.images.map(({ id }) => id)).toEqual([capture.id]);
    } finally {
      untrack();
    }
  });
});

describe("durable snapshot delivery", () => {
  it("retains a capture on quota failure and retries without duplicates", async () => {
    using _env = setup();
    const target = scopeThreadRef(environmentId, ThreadId.make("quota-thread"));
    const { bridge, acknowledgeSnapShot } = makeBridge();
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceededError");
    });
    try {
      await expect(deliverSnapShot(bridge, capture, () => target)).rejects.toThrow(
        "could not be saved",
      );
      expect(acknowledgeSnapShot).not.toHaveBeenCalled();
      expect(
        useComposerDraftStore.getState().getComposerDraft(target)?.nonPersistedImageIds,
      ).toContain(capture.id);

      setItem.mockRestore();
      await deliverSnapShot(bridge, capture, () => target);
      expect(acknowledgeSnapShot).toHaveBeenCalledExactlyOnceWith(capture.id);
      expect(useComposerDraftStore.getState().getComposerDraft(target)?.images).toHaveLength(1);
      expect(
        useComposerDraftStore.getState().getComposerDraft(target)?.persistedAttachments,
      ).toHaveLength(1);
    } finally {
      setItem.mockRestore();
    }
  });
});

describe("snapshot destination ownership", () => {
  it("keeps the original environment and thread after unmount", async () => {
    using _env = setup();
    const original = scopeThreadRef(environmentId, ThreadId.make("original"));
    const next = scopeThreadRef(EnvironmentId.make("another-environment"), ThreadId.make("next"));
    const targets = new Map<string, Promise<typeof original | null>>();
    let current = original;
    const resolveTarget = async () => current;
    const requested = resolveSnapShotDeliveryTarget(targets, "capture", resolveTarget);
    beginSnapShotAnimation("capture", original);
    const unmount = scheduleSnapShotAnimationDestination("capture", () => undefined);
    unmount();
    current = next;
    await requested;
    expect(getPendingSnapShotAnimations()).toHaveLength(0);
    expect(await resolveSnapShotDeliveryTarget(targets, "capture", resolveTarget)).toEqual(
      original,
    );
    expect(await resolveSnapShotDeliveryTarget(targets, "later-capture", resolveTarget)).toEqual(
      next,
    );
  });
});
