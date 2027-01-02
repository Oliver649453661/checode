import type { PreparedConnection } from "@cheche/client-runtime/connection";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@cheche/client-runtime/state/shell";
import {
  type BrowserProfileId,
  EnvironmentId,
  INCOGNITO_BROWSER_PROFILE_ID,
  type PreviewSessionSnapshot,
  ProjectId,
  ThreadId,
} from "@cheche/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@cheche/contracts/settings";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentProjects } from "~/state/projects";
import { environmentSession } from "~/state/session";
import { environmentThreadShells } from "~/state/threads";

import {
  normalizeHistoryUrl,
  recordVisitForThread,
  resetBrowserHistoryForTests,
  startPreviewTitleRecording,
  useBrowserHistoryStore,
} from "./browserHistoryStore";
import { useComposerDraftStore } from "./composerDraftStore";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "./hooks/useSettings";
import { applyPreviewServerSnapshot, resetPreviewStateForTests } from "./previewStateStore";

let projects: EnvironmentProject[] = [];
let shellProjectId: ProjectId | null = null;

beforeEach(() => {
  projects = [];
  shellProjectId = null;
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  useComposerDraftStore.setState({ draftThreadsByThreadKey: {} });
  vi.spyOn(environmentSession, "preparedConnectionValueAtom").mockImplementation(() =>
    Atom.make(Option.none<PreparedConnection>()),
  );
  vi.spyOn(environmentThreadShells, "threadShellAtom").mockImplementation(() =>
    Atom.make(shellProjectId ? ({ projectId: shellProjectId } as EnvironmentThreadShell) : null),
  );
  vi.spyOn(environmentProjects, "projectAtom").mockImplementation((ref) =>
    Atom.make(
      projects.find(
        (project) => project.environmentId === ref.environmentId && project.id === ref.projectId,
      ) ?? null,
    ),
  );
  const realGet = appAtomRegistry.get.bind(appAtomRegistry);
  vi.spyOn(appAtomRegistry, "get").mockImplementation((atom) => {
    if (atom === environmentProjects.projectsAtom) return projects as never;
    if (atom === primaryEnvironmentIdAtom) return null as never;
    return realGet(atom);
  });
});

afterEach(() => {
  __resetClientSettingsPersistenceForTests();
  vi.restoreAllMocks();
});

describe("normalizeHistoryUrl", () => {
  it("normalizes loopback hosts, keeps hash routes, and strips credentials", () => {
    expect(normalizeHistoryUrl("localhost:3000/admin?tab=1")).toBe(
      "http://localhost:3000/admin?tab=1",
    );
    expect(normalizeHistoryUrl("http://localhost:3000/app#/route")).toBe(
      "http://localhost:3000/app#/route",
    );
    expect(normalizeHistoryUrl("https://user:secret@example.com/")).toBe("https://example.com/");
  });
});

const threadRef = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
};

let settledAt = 0;

function settle(
  url: string,
  title: string,
  tabId = "tab_a",
  ref = threadRef,
  profileId?: BrowserProfileId,
): void {
  settledAt += 1;
  const snapshot: PreviewSessionSnapshot = {
    threadId: ref.threadId,
    tabId,
    navStatus: { _tag: "Success", url, title },
    canGoBack: false,
    canGoForward: false,
    updatedAt: new Date(settledAt).toISOString(),
    ...(profileId ? { profileId } : {}),
  };
  applyPreviewServerSnapshot(ref, snapshot);
}

function resetStores(): () => void {
  resetBrowserHistoryForTests();
  resetPreviewStateForTests();
  return startPreviewTitleRecording();
}

describe("useBrowserHistoryStore", () => {
  beforeEach(resetStores);

  it("titles only pages already in history when they settle", () => {
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    settle("http://a.test/", "Should not create");
    expect(useBrowserHistoryStore.getState().byProjectKey).toEqual({});
    recordVisitForThread(threadRef, "http://a.test/#/settings", 1);
    settle("http://a.test/#/settings", "My App");
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]?.title).toBe("My App");
  });

  it("never titles history from an Incognito page, whichever settles first", () => {
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    settle("http://a.test/", "Private A", "tab_incognito", threadRef, INCOGNITO_BROWSER_PROFILE_ID);
    recordVisitForThread(threadRef, "http://a.test/", 1);
    recordVisitForThread(threadRef, "http://b.test/", 2);
    settle("http://b.test/", "Private B", "tab_incognito", threadRef, INCOGNITO_BROWSER_PROFILE_ID);
    expect(
      useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.map((entry) => entry.title),
    ).toEqual([undefined, undefined]);
  });
});

const repoProject = {
  environmentId: EnvironmentId.make("env-1"),
  id: ProjectId.make("project-1"),
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  isScratch: false,
} as unknown as EnvironmentProject;

describe("thread project resolution", () => {
  beforeEach(resetStores);

  it("files a browser tab's visits and titles under the thread's project with no view registering it", () => {
    projects = [repoProject];
    shellProjectId = ProjectId.make("project-1");

    recordVisitForThread(threadRef, "http://localhost:5173/", 1);
    settle("http://localhost:5173/", "Dev App");

    expect(useBrowserHistoryStore.getState().byProjectKey).toEqual({
      "env-1:/repo": [{ url: "http://localhost:5173/", lastVisitedAt: 1, title: "Dev App" }],
    });
    expect(useBrowserHistoryStore.getState().pendingVisitsByThreadKey).toEqual({});
  });
});

describe("pendingVisitsByThreadKey", () => {
  beforeEach(resetStores);

  it("queues a visit recorded before registration and drains it in order on registration", () => {
    recordVisitForThread(threadRef, "http://a.test/", 1);
    recordVisitForThread(threadRef, "http://b.test/", 2);
    expect(useBrowserHistoryStore.getState().byProjectKey).toEqual({});
    useBrowserHistoryStore.getState().registerThreadProject(threadRef, "proj-a");
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.map((e) => e.url)).toEqual([
      "http://b.test/",
      "http://a.test/",
    ]);
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[0]?.lastVisitedAt).toBe(2);
    expect(useBrowserHistoryStore.getState().byProjectKey["proj-a"]?.[1]?.lastVisitedAt).toBe(1);
    expect(useBrowserHistoryStore.getState().pendingVisitsByThreadKey).toEqual({});
  });
});
