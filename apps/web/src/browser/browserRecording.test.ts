import {
  DEFAULT_CLIENT_SETTINGS,
  DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER,
  EnvironmentId,
  ThreadId,
  type DesktopPreviewBridge,
} from "@cheche/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

class FakeMediaRecorder {
  static isTypeSupported(type: string): boolean {
    return type === "video/webm;codecs=vp9";
  }

  state: RecordingState = "inactive";
  readonly mimeType: string;
  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  constructor(_stream: MediaStream, options?: MediaRecorderOptions) {
    this.mimeType = options?.mimeType ?? "video/browser-default";
  }

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  start(): void {
    this.state = "recording";
  }

  stop(): void {
    this.state = "inactive";
    for (const listener of this.listeners.get("stop") ?? []) {
      if (typeof listener === "function") listener(new Event("stop"));
      else listener.handleEvent(new Event("stop"));
    }
  }
}

const events: string[] = [];
const save = vi.fn(async (tabId: string) => ({
  id: "recording-test",
  tabId,
  path: "/tmp/recording-test.webm",
  mimeType: "video/webm" as const,
  sizeBytes: 0,
  createdAt: "2026-06-26T00:00:00.000Z",
}));
const startScreencast = vi.fn<DesktopPreviewBridge["recording"]["startScreencast"]>(
  async (tabId) => {
    events.push("start-screencast");
    const trigger = Reflect.get(globalThis, DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER);
    if (typeof trigger !== "function" || trigger(tabId) !== true) {
      throw new Error(`No pending display-media capture for ${tabId}.`);
    }
  },
);
const getDisplayMedia = vi.fn(async () => ({
  getVideoTracks: () => [],
  getTracks: () => [{ stop: vi.fn() }],
}));

let frameId = 0;
vi.stubGlobal("window", {
  setTimeout,
  clearTimeout,
  requestAnimationFrame: (callback: FrameRequestCallback) => {
    frameId += 1;
    callback(frameId);
    return frameId;
  },
  cancelAnimationFrame: vi.fn(),
  desktopBridge: {
    getAppBranding: () => null,
    getLocalEnvironmentEnabled: () => true,
    getRelayTelemetryEnabled: () => false,
    preview: {
      recording: {
        onFrame: vi.fn(),
        onInput: () => () => {},
        save,
        startScreencast,
        stopScreencast: vi.fn(async () => undefined),
      },
    },
  },
});
vi.stubGlobal("MediaRecorder", FakeMediaRecorder as unknown as typeof MediaRecorder);
vi.stubGlobal("navigator", {
  platform: "",
  userAgent: "",
  mediaDevices: { getDisplayMedia },
});

// The recording module captures the bridge and installs its trigger during import.
vi.stubGlobal(DESKTOP_PREVIEW_RECORDING_CAPTURE_TRIGGER, undefined);
const [
  { readActiveBrowserRecordingTabIds, startBrowserRecording, stopBrowserRecording },
  { useBrowserSurfaceStore },
  { __setClientSettingsForTests },
  { appAtomRegistry },
  recordingCompositor,
] = await Promise.all([
  import("./browserRecording"),
  import("./browserSurfaceStore"),
  import("~/hooks/useSettings"),
  import("~/rpc/atomRegistry"),
  import("./recordingCompositor"),
]);

describe("browser recording", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("records separate tabs concurrently", async () => {
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    useBrowserSurfaceStore.setState({ activityByTabId: {}, byTabId: {} });
    vi.spyOn(recordingCompositor, "createRecordingCompositor").mockImplementation(
      async (stream) => ({ stream, dispose: () => {} }),
    );
    vi.spyOn(appAtomRegistry, "set").mockImplementation((_atom, value) => {
      const tabIds = (value as { readonly tabIds: ReadonlySet<string> }).tabIds;
      events.push(tabIds.size === 0 ? "clear" : `publish:${Array.from(tabIds).join(",")}`);
    });

    const firstThreadRef = {
      environmentId: EnvironmentId.make("environment-recording"),
      threadId: ThreadId.make("thread-recording-first"),
    };
    const secondThreadRef = {
      environmentId: EnvironmentId.make("environment-recording"),
      threadId: ThreadId.make("thread-recording-second"),
    };
    await Promise.all([
      startBrowserRecording("recording-tab", firstThreadRef),
      startBrowserRecording("recording-tab-2", secondThreadRef),
    ]);

    expect(startScreencast).toHaveBeenCalledTimes(2);
    expect(events).toContain("publish:recording-tab,recording-tab-2");
    expect(readActiveBrowserRecordingTabIds()).toEqual(
      new Set(["recording-tab", "recording-tab-2"]),
    );
    expect(readActiveBrowserRecordingTabIds(firstThreadRef)).toEqual(new Set(["recording-tab"]));
    expect(readActiveBrowserRecordingTabIds(secondThreadRef)).toEqual(new Set(["recording-tab-2"]));

    await stopBrowserRecording("recording-tab");
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set(["recording-tab-2"]));
    await stopBrowserRecording("recording-tab-2");
    expect(readActiveBrowserRecordingTabIds()).toEqual(new Set());
    expect(save).toHaveBeenCalledTimes(2);
  });
});
