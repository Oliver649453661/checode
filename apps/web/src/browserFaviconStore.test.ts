import { EnvironmentId, ProjectId, ThreadId } from "@cheche/contracts";
import type { PreparedConnection } from "@cheche/client-runtime/connection";
import type { EnvironmentThreadShell } from "@cheche/client-runtime/state/shell";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentSession } from "~/state/session";
import { environmentThreadShells } from "~/state/threads";

import {
  recordFaviconForThread,
  resetBrowserFaviconsForTests,
  useBrowserFaviconStore,
} from "./browserFaviconStore";
import { useComposerDraftStore } from "./composerDraftStore";

const environmentId = EnvironmentId.make("env-1");
const threadRef = { environmentId, threadId: ThreadId.make("thread-1") };
const PNG = "data:image/png;base64,AAAA";
const favicon = (pageUrl: string, capturedAt: number, dataUrl = PNG) => ({
  pageUrl,
  capturedAt,
  dataUrl,
});

describe("browser favicon store", () => {
  let projectId: ProjectId | null = null;
  let httpBaseUrl: string | null = null;

  beforeEach(() => {
    resetBrowserFaviconsForTests();
    projectId = null;
    httpBaseUrl = null;
    useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
    vi.spyOn(environmentThreadShells, "threadShellAtom").mockImplementation(() =>
      Atom.make(projectId ? ({ projectId } as EnvironmentThreadShell) : null),
    );
    vi.spyOn(environmentSession, "preparedConnectionValueAtom").mockImplementation(() =>
      Atom.make(httpBaseUrl ? Option.some({ httpBaseUrl } as PreparedConnection) : Option.none()),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("retains origins until the thread's project is known, then lands them with the next capture", () => {
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:3000/", 1))).toBe(false);
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:5173/", 2))).toBe(false);
    expect(
      Object.keys(Object.values(useBrowserFaviconStore.getState().pendingByThreadKey)[0] ?? {}),
    ).toHaveLength(2);

    projectId = ProjectId.make("project-1");
    httpBaseUrl = "http://192.168.64.2:3773";
    expect(recordFaviconForThread(threadRef, favicon("http://localhost:5173/", 3))).toBe(true);
    expect(Object.keys(useBrowserFaviconStore.getState().byKey).toSorted()).toEqual([
      "env-1:project-1 http://localhost:3000",
      "env-1:project-1 http://localhost:5173",
    ]);
    expect(useBrowserFaviconStore.getState().pendingByThreadKey).toEqual({});
  });
});
