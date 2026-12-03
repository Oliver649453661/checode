import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const SOUND_SECONDS = 0.6;

const audio = { currentTime: 0, started: 0 };

class FakeAudioContext {
  state = "running";
  destination = {};
  get currentTime() {
    return audio.currentTime;
  }
  resume() {
    return Promise.resolve();
  }
  decodeAudioData() {
    return Promise.resolve({ duration: SOUND_SECONDS });
  }
  createBufferSource() {
    return {
      buffer: null,
      connect() {},
      start() {
        audio.started += 1;
      },
    };
  }
}

async function loadUnlocked() {
  const notifications = await import("./threadNotifications");
  notifications.unlockNotificationAudio();
  return notifications;
}

beforeEach(() => {
  vi.resetModules();
  audio.currentTime = 0;
  audio.started = 0;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("playNotificationSound", () => {
  it("preloads both sounds on unlock and reuses them for playback", async () => {
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    expect(fetch).toHaveBeenCalledTimes(2);
    unlockNotificationAudio();
    await playNotificationSound("completion", () => true);
    await playNotificationSound("input", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(audio.started).toBe(2);
  });

  it("retries failed preloads on an alert rather than every gesture", async () => {
    vi.mocked(fetch).mockRejectedValue(new Error("offline"));
    const { unlockNotificationAudio, playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(2);

    unlockNotificationAudio();
    expect(fetch).toHaveBeenCalledTimes(2);

    vi.mocked(fetch).mockResolvedValue(new Response(new ArrayBuffer(0)));
    await playNotificationSound("completion", () => true);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(audio.started).toBe(1);
  });

  it("plays one sound for threads that complete together", async () => {
    const { playNotificationSound } = await loadUnlocked();

    await Promise.all(
      Array.from({ length: 4 }, () => playNotificationSound("completion", () => true)),
    );

    expect(audio.started).toBe(1);
  });

  it("still plays an input alert over a completion sound", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => true);

    await playNotificationSound("input", () => true);

    expect(audio.started).toBe(2);
  });

  it("leaves the slot free when a sound is turned off before it plays", async () => {
    const { playNotificationSound } = await loadUnlocked();
    await playNotificationSound("completion", () => false);

    await playNotificationSound("completion", () => true);

    expect(audio.started).toBe(1);
  });
});

describe("resolveNotificationBadgeTone", () => {
  it("prioritizes failed over attention and completion", async () => {
    const { resolveNotificationBadgeTone } = await import("./threadNotifications");
    expect(resolveNotificationBadgeTone([])).toBe("completion");
    expect(resolveNotificationBadgeTone(["completion"])).toBe("completion");
    expect(resolveNotificationBadgeTone(["completion", "attention"])).toBe("attention");
    expect(resolveNotificationBadgeTone(["completion", "failed", "attention"])).toBe("failed");
  });
});

describe("Porcelain Aurora badge rendering", () => {
  it("renders distinct cached PNG seals per tone and syncs Windows desktop bridge", async () => {
    const strokes: number[] = [];
    const fills: string[] = [];
    const fakeContext = {
      save() {},
      restore() {},
      beginPath() {},
      closePath() {},
      moveTo() {},
      lineTo() {},
      arc() {},
      arcTo() {},
      clip() {},
      fillRect() {},
      fillText(text: string) {
        fills.push(text);
      },
      fill() {},
      stroke() {
        strokes.push(1);
      },
      createLinearGradient: () => ({ addColorStop() {} }),
      createRadialGradient: () => ({ addColorStop() {} }),
      fillStyle: "",
      strokeStyle: "",
      shadowColor: "",
      shadowBlur: 0,
      shadowOffsetY: 0,
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      font: "",
      textAlign: "center",
      textBaseline: "middle",
    };
    let exportSeq = 0;
    const setBadge = vi.fn(async () => undefined);
    vi.stubGlobal("document", {
      createElement: (tag: string) =>
        tag === "canvas"
          ? {
              width: 0,
              height: 0,
              getContext: () => fakeContext,
              toDataURL: () => `data:image/png;base64,badge${++exportSeq}=`,
            }
          : {},
    });
    vi.stubGlobal("window", {
      desktopBridge: {
        getClientPlatform: () => "win32",
        setNotificationBadge: setBadge,
      },
    });

    const {
      getNotificationCardIcon,
      renderBadgedAppIconPng,
      renderNotificationOverlayPng,
      setNotificationBadge,
    } = await import("./threadNotifications");

    const completionOverlay = renderNotificationOverlayPng(1, "completion");
    const completionOverlayCached = renderNotificationOverlayPng(1, "completion");
    const attentionOverlay = renderNotificationOverlayPng(1, "attention");
    const multiComposite = renderBadgedAppIconPng(12, "failed", 64);
    const cardIcon = getNotificationCardIcon("completion");

    expect(completionOverlay).toBe(completionOverlayCached);
    expect(attentionOverlay).not.toBe(completionOverlay);
    expect(multiComposite).toMatch(/^data:image\/png;base64,/);
    expect(cardIcon).toMatch(/^data:image\/png;base64,/);
    expect(fills).toContain("9+");
    expect(strokes.length).toBeGreaterThan(0);

    setNotificationBadge(1, "completion");
    expect(setBadge).toHaveBeenLastCalledWith({
      count: 1,
      image: completionOverlay,
      trayImage: expect.stringMatching(/^data:image\/png;base64,/),
      tone: "completion",
    });

    setNotificationBadge(0);
    expect(setBadge).toHaveBeenLastCalledWith({
      count: 0,
      image: null,
      trayImage: null,
    });
  });
});
