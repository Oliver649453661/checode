import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { observeResize, observeResizeOnFrame } from "./observeResize";

function owner() {
  const instances: FakeObserver[] = [];
  class FakeObserver {
    constructor(readonly deliver: (entries: ResizeObserverEntry[]) => void) {
      instances.push(this);
    }
    readonly observe = vi.fn();
    readonly unobserve = vi.fn();
    readonly disconnect = vi.fn();
  }
  const document = { defaultView: { ResizeObserver: FakeObserver } };
  return {
    instances,
    document,
    element: () => ({ ownerDocument: document }) as unknown as Element,
  };
}

function measurement(target: Element, width: number) {
  return { target, contentRect: { width, height: 8 } } as ResizeObserverEntry;
}

afterEach(() => vi.unstubAllGlobals());

describe("shared resize observation", () => {
  it("coalesces parent layout changes in the owning window and cancels on detach", () => {
    const view = owner();
    vi.stubGlobal("ResizeObserver", view.document.defaultView.ResizeObserver);
    const request = vi.fn((_cb: FrameRequestCallback) => 0);
    const cancel = vi.fn();
    Object.assign(view.document.defaultView, {
      requestAnimationFrame: request,
      cancelAnimationFrame: cancel,
    });
    const first = view.element();
    const second = view.element();
    const measure = vi.fn();
    const stop = observeResizeOnFrame([first, second], measure);
    const observer = view.instances[0]!;
    observer.deliver([measurement(first, 10)]);
    observer.deliver([measurement(second, 21), measurement(first, 12)]);
    expect(measure).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    request.mock.calls[0]![0](10);
    expect(measure).toHaveBeenCalledOnce();
    observer.deliver([measurement(first, 30)]);
    stop();
    stop();
    expect(request).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("keeps the observer in the owning window and releases it when the last target leaves", () => {
    const main = owner();
    const popout = owner();
    vi.stubGlobal("ResizeObserver", main.document.defaultView.ResizeObserver);
    const a = main.element();
    const stop = observeResize([a, a, popout.element()], () => {});
    const stopOther = observeResize(main.element(), () => {});
    expect(main.instances).toHaveLength(1);
    expect(main.instances[0]!.observe).toHaveBeenCalledTimes(2);
    expect(popout.instances[0]!.observe).toHaveBeenCalledTimes(1);
    stop();
    stop();
    expect(popout.instances[0]!.disconnect).toHaveBeenCalledTimes(1);
    expect(main.instances[0]!.unobserve).toHaveBeenCalledExactlyOnceWith(a);
    stopOther();
    expect(main.instances[0]!.disconnect).toHaveBeenCalledTimes(1);
  });

  it("replays only current sizes to a new subscriber without another observation cycle", async () => {
    const view = owner();
    vi.stubGlobal("ResizeObserver", view.document.defaultView.ResizeObserver);
    const el = view.element();
    const original = vi.fn();
    const stopOriginal = observeResize(el, original);
    const observer = view.instances[0]!;
    const first = measurement(el, 20);
    observer.deliver([first]);
    const later = vi.fn();
    const stopLater = observeResize(el, later);
    await Promise.resolve();
    expect(later).toHaveBeenCalledExactlyOnceWith([first]);
    expect(original).toHaveBeenCalledTimes(1);
    expect(observer.observe).toHaveBeenCalledTimes(1);
    const skipped = vi.fn();
    observeResize(el, skipped)();
    const changed = vi.fn();
    const stopChanged = observeResize(el, changed);
    const second = measurement(el, 30);
    observer.deliver([second]);
    await Promise.resolve();
    expect(changed).toHaveBeenCalledExactlyOnceWith([second]);
    expect(skipped).not.toHaveBeenCalled();
    stopOriginal();
    stopLater();
    stopChanged();
  });
});
