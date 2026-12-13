import { expect, it, vi } from "vite-plus/test";
import { showTimedToast, showToast } from "./uikit.ts";

const native = vi.hoisted(() => ({
  hide: vi.fn(),
  callbacks: [] as Array<{ action: () => void; dismiss: () => void }>,
}));

vi.mock("app-cheuikit", () => ({
  CheUIKit: class {
    hideToast = native.hide;
    showToast(_message: string, _title: string, action: () => void, dismiss: () => void) {
      native.callbacks.push({ action, dismiss });
    }
  },
}));
vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("../platform/native.ts", () => ({ copyText: vi.fn() }));
vi.mock("../i18n/messages.ts", () => ({ m: (value: unknown) => value }));

it("a late timeout or native dismissal can only close its own toast", () => {
  vi.useFakeTimers();
  try {
    const input = { message: "Git finished", actionTitle: "View", onAction: vi.fn() };
    showTimedToast(input, 5000);
    vi.advanceTimersByTime(1000);
    const hideUndo = showToast({ ...input, message: "Undo", onDismiss: vi.fn() });
    vi.advanceTimersByTime(4000);
    expect(native.hide).not.toHaveBeenCalled();

    showTimedToast(input, 2500);
    native.callbacks[0]!.dismiss();
    hideUndo();
    vi.advanceTimersByTime(2499);
    expect(native.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(native.hide).toHaveBeenCalledTimes(1);

    showTimedToast(input, 5000);
    native.callbacks.at(-1)!.action();
    expect(input.onAction).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
