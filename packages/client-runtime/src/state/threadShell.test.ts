import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { presentThreadShell } from "./models.ts";
import { applyShellStreamEvent } from "./shellReducer.ts";
import { isThreadWorking } from "./threadInbox.ts";
import { filterVisibleThreadListThreads } from "./threadList.ts";
import {
  childThreadInputsTitle,
  createEnvironmentThreadShellAtoms,
  sameQuietThread,
} from "./threadShell.ts";

const environmentId = EnvironmentId.make("environment-v2");
const remoteEnvironmentId = EnvironmentId.make("remote-environment-v2");
const otherProjectId = ProjectId.make("other-project");

const at = (seconds: number) => DateTime.add(v2Now, { seconds });

const runningThread = (
  id: string | ThreadId,
  runId: string,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => {
  const activeRunId = RunId.make(runId);
  return {
    ...v2ThreadShell,
    id: typeof id === "string" ? ThreadId.make(id) : id,
    latestRunId: activeRunId,
    activeRunId,
    status: "running",
    itemCount: 1,
    visibleItemCount: 1,
    ...overrides,
  };
};

const subagentOf = (
  id: string,
  parentThreadId: ThreadId,
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  creationSource: "mcp",
  status: "running",
  activityRunStatus: "running",
  ...overrides,
  lineage: {
    ...v2ThreadShell.lineage,
    parentThreadId,
    relationshipToParent: "subagent",
    ...overrides.lineage,
  },
});

function makeHarness(environmentIds: ReadonlyArray<EnvironmentId> = [environmentId]) {
  const connectionPhaseAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase>("connected"),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>(v2ShellSnapshot),
  );
  const threadGroupsEnabledAtom = Atom.family((_environmentId: EnvironmentId) => Atom.make(true));
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map(
      environmentIds.map((id) => [
        id,
        {
          target: new PrimaryConnectionTarget({
            environmentId: id,
            label: "Environment",
            httpBaseUrl: "https://example.test",
            wsBaseUrl: "wss://example.test",
          }),
          profile: Option.none(),
          enabled: true,
        },
      ]),
    ),
  });
  const registry = AtomRegistry.make();
  const setSnapshot = (
    envId: EnvironmentId,
    list: ReadonlyArray<OrchestrationV2ThreadShell>,
    snapshotSequence = 0,
  ) =>
    registry.set(snapshotAtom(envId), { ...v2ShellSnapshot, snapshotSequence, threads: [...list] });
  const setEnabled = (envId: EnvironmentId, enabled: boolean) => {
    const catalog = registry.get(catalogValueAtom);
    const entries = new Map(catalog.entries);
    entries.set(envId, { ...entries.get(envId)!, enabled });
    registry.set(catalogValueAtom, { ...catalog, entries });
  };
  const cleanup = (unmounts: ReadonlyArray<() => void>) => {
    for (const unmount of unmounts) unmount();
    registry.dispose();
  };
  return {
    registry,
    snapshotAtom,
    catalogValueAtom,
    connectionPhaseAtom,
    threadGroupsEnabledAtom,
    setSnapshot,
    setEnabled,
    cleanup,
    threads: createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom,
      connectionPhaseAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
      threadGroupsEnabledAtom,
    }),
  };
}

describe("v2 thread shell lists", () => {
  it("reads a machine's threads as ungrouped while its Thread groups setting is off", () => {
    const h = makeHarness([environmentId, remoteEnvironmentId]);
    const group = { id: "launch", name: "Launch week" };
    for (const id of [environmentId, remoteEnvironmentId]) {
      h.setSnapshot(id, [{ ...v2ThreadShell, group }]);
    }
    const remoteRef = { environmentId: remoteEnvironmentId, threadId: v2ThreadShell.id };
    const groups = () =>
      h.registry.get(h.threads.threadShellsAtom).map((thread) => thread.group ?? null);

    h.registry.set(h.threadGroupsEnabledAtom(remoteEnvironmentId), false);
    expect(groups()).toEqual([group, null]);
    expect(h.registry.get(h.threads.threadShellAtom(remoteRef))?.group ?? null).toBeNull();

    h.registry.set(h.threadGroupsEnabledAtom(remoteEnvironmentId), true);
    expect(groups()).toEqual([group, group]);
    h.cleanup([]);
  });

  it("updates cached point and list reads on connection loss and recovery without changing runtime", () => {
    const h = makeHarness([environmentId, remoteEnvironmentId]);
    const raw = runningThread(v2ThreadShell.id, "run-disconnected", { pinnedAt: v2Now });
    h.setSnapshot(environmentId, [raw]);
    const ref = { environmentId, threadId: raw.id };
    const reads = Atom.make((get) =>
      [
        get(h.threads.threadShellAtom(ref)),
        get(h.threads.quietThreadShellAtom(ref)),
        ...get(h.threads.threadShellsAtom),
        ...get(h.threads.quietThreadShellsAtom),
        ...get(h.threads.navigationThreadShellsAtom),
        ...get(
          h.threads.threadShellsForProjectRefsAtom([{ environmentId, projectId: raw.projectId }]),
        ),
      ].filter((thread) => thread?.environmentId === environmentId),
    );
    const dispose = h.registry.mount(reads);
    try {
      const before = h.registry.get(h.threads.threadShellAtom(ref));
      const other = h.registry.get(
        h.threads.threadShellAtom({ ...ref, environmentId: remoteEnvironmentId }),
      );
      for (const phase of [
        "reconnecting",
        "error",
        "offline",
        "connecting",
        "connected",
      ] as const) {
        h.registry.set(h.connectionPhaseAtom(environmentId), phase);
        expect(h.registry.get(reads)).toHaveLength(6);
        for (const thread of h.registry.get(reads)) {
          expect(thread).toMatchObject({
            connectionPhase: phase,
            pinnedAt: DateTime.formatIso(v2Now),
          });
          expect(thread?.runtime).toEqual(before?.runtime);
          expect(thread?.source).toBe(raw);
        }
        expect(
          h.registry.get(h.threads.threadShellAtom({ ...ref, environmentId: remoteEnvironmentId })),
        ).toBe(other);
      }
    } finally {
      h.cleanup([dispose]);
    }
  });

  it("preserves ordered reference arrays when a middle thread changes", () => {
    const h = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: ["a", "b", "c"].map((id) => ({ ...v2ThreadShell, id: ThreadId.make(id) })),
    };
    h.registry.set(h.snapshotAtom(environmentId), snapshot);
    const dispose = h.registry.mount(h.threads.threadRefsAtom);
    try {
      const before = h.registry.get(h.threads.threadRefsAtom);
      h.registry.set(
        h.snapshotAtom(environmentId),
        applyShellStreamEvent(snapshot, {
          kind: "thread.updated",
          location: "active",
          sequence: 1,
          thread: { ...snapshot.threads[1]!, title: "Updated" },
        }),
      );
      expect(h.registry.get(h.threads.threadRefsAtom)).toBe(before);
    } finally {
      h.cleanup([dispose]);
    }
  });

  it("keeps navigation stable on hidden subagent updates and retains user forks", () => {
    const h = makeHarness();
    const root = v2ThreadShell;
    const child = subagentOf("child", root.id, { creationSource: "web", status: "idle" });
    const fork = {
      ...child,
      id: ThreadId.make("fork"),
      lineage: { ...child.lineage, relationshipToParent: "fork" as const },
    };
    h.setSnapshot(environmentId, [root, child, fork]);
    const dispose = h.registry.mount(h.threads.navigationThreadShellsAtom);
    try {
      const before = h.registry.get(h.threads.navigationThreadShellsAtom);
      expect(before.map((thread) => thread.id)).toEqual([root.id, fork.id]);
      h.setSnapshot(environmentId, [root, { ...child, title: "Child streaming" }, fork]);
      expect(h.registry.get(h.threads.navigationThreadShellsAtom)).toBe(before);
      expect(h.registry.get(h.threads.threadShellsAtom)).toHaveLength(3);
    } finally {
      h.cleanup([dispose]);
    }
  });

  it("keeps a live subagent question inside the parent and flags secret cards", () => {
    const h = makeHarness();
    const root = v2ThreadShell;
    const child = subagentOf("child", root.id, {
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("question"),
        kind: "user_input",
        createdAt: v2Now,
      },
    });
    const parentRef = { environmentId, threadId: root.id };
    const inputs = h.threads.childThreadInputsAtom(parentRef);
    const dispose = h.registry.mount(inputs);
    try {
      h.setSnapshot(environmentId, [root, child]);
      expect(h.registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
      expect(
        h.registry.get(h.threads.threadShellAtom(parentRef))?.pendingSubagentRequest,
      ).toBeNull();

      h.setSnapshot(environmentId, [root, { ...child, status: "queued" }]);
      expect(h.registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);

      h.setSnapshot(environmentId, [
        root,
        { ...child, status: "completed", activityRunStatus: null },
      ]);
      expect(h.registry.get(inputs)).toEqual([]);

      const { activityRunStatus: _omitted, ...legacyChild } = child;
      h.setSnapshot(environmentId, [root, { ...legacyChild, status: "completed" }]);
      expect(h.registry.get(inputs)).toEqual([]);

      h.setSnapshot(environmentId, [
        root,
        {
          ...child,
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("secret-card"),
            kind: "user_input",
            createdAt: v2Now,
            blocking: true,
            userOnly: true,
          },
        },
      ]);
      expect(h.registry.get(h.threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
        "user_input",
      );
    } finally {
      h.cleanup([dispose]);
    }
  });

  it("rolls a side chat's questions and approvals up to its parent row", () => {
    const h = makeHarness();
    const root = v2ThreadShell;
    const sideChat = runningThread("side-chat", "side-chat-run", {
      activityRunStatus: "running",
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "fork",
        sideChat: true,
      },
    });
    const request = { id: RuntimeRequestId.make("ask"), createdAt: v2Now };
    const parentRef = { environmentId, threadId: root.id };
    const parent = h.threads.threadShellAtom(parentRef);
    const inputs = h.threads.childThreadInputsAtom(parentRef);
    const sideChats = h.threads.sideChatsAtom(parentRef);
    const unmounts = [
      h.registry.mount(parent),
      h.registry.mount(inputs),
      h.registry.mount(h.threads.navigationThreadShellsAtom),
    ];
    try {
      const withRequest = (kind: "user_input" | "command", blocking?: boolean) =>
        h.setSnapshot(environmentId, [
          root,
          {
            ...sideChat,
            pendingRuntimeRequest: {
              ...request,
              kind,
              ...(blocking === undefined ? {} : { blocking }),
            },
          },
        ]);

      withRequest("user_input");
      expect(h.registry.get(parent)?.pendingSubagentRequest).toBe("user_input");
      expect(childThreadInputsTitle(h.registry.get(inputs))).toBe("Side chat needs input");
      expect(h.registry.get(h.threads.navigationThreadShellsAtom).map((t) => t.id)).toEqual([
        root.id,
      ]);

      withRequest("user_input", false);
      expect(h.registry.get(parent)?.pendingSubagentRequest).toBe("user_input");

      withRequest("command");
      expect(h.registry.get(parent)?.pendingSubagentRequest).toBe("approval");
      expect(childThreadInputsTitle(h.registry.get(inputs))).toBe("Side chat needs approval");

      const helper = subagentOf("side-chat-helper", sideChat.id, {
        lineage: {
          ...sideChat.lineage,
          parentThreadId: sideChat.id,
          relationshipToParent: "subagent",
          sideChat: false,
        },
        pendingRuntimeRequest: { ...request, kind: "command" },
      });
      unmounts.push(h.registry.mount(sideChats));
      h.setSnapshot(environmentId, [root, sideChat, helper]);
      expect(h.registry.get(parent)?.pendingSubagentRequest).toBe("approval");
      expect(
        h.registry.get(sideChats).map((thread) => [thread.id, thread.pendingSubagentRequest]),
      ).toEqual([[sideChat.id, "approval"]]);

      h.setSnapshot(environmentId, [root, sideChat]);
      expect(h.registry.get(parent)?.pendingSubagentRequest).toBeNull();
      expect(h.registry.get(sideChats).map((thread) => thread.pendingSubagentRequest)).toEqual([
        null,
      ]);
      expect(h.registry.get(inputs)).toEqual([]);
    } finally {
      h.cleanup(unmounts);
    }
  });

  it("brings a parent back from Working while a nested subagent waits for approval", () => {
    const h = makeHarness();
    const child = subagentOf("review", v2ThreadShell.id);
    const grandchild = subagentOf("review-helper", child.id);
    const root: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: RunId.make("root-run"),
      status: "completed",
      pendingBackgroundTasks: [{ taskId: "review", kind: "subagent", childThreadId: child.id }],
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    const parent = h.threads.threadShellAtom({ environmentId, threadId: root.id });
    const inputs = h.threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const unmounts = [h.registry.mount(parent), h.registry.mount(inputs)];
    try {
      h.setSnapshot(environmentId, [root, child, grandchild]);
      expect(isThreadWorking(h.registry.get(parent)!)).toBe(true);

      h.setSnapshot(environmentId, [
        root,
        child,
        { ...grandchild, pendingRuntimeRequest: approval },
      ]);
      expect(h.registry.get(parent)?.pendingSubagentRequest).toBe("approval");
      expect(isThreadWorking(h.registry.get(parent)!)).toBe(false);
      const asking = h.registry.get(inputs);
      expect(asking.map((thread) => thread.id)).toEqual([grandchild.id]);
      expect(childThreadInputsTitle(asking)).toBe("Subagent needs approval");

      h.setSnapshot(environmentId, [root, child, grandchild]);
      expect(h.registry.get(parent)?.pendingSubagentRequest).toBeNull();
      expect(isThreadWorking(h.registry.get(parent)!)).toBe(true);
    } finally {
      h.cleanup(unmounts);
    }
  });

  it("lists a task a linked environment runs for a listed thread under that thread", () => {
    const h = makeHarness([environmentId, remoteEnvironmentId]);
    const parent = v2ThreadShell;
    const task: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("remote-task"),
      creationSource: "mcp",
      status: "running",
      activityRunStatus: "running",
      delegatedFrom: { environmentId, threadId: parent.id, title: parent.title },
    };
    const helper = subagentOf("remote-helper", task.id);
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    h.setSnapshot(environmentId, [parent]);
    h.setSnapshot(remoteEnvironmentId, [task, helper]);
    const parentRef = { environmentId, threadId: parent.id };
    const inputs = h.threads.childThreadInputsAtom(parentRef);
    const unmounts = [
      h.registry.mount(h.threads.navigationThreadShellsAtom),
      h.registry.mount(h.threads.threadShellAtom(parentRef)),
      h.registry.mount(inputs),
    ];
    const listed = () =>
      h.registry
        .get(h.threads.navigationThreadShellsAtom)
        .map((thread) => `${thread.environmentId}/${thread.id}`);
    try {
      expect(listed()).toEqual([`${environmentId}/${parent.id}`]);

      h.setSnapshot(remoteEnvironmentId, [task, { ...helper, pendingRuntimeRequest: approval }]);
      expect(h.registry.get(h.threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
        "approval",
      );
      expect(h.registry.get(inputs).map((t) => `${t.environmentId}/${t.id}`)).toEqual([
        `${remoteEnvironmentId}/${helper.id}`,
      ]);

      h.setSnapshot(remoteEnvironmentId, [
        task,
        { ...helper, pendingRuntimeRequest: { ...approval, kind: "user_input" } },
      ]);
      expect(
        h.registry.get(h.threads.threadShellAtom(parentRef))?.pendingSubagentRequest,
      ).toBeNull();
      expect(h.registry.get(inputs).map((thread) => thread.id)).toEqual([helper.id]);

      h.setSnapshot(remoteEnvironmentId, [
        task,
        { ...helper, pendingRuntimeRequest: { ...approval, kind: "user_input", userOnly: true } },
      ]);
      expect(h.registry.get(h.threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
        "user_input",
      );

      h.setSnapshot(environmentId, []);
      expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
      h.setSnapshot(environmentId, [{ ...parent, archivedAt: v2Now }]);
      expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
      h.setSnapshot(environmentId, [parent]);
      expect(listed()).toEqual([`${environmentId}/${parent.id}`]);
      h.setEnabled(environmentId, false);
      expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    } finally {
      h.cleanup(unmounts);
    }
  });

  it("leaves switched-off environments out of navigation until restored", () => {
    const h = makeHarness([environmentId, remoteEnvironmentId]);
    const dispose = h.registry.mount(h.threads.navigationThreadShellsAtom);
    const environmentsOf = () =>
      new Set(h.registry.get(h.threads.navigationThreadShellsAtom).map((t) => t.environmentId));
    try {
      expect(environmentsOf()).toEqual(new Set([environmentId, remoteEnvironmentId]));
      h.setEnabled(remoteEnvironmentId, false);
      expect(environmentsOf()).toEqual(new Set([environmentId]));
      h.setEnabled(remoteEnvironmentId, true);
      expect(environmentsOf()).toEqual(new Set([environmentId, remoteEnvironmentId]));
    } finally {
      h.cleanup([dispose]);
    }
  });

  it("preserves project memberships on updates and keeps the same thread separate per environment", () => {
    const h = makeHarness([environmentId, remoteEnvironmentId]);
    const otherThread = {
      ...v2ThreadShell,
      id: ThreadId.make("other-thread"),
      projectId: otherProjectId,
    };
    h.setSnapshot(environmentId, [v2ThreadShell, otherThread]);
    const membershipAtom = h.threads.environmentThreadRefsByProjectAtom(environmentId);
    const listAtom = h.threads.threadShellsForProjectRefsAtom([
      { environmentId: remoteEnvironmentId, projectId: v2ThreadShell.projectId },
      { environmentId, projectId: v2ThreadShell.projectId },
    ]);
    const disposeList = h.registry.mount(listAtom);
    try {
      const membership = h.registry.get(membershipAtom);
      const before = h.registry.get(listAtom);
      expect(before).toHaveLength(2);
      expect(before[0]).not.toBe(before[1]);
      expect(before.map((thread) => thread.environmentId)).toEqual([
        remoteEnvironmentId,
        environmentId,
      ]);

      h.setSnapshot(environmentId, [v2ThreadShell, { ...otherThread, title: "Changed elsewhere" }]);
      expect(h.registry.get(membershipAtom)).toBe(membership);
      expect(h.registry.get(listAtom)).toBe(before);

      h.setSnapshot(environmentId, [{ ...v2ThreadShell, projectId: otherProjectId }, otherThread]);
      expect(h.registry.get(listAtom)).toEqual([before[0]]);
      h.setSnapshot(remoteEnvironmentId, []);
      expect(h.registry.get(listAtom)).toEqual([]);
    } finally {
      h.cleanup([disposeList]);
    }
  });

  it("keeps the quiet shell and navigation list through streaming ticks and follows run end", () => {
    const h = makeHarness();
    const running = runningThread(v2ThreadShell.id, "streaming-run");
    const idle = { ...v2ThreadShell, id: ThreadId.make("idle-thread") };
    h.setSnapshot(environmentId, [idle, running], 1);
    const ref = { environmentId, threadId: running.id };
    const quietAtom = h.threads.quietThreadShellAtom(ref);
    const listAtom = h.threads.navigationThreadShellsAtom;
    const unmounts = [h.registry.mount(quietAtom), h.registry.mount(listAtom)];
    try {
      const firstQuiet = h.registry.get(quietAtom);
      const firstList = h.registry.get(listAtom);
      expect(firstList).toHaveLength(2);

      h.setSnapshot(
        environmentId,
        [idle, { ...running, updatedAt: at(1), itemCount: 4, visibleItemCount: 3 }],
        2,
      );
      expect(h.registry.get(quietAtom)).toBe(firstQuiet);
      expect(h.registry.get(listAtom)).toBe(firstList);
      expect(h.registry.get(h.threads.threadShellAtom(ref))?.itemCount).toBe(4);

      h.setSnapshot(
        environmentId,
        [idle, { ...running, updatedAt: at(2), itemCount: 5, title: "Renamed" }],
        3,
      );
      const renamedQuiet = h.registry.get(quietAtom);
      const renamedList = h.registry.get(listAtom);
      expect(renamedQuiet?.title).toBe("Renamed");
      expect(renamedList).not.toBe(firstList);
      expect(renamedList[0]).toBe(firstList[0]);

      const stopped: OrchestrationV2ThreadShell = {
        ...running,
        activeRunId: null,
        status: "completed",
        title: "Renamed",
      };
      h.setSnapshot(environmentId, [idle, { ...stopped, updatedAt: at(3) }], 4);
      const completedQuiet = h.registry.get(quietAtom);
      expect(completedQuiet).not.toBe(renamedQuiet);
      expect(h.registry.get(listAtom)[1]?.updatedAt).toBe(DateTime.formatIso(at(3)));

      h.setSnapshot(environmentId, [idle, { ...stopped, updatedAt: at(4) }], 5);
      expect(h.registry.get(quietAtom)?.updatedAt).toBe(DateTime.formatIso(at(4)));
      expect(h.registry.get(quietAtom)).not.toBe(completedQuiet);
    } finally {
      h.cleanup(unmounts);
    }
  });

  it("holds quiet and navigation shells through recorded opens while live shells update", () => {
    const h = makeHarness();
    const idle: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      activeRunId: null,
      status: "completed",
      lastVisitedAt: v2Now,
    };
    h.setSnapshot(environmentId, [idle], 1);
    const ref = { environmentId, threadId: idle.id };
    const quietAtom = h.threads.quietThreadShellAtom(ref);
    const quietListAtom = h.threads.quietThreadShellsAtom;
    const navListAtom = h.threads.navigationThreadShellsAtom;
    const liveNavListAtom = h.threads.liveNavigationThreadShellsAtom;
    const liveAtom = h.threads.threadShellAtom(ref);
    const visibleListAtom = h.threads.visibleThreadShellsAtom;
    const unmounts = [
      h.registry.mount(quietAtom),
      h.registry.mount(quietListAtom),
      h.registry.mount(navListAtom),
      h.registry.mount(liveNavListAtom),
      h.registry.mount(liveAtom),
      h.registry.mount(visibleListAtom),
    ];
    try {
      const quietBefore = h.registry.get(quietAtom);
      const quietListBefore = h.registry.get(quietListAtom);
      const navListBefore = h.registry.get(navListAtom);

      const firstOpen: OrchestrationV2ThreadShell = {
        ...idle,
        opens: { openedAt: 1_000, score: 1, picks: [] },
      };
      h.setSnapshot(environmentId, [firstOpen], 2);
      expect(h.registry.get(quietAtom)).toBe(quietBefore);
      expect(h.registry.get(quietListAtom)).toBe(quietListBefore);
      expect(h.registry.get(navListAtom)).toBe(navListBefore);
      expect(h.registry.get(liveAtom)?.opens?.openedAt).toBe(1_000);
      expect(h.registry.get(visibleListAtom)[0]?.opens?.openedAt).toBe(1_000);
      expect(h.registry.get(liveNavListAtom)[0]?.opens?.openedAt).toBe(1_000);

      const revisit: OrchestrationV2ThreadShell = {
        ...idle,
        opens: {
          openedAt: 2_000,
          scoredAt: 2_000,
          score: 1.9,
          picks: [{ query: "perf", at: 2_000 }],
        },
      };
      h.setSnapshot(environmentId, [revisit], 3);
      expect(h.registry.get(quietAtom)).toBe(quietBefore);
      expect(h.registry.get(quietListAtom)).toBe(quietListBefore);
      expect(h.registry.get(navListAtom)).toBe(navListBefore);
      expect(h.registry.get(liveAtom)?.opens?.openedAt).toBe(2_000);

      const visited = { ...revisit, lastVisitedAt: at(5) };
      h.setSnapshot(environmentId, [visited], 4);
      expect(h.registry.get(quietAtom)).not.toBe(quietBefore);
      expect(h.registry.get(quietListAtom)).not.toBe(quietListBefore);
      expect(h.registry.get(navListAtom)).not.toBe(navListBefore);

      h.setSnapshot(environmentId, [{ ...visited, title: "Renamed thread" }], 5);
      expect(h.registry.get(quietAtom)?.title).toBe("Renamed thread");
      expect(h.registry.get(quietListAtom)[0]?.title).toBe("Renamed thread");
      expect(h.registry.get(navListAtom)[0]?.title).toBe("Renamed thread");
    } finally {
      h.cleanup(unmounts);
    }
  });
});

describe("filterVisibleThreadListThreads", () => {
  it("lists a moved thread once, where it continues", () => {
    const here = EnvironmentId.make("environment-here");
    const there = EnvironmentId.make("environment-there");
    const thread = (envId: EnvironmentId, id: string) => ({
      environmentId: envId,
      id: ThreadId.make(id),
      projectId: "project",
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
      },
    });
    const visible = filterVisibleThreadListThreads([
      {
        ...thread(here, "thread-left-behind"),
        handoff: {
          state: "departed" as const,
          environmentId: there,
          handoffId: "handoff-1",
          label: "There",
          threadId: ThreadId.make("thread-continues"),
        },
      },
      thread(there, "thread-continues"),
    ]);
    expect(visible.map((entry) => entry.id)).toEqual(["thread-continues"]);

    const left = {
      ...thread(here, "thread-left"),
      handoff: {
        state: "departed" as const,
        environmentId: there,
        handoffId: "handoff-2",
        label: "There",
        threadId: ThreadId.make("thread-archived-there"),
      },
    };
    const archived = { ...thread(there, "thread-archived-there"), archivedAt: "2026-01-01" };
    expect(filterVisibleThreadListThreads([left, archived]).map((entry) => entry.id)).toEqual([
      "thread-left",
    ]);
  });
});

describe("runningSubagentCount", () => {
  it("propagates live count changes while streaming and falls back for older servers", () => {
    const h = makeHarness();
    const active = runningThread(v2ThreadShell.id, "run-streaming", {
      activityRunStatus: "running",
      pendingBackgroundTasks: [],
    });
    const ref = { environmentId, threadId: active.id };
    h.setSnapshot(environmentId, [active]);
    const unmounts = [
      h.registry.mount(h.threads.threadShellAtom(ref)),
      h.registry.mount(h.threads.quietThreadShellAtom(ref)),
    ];
    try {
      expect(h.registry.get(h.threads.threadShellAtom(ref))?.runningSubagentCount).toBe(0);
      expect(h.registry.get(h.threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(0);

      h.setSnapshot(environmentId, [{ ...active, runningSubagentCount: 3 }]);
      expect(h.registry.get(h.threads.threadShellAtom(ref))?.runningSubagentCount).toBe(3);
      expect(h.registry.get(h.threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(3);

      h.setSnapshot(environmentId, [{ ...active }]);
      expect(h.registry.get(h.threads.threadShellAtom(ref))?.runningSubagentCount).toBe(0);
      expect(h.registry.get(h.threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(0);

      expect(
        presentThreadShell(environmentId, {
          ...v2ThreadShell,
          status: "completed",
          pendingBackgroundTasks: [
            { taskId: "sub-1", kind: "subagent" },
            { taskId: "cmd-1", kind: "command" },
          ],
        }).runningSubagentCount,
      ).toBe(1);
      expect(
        presentThreadShell(environmentId, {
          ...v2ThreadShell,
          status: "completed",
          pendingBackgroundTasks: [{ taskId: "sub-finished", kind: "subagent" }],
          runningSubagentCount: 0,
        }).runningSubagentCount,
      ).toBe(0);
    } finally {
      h.cleanup(unmounts);
    }
  });
});

describe("sameQuietThread and descendantSubagentsAtom", () => {
  it("detects added and removed optional fields without cloning while skipping streaming fields", () => {
    const base = runningThread(v2ThreadShell.id, "run-1", { itemCount: 2, visibleItemCount: 2 });
    expect(
      sameQuietThread(
        base,
        {
          ...base,
          updatedAt: at(5),
          itemCount: 10,
          visibleItemCount: 8,
          opens: { openedAt: 500, score: 1, picks: [] },
        },
        true,
      ),
    ).toBe(true);
    expect(sameQuietThread(base, { ...base, group: { id: "g", name: "Group" } }, true)).toBe(false);
    expect(sameQuietThread({ ...base, group: { id: "g", name: "Group" } }, base, true)).toBe(false);
    expect(sameQuietThread(base, { ...base, itemCount: 0 }, true)).toBe(false);
  });

  it("suppresses streaming ticks on running subagents, isolates sibling parents, and clears on environment removal", () => {
    const h = makeHarness();
    const runId = RunId.make("sub-run");
    const parentA = v2ThreadShell;
    const parentB = { ...v2ThreadShell, id: ThreadId.make("parent-b") };
    const subA = subagentOf("sub-a", parentA.id, {
      latestRunId: runId,
      activeRunId: runId,
      itemCount: 1,
      visibleItemCount: 1,
    });
    const subB = subagentOf("sub-b", parentB.id, {
      latestRunId: runId,
      activeRunId: runId,
      itemCount: 1,
      visibleItemCount: 1,
    });
    h.setSnapshot(environmentId, [parentA, parentB, subA, subB], 1);
    const descendantsA = h.threads.descendantSubagentsAtom({ environmentId, threadId: parentA.id });
    const descendantsB = h.threads.descendantSubagentsAtom({ environmentId, threadId: parentB.id });
    let recomputesA = 0;
    const unmounts = [
      h.registry.subscribe(descendantsA, () => {
        recomputesA += 1;
      }),
      h.registry.mount(descendantsA),
      h.registry.mount(descendantsB),
    ];
    try {
      const initialA = h.registry.get(descendantsA);
      expect(initialA).toEqual([subA]);
      expect(h.registry.get(descendantsB)).toEqual([subB]);
      recomputesA = 0;

      h.setSnapshot(
        environmentId,
        [parentA, parentB, { ...subA, updatedAt: at(1), itemCount: 5, visibleItemCount: 4 }, subB],
        2,
      );
      expect(h.registry.get(descendantsA)).toBe(initialA);
      expect(recomputesA).toBe(0);

      h.registry.set(h.connectionPhaseAtom(environmentId), "reconnecting");
      expect(h.registry.get(descendantsA)).toBe(initialA);
      expect(recomputesA).toBe(0);

      const renamedB = { ...subB, title: "Renamed B" };
      h.setSnapshot(environmentId, [parentA, parentB, subA, renamedB], 3);
      expect(h.registry.get(descendantsB)[0]?.title).toBe("Renamed B");
      expect(h.registry.get(descendantsA)).toBe(initialA);

      h.setSnapshot(
        environmentId,
        [
          parentA,
          parentB,
          {
            ...subA,
            activeRunId: null,
            activityRunStatus: null,
            status: "completed",
            updatedAt: at(3),
          },
          renamedB,
        ],
        4,
      );
      expect(h.registry.get(descendantsA)[0]?.status).toBe("completed");

      h.registry.set(h.catalogValueAtom, { isReady: true, entries: new Map() });
      expect(h.registry.get(descendantsA)).toEqual([]);
      expect(h.registry.get(descendantsB)).toEqual([]);
    } finally {
      h.cleanup(unmounts);
    }
  });

  it("keeps structural atoms reference-stable on single-thread streaming ticks via shellReducer", () => {
    const h = makeHarness();
    const running = runningThread("thread-running", "run-stream-fastpath");
    const other: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("thread-other"),
      projectId: otherProjectId,
    };
    const initial: OrchestrationV2ShellSnapshot = {
      ...v2ShellSnapshot,
      snapshotSequence: 1,
      threads: [running, other],
    };
    h.registry.set(h.snapshotAtom(environmentId), initial);
    const navAtom = h.threads.navigationThreadShellsAtom;
    const quietAtom = h.threads.quietThreadShellsAtom;
    const listAtom = h.threads.threadShellsAtom;
    const refsAtom = h.threads.environmentThreadRefsAtom(environmentId);
    const byProjectAtom = h.threads.environmentThreadRefsByProjectAtom(environmentId);
    const subagentReqsAtom = h.threads.pendingSubagentRequestsAtom(environmentId);
    const delegatedAtom = h.threads.delegatedUnderParentAtom;
    const unmounts = [
      h.registry.mount(navAtom),
      h.registry.mount(quietAtom),
      h.registry.mount(listAtom),
      h.registry.mount(refsAtom),
      h.registry.mount(byProjectAtom),
      h.registry.mount(subagentReqsAtom),
      h.registry.mount(delegatedAtom),
    ];
    try {
      const navBefore = h.registry.get(navAtom);
      const quietBefore = h.registry.get(quietAtom);
      const refsBefore = h.registry.get(refsAtom);
      const byProjectBefore = h.registry.get(byProjectAtom);
      const subagentReqsBefore = h.registry.get(subagentReqsAtom);
      const delegatedBefore = h.registry.get(delegatedAtom);

      const ticked = applyShellStreamEvent(initial, {
        kind: "thread.patched",
        sequence: 2,
        location: "active",
        threadId: running.id,
        patch: { itemCount: 2, visibleItemCount: 2, updatedAt: at(1) },
      });
      h.registry.set(h.snapshotAtom(environmentId), ticked);
      expect(h.registry.get(navAtom)).toBe(navBefore);
      expect(h.registry.get(quietAtom)).toBe(quietBefore);
      expect(h.registry.get(refsAtom)).toBe(refsBefore);
      expect(h.registry.get(byProjectAtom)).toBe(byProjectBefore);
      expect(h.registry.get(subagentReqsAtom)).toBe(subagentReqsBefore);
      expect(h.registry.get(delegatedAtom)).toBe(delegatedBefore);

      h.registry.set(
        h.snapshotAtom(environmentId),
        applyShellStreamEvent(ticked, {
          kind: "thread.patched",
          sequence: 3,
          location: "active",
          threadId: running.id,
          patch: { title: "Renamed during run" },
        }),
      );
      expect(h.registry.get(navAtom)).not.toBe(navBefore);
      expect(h.registry.get(navAtom)[0]?.title).toBe("Renamed during run");
      expect(h.registry.get(quietAtom)).not.toBe(quietBefore);
      expect(h.registry.get(quietAtom)[0]?.title).toBe("Renamed during run");
      expect(h.registry.get(quietAtom)[1]).toBe(quietBefore[1]);
      expect(h.registry.get(refsAtom)).toBe(refsBefore);
      expect(h.registry.get(byProjectAtom)).toBe(byProjectBefore);

      // Reconnecting must update cached scoped shells even when thread objects stay identical.
      h.registry.set(h.connectionPhaseAtom(environmentId), "reconnecting");
      expect(h.registry.get(listAtom)[0]?.connectionPhase).toBe("reconnecting");
      expect(h.registry.get(quietAtom)[0]?.connectionPhase).toBe("reconnecting");
    } finally {
      h.cleanup(unmounts);
    }
  });
});
