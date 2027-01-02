import { scopeThreadRef } from "@cheche/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@cheche/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useSidebarPendingFileDropStore } from "./sidebarPendingFileDropStore";

const threadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));

beforeEach(() => {
  useSidebarPendingFileDropStore.setState({ pending: [] });
});

describe("sidebarPendingFileDropStore", () => {
  it("accumulates repeat drops onto the same thread instead of replacing", () => {
    const store = useSidebarPendingFileDropStore.getState();
    store.queuePendingFileDrop({ threadRef, files: [new File(["x"], "a.png")] });
    store.queuePendingFileDrop({ threadRef, files: [new File(["x"], "b.png")] });

    const dropped = useSidebarPendingFileDropStore.getState().consumePendingFileDrop(threadRef);
    expect((dropped ?? []).map((file) => file.name)).toEqual(["a.png", "b.png"]);
    expect(useSidebarPendingFileDropStore.getState().pending).toEqual([]);
  });
});
