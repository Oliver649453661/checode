import { DEFAULT_CLIENT_SETTINGS, type ScopedThreadRef } from "@cheche/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { OpenPreviewMutation } from "~/browser/openFileInPreview";
import * as previewRuntime from "~/browser/previewRuntime";
import * as browserHistory from "~/browserHistoryStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { resetPreviewStateForTests } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { openTerminalLinkInPreview } from "./openTerminalLinkInPreview";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};

beforeEach(() => {
  resetPreviewStateForTests();
  useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    browserLinkTarget: "app",
    browserDefaultViewport: { _tag: "freeform", width: 1280, height: 720 },
    browserDefaultProfileId: "work",
    browserProfiles: [{ id: "work", name: "Work", kind: "persistent" }],
    browserDefaultZoomFactor: 0.8,
    browserDefaultAppearance: "dark",
  });
  vi.spyOn(previewRuntime, "isPreviewAvailableFor").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("openTerminalLinkInPreview", () => {
  it("does not report or fall back when opening the preview is interrupted", async () => {
    const fallbackToBrowser = vi.fn();
    const reportError = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await openTerminalLinkInPreview({
      url: "http://localhost:5173/",
      threadRef,
      openPreview: async () => AsyncResult.failure(Cause.interrupt()),
      fallbackToBrowser,
      forceBrowser: false,
    });

    expect(reportError).not.toHaveBeenCalled();
    expect(fallbackToBrowser).not.toHaveBeenCalled();
  });

  it("does not record a terminal URL when the host has chosen incognito", async () => {
    vi.spyOn(previewRuntime, "previewRuntimeFor").mockReturnValue("server");
    const recordVisit = vi
      .spyOn(browserHistory, "recordVisitForThread")
      .mockImplementation(() => {});

    await openTerminalLinkInPreview({
      url: "https://example.test/private",
      threadRef,
      openPreview: async () =>
        AsyncResult.success({
          threadId: threadRef.threadId,
          tabId: "private",
          navStatus: { _tag: "Idle" },
          profileId: "incognito",
          runtime: "server",
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      fallbackToBrowser: () => {},
      forceBrowser: false,
    });
    expect(recordVisit).not.toHaveBeenCalled();
  });

  it("opens a server tab with the default zoom and appearance", async () => {
    vi.spyOn(previewRuntime, "previewRuntimeFor").mockReturnValue("server");
    const openPreview = vi.fn<OpenPreviewMutation>(async () =>
      AsyncResult.failure(Cause.interrupt()),
    );

    await openTerminalLinkInPreview({
      url: "https://example.com/",
      threadRef,
      openPreview,
      fallbackToBrowser: vi.fn(),
      forceBrowser: false,
    });

    expect(openPreview).toHaveBeenCalledExactlyOnceWith({
      environmentId: threadRef.environmentId,
      input: expect.objectContaining({
        runtime: "server",
        zoomFactor: 0.8,
        colorScheme: "dark",
        profileId: "work",
        preferHostDefault: true,
      }),
    });
  });
});
