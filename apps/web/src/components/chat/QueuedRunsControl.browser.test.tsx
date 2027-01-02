import { RegistryContext } from "@effect/atom-react";
import {
  createEnvironmentThreadDetailAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
} from "@cheche/client-runtime/state/threads";
import { RunId } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { createRef, Profiler, type ComponentProps, type ReactNode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { act, render as renderUi } from "../../../test/render";
import { environmentCatalog } from "../../connection/catalog";
import { environmentPresentations } from "../../state/presentation";
import { environmentSession } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { makeStreamingTimelineFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

const baseProps = {
  canOperateThread: true,
  environmentId: "environment:test" as never,
  optimisticMessages: [],
  threadId: "thread:test" as never,
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

function setup(workflow: unknown) {
  const threadState = Atom.make<AsyncResult.AsyncResult<EnvironmentThreadState>>(
    AsyncResult.success({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some(makeThreadProjectionFixture()),
    }),
  ).pipe(Atom.keepAlive);
  // Real thread detail atoms fed by one state atom the test writes.
  const details = createEnvironmentThreadDetailAtoms(() => threadState);
  const workflowRef = { current: workflow };
  const workflowAtom = Atom.make(() => workflowRef.current);
  const stack = new DisposableStack();
  stack.use(
    vi
      .spyOn(environmentCatalog, "catalogValueAtom", "get")
      .mockReturnValue(
        Atom.make({ isReady: true, entries: new Map(), networkStatus: "online" }) as never,
      ),
  );
  stack.use(
    vi
      .spyOn(environmentPresentations, "presentationAtom")
      .mockReturnValue(Atom.make(null) as never),
  );
  stack.use(
    vi
      .spyOn(environmentSession, "preparedConnectionValueAtom")
      .mockReturnValue(Atom.make(Option.none()) as never),
  );
  stack.use(
    vi
      .spyOn(environmentSession, "sessionStateAtom")
      .mockReturnValue(Atom.make(AsyncResult.initial()) as never),
  );
  stack.use(
    vi
      .spyOn(environmentThreadDetails, "quietThreadAtom")
      .mockImplementation((ref) => details.quietThreadAtom(ref)),
  );
  stack.use(
    vi
      .spyOn(environmentThreadDetails, "queueWorkflowAtom")
      .mockImplementation(() => workflowAtom as never),
  );
  return {
    threadState,
    setWorkflow: (next: unknown) => {
      workflowRef.current = next;
    },
    [Symbol.dispose]: () => stack.dispose(),
  };
}

async function renderQueue(
  fixture: ReturnType<typeof setup>,
  props: Partial<ComponentProps<typeof QueuedRunsControl>> = {},
) {
  await using stack = new AsyncDisposableStack();
  const registry = AtomRegistry.make();
  stack.defer(() => registry.dispose());
  const wrap = (children: ReactNode) => (
    <RegistryContext.Provider value={registry}>{children}</RegistryContext.Provider>
  );
  const screen = stack.use(await renderUi(wrap(<QueuedRunsControl {...baseProps} {...props} />)));
  const resources = stack.move();
  return {
    ...screen,
    registry,
    rerender: (children: ReactNode) => screen.rerender(wrap(children)),
    [Symbol.asyncDispose]: () => resources.disposeAsync(),
  };
}

it("does not re-render while assistant text streams into the thread", async () => {
  using fixture = setup({
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: "run:queued", userMessageId: "message:queued" },
        text: "Run the tests next",
        attachments: [],
      },
    ],
  });
  const base = makeThreadProjectionFixture();
  // Each delta replaces only the streaming reply; every other item keeps its identity.
  const timeline = makeStreamingTimelineFixture().visibleTurnItems;
  const thread = (text: string, done = false) => {
    const items = timeline.map((entry) =>
      entry.item.type === "assistant_message" && entry.item.streaming
        ? {
            ...entry,
            item: done
              ? { ...entry.item, text, streaming: false, status: "completed" as const }
              : { ...entry.item, text },
          }
        : entry,
    );
    return AsyncResult.success<EnvironmentThreadState>({
      ...EMPTY_ENVIRONMENT_THREAD_STATE,
      data: Option.some({
        ...base,
        turnItems: items.map(({ item }) => item),
        visibleTurnItems: items,
      }),
    });
  };
  const registry = AtomRegistry.make();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  registry.set(fixture.threadState, thread("Hel"));
  let renders = 0;
  await using _screen = await renderUi(
    <RegistryContext.Provider value={registry}>
      <Profiler id="queue" onRender={() => (renders += 1)}>
        <QueuedRunsControl {...baseProps} />
      </Profiler>
    </RegistryContext.Provider>,
  );
  await expect.element(page.getByText("Run the tests next", { exact: true })).toBeVisible();
  const settled = renders;

  await act(() => registry.set(fixture.threadState, thread("Hello")));
  await act(() => registry.set(fixture.threadState, thread("Hello there")));
  expect(renders).toBe(settled);

  await act(() => registry.set(fixture.threadState, thread("Hello there", true)));
  expect(renders).toBeGreaterThan(settled);
});

it("keeps the send shortcut without sending while editing the first queued message", async () => {
  const firstRunId = RunId.make("run:first");
  const secondRunId = RunId.make("run:second");
  using fixture = setup({
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: firstRunId, userMessageId: "message:first" },
        text: "First follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
      {
        run: { id: secondRunId, userMessageId: "message:second" },
        text: "Second follow up",
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  });
  using promote = vi
    .spyOn(threadEnvironment.promoteQueuedRun, "run")
    .mockReturnValue(Effect.void as never);
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue(fixture, { ref, editingRunId: firstRunId });

  await expect.element(page.getByText("First follow up", { exact: true })).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(true);
  expect(promote).not.toHaveBeenCalled();

  await screen.rerender(<QueuedRunsControl {...baseProps} ref={ref} editingRunId={secondRunId} />);
  await act(async () => {
    expect(ref.current?.steerNext(false)).toBe(true);
  });
  expect(promote).toHaveBeenCalledTimes(1);
  const moveDown = page.getByRole("button", { name: "Move down" });
  await expect.element(moveDown).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(moveDown).not.toBeInTheDocument();
});

it("sends the confirmed queue into the running turn once, in order, and locks individual actions", async () => {
  const queuedRunIds = [RunId.make("run:second"), RunId.make("run:first")];
  using fixture = setup({
    activeRun: { id: "run:active", threadId: baseProps.threadId },
    canPromoteToSteer: true,
    canSendAllQueued: true,
    queuedRuns: queuedRunIds.map((id) => ({
      run: { id, userMessageId: id },
      text: id,
      attachments: [],
      stopBlocksPromotion: false,
    })),
  });
  const done = Promise.withResolvers<void>();
  using send = vi
    .spyOn(threadEnvironment.sendAllQueued, "run")
    .mockImplementation(() => Effect.promise(() => done.promise) as never);
  await using screen = await renderQueue(fixture, { editingRunId: queuedRunIds[0]! });
  const all = screen.getByRole("button", { name: "Send all" });
  await expect.element(all).not.toBeInTheDocument();
  await screen.rerender(<QueuedRunsControl {...baseProps} />);
  await all.click();
  await expect.element(all).toBeDisabled();
  await expect.element(screen.getByRole("button", { name: "Send now" }).first()).toBeDisabled();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1]).toEqual({
    environmentId: baseProps.environmentId,
    input: {
      threadId: baseProps.threadId,
      commandId: expect.any(String),
      targetRunId: "run:active",
      queuedRunIds,
    },
  });
  await act(async () => done.resolve(undefined));
  await expect.element(all).toBeEnabled();
  await screen.rerender(<QueuedRunsControl {...baseProps} canOperateThread={false} />);
  await expect.element(all).not.toBeInTheDocument();
});

it("keeps queue actions independent across unkeyed thread switches while a send is in flight", async () => {
  const threadARun = RunId.make("run:thread-a");
  const threadBRun = RunId.make("run:thread-b");
  const workflowFor = (runId: RunId, text: string) => ({
    activeRun: { id: "run:active" },
    canPromoteToSteer: true,
    queuedRuns: [
      {
        run: { id: runId, userMessageId: `message:${runId}` },
        text,
        attachments: [],
        stopBlocksPromotion: false,
      },
    ],
  });
  const threadADone = Promise.withResolvers<void>();
  const threadBDone = Promise.withResolvers<void>();
  const calls: unknown[] = [];
  using _promote = vi
    .spyOn(threadEnvironment.promoteQueuedRun, "run")
    .mockImplementation((_registry, value) => {
      calls.push(value);
      return Effect.promise(() =>
        calls.length === 1 ? threadADone.promise : threadBDone.promise,
      ) as never;
    });
  using fixture = setup(workflowFor(threadARun, "Queued on A"));
  const ref = createRef<QueuedRunsControlHandle>();
  await using screen = await renderQueue(fixture, { ref, threadId: "thread:a" as never });

  // Start sending Thread A's queued message (stays in flight across reconnect/slow RPC).
  await page.getByRole("button", { name: /Send now/ }).click();
  await vi.waitFor(() => expect(calls).toHaveLength(1));

  // Switch the unkeyed control to Thread B: Thread B's controls must be usable immediately.
  fixture.setWorkflow(workflowFor(threadBRun, "Queued on B"));
  await screen.rerender(
    <QueuedRunsControl {...baseProps} ref={ref} threadId={"thread:b" as never} />,
  );
  const sendNowB = page.getByRole("button", { name: /Send now/ });
  await expect.element(sendNowB).toBeEnabled();
  await sendNowB.click();
  await vi.waitFor(() => expect(calls).toHaveLength(2));

  // Thread A finishing must not unlock Thread B while Thread B's own send is still in flight.
  await act(async () => {
    threadADone.resolve(undefined);
    await Promise.resolve();
  });
  await expect.element(sendNowB).toBeDisabled();

  await act(async () => {
    threadBDone.resolve(undefined);
    await Promise.resolve();
  });
  await expect.element(sendNowB).toBeEnabled();
});
