import type {
  EnvironmentId,
  PreviewCloseInput,
  PreviewSessionSnapshot,
  ScopedThreadRef,
} from "@cheche/contracts";
import { scopedThreadKey } from "@cheche/client-runtime/environment";
import { AsyncResult } from "effect/reactivity";
import { afterAll, afterEach, describe, expect, it, vi } from "vite-plus/test";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};

const snapshot: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "tab-1",
  navStatus: {
    _tag: "Success",
    url: "http://localhost:3000/",
    title: "Local app",
  },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-06-18T19:00:00.000Z",
};

// The preview runtime determines Electron support when its modules load.
vi.stubGlobal("window", {
  desktopBridge: {
    getAppBranding: () => null,
    getLocalEnvironmentEnabled: () => true,
    getRelayTelemetryEnabled: () => false,
  },
});
const [
  previewStore,
  { useClosedViewStore },
  { useRightPanelStore },
  { appAtomRegistry },
  { primaryEnvironmentIdAtom },
  { startAgentOpenedPreviews },
  { closePreviewSession },
] = await Promise.all([
  import("~/previewStateStore"),
  import("~/closedViewStore"),
  import("~/rightPanelStore"),
  import("~/rpc/atomRegistry"),
  import("~/state/primaryEnvironment"),
  import("./agentOpenedPreviews"),
  import("./closePreviewSession"),
]);

function setupElectron(primary: EnvironmentId | null) {
  const realGet = appAtomRegistry.get.bind(appAtomRegistry);
  vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) =>
    atom === primaryEnvironmentIdAtom ? (primary as never) : realGet(atom),
  );
  previewStore.resetPreviewStateForTests();
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({ byThreadKey: {} });
}

afterEach(() => {
  vi.restoreAllMocks();
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe("closePreviewSession", () => {
  it("suppresses stale server snapshots while the close is in flight", async () => {
    setupElectron(null);
    previewStore.applyPreviewServerSnapshot(threadRef, snapshot);
    let finishClose: (() => void) | undefined;
    const closePreview = vi.fn(
      (_input: PreviewCloseInput) =>
        new Promise<ReturnType<typeof AsyncResult.success<void>>>((resolve) => {
          finishClose = () => resolve(AsyncResult.success(undefined));
        }),
    );

    const closing = closePreviewSession({
      closePreview: ({ input }) => closePreview(input),
      snapshot,
      tabId: snapshot.tabId,
      threadRef,
    });

    expect(useClosedViewStore.getState().entries).toEqual([]);
    expect(previewStore.readThreadPreviewState(threadRef).sessions).toEqual({});
    previewStore.applyPreviewServerSnapshot(threadRef, snapshot);
    expect(previewStore.readThreadPreviewState(threadRef).sessions).toEqual({});

    finishClose?.();
    await closing;
    expect(useClosedViewStore.getState().entries).toMatchObject([
      { kind: "browser", threadRef, snapshot },
    ]);
    expect(closePreview).toHaveBeenCalledWith({ threadId: "thread-1", tabId: "tab-1" });
  });

  it("keeps a desktop tab closed while the server close is in flight", async () => {
    setupElectron(threadRef.environmentId);
    const stopFollowing = startAgentOpenedPreviews();
    const serverTab = (tabId: string): PreviewSessionSnapshot => ({
      ...snapshot,
      tabId,
      runtime: "server",
    });
    const browserTabs = () =>
      useRightPanelStore
        .getState()
        .byThreadKey[scopedThreadKey(threadRef)]?.surfaces.map((surface) => surface.id);
    try {
      previewStore.applyPreviewServerSnapshot(threadRef, serverTab("tab-1"));
      previewStore.applyPreviewServerSnapshot(threadRef, serverTab("tab-2"));
      expect(browserTabs()).toEqual(["browser:tab-1", "browser:tab-2"]);

      let finishClose: (() => void) | undefined;
      useRightPanelStore.getState().closeSurfaces(threadRef, ["browser:tab-1"]);
      const closing = closePreviewSession({
        closePreview: () =>
          new Promise<ReturnType<typeof AsyncResult.success<void>>>((resolve) => {
            finishClose = () => resolve(AsyncResult.success(undefined));
          }),
        snapshot: serverTab("tab-1"),
        tabId: "tab-1",
        threadRef,
      });
      expect(browserTabs()).toEqual(["browser:tab-2"]);

      const pending = previewStore.readThreadPreviewState(threadRef);
      expect(pending.sessions["tab-1"]).toEqual(serverTab("tab-1"));
      expect(pending.closingTabIds.has("tab-1")).toBe(true);

      // Another tab finishes loading before the server confirms the close.
      previewStore.applyPreviewServerSnapshot(threadRef, {
        ...serverTab("tab-2"),
        updatedAt: "2026-06-18T19:00:01.000Z",
      });
      expect(browserTabs()).toEqual(["browser:tab-2"]);

      finishClose?.();
      await closing;
      const closed = previewStore.readThreadPreviewState(threadRef);
      expect(closed.sessions["tab-1"]).toBeUndefined();
      expect(closed.closingTabIds.has("tab-1")).toBe(false);
      expect(browserTabs()).toEqual(["browser:tab-2"]);
    } finally {
      stopFollowing();
    }
  });
});
