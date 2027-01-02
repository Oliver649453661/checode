import { DEFAULT_CLIENT_SETTINGS } from "@cheche/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

describe("desktopTabLifetime", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("waits for an in-flight close before recreating a reacquired tab", async () => {
    vi.useFakeTimers();
    const closeTab = vi.fn<(tabId: string) => Promise<void>>(async () => undefined);
    const createTab = vi.fn<() => Promise<void>>(async () => undefined);
    vi.stubGlobal("window", {
      setTimeout,
      clearTimeout,
      desktopBridge: {
        getAppBranding: () => null,
        getLocalEnvironmentEnabled: () => true,
        getRelayTelemetryEnabled: () => false,
        preview: { closeTab, createTab },
      },
    });
    vi.resetModules();
    const [{ acquireDesktopTab }, { __setClientSettingsForTests }] = await Promise.all([
      import("./desktopTabLifetime"),
      import("~/hooks/useSettings"),
    ]);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);

    let resolveClose: (() => void) | undefined;
    closeTab.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveClose = resolve;
      }),
    );

    const initial = acquireDesktopTab("tab_close_reacquire");
    await initial.ready;
    initial.release();
    await vi.advanceTimersByTimeAsync(0);

    expect(closeTab).toHaveBeenCalledWith("tab_close_reacquire");

    const reacquired = acquireDesktopTab("tab_close_reacquire");
    expect(createTab).toHaveBeenCalledTimes(1);

    resolveClose?.();
    await reacquired.ready;
    expect(createTab).toHaveBeenCalledTimes(2);
  });
});
