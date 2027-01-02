import { scopedThreadKey, scopeThreadRef } from "@cheche/client-runtime/environment";
import type { EnvironmentThreadShell } from "@cheche/client-runtime/state/shell";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ThreadId,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { environmentSession } from "../../state/session";
import { vcsEnvironment } from "../../state/vcs";
import { useThreadLifecycle } from "./useThreadLifecycle";

const environmentId = EnvironmentId.make("environment:test");

const allowedSession = Atom.make(
  AsyncResult.success({
    authenticated: true,
    scopes: [AuthOrchestrationOperateScope, AuthSourceControlWriteScope],
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "che_session",
    },
  }),
);

function setup(childThreadInputs: EnvironmentThreadShell[] = []) {
  const stack = new DisposableStack();
  stack.use(
    vi.spyOn(environmentSession, "sessionStateAtom").mockReturnValue(allowedSession as never),
  );
  stack.use(
    vi
      .spyOn(environmentThreadShells, "childThreadInputsAtom")
      .mockReturnValue(Atom.make(childThreadInputs)),
  );
  return { [Symbol.dispose]: () => stack.dispose() };
}

function threadInput(threadId: string, branch: string) {
  const ref = scopeThreadRef(environmentId, ThreadId.make(threadId));
  const thread = { id: ref.threadId, environmentId, branch, worktreePath: null };
  return {
    routeThreadKey: scopedThreadKey(ref),
    activeThread: thread as never,
    activeThreadId: ref.threadId,
    activeThreadRef: ref,
    threadDetailRef: ref,
    activeThreadKey: scopedThreadKey(ref),
    localCheckoutBranchMismatch: { threadBranch: branch, currentBranch: "main" },
  };
}

type ThreadInput = ReturnType<typeof threadInput>;
type Shortcuts = ReturnType<typeof useThreadLifecycle>["shortcuts"];

function RestoreBranchHarness(props: {
  readonly thread: ThreadInput;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly refreshGitStatus: () => void;
  readonly focusComposer: () => void;
  readonly shell?: EnvironmentThreadShell;
  readonly onShortcuts?: (shortcuts: Shortcuts) => void;
  readonly resetLocalDispatch?: () => void;
  readonly setThreadError?: (threadId: ThreadId | null, error: string | null) => void;
}) {
  const lifecycle = useThreadLifecycle({
    ...props.thread,
    environmentId,
    currentRouteThreadKeyRef: props.currentRouteThreadKeyRef,
    canOperateThread: true,
    clientSettingsHydrated: true,
    activeThreadShell: props.shell ?? null,
    threadDriver: null,
    limitRecoveryHoldsSnooze: false,
    activeLatestRun: null as never,
    activeProjectCwd: "/repo",
    serverConfig: props.shell ? ({} as never) : null,
    runtimeMode: "full-access" as never,
    isWorking: false,
    runIsLive: false,
    pendingBackgroundTasks: [{ taskId: "background-command", kind: "command" }] as never,
    turnItems: [],
    activePendingApproval: null as never,
    activePendingUserInput: null as never,
    gitStatusQuery: { refresh: props.refreshGitStatus },
    nowMinute: "",
    composerRef: {
      current: {
        focusAtEnd: props.focusComposer,
        getSendContext: () => ({ providerAvailable: true, selectedModelSelection: null }),
      },
    } as never,
    composerDraftTarget: { kind: "thread", ref: props.thread.activeThreadRef } as never,
    sendInFlightRef: { current: false },
    setOptimisticUserMessages: () => undefined,
    setThreadError: props.setThreadError ?? (() => undefined),
    clearUsageLimitsFor: () => undefined,
    beginLocalDispatch: () => undefined,
    resetLocalDispatch: props.resetLocalDispatch ?? (() => undefined),
    scrollToEnd: () => undefined,
    persistThreadSettingsForNextTurn: async () => ({ _tag: "Success", value: undefined }) as never,
  });
  props.onShortcuts?.(lifecycle.shortcuts);
  return (
    <>
      {lifecycle.childInputNow?.description}
      {lifecycle.childInputNow?.actions}
      {lifecycle.workNow?.actions}
      <button
        type="button"
        disabled={lifecycle.isRestoringThreadBranch}
        onClick={lifecycle.handleSwitchCheckoutToThreadStable}
      >
        {lifecycle.isRestoringThreadBranch ? "Restoring..." : "Restore branch"}
      </button>
      <button
        type="button"
        onClick={() => void lifecycle.sendStandaloneCommand("/goal clear", "Failed")}
      >
        Clear goal
      </button>
    </>
  );
}

it("opens a remote child in its environment", async () => {
  const childEnvironmentId = EnvironmentId.make("remote");
  using _fixture = setup([
    {
      id: ThreadId.make("child"),
      environmentId: childEnvironmentId,
      title: "Child",
      hasPendingApprovals: true,
      lineage: { sideChat: false },
    } as EnvironmentThreadShell,
  ]);
  const parent = threadInput("parent", "main");
  await using screen = await render(
    <RestoreBranchHarness
      thread={parent}
      currentRouteThreadKeyRef={{ current: parent.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
    />,
    { router: "/environment:test/parent" },
  );
  await screen.getByRole("button", { name: "Open approval", exact: true }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(
      `/${encodeURIComponent(childEnvironmentId)}/child`,
    ),
  );
});

it.each(["a", "b"] as const)(
  "isolates restore completion and queued focus for %s",
  async (first) => {
    using _fixture = setup();
    const completions: Array<(refName: string) => void> = [];
    using switchRef = vi
      .spyOn(vcsEnvironment.switchRef, "run")
      .mockImplementation(
        () =>
          Effect.promise(() => new Promise<string>((resolve) => completions.push(resolve))).pipe(
            Effect.map((refName) => ({ refName })),
          ) as never,
      );
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const refreshGitStatus = vi.fn();
    const focusComposer = vi.fn();
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={refreshGitStatus}
        focusComposer={focusComposer}
      />
    );
    await using screen = await render(harness(threadA));
    const focusFrames: FrameRequestCallback[] = [];
    using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      focusFrames.push(callback);
      return 0;
    });

    await page.getByRole("button", { name: "Restore branch" }).click();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();

    // ChatView stays mounted across server threads, so the hook sees thread B in place.
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    await page.getByRole("button", { name: "Restore branch" }).click();
    expect(switchRef.mock.calls.at(-1)?.[1]).toEqual(
      expect.objectContaining({ input: { cwd: "/repo", refName: "feature-b" } }),
    );

    // Back on thread A, its own restore is still pending, so it can't start a second one.
    currentRouteThreadKeyRef.current = threadA.routeThreadKey;
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    currentRouteThreadKeyRef.current = threadB.routeThreadKey;
    await screen.rerender(harness(threadB));

    const completed = first === "a" ? threadA : threadB;
    const pending = first === "a" ? threadB : threadA;
    currentRouteThreadKeyRef.current = pending.routeThreadKey;
    await screen.rerender(harness(pending));
    completions[first === "a" ? 0 : 1]!(completed.localCheckoutBranchMismatch.threadBranch);
    await vi.waitFor(() => expect(refreshGitStatus).toHaveBeenCalledOnce());
    expect(focusComposer).not.toHaveBeenCalled();
    await expect.element(page.getByRole("button", { name: "Restoring..." })).toBeDisabled();
    expect(switchRef).toHaveBeenCalledTimes(2);

    completions[first === "a" ? 1 : 0]!(pending.localCheckoutBranchMismatch.threadBranch);
    await expect.element(page.getByRole("button", { name: "Restore branch" })).toBeEnabled();
    expect(refreshGitStatus).toHaveBeenCalledTimes(2);
    expect(focusComposer).not.toHaveBeenCalled();
    expect(focusFrames).toHaveLength(1);
    focusFrames[0]!(0);
    expect(focusComposer).toHaveBeenCalledTimes(1);
  },
);

it.each(["Success", "Failure"] as const)(
  "keeps background stop requests per thread after %s",
  async (outcome) => {
    using _fixture = setup();
    const completions: Array<(ok: boolean) => void> = [];
    using interruptTurn = vi
      .spyOn(threadEnvironment.interruptTurn, "run")
      .mockImplementation(
        () =>
          Effect.promise(() => new Promise<boolean>((resolve) => completions.push(resolve))).pipe(
            Effect.flatMap((ok) =>
              ok ? Effect.void : Effect.fail(new Error("stop failed") as never),
            ),
          ) as never,
      );
    const threadA = threadInput("thread:a", "feature-a");
    const threadB = threadInput("thread:b", "feature-b");
    const currentRouteThreadKeyRef = { current: threadA.routeThreadKey };
    const harness = (thread: ThreadInput) => (
      <RestoreBranchHarness
        thread={thread}
        currentRouteThreadKeyRef={currentRouteThreadKeyRef}
        refreshGitStatus={() => undefined}
        focusComposer={() => undefined}
      />
    );
    await using screen = await render(harness(threadA));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    await screen.rerender(harness(threadB));
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await screen.rerender(harness(threadA));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    completions[0]!(outcome === "Success");
    if (outcome === "Success") {
      await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    } else {
      await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    }
    await screen.rerender(harness(threadB));
    await expect.element(page.getByRole("button", { name: "Stopping..." })).toBeDisabled();
    expect(interruptTurn).toHaveBeenCalledTimes(2);
    completions[1]!(true);
  },
);

it("a failed goal command resets the local send on its own thread", async () => {
  using _fixture = setup();
  const completion = Promise.withResolvers<void>();
  using _start = vi
    .spyOn(threadEnvironment.startTurn, "run")
    .mockImplementation(
      () =>
        Effect.promise(() => completion.promise).pipe(
          Effect.andThen(Effect.fail(new Error("clear failed") as never)),
        ) as never,
    );
  const resetLocalDispatch = vi.fn();
  const setThreadError = vi.fn();
  const threadA = threadInput("thread:a", "main");
  await using _screen = await render(
    <RestoreBranchHarness
      thread={threadA}
      currentRouteThreadKeyRef={{ current: threadA.routeThreadKey }}
      refreshGitStatus={() => undefined}
      focusComposer={() => undefined}
      resetLocalDispatch={resetLocalDispatch}
      setThreadError={setThreadError}
    />,
  );
  await page.getByRole("button", { name: "Clear goal" }).click();
  await vi.waitFor(() => expect(_start).toHaveBeenCalledTimes(1));
  completion.resolve();
  await vi.waitFor(() =>
    expect(setThreadError).toHaveBeenLastCalledWith(threadA.activeThreadId, "clear failed"),
  );
  expect(resetLocalDispatch).toHaveBeenCalledTimes(1);
});
