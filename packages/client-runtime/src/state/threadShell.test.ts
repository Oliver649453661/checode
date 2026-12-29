import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamily,
  type OrchestrationV2ThreadShell,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { v2Now, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { presentThreadShell } from "./models.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import { applyShellStreamEvent, getThreadShellSingleReplacement } from "./shellReducer.ts";
import { createSteadyShellAtoms } from "./steadyShells.ts";
import { createThreadFamilyAtoms } from "./threadFamilies.ts";
import { createOptimisticThreadLifecycle } from "./threadLifecycle.ts";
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
  return {
    registry: AtomRegistry.make(),
    snapshotAtom,
    catalogValueAtom,
    connectionPhaseAtom,
    threadGroupsEnabledAtom,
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
    const { registry, threads, snapshotAtom, threadGroupsEnabledAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const group = { id: "launch", name: "Launch week" };
    for (const id of [environmentId, remoteEnvironmentId]) {
      registry.set(snapshotAtom(id), {
        ...v2ShellSnapshot,
        threads: [{ ...v2ThreadShell, group }],
      });
    }
    const remoteRef = { environmentId: remoteEnvironmentId, threadId: v2ThreadShell.id };
    const groups = () =>
      registry.get(threads.threadShellsAtom).map((thread) => thread.group ?? null);

    registry.set(threadGroupsEnabledAtom(remoteEnvironmentId), false);
    expect(groups()).toEqual([group, null]);
    expect(registry.get(threads.threadShellAtom(remoteRef))?.group ?? null).toBeNull();

    registry.set(threadGroupsEnabledAtom(remoteEnvironmentId), true);
    expect(groups()).toEqual([group, group]);
  });

  it("updates cached point and list reads on connection loss and recovery without changing runtime", () => {
    const { registry, threads, snapshotAtom, connectionPhaseAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const raw = {
      ...v2ThreadShell,
      status: "running" as const,
      activeRunId: RunId.make("run-disconnected"),
      latestRunId: RunId.make("run-disconnected"),
      pinnedAt: v2Now,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [raw] });
    const ref = { environmentId, threadId: raw.id };
    const reads = Atom.make((get) =>
      [
        get(threads.threadShellAtom(ref)),
        get(threads.quietThreadShellAtom(ref)),
        ...get(threads.threadShellsAtom),
        ...get(threads.quietThreadShellsAtom),
        ...get(threads.navigationThreadShellsAtom),
        ...get(
          threads.threadShellsForProjectRefsAtom([{ environmentId, projectId: raw.projectId }]),
        ),
      ].filter((thread) => thread?.environmentId === environmentId),
    );
    const dispose = registry.mount(reads);
    const before = registry.get(threads.threadShellAtom(ref));
    const other = registry.get(
      threads.threadShellAtom({ ...ref, environmentId: remoteEnvironmentId }),
    );
    for (const phase of ["reconnecting", "error", "offline", "connecting", "connected"] as const) {
      registry.set(connectionPhaseAtom(environmentId), phase);
      expect(registry.get(reads)).toHaveLength(6);
      for (const thread of registry.get(reads)) {
        expect(thread).toMatchObject({
          connectionPhase: phase,
          pinnedAt: DateTime.formatIso(v2Now),
        });
        expect(thread?.runtime).toEqual(before?.runtime);
        expect(thread?.source).toBe(raw);
      }
      expect(
        registry.get(threads.threadShellAtom({ ...ref, environmentId: remoteEnvironmentId })),
      ).toBe(other);
    }
    dispose();
    registry.dispose();
  });

  it("preserves ordered reference arrays when a middle thread changes", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const snapshot = {
      ...v2ShellSnapshot,
      threads: ["a", "b", "c"].map((id) => ({ ...v2ThreadShell, id: ThreadId.make(id) })),
    };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.threadRefsAtom);
    const before = registry.get(threads.threadRefsAtom);
    registry.set(
      snapshotAtom(environmentId),
      applyShellStreamEvent(snapshot, {
        kind: "thread.updated",
        location: "active",
        sequence: 1,
        thread: { ...snapshot.threads[1]!, title: "Updated" },
      }),
    );
    expect(registry.get(threads.threadRefsAtom)).toBe(before);
    dispose();
    registry.dispose();
  });

  it("keeps navigation stable on hidden subagent updates and retains user forks", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const fork = {
      ...child,
      id: ThreadId.make("fork"),
      lineage: { ...child.lineage, relationshipToParent: "fork" as const },
    };
    const snapshot = { ...v2ShellSnapshot, threads: [root, child, fork] };
    registry.set(snapshotAtom(environmentId), snapshot);
    const dispose = registry.mount(threads.navigationThreadShellsAtom);
    const before = registry.get(threads.navigationThreadShellsAtom);
    expect(before.map((thread) => thread.id)).toEqual([root.id, fork.id]);
    registry.set(snapshotAtom(environmentId), {
      ...snapshot,
      threads: [root, { ...child, title: "Child streaming" }, fork],
    });
    expect(registry.get(threads.navigationThreadShellsAtom)).toBe(before);
    expect(registry.get(threads.threadShellsAtom)).toHaveLength(3);
    dispose();
    registry.dispose();
  });

  it("keeps a live subagent question inside the parent without flagging its thread", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("question"),
        kind: "user_input" as const,
        createdAt: v2Now,
      },
    };
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const dispose = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    expect(
      registry.get(threads.threadShellAtom({ environmentId, threadId: root.id }))
        ?.pendingSubagentRequest,
    ).toBeNull();
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...child, status: "queued" as const }],
    });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...child, status: "completed" as const, activityRunStatus: null }],
    });
    expect(registry.get(inputs)).toEqual([]);
    const { activityRunStatus: _omitted, ...legacyChild } = child;
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, { ...legacyChild, status: "completed" as const }],
    });
    expect(registry.get(inputs)).toEqual([]);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([child.id]);
    dispose();
    registry.dispose();
  });

  it("flags the parent while a live subagent waits on a secret card", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const child = {
      ...root,
      id: ThreadId.make("child"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "subagent" as const,
      },
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("secret-card"),
        kind: "user_input" as const,
        createdAt: v2Now,
        blocking: true,
        userOnly: true,
      },
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, child] });
    expect(
      registry.get(threads.threadShellAtom({ environmentId, threadId: root.id }))
        ?.pendingSubagentRequest,
    ).toBe("user_input");
    registry.dispose();
  });

  it("rolls a side chat's questions and approvals up to its parent row", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const root = v2ThreadShell;
    const sideChat = {
      ...root,
      id: ThreadId.make("side-chat"),
      status: "running" as const,
      activityRunStatus: "running" as const,
      latestRunId: RunId.make("side-chat-run"),
      lineage: {
        ...root.lineage,
        parentThreadId: root.id,
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    };
    const request = { id: RuntimeRequestId.make("ask"), createdAt: v2Now };
    const parentRef = { environmentId, threadId: root.id };
    const parent = threads.threadShellAtom(parentRef);
    const inputs = threads.childThreadInputsAtom(parentRef);
    const disposeParent = registry.mount(parent);
    const disposeInputs = registry.mount(inputs);
    const disposeNavigation = registry.mount(threads.navigationThreadShellsAtom);
    const withRequest = (
      kind: "user_input" | "command",
      options: { readonly blocking?: boolean } = {},
    ) =>
      registry.set(snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        threads: [
          root,
          {
            ...sideChat,
            pendingRuntimeRequest: {
              ...request,
              kind,
              ...(options.blocking === undefined ? {} : { blocking: options.blocking }),
            },
          },
        ],
      });

    withRequest("user_input");
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("user_input");
    expect(childThreadInputsTitle(registry.get(inputs))).toBe("Side chat needs input");
    expect(registry.get(threads.navigationThreadShellsAtom).map((thread) => thread.id)).toEqual([
      root.id,
    ]);

    withRequest("user_input", { blocking: false });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("user_input");

    withRequest("command");
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(childThreadInputsTitle(registry.get(inputs))).toBe("Side chat needs approval");

    const helper = {
      ...sideChat,
      id: ThreadId.make("side-chat-helper"),
      creationSource: "mcp" as const,
      lineage: {
        ...sideChat.lineage,
        parentThreadId: sideChat.id,
        relationshipToParent: "subagent" as const,
        sideChat: false,
      },
      pendingRuntimeRequest: { ...request, kind: "command" as const },
    };
    const sideChats = threads.sideChatsAtom(parentRef);
    const disposeSideChats = registry.mount(sideChats);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, sideChat, helper],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(
      registry.get(sideChats).map((thread) => [thread.id, thread.pendingSubagentRequest]),
    ).toEqual([[sideChat.id, "approval"]]);

    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [root, sideChat] });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    expect(registry.get(sideChats).map((thread) => thread.pendingSubagentRequest)).toEqual([null]);
    expect(registry.get(inputs)).toEqual([]);
    disposeSideChats();
    disposeNavigation();
    disposeInputs();
    disposeParent();
    registry.dispose();
  });

  it("brings a parent back from Working while a nested subagent waits for approval", () => {
    const { registry, threads, snapshotAtom } = makeHarness();
    const child = {
      ...v2ThreadShell,
      id: ThreadId.make("review"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: v2ThreadShell.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const grandchild = {
      ...child,
      id: ThreadId.make("review-helper"),
      lineage: { ...child.lineage, parentThreadId: child.id },
    };
    const root = {
      ...v2ThreadShell,
      latestRunId: RunId.make("root-run"),
      status: "completed" as const,
      pendingBackgroundTasks: [
        { taskId: "review", kind: "subagent" as const, childThreadId: child.id },
      ],
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    const parent = threads.threadShellAtom({ environmentId, threadId: root.id });
    const inputs = threads.childThreadInputsAtom({ environmentId, threadId: root.id });
    const disposeParent = registry.mount(parent);
    const disposeInputs = registry.mount(inputs);
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, grandchild],
    });
    expect(isThreadWorking(registry.get(parent)!)).toBe(true);

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, { ...grandchild, pendingRuntimeRequest: approval }],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBe("approval");
    expect(isThreadWorking(registry.get(parent)!)).toBe(false);
    const asking = registry.get(inputs);
    expect(asking.map((thread) => thread.id)).toEqual([grandchild.id]);
    expect(childThreadInputsTitle(asking)).toBe("Subagent needs approval");

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [root, child, grandchild],
    });
    expect(registry.get(parent)?.pendingSubagentRequest).toBeNull();
    expect(isThreadWorking(registry.get(parent)!)).toBe(true);
    disposeInputs();
    disposeParent();
    registry.dispose();
  });

  it("lists a task a linked environment runs for a listed thread under that thread", () => {
    const { registry, threads, snapshotAtom, catalogValueAtom } = makeHarness([
      environmentId,
      remoteEnvironmentId,
    ]);
    const parent = v2ThreadShell;
    const task = {
      ...v2ThreadShell,
      id: ThreadId.make("remote-task"),
      creationSource: "mcp" as const,
      status: "running" as const,
      activityRunStatus: "running" as const,
      delegatedFrom: { environmentId, threadId: parent.id, title: parent.title },
    };
    const helper = {
      ...task,
      id: ThreadId.make("remote-helper"),
      delegatedFrom: undefined,
      lineage: {
        ...task.lineage,
        parentThreadId: task.id,
        relationshipToParent: "subagent" as const,
      },
    };
    const approval = {
      id: RuntimeRequestId.make("cat-file"),
      kind: "command" as const,
      createdAt: v2Now,
    };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [parent] });
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [task, helper],
    });
    const parentRef = { environmentId, threadId: parent.id };
    const inputs = threads.childThreadInputsAtom(parentRef);
    const disposeNavigation = registry.mount(threads.navigationThreadShellsAtom);
    const disposeParent = registry.mount(threads.threadShellAtom(parentRef));
    const disposeInputs = registry.mount(inputs);
    const listed = () =>
      registry
        .get(threads.navigationThreadShellsAtom)
        .map((thread) => `${thread.environmentId}/${thread.id}`);
    expect(listed()).toEqual([`${environmentId}/${parent.id}`]);

    // The helper the task started there asks for approval: the parent here hears of it.
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [task, { ...helper, pendingRuntimeRequest: approval }],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
      "approval",
    );
    expect(registry.get(inputs).map((thread) => `${thread.environmentId}/${thread.id}`)).toEqual([
      `${remoteEnvironmentId}/${helper.id}`,
    ]);

    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        task,
        { ...helper, pendingRuntimeRequest: { ...approval, kind: "user_input" as const } },
      ],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBeNull();
    expect(registry.get(inputs).map((thread) => thread.id)).toEqual([helper.id]);

    // A secret card needs the user, so it still reaches the parent here.
    registry.set(snapshotAtom(remoteEnvironmentId), {
      ...v2ShellSnapshot,
      threads: [
        task,
        {
          ...helper,
          pendingRuntimeRequest: { ...approval, kind: "user_input" as const, userOnly: true },
        },
      ],
    });
    expect(registry.get(threads.threadShellAtom(parentRef))?.pendingSubagentRequest).toBe(
      "user_input",
    );

    // A task whose parent is gone there is listed on its own, as is one whose
    // parent's environment is switched off.
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [] });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    // Archiving the parent here leaves the task there unarchived, so it is listed on its own.
    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...parent, archivedAt: v2Now }],
    });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [parent] });
    expect(listed()).toEqual([`${environmentId}/${parent.id}`]);
    const catalog = registry.get(catalogValueAtom);
    const entries = new Map(catalog.entries);
    entries.set(environmentId, { ...entries.get(environmentId)!, enabled: false });
    registry.set(catalogValueAtom, { ...catalog, entries });
    expect(listed()).toEqual([`${remoteEnvironmentId}/${task.id}`]);
    disposeInputs();
    disposeParent();
    disposeNavigation();
    registry.dispose();
  });

  it.each([{ reason: "switched-off", state: { enabled: false } }])(
    "leaves $reason environments out of navigation until restored",
    ({ state }) => {
      const { registry, threads, catalogValueAtom } = makeHarness([
        environmentId,
        remoteEnvironmentId,
      ]);
      const dispose = registry.mount(threads.navigationThreadShellsAtom);
      const environmentsOf = () =>
        new Set(registry.get(threads.navigationThreadShellsAtom).map((t) => t.environmentId));
      expect(environmentsOf()).toEqual(new Set([environmentId, remoteEnvironmentId]));

      const setRemotePaused = (paused: boolean) => {
        const catalog = registry.get(catalogValueAtom);
        const entries = new Map(catalog.entries);
        entries.set(remoteEnvironmentId, {
          ...entries.get(remoteEnvironmentId)!,
          ...(paused ? state : { enabled: true, unsupportedReason: undefined }),
        });
        registry.set(catalogValueAtom, { ...catalog, entries });
      };
      setRemotePaused(true);
      expect(environmentsOf()).toEqual(new Set([environmentId]));
      setRemotePaused(false);
      expect(environmentsOf()).toEqual(new Set([environmentId, remoteEnvironmentId]));
      dispose();
      registry.dispose();
    },
  );

  it("preserves project memberships on updates and keeps the same thread separate per environment", () => {
    const harness = makeHarness([environmentId, remoteEnvironmentId]);
    const otherThread = {
      ...v2ThreadShell,
      id: ThreadId.make("other-thread"),
      projectId: otherProjectId,
    };
    const snapshot = { ...v2ShellSnapshot, threads: [v2ThreadShell, otherThread] };
    harness.registry.set(harness.snapshotAtom(environmentId), snapshot);
    const membershipAtom = harness.threads.environmentThreadRefsByProjectAtom(environmentId);
    const listAtom = harness.threads.threadShellsForProjectRefsAtom([
      { environmentId: remoteEnvironmentId, projectId: v2ThreadShell.projectId },
      { environmentId, projectId: v2ThreadShell.projectId },
    ]);
    const disposeList = harness.registry.mount(listAtom);
    try {
      const membership = harness.registry.get(membershipAtom);
      const before = harness.registry.get(listAtom);
      expect(before).toHaveLength(2);
      expect(before[0]).not.toBe(before[1]);
      expect(before.map((thread) => thread.environmentId)).toEqual([
        remoteEnvironmentId,
        environmentId,
      ]);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [v2ThreadShell, { ...otherThread, title: "Changed elsewhere" }],
      });
      expect(harness.registry.get(membershipAtom)).toBe(membership);
      expect(harness.registry.get(listAtom)).toBe(before);

      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...snapshot,
        threads: [{ ...v2ThreadShell, projectId: otherProjectId }, otherThread],
      });
      expect(harness.registry.get(listAtom)).toEqual([before[0]]);
      harness.registry.set(harness.snapshotAtom(remoteEnvironmentId), {
        ...v2ShellSnapshot,
        threads: [],
      });
      expect(harness.registry.get(listAtom)).toEqual([]);
    } finally {
      disposeList();
      harness.registry.dispose();
    }
  });

  it("keeps the quiet shell through streaming ticks and follows every change once the run stops", () => {
    const harness = makeHarness();
    const runId = RunId.make("streaming-run");
    const running: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
    };
    const setThread = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [thread],
      });
    const at = (seconds: number) => DateTime.add(v2Now, { seconds });
    setThread(running, 1);
    const ref = { environmentId, threadId: v2ThreadShell.id };
    const quietAtom = harness.threads.quietThreadShellAtom(ref);
    const dispose = harness.registry.mount(quietAtom);
    try {
      const first = harness.registry.get(quietAtom);
      setThread({ ...running, updatedAt: at(1), itemCount: 4, visibleItemCount: 3 }, 2);
      expect(harness.registry.get(quietAtom)).toBe(first);
      expect(harness.registry.get(harness.threads.threadShellAtom(ref))?.itemCount).toBe(4);

      setThread({ ...running, updatedAt: at(2), itemCount: 5, title: "Renamed" }, 3);
      const renamed = harness.registry.get(quietAtom);
      expect(renamed?.title).toBe("Renamed");

      const stopped: OrchestrationV2ThreadShell = {
        ...running,
        activeRunId: null,
        status: "completed",
      };
      setThread({ ...stopped, title: "Renamed", updatedAt: at(3) }, 4);
      const completed = harness.registry.get(quietAtom);
      expect(completed).not.toBe(renamed);
      setThread({ ...stopped, title: "Renamed", updatedAt: at(4) }, 5);
      expect(harness.registry.get(quietAtom)?.updatedAt).toBe(DateTime.formatIso(at(4)));
      expect(harness.registry.get(quietAtom)).not.toBe(completed);
    } finally {
      dispose();
      harness.registry.dispose();
    }
  });

  it("keeps the navigation list through streaming ticks and follows the run's end", () => {
    const harness = makeHarness();
    const runId = RunId.make("streaming-navigation-run");
    const running: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
    };
    const idle = { ...v2ThreadShell, id: ThreadId.make("idle-thread") };
    const setThreads = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [idle, thread],
      });
    const at = (seconds: number) => DateTime.add(v2Now, { seconds });
    setThreads(running, 1);
    const listAtom = harness.threads.navigationThreadShellsAtom;
    const dispose = harness.registry.mount(listAtom);
    try {
      const first = harness.registry.get(listAtom);
      expect(first).toHaveLength(2);
      setThreads({ ...running, updatedAt: at(1), itemCount: 4, visibleItemCount: 3 }, 2);
      expect(harness.registry.get(listAtom)).toBe(first);

      setThreads({ ...running, updatedAt: at(2), title: "Renamed" }, 3);
      const renamed = harness.registry.get(listAtom);
      expect(renamed).not.toBe(first);
      expect(renamed[0]).toBe(first[0]);
      expect(renamed[1]?.title).toBe("Renamed");

      setThreads({ ...running, activeRunId: null, status: "completed", updatedAt: at(3) }, 4);
      expect(harness.registry.get(listAtom)[1]?.updatedAt).toBe(DateTime.formatIso(at(3)));
    } finally {
      dispose();
      harness.registry.dispose();
    }
  });

  it("holds quiet and navigation shells through recorded opens while live shells update", () => {
    const harness = makeHarness();
    const idle: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      activeRunId: null,
      status: "completed",
      lastVisitedAt: v2Now,
    };
    const setThread = (thread: OrchestrationV2ThreadShell, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [thread],
      });
    setThread(idle, 1);
    const ref = { environmentId, threadId: idle.id };
    const quietAtom = harness.threads.quietThreadShellAtom(ref);
    const quietListAtom = harness.threads.quietThreadShellsAtom;
    const navListAtom = harness.threads.navigationThreadShellsAtom;
    const liveNavListAtom = harness.threads.liveNavigationThreadShellsAtom;
    const liveAtom = harness.threads.threadShellAtom(ref);
    const visibleListAtom = harness.threads.visibleThreadShellsAtom;
    const dispose = [
      harness.registry.mount(quietAtom),
      harness.registry.mount(quietListAtom),
      harness.registry.mount(navListAtom),
      harness.registry.mount(liveNavListAtom),
      harness.registry.mount(liveAtom),
      harness.registry.mount(visibleListAtom),
    ];
    try {
      const quietBefore = harness.registry.get(quietAtom);
      const quietListBefore = harness.registry.get(quietListAtom);
      const navListBefore = harness.registry.get(navListAtom);

      const firstOpen: OrchestrationV2ThreadShell = {
        ...idle,
        opens: { openedAt: 1_000, score: 1, picks: [] },
      };
      setThread(firstOpen, 2);
      expect(harness.registry.get(quietAtom)).toBe(quietBefore);
      expect(harness.registry.get(quietListAtom)).toBe(quietListBefore);
      expect(harness.registry.get(navListAtom)).toBe(navListBefore);
      expect(harness.registry.get(liveAtom)?.opens?.openedAt).toBe(1_000);
      expect(harness.registry.get(visibleListAtom)[0]?.opens?.openedAt).toBe(1_000);
      expect(harness.registry.get(liveNavListAtom)[0]?.opens?.openedAt).toBe(1_000);

      const revisit: OrchestrationV2ThreadShell = {
        ...idle,
        opens: {
          openedAt: 2_000,
          scoredAt: 2_000,
          score: 1.9,
          picks: [{ query: "perf", at: 2_000 }],
        },
      };
      setThread(revisit, 3);
      expect(harness.registry.get(quietAtom)).toBe(quietBefore);
      expect(harness.registry.get(quietListAtom)).toBe(quietListBefore);
      expect(harness.registry.get(navListAtom)).toBe(navListBefore);
      expect(harness.registry.get(liveAtom)?.opens?.openedAt).toBe(2_000);
      expect(harness.registry.get(liveNavListAtom)[0]?.opens?.openedAt).toBe(2_000);

      // A visit mark or rename arriving with an open still updates quiet and navigation shells.
      const visited = { ...revisit, lastVisitedAt: DateTime.add(v2Now, { seconds: 5 }) };
      setThread(visited, 4);
      const quietAfterVisit = harness.registry.get(quietAtom);
      const quietListAfterVisit = harness.registry.get(quietListAtom);
      const navListAfterVisit = harness.registry.get(navListAtom);
      expect(quietAfterVisit).not.toBe(quietBefore);
      expect(quietListAfterVisit).not.toBe(quietListBefore);
      expect(navListAfterVisit).not.toBe(navListBefore);

      const renamed = { ...visited, title: "Renamed thread" };
      setThread(renamed, 5);
      expect(harness.registry.get(quietAtom)?.title).toBe("Renamed thread");
      expect(harness.registry.get(quietListAtom)[0]?.title).toBe("Renamed thread");
      expect(harness.registry.get(navListAtom)[0]?.title).toBe("Renamed thread");
    } finally {
      for (const unmount of dispose) unmount();
      harness.registry.dispose();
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

    // An archived continuation is not listed, so the copy left behind still is.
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
    const { registry, snapshotAtom, threads } = makeHarness();
    const runId = RunId.make("run-streaming");
    const active: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      activityRunStatus: "running",
      status: "running",
      itemCount: 1,
      visibleItemCount: 1,
      pendingBackgroundTasks: [],
    };
    const ref = { environmentId, threadId: active.id };
    registry.set(snapshotAtom(environmentId), { ...v2ShellSnapshot, threads: [active] });
    const disposeLive = registry.mount(threads.threadShellAtom(ref));
    const disposeQuiet = registry.mount(threads.quietThreadShellAtom(ref));

    expect(registry.get(threads.threadShellAtom(ref))?.runningSubagentCount).toBe(0);
    expect(registry.get(threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(0);

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...active, runningSubagentCount: 3 }],
    });
    expect(registry.get(threads.threadShellAtom(ref))?.runningSubagentCount).toBe(3);
    expect(registry.get(threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(3);

    registry.set(snapshotAtom(environmentId), {
      ...v2ShellSnapshot,
      threads: [{ ...active }],
    });
    expect(registry.get(threads.threadShellAtom(ref))?.runningSubagentCount).toBe(0);
    expect(registry.get(threads.quietThreadShellAtom(ref))?.runningSubagentCount).toBe(0);

    const legacyWaiting = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      status: "completed",
      pendingBackgroundTasks: [
        { taskId: "sub-1", kind: "subagent" },
        { taskId: "cmd-1", kind: "command" },
      ],
    });
    expect(legacyWaiting.runningSubagentCount).toBe(1);

    const awaitingDelivery = presentThreadShell(environmentId, {
      ...v2ThreadShell,
      status: "completed",
      pendingBackgroundTasks: [{ taskId: "sub-finished", kind: "subagent" }],
      runningSubagentCount: 0,
    });
    expect(awaitingDelivery.runningSubagentCount).toBe(0);

    disposeQuiet();
    disposeLive();
    registry.dispose();
  });
});

describe("sameQuietThread and descendantSubagentsAtom", () => {
  it("detects added and removed optional fields without cloning while skipping streaming fields", () => {
    const runId = RunId.make("run-1");
    const base: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      itemCount: 2,
      visibleItemCount: 2,
    };
    expect(sameQuietThread(base, base, true)).toBe(true);
    expect(sameQuietThread(base, base, false)).toBe(true);
    expect(
      sameQuietThread(
        base,
        {
          ...base,
          updatedAt: DateTime.add(v2Now, { seconds: 5 }),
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
    const harness = makeHarness();
    const runId = RunId.make("sub-run");
    const parentA = v2ThreadShell;
    const parentB = { ...v2ThreadShell, id: ThreadId.make("parent-b") };
    const subA: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("sub-a"),
      latestRunId: runId,
      activeRunId: runId,
      status: "running",
      activityRunStatus: "running",
      itemCount: 1,
      visibleItemCount: 1,
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: parentA.id,
        relationshipToParent: "subagent",
      },
    };
    const subB: OrchestrationV2ThreadShell = {
      ...subA,
      id: ThreadId.make("sub-b"),
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: parentB.id,
        relationshipToParent: "subagent",
      },
    };
    const setThreads = (list: ReadonlyArray<OrchestrationV2ThreadShell>, sequence: number) =>
      harness.registry.set(harness.snapshotAtom(environmentId), {
        ...v2ShellSnapshot,
        snapshotSequence: sequence,
        threads: [...list],
      });
    setThreads([parentA, parentB, subA, subB], 1);
    const descendantsA = harness.threads.descendantSubagentsAtom({
      environmentId,
      threadId: parentA.id,
    });
    const descendantsB = harness.threads.descendantSubagentsAtom({
      environmentId,
      threadId: parentB.id,
    });
    let recomputesA = 0;
    const unsubA = harness.registry.subscribe(descendantsA, () => {
      recomputesA += 1;
    });
    const disposeA = harness.registry.mount(descendantsA);
    const disposeB = harness.registry.mount(descendantsB);
    try {
      const initialA = harness.registry.get(descendantsA);
      const initialB = harness.registry.get(descendantsB);
      expect(initialA).toEqual([subA]);
      expect(initialB).toEqual([subB]);
      recomputesA = 0;

      // Streaming ticks on subA leave descendantsA reference-identical.
      setThreads(
        [
          parentA,
          parentB,
          {
            ...subA,
            updatedAt: DateTime.add(v2Now, { seconds: 1 }),
            itemCount: 5,
            visibleItemCount: 4,
          },
          subB,
        ],
        2,
      );
      expect(harness.registry.get(descendantsA)).toBe(initialA);
      expect(recomputesA).toBe(0);

      // Connection phase changes do not wake descendant subagents (no quietThreadShellAtom subscription).
      harness.registry.set(harness.connectionPhaseAtom(environmentId), "reconnecting");
      expect(harness.registry.get(descendantsA)).toBe(initialA);
      expect(recomputesA).toBe(0);

      // Renaming subB updates descendantsB without changing descendantsA.
      const renamedB = { ...subB, title: "Renamed B" };
      setThreads([parentA, parentB, subA, renamedB], 3);
      expect(harness.registry.get(descendantsB)[0]?.title).toBe("Renamed B");
      expect(harness.registry.get(descendantsA)).toBe(initialA);

      // Completing subA updates descendantsA immediately.
      const completedA: OrchestrationV2ThreadShell = {
        ...subA,
        activeRunId: null,
        activityRunStatus: null,
        status: "completed",
        updatedAt: DateTime.add(v2Now, { seconds: 3 }),
      };
      setThreads([parentA, parentB, completedA, renamedB], 4);
      expect(harness.registry.get(descendantsA)[0]?.status).toBe("completed");

      // Removing the environment clears descendants even while its old snapshot stays in memory.
      harness.registry.set(harness.catalogValueAtom, { isReady: true, entries: new Map() });
      expect(harness.registry.get(descendantsA)).toEqual([]);
      expect(harness.registry.get(descendantsB)).toEqual([]);
    } finally {
      unsubA();
      disposeA();
      disposeB();
      harness.registry.dispose();
    }
  });

  it("maintains O(1) streaming ticks and 0 unrelated evaluations across 500 threads with families, lifecycle, steady shells, and 50 mounted rows", () => {
    const at = (seconds: number) => DateTime.add(v2Now, { seconds });
    const runtime = Atom.runtime(
      Layer.succeed(
        EnvironmentRegistry.EnvironmentRegistry,
        {} as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"],
      ),
    );
    let unrelatedIdReads = 0;
    const streamingRunId = RunId.make("run-stream-0");
    const streamingThread: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("thread-0"),
      projectId: v2ThreadShell.projectId,
      latestRunId: streamingRunId,
      activeRunId: streamingRunId,
      status: "running",
      activityRunStatus: "running",
      itemCount: 1,
      visibleItemCount: 1,
      lineage: { ...v2ThreadShell.lineage, rootThreadId: ThreadId.make("thread-0") },
    };
    const askingSubagent: OrchestrationV2ThreadShell = {
      ...v2ThreadShell,
      id: ThreadId.make("subagent-ask"),
      projectId: otherProjectId,
      latestRunId: RunId.make("sub-ask-run"),
      activeRunId: RunId.make("sub-ask-run"),
      status: "waiting",
      activityRunStatus: "waiting",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("req-sub-1"),
        kind: "permission",
        createdAt: v2Now,
      },
      lineage: {
        ...v2ThreadShell.lineage,
        parentThreadId: ThreadId.make("thread-2"),
        relationshipToParent: "subagent",
      },
    };
    const baseThreads: OrchestrationV2ThreadShell[] = [
      streamingThread,
      askingSubagent,
      ...Array.from({ length: 498 }, (_, idx) => {
        const i = idx + 2;
        const id = ThreadId.make(`thread-${i}`);
        const row: OrchestrationV2ThreadShell = {
          ...v2ThreadShell,
          id,
          projectId: i < 250 ? otherProjectId : v2ThreadShell.projectId,
          title: `Thread ${i}`,
          lineage: { ...v2ThreadShell.lineage, rootThreadId: id },
        };
        return Object.defineProperty({ ...row }, "id", {
          enumerable: true,
          get() {
            unrelatedIdReads += 1;
            return id;
          },
        });
      }),
    ];

    let rawSnapshot: OrchestrationV2ShellSnapshot = {
      ...v2ShellSnapshot,
      snapshotSequence: 10,
      threads: baseThreads,
    };
    const removedAt = new Map<ThreadId, number>();
    const shellStateAtom = Atom.make<AsyncResult.AsyncResult<EnvironmentShellState>>(
      AsyncResult.success<EnvironmentShellState>({
        ...EMPTY_SHELL_STATE,
        status: "live",
        generation: 1,
        snapshot: Option.some(rawSnapshot),
        removedAt,
      }),
    );
    const families = createThreadFamilyAtoms(runtime, () => shellStateAtom);
    const commandHistoryAtom = Atom.family(() =>
      Atom.make<EnvironmentShellState["commandHistory"]>(undefined),
    );
    const lifecycle = createOptimisticThreadLifecycle(families.snapshotAtom, commandHistoryAtom);
    const catalogValueAtom = Atom.make({
      isReady: true,
      entries: new Map([
        [
          environmentId,
          {
            target: new PrimaryConnectionTarget({
              environmentId,
              label: "Env",
              httpBaseUrl: "https://example.test",
              wsBaseUrl: "wss://example.test",
            }),
            profile: Option.none(),
            enabled: true,
          },
        ],
      ]),
    });
    const steady = createSteadyShellAtoms({
      catalogValueAtom,
      snapshotAtom: lifecycle.snapshotAtom,
      shellStateAtom: () =>
        Atom.make((get) => AsyncResult.getOrElse(get(shellStateAtom), () => EMPTY_SHELL_STATE)),
      rowActionsAtom: () => Atom.make(0),
      connectionStateAtom: () =>
        Atom.make(
          AsyncResult.success<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connected",
            attempt: 1,
            generation: 1,
          }),
        ),
      serverConfigValueAtom: () => Atom.make(null),
    });
    const connectionPhaseAtom = Atom.family((_id: EnvironmentId) =>
      Atom.make<EnvironmentConnectionPhase>("connected"),
    );
    const threadGroupsEnabledAtom = Atom.family((_id: EnvironmentId) => Atom.make(true));
    const shells = createEnvironmentThreadShellAtoms({
      catalogValueAtom,
      snapshotAtom: steady.snapshotAtom,
      connectionPhaseAtom,
      hiddenThreadTagsAtom: () => Atom.make(null),
      threadGroupsEnabledAtom,
    });

    const registry = AtomRegistry.make();
    const extrasPage = Atom.make<ReadonlyArray<OrchestrationV2ThreadFamily>>([
      {
        snapshotSequence: 10,
        threads: Array.from({ length: 15 }, (_, i) => ({
          ...v2ThreadShell,
          id: ThreadId.make(`extra-family-${i}`),
          projectId: otherProjectId,
        })),
      },
    ]);
    const unmounts: Array<() => void> = [];
    const releaseFamily = families.mountRows(registry, environmentId, "family:bench", extrasPage);
    unmounts.push(releaseFamily);

    // Mount 50 unrelated threadShellAtom subscribers, an unrelated project list, childThreadInputsAtom,
    // threadShellsAtom, quietThreadShellsAtom, navigationThreadShellsAtom, and environmentThreadIndexAtom.
    let unrelatedShellEvals = 0;
    let targetShellEvals = 0;
    let unrelatedProjectListEvals = 0;
    let childInputsEvals = 0;

    const targetShellAtom = shells.threadShellAtom({ environmentId, threadId: streamingThread.id });
    unmounts.push(
      registry.subscribe(targetShellAtom, () => {
        targetShellEvals += 1;
      }),
    );

    const unrelatedShellAtoms = Array.from({ length: 50 }, (_, i) =>
      shells.threadShellAtom({ environmentId, threadId: ThreadId.make(`thread-${i + 2}`) }),
    );
    for (const atom of unrelatedShellAtoms) {
      const observer = Atom.make((get) => {
        unrelatedShellEvals += 1;
        return get(atom);
      });
      unmounts.push(registry.mount(observer));
    }

    const unrelatedProjectAtom = shells.threadShellsForProjectRefsAtom([
      { environmentId, projectId: otherProjectId },
    ]);
    const unrelatedProjectObserver = Atom.make((get) => {
      unrelatedProjectListEvals += 1;
      return get(unrelatedProjectAtom);
    });
    unmounts.push(registry.mount(unrelatedProjectObserver));

    const childInputsAtom = shells.childThreadInputsAtom({
      environmentId,
      threadId: ThreadId.make("thread-2"),
    });
    const childInputsObserver = Atom.make((get) => {
      childInputsEvals += 1;
      return get(childInputsAtom);
    });
    unmounts.push(registry.mount(childInputsObserver));

    unmounts.push(
      registry.mount(shells.threadShellsAtom),
      registry.mount(shells.quietThreadShellsAtom),
      registry.mount(shells.navigationThreadShellsAtom),
      registry.mount(shells.environmentThreadIndexAtom(environmentId)),
    );

    try {
      const initialQuiet = registry.get(shells.quietThreadShellsAtom);
      const initialNav = registry.get(shells.navigationThreadShellsAtom);
      const initialList = registry.get(shells.threadShellsAtom);
      const initialIndex = registry.get(shells.environmentThreadIndexAtom(environmentId));
      const initialUnrelatedProject = registry.get(unrelatedProjectAtom);
      expect(initialList).toHaveLength(515);
      expect(registry.get(childInputsAtom)).toHaveLength(1);

      // Reset all counters after initial mount.
      unrelatedIdReads = 0;
      unrelatedShellEvals = 0;
      targetShellEvals = 0;
      unrelatedProjectListEvals = 0;
      childInputsEvals = 0;

      let prevSteadyThreads = registry.get(steady.snapshotAtom(environmentId))!.threads;
      for (let tick = 1; tick <= 50; tick += 1) {
        rawSnapshot = applyShellStreamEvent(rawSnapshot, {
          kind: "thread.patched",
          sequence: 10 + tick,
          location: "active",
          threadId: streamingThread.id,
          patch: {
            itemCount: 1 + tick,
            visibleItemCount: 1 + tick,
            updatedAt: at(tick),
          },
        });
        registry.set(
          shellStateAtom,
          AsyncResult.success<EnvironmentShellState>({
            ...EMPTY_SHELL_STATE,
            status: "live",
            generation: 1,
            snapshot: Option.some(rawSnapshot),
            removedAt,
          }),
        );
        const nextSteadyThreads = registry.get(steady.snapshotAtom(environmentId))!.threads;
        expect(getThreadShellSingleReplacement(prevSteadyThreads, nextSteadyThreads)?.index).toBe(
          0,
        );
        prevSteadyThreads = nextSteadyThreads;
      }

      // 0 unrelated row reads or evaluations across all 50 streaming ticks!
      expect(unrelatedIdReads).toBe(0);
      expect(unrelatedShellEvals).toBe(0);
      expect(unrelatedProjectListEvals).toBe(0);
      expect(childInputsEvals).toBe(0);
      expect(targetShellEvals).toBe(50);

      // Streaming row updated live, quiet/nav lists stayed stable, unrelated entries kept identity.
      expect(registry.get(targetShellAtom)?.itemCount).toBe(51);
      expect(registry.get(shells.quietThreadShellsAtom)).toBe(initialQuiet);
      expect(registry.get(shells.navigationThreadShellsAtom)).toBe(initialNav);
      expect(registry.get(unrelatedProjectAtom)).toBe(initialUnrelatedProject);
      expect(registry.get(shells.threadShellsAtom)[0]?.itemCount).toBe(51);
      expect(registry.get(shells.threadShellsAtom)[2]).toBe(initialList[2]);

      // Overlay thread index exposes live thread-0 while keeping the initial snapshot immutable.
      const latestIndex = registry.get(shells.environmentThreadIndexAtom(environmentId));
      expect(latestIndex.size).toBe(515);
      expect(latestIndex.get(streamingThread.id)?.itemCount).toBe(51);
      expect(initialIndex.get(streamingThread.id)?.itemCount).toBe(1);
    } finally {
      for (const unmount of unmounts) unmount();
      registry.dispose();
    }
  });
});
