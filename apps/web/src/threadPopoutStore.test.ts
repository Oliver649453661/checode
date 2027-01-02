import { scopeThreadRef, scopedThreadKey } from "@cheche/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@cheche/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  focusedThreadPopout,
  isThreadPopoutFocused,
  type ThreadPopout,
  useThreadPopoutStore,
} from "./threadPopoutStore";

const threadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));

function makePopout(input: {
  readonly name?: string;
  readonly closed?: boolean;
  readonly hasFocus: boolean;
  readonly visibilityState: DocumentVisibilityState;
  readonly ref?: typeof threadRef;
}): ThreadPopout {
  const ref = input.ref ?? threadRef;
  return {
    key: scopedThreadKey(ref),
    name: input.name ?? "che-thread-popout:1",
    threadRef: ref,
    window: {
      closed: input.closed ?? false,
      document: {
        hasFocus: () => input.hasFocus,
        visibilityState: input.visibilityState,
      },
    } as unknown as Window,
    chat: {} as HTMLElement,
    popups: {} as HTMLElement,
    ChatView: (() => null) as unknown as ThreadPopout["ChatView"],
    stopMirroringStyles: () => {},
  };
}

function stubVisibility(visibleThreadPopoutNames: string[]) {
  const getWindowVisibility = vi.fn(() => ({
    visible: true,
    minimized: false,
    focused: false,
    visibleThreadPopoutNames,
  }));
  vi.stubGlobal("window", { desktopBridge: { getWindowVisibility } });
  return getWindowVisibility;
}

describe("threadPopoutStore focus visibility", () => {
  afterEach(() => {
    useThreadPopoutStore.setState({ popouts: [], citations: {}, workingKey: null });
    vi.unstubAllGlobals();
  });

  it("returns false when the pop-out document is hidden even if hasFocus() is true", () => {
    useThreadPopoutStore.setState({
      popouts: [makePopout({ hasFocus: true, visibilityState: "hidden" })],
    });
    expect(isThreadPopoutFocused(threadRef)).toBe(false);
    expect(focusedThreadPopout()).toBeUndefined();
  });

  it("returns false when the pop-out window is closed", () => {
    useThreadPopoutStore.setState({
      popouts: [makePopout({ closed: true, hasFocus: true, visibilityState: "visible" })],
    });
    expect(isThreadPopoutFocused(threadRef)).toBe(false);
    expect(focusedThreadPopout()).toBeUndefined();
  });

  it("returns false when Electron reports the pop-out is minimized or hidden on Windows", () => {
    stubVisibility([]);
    useThreadPopoutStore.setState({
      popouts: [
        makePopout({ name: "che-thread-popout:7", hasFocus: true, visibilityState: "visible" }),
      ],
    });
    expect(isThreadPopoutFocused(threadRef)).toBe(false);
    expect(focusedThreadPopout()).toBeUndefined();
  });

  it("returns the visible focused pop-out while reading desktop visibility at most once", () => {
    const getWindowVisibility = stubVisibility(["che-thread-popout:3"]);
    const minimizedOne = makePopout({
      name: "che-thread-popout:1",
      ref: scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2")),
      hasFocus: true,
      visibilityState: "visible",
    });
    const minimizedTwo = makePopout({
      name: "che-thread-popout:2",
      ref: scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-3")),
      hasFocus: true,
      visibilityState: "visible",
    });
    const visibleFocused = makePopout({
      name: "che-thread-popout:3",
      hasFocus: true,
      visibilityState: "visible",
    });
    useThreadPopoutStore.setState({ popouts: [minimizedOne, minimizedTwo, visibleFocused] });

    expect(focusedThreadPopout()).toBe(visibleFocused);
    expect(getWindowVisibility).toHaveBeenCalledTimes(1);
    expect(isThreadPopoutFocused(threadRef)).toBe(true);
  });
});
