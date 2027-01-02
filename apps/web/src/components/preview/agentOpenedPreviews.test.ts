import { scopedThreadKey, scopeThreadRef } from "@cheche/client-runtime/environment";
import {
  type DeviceServiceState,
  type EnvironmentId,
  type PreviewSessionSnapshot,
  type ServerConfig,
  ThreadId,
} from "@cheche/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { browserMiniPlayerSource, usePreviewMiniPlayerStore } from "../../previewMiniPlayerStore";
import {
  __testing as previewStateTesting,
  applyPreviewServerEvent,
  applyPreviewServerSnapshot,
  beginPreviewSessionClose,
  cancelPreviewSessionClose,
  reconcilePreviewServerSessions,
  resetPreviewStateForTests,
} from "../../previewStateStore";
import { useRightPanelStore } from "../../rightPanelStore";
import * as entities from "../../state/entities";
import {
  applyDeviceSnapshot,
  followPreviewSessions,
  resetDeviceSessionBaselinesForTests,
  shouldWatchEnvironmentDevices,
  startAgentOpenedPreviews,
  startEnvironmentDeviceWatches,
} from "./agentOpenedPreviews";

const ref = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));
const otherRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-2"));
const thirdRef = scopeThreadRef(ref.environmentId, ThreadId.make("thread-3"));
const threadKey = scopedThreadKey(ref);
const serverEpoch = "server-a";

const device = {
  hostId: "local",
  id: "pixel",
  platform: "android",
  name: "Pixel 8",
  version: "15",
  booted: true,
  physical: false,
} as const;

const floatingDevice = {
  kind: "device",
  hostId: "local",
  deviceId: "pixel",
  platform: "android",
  name: "Pixel 8",
} as const;

const session = {
  threadId: ref.threadId,
  hostId: "local",
  deviceId: "pixel",
  platform: "android",
  openedAt: "2026-01-01T00:00:00.000Z",
} as const;

const otherSession = { ...session, threadId: otherRef.threadId };
const thirdSession = { ...session, threadId: thirdRef.threadId };

const makeDeviceState = (input: {
  readonly sessions?: ReadonlyArray<
    Omit<typeof session, "openedAt"> & { readonly openedAt: string }
  >;
  readonly devices?: ReadonlyArray<typeof device>;
}) =>
  ({
    hosts: [],
    hostStatus: "ready",
    hostStatuses: {},
    devices: input.devices ?? [device],
    sessions: input.sessions ?? [],
    onboardingCompleted: true,
    agentAccessEnabled: true,
    hubBasePath: "/api/device-hub",
    revision: 0,
  }) as unknown as DeviceServiceState;

const makeServerTab = (
  overrides: Partial<PreviewSessionSnapshot> = {},
): PreviewSessionSnapshot => ({
  threadId: "thread-1",
  tabId: "tab_a",
  navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
  canGoBack: false,
  canGoForward: false,
  updatedAt: "2026-01-01T00:00:00.000Z",
  runtime: "server",
  reveal: true,
  ...overrides,
});

const makeConfig = (enableDeviceSupport: boolean, enableAgentDeviceAccess: boolean) =>
  ({ settings: { enableDeviceSupport, enableAgentDeviceAccess } }) as unknown as ServerConfig;

const floating = { sheetLayout: false, autoShowFloatingPreview: true };

const miniPlayerSource = (targetRef = ref) =>
  usePreviewMiniPlayerStore.getState().byThreadKey[scopedThreadKey(targetRef)]?.source;

const floatingTabId = () => {
  const source = miniPlayerSource();
  return source?.kind === "browser" ? source.tabId : null;
};

const browserTabs = (targetKey = threadKey) =>
  useRightPanelStore
    .getState()
    .byThreadKey[targetKey]?.surfaces.filter((surface) => surface.kind === "preview")
    .map((surface) => surface.id) ?? [];

function setup() {
  resetPreviewStateForTests();
  resetDeviceSessionBaselinesForTests();
  usePreviewMiniPlayerStore.setState({ byThreadKey: {} });
  useRightPanelStore.setState({ byThreadKey: {} });
}

function createDeviceWatchHarness(
  initial: { readonly support: boolean; readonly agentAccess: boolean },
  customWatch?: (environmentId: EnvironmentId) => () => void,
) {
  setup();
  const registry = AtomRegistry.make();
  const connectedIds = Atom.make<ReadonlyArray<EnvironmentId>>([ref.environmentId]).pipe(
    Atom.keepAlive,
  );
  const serverConfigs = Atom.make<ReadonlyMap<EnvironmentId, ServerConfig>>(
    new Map([[ref.environmentId, makeConfig(initial.support, initial.agentAccess)]]),
  ).pipe(Atom.keepAlive);
  const active = new Set<EnvironmentId>();
  const watchEnvironment = vi.fn(
    customWatch ??
      ((environmentId: EnvironmentId) => {
        active.add(environmentId);
        return () => {
          active.delete(environmentId);
        };
      }),
  );
  const stop = startEnvironmentDeviceWatches({
    registry,
    connectedEnvironmentIdsAtom: connectedIds,
    serverConfigsAtom: serverConfigs,
    watchEnvironment,
  });
  return {
    active,
    watchEnvironment,
    setConnected: (ids: ReadonlyArray<EnvironmentId>) => registry.set(connectedIds, ids),
    setConfig: (support: boolean, agentAccess: boolean) =>
      registry.set(serverConfigs, new Map([[ref.environmentId, makeConfig(support, agentAccess)]])),
    [Symbol.dispose]() {
      stop();
      registry.dispose();
    },
  };
}

beforeEach(() => {
  vi.spyOn(entities, "readEnvironmentSupportsServerBrowser").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("applyDeviceSnapshot", () => {
  it("treats the first snapshot as a baseline and floats sessions that start later", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, makeDeviceState({ sessions: [session] }), floating);
    expect(miniPlayerSource()).toBeUndefined();

    applyDeviceSnapshot(ref.environmentId, makeDeviceState({ sessions: [] }), floating);
    applyDeviceSnapshot(ref.environmentId, makeDeviceState({ sessions: [session] }), floating);
    expect(miniPlayerSource()).toMatchObject({ kind: "device", deviceId: "pixel" });
  });

  it("closes a floating device when its session ends, even before a baseline", () => {
    setup();
    usePreviewMiniPlayerStore.getState().open(ref, floatingDevice);
    applyDeviceSnapshot(ref.environmentId, makeDeviceState({ sessions: [session] }), floating);
    expect(miniPlayerSource()).toMatchObject({ kind: "device" });

    applyDeviceSnapshot(ref.environmentId, makeDeviceState({ sessions: [] }), floating);
    expect(miniPlayerSource()).toBeUndefined();
  });

  it("opens a device for a thread that had no sessions when the baseline was taken", () => {
    setup();
    applyDeviceSnapshot(ref.environmentId, makeDeviceState({ sessions: [session] }), floating);
    applyDeviceSnapshot(
      ref.environmentId,
      makeDeviceState({ sessions: [session, otherSession] }),
      floating,
    );
    expect(miniPlayerSource()).toBeUndefined();
    expect(miniPlayerSource(otherRef)).toMatchObject({ kind: "device", deviceId: "pixel" });
  });
});

describe("followPreviewSessions", () => {
  const previewState = (sessions: ReadonlyArray<PreviewSessionSnapshot>, listLoaded = true) => ({
    ...previewStateTesting.EMPTY_THREAD_PREVIEW_STATE,
    listLoaded,
    sessions: Object.fromEntries(sessions.map((entry) => [entry.tabId, entry])),
  });

  it("adds visible sessions as tabs and drops tabs whose session ended", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_gone");
    followPreviewSessions(
      ref,
      previewState([
        makeServerTab({ tabId: "tab_a" }),
        makeServerTab({ tabId: "tab_hidden", reveal: false }),
      ]),
    );
    expect(browserTabs()).toEqual(["browser:tab_a"]);
  });

  it("waits for the first server list before treating missing sessions as closed", () => {
    setup();
    useRightPanelStore.getState().openBrowser(ref, "tab_a");
    usePreviewMiniPlayerStore.getState().open(ref, browserMiniPlayerSource("tab_a"));
    followPreviewSessions(ref, previewState([], false));
    expect(browserTabs()).toEqual(["browser:tab_a"]);
    expect(miniPlayerSource()).toMatchObject({ kind: "browser", tabId: "tab_a" });

    followPreviewSessions(ref, previewState([]));
    expect(browserTabs()).toEqual([]);
    expect(miniPlayerSource()).toBeUndefined();
  });
});

describe("startAgentOpenedPreviews", () => {
  const following = () => {
    setup();
    return { [Symbol.dispose]: startAgentOpenedPreviews() };
  };
  const emitEvent = (
    type: "opened" | "navigated" | "closed",
    revision: number,
    snapshot: PreviewSessionSnapshot,
  ) =>
    applyPreviewServerEvent(
      ref,
      type === "closed"
        ? {
            type,
            threadId: "thread-1",
            tabId: snapshot.tabId,
            createdAt: snapshot.updatedAt,
            serverEpoch,
            revision,
          }
        : {
            type,
            threadId: "thread-1",
            tabId: snapshot.tabId,
            createdAt: snapshot.updatedAt,
            snapshot,
            serverEpoch,
            revision,
          },
    );

  it("treats the first list as a baseline and floats tabs opened later", () => {
    using _following = following();
    reconcilePreviewServerSessions(ref, {
      sessions: [makeServerTab({ tabId: "tab_restored" })],
      serverEpoch,
      revision: 1,
    });
    expect(floatingTabId()).toBeNull();
    expect(browserTabs()).toEqual(["browser:tab_restored"]);

    emitEvent("opened", 2, makeServerTab({ tabId: "tab_agent" }));
    expect(floatingTabId()).toBe("tab_agent");
  });

  it("reveals an existing tab only for a new reveal request", () => {
    using _following = following();
    const tab = makeServerTab({ revealRequest: { id: "r1", force: false } });
    reconcilePreviewServerSessions(ref, { sessions: [tab], serverEpoch, revision: 1 });

    emitEvent("navigated", 2, { ...tab, updatedAt: "2026-01-01T00:00:01.000Z" });
    expect(floatingTabId()).toBeNull();

    emitEvent("navigated", 3, {
      ...tab,
      revealRequest: { id: "r2", force: true },
      updatedAt: "2026-01-01T00:00:02.000Z",
    });
    expect(useRightPanelStore.getState().byThreadKey[threadKey]?.activeSurfaceId).toBe(
      "browser:tab_a",
    );
  });

  it("never reveals tabs this client opened, desktop tabs, or a tab whose close failed", () => {
    using _following = following();
    const tab = makeServerTab({ tabId: "tab_closing" });
    reconcilePreviewServerSessions(ref, { sessions: [tab], serverEpoch, revision: 1 });
    applyPreviewServerSnapshot(ref, makeServerTab({ tabId: "tab_own", reveal: undefined }));
    applyPreviewServerSnapshot(ref, makeServerTab({ tabId: "tab_desktop", runtime: "desktop" }));
    beginPreviewSessionClose(ref, tab.tabId);
    cancelPreviewSessionClose(ref, tab, tab.tabId);
    expect(floatingTabId()).toBeNull();
  });

  it("follows background threads and closes the floating browser when its session ends", () => {
    using _following = following();
    reconcilePreviewServerSessions(otherRef, {
      sessions: [makeServerTab({ threadId: "thread-2", tabId: "tab_b" })],
      serverEpoch,
      revision: 1,
    });
    expect(browserTabs(scopedThreadKey(otherRef))).toEqual(["browser:tab_b"]);

    reconcilePreviewServerSessions(ref, { sessions: [], serverEpoch, revision: 1 });
    const opened = makeServerTab();
    emitEvent("opened", 2, opened);
    expect(floatingTabId()).toBe("tab_a");
    emitEvent("closed", 3, opened);
    expect(floatingTabId()).toBeNull();
  });
});

describe("startEnvironmentDeviceWatches", () => {
  it("watches an environment only when agent device access is enabled or a device is floating", () => {
    expect(shouldWatchEnvironmentDevices(undefined, false)).toBe(false);
    expect(shouldWatchEnvironmentDevices(makeConfig(false, true), false)).toBe(false);
    expect(shouldWatchEnvironmentDevices(makeConfig(true, false), false)).toBe(false);
    expect(shouldWatchEnvironmentDevices(makeConfig(true, true), false)).toBe(true);
    expect(shouldWatchEnvironmentDevices(undefined, true)).toBe(true);
  });

  it("stays quiet when device access is off and starts/stops dynamically with settings and floating devices", () => {
    using h = createDeviceWatchHarness({ support: false, agentAccess: false });
    expect(h.watchEnvironment).not.toHaveBeenCalled();

    h.setConfig(true, false);
    expect(h.watchEnvironment).not.toHaveBeenCalled();

    usePreviewMiniPlayerStore.getState().open(ref, floatingDevice);
    expect(h.watchEnvironment).toHaveBeenCalledTimes(1);
    expect([...h.active]).toEqual([ref.environmentId]);

    usePreviewMiniPlayerStore.getState().close(ref);
    expect([...h.active]).toEqual([]);

    h.setConfig(true, true);
    expect(h.watchEnvironment).toHaveBeenCalledTimes(2);
    expect([...h.active]).toEqual([ref.environmentId]);

    h.setConnected([]);
    expect([...h.active]).toEqual([]);
  });

  it("clears the baseline when demand ends (connected or disconnected) and preserves it across transient disconnects", () => {
    using _h = createDeviceWatchHarness({ support: true, agentAccess: false });
    const mini = () => usePreviewMiniPlayerStore.getState();

    mini().open(ref, floatingDevice);
    applyDeviceSnapshot(ref.environmentId, makeDeviceState({ sessions: [session] }), floating);
    mini().close(ref);
    mini().open(ref, floatingDevice);
    applyDeviceSnapshot(
      ref.environmentId,
      makeDeviceState({ sessions: [session, otherSession] }),
      floating,
    );
    expect(miniPlayerSource(otherRef)).toBeUndefined();

    // Ending demand while disconnected also clears the baseline for the next restart.
    _h.setConnected([]);
    mini().close(ref);
    _h.setConnected([ref.environmentId]);
    mini().open(ref, floatingDevice);
    applyDeviceSnapshot(
      ref.environmentId,
      makeDeviceState({ sessions: [session, otherSession] }),
      floating,
    );
    expect(miniPlayerSource(otherRef)).toBeUndefined();

    // Transient disconnect while demand stays active keeps the baseline.
    _h.setConnected([]);
    _h.setConnected([ref.environmentId]);
    applyDeviceSnapshot(
      ref.environmentId,
      makeDeviceState({ sessions: [session, otherSession, thirdSession] }),
      floating,
    );
    expect(miniPlayerSource(thirdRef)).toMatchObject({ kind: "device", deviceId: "pixel" });
  });
});
