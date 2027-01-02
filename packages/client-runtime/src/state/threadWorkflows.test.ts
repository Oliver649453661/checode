import { describe, expect, it } from "vite-plus/test";
import { CommandId, RunId, type OrchestrationV2ThreadProjection } from "@cheche/contracts";

import {
  canForkProjectedAssistantItem,
  deriveThreadQueueWorkflowState,
  getUserQueuedThreadRuns,
  queuedRunMoves,
  resolveLatestMergeBackRun,
  sendAllQueuedInput,
  threadCanSteer,
  threadSupportsProviderHandoff,
} from "./threadWorkflows.ts";

const capabilities = (input?: {
  readonly queued?: boolean;
  readonly steer?: boolean;
  readonly restartSteer?: boolean;
  readonly interrupt?: boolean;
  readonly nativeFork?: boolean;
  readonly portableFork?: boolean;
}) =>
  ({
    turns: {
      supportsQueuedMessages: input?.queued ?? false,
      supportsActiveSteering: input?.steer ?? false,
      supportsSteeringByInterruptRestart: input?.restartSteer ?? false,
      supportsInterrupt: input?.interrupt ?? false,
    },
    threads: {
      canForkThread: input?.nativeFork ?? false,
      canForkFromTurn: input?.nativeFork ?? false,
    },
    identity: { nativeThreadIds: input?.nativeFork ? "strong" : "none" },
    context: { supportsFullThreadHandoff: input?.portableFork ?? false },
  }) as never;

const projection = (input: Record<string, unknown>): OrchestrationV2ThreadProjection =>
  ({
    thread: { id: "thread", activeProviderThreadId: null },
    runs: [],
    messages: [],
    turnItems: [],
    providerTurns: [],
    providerThreads: [],
    providerSessions: [],
    ...input,
  }) as unknown as OrchestrationV2ThreadProjection;

const activeSessionGraph = (caps: Parameters<typeof capabilities>[0], turnStatus = "running") => ({
  thread: { id: "thread", activeProviderThreadId: "provider-thread" },
  providerTurns: [{ id: "provider-turn-active", runAttemptId: "attempt", status: turnStatus }],
  providerThreads: [{ id: "provider-thread", appThreadId: "thread", providerSessionId: "session" }],
  providerSessions: [{ id: "session", status: "running", capabilities: capabilities(caps) }],
});

describe("thread workflows", () => {
  it("sends a queue snapshot in delivery order only to a compatible live turn", () => {
    const modelSelection = { instanceId: "codex", model: "test" };
    const base = projection({
      ...activeSessionGraph({ steer: true }),
      thread: { id: "thread", activeProviderThreadId: "provider-thread", modelSelection },
      runs: [
        {
          id: "active",
          status: "running",
          providerThreadId: "provider-thread",
          activeAttemptId: "attempt",
          ordinal: 1,
          threadId: "thread",
          modelSelection,
        },
        {
          id: "later",
          status: "queued",
          userMessageId: "two",
          queuePosition: 2,
          ordinal: 2,
          modelSelection,
        },
        {
          id: "first",
          status: "queued",
          userMessageId: "one",
          queuePosition: 1,
          ordinal: 3,
          modelSelection,
        },
      ],
      messages: ["one", "two"].map((id) => ({ id, createdBy: "user", text: id, attachments: [] })),
    });
    const id = CommandId.make("all");
    const batch = (p: OrchestrationV2ThreadProjection) =>
      sendAllQueuedInput(deriveThreadQueueWorkflowState(p), id);
    expect(batch(base)).toEqual({
      commandId: id,
      threadId: "thread",
      targetRunId: "active",
      queuedRunIds: ["first", "later"],
    });
    expect(batch({ ...base, providerTurns: [] })).toBeNull();

    const differentModel = { ...base.thread.modelSelection, model: "new-pick" };
    const switched = { ...base, thread: { ...base.thread, modelSelection: differentModel } };
    expect(deriveThreadQueueWorkflowState(switched).canSendAllQueued).toBe(false);
    expect(batch(switched)).toBeNull();

    const queuedOnAnotherModel = {
      ...base,
      runs: base.runs.map((run) =>
        run.status === "queued" ? { ...run, modelSelection: differentModel } : run,
      ),
    } as OrchestrationV2ThreadProjection;
    expect(batch(queuedOnAnotherModel)).toBeNull();
    expect(
      batch({
        ...queuedOnAnotherModel,
        messages: base.messages.map((message) => ({ ...message, followsThreadSelection: true })),
      } as OrchestrationV2ThreadProjection),
    ).toEqual(batch(base));
    expect(
      batch({
        ...base,
        messages: base.messages.map((m) => ({ ...m, text: "/compact" })),
      } as OrchestrationV2ThreadProjection),
    ).toBeNull();
    expect(
      batch({
        ...base,
        runs: base.runs.map((run) => ({ ...run, queueHeld: true })),
      } as OrchestrationV2ThreadProjection),
    ).toBeNull();
  });

  it("tracks reordered runs, late messages, automatic holds and immutable run replacements", () => {
    const base = projection({
      runs: [
        { id: "early", status: "queued", ordinal: 1, queuePosition: 2, userMessageId: "a" },
        {
          id: "auto",
          status: "queued",
          ordinal: 2,
          userMessageId: "n",
          queueHeld: true,
          queueHoldReason: "restart",
        },
        { id: "late", status: "queued", ordinal: 3, queuePosition: 1, userMessageId: "b" },
        { id: "completion", status: "queued", ordinal: 4, userMessageId: "c" },
      ],
      messages: [
        { id: "n", text: "Background", notification: {} },
        { id: "a", text: "Earlier" },
        { id: "c", text: "Completion", delegatedCompletion: {} },
      ],
    });
    expect(getUserQueuedThreadRuns(base).map((run) => run.id)).toEqual(["early", "late"]);
    const initial = deriveThreadQueueWorkflowState(base);
    expect(initial.holdReason).toBe("restart");
    expect(initial.queuedRuns.map((row) => row.text)).toEqual(["Queued message", "Earlier"]);

    const received = {
      ...base,
      messages: [
        ...base.messages,
        { id: "b", text: "Arrived", context: { guest: { text: "Guest" } } },
      ],
    } as OrchestrationV2ThreadProjection;
    expect(deriveThreadQueueWorkflowState(received).queuedRuns.map((row) => row.text)).toEqual([
      "Guest",
      "Earlier",
    ]);

    const current = deriveThreadQueueWorkflowState({
      ...received,
      runs: received.runs.slice(0, 1),
    });
    expect(current.isHeld).toBe(false);
    expect(current.queuedRuns.map((row) => row.text)).toEqual(["Earlier"]);
    expect(deriveThreadQueueWorkflowState(base)).toEqual(initial);
  });

  it.each([
    ["queue only", { queued: true }, false, false, false],
    ["session still attaching", undefined, false, false, true],
    ["native steering", { steer: true }, false, false, true],
    ["interrupt and restart", { interrupt: true, restartSteer: true }, false, false, true],
    ["explicit compaction", { steer: true }, true, false, false],
    ["a run Stop has reached", { steer: true }, false, true, false],
  ] as const)(
    "gates composer steering for %s",
    (_, turns, compactCommandIsActive, stopRequested, expected) => {
      const p = projection({
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        runs: [{ id: "active", status: "running", providerThreadId: "provider-thread" }],
        providerThreads: [{ id: "provider-thread", providerSessionId: "session" }],
        providerSessions: [
          ...(turns === undefined
            ? []
            : [{ id: "session", status: "running", capabilities: capabilities(turns) }]),
          { id: "other", status: "ready", capabilities: capabilities({ steer: true }) },
        ],
        turnItems: stopRequested ? [{ runId: "active", type: "run_interrupt_request" }] : [],
      });
      expect(
        threadCanSteer(p, {
          compactCommandIsActive,
          compactionRunning: false,
          activeRunId: p.runs[0]!.id,
        }),
      ).toBe(expected);
    },
  );

  it("allows a completed thread to switch providers after its session detaches", () => {
    const base = projection({
      thread: {
        id: "thread",
        activeProviderThreadId: "provider-thread",
        modelSelection: { instanceId: "cursor", model: "grok-4.7" },
      },
      runs: [{ id: "run", status: "completed" }],
      providerThreads: [
        {
          id: "provider-thread",
          appThreadId: "thread",
          providerInstanceId: "cursor",
          providerSessionId: "detached-session",
          nativeThreadRef: { driver: "cursor", nativeId: "agent-123", strength: "strong" },
        },
      ],
    });
    expect(threadSupportsProviderHandoff(base)).toBe(true);
    expect(
      threadSupportsProviderHandoff({ ...base, runs: [{ ...base.runs[0]!, status: "running" }] }),
    ).toBe(false);
    expect(
      threadSupportsProviderHandoff({
        ...base,
        providerThreads: [{ ...base.providerThreads[0]!, nativeThreadRef: null }],
      }),
    ).toBe(true);
    expect(threadSupportsProviderHandoff({ ...base, providerThreads: [] })).toBe(false);
  });

  it("sorts queued messages with attachments and gates promotion from capabilities", () => {
    const state = deriveThreadQueueWorkflowState(
      projection({
        ...activeSessionGraph({ queued: true, interrupt: true, restartSteer: true }),
        runs: [
          {
            id: "active",
            status: "running",
            providerThreadId: "provider-thread",
            activeAttemptId: "attempt",
            ordinal: 1,
          },
          { id: "later", status: "queued", userMessageId: "message-later", ordinal: 3 },
          {
            id: "first",
            status: "queued",
            userMessageId: "message-first",
            ordinal: 2,
            queuePosition: 1,
          },
        ],
        messages: [
          {
            id: "message-first",
            text: "First",
            attachments: [
              {
                type: "image",
                id: "attachment-first",
                name: "first.png",
                mimeType: "image/png",
                sizeBytes: 64,
              },
            ],
          },
          { id: "message-later", text: "Later" },
        ],
      }),
    );
    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["first", "First"],
      ["later", "Later"],
    ]);
    expect(state.queuedRuns.map(({ attachments }) => attachments.map(({ id }) => id))).toEqual([
      ["attachment-first"],
      [],
    ]);
    expect(state.activeRun?.id).toBe("active");
    expect(state.canPromoteToSteer).toBe(true);
    expect(state.canSendNow).toBe(false);
  });

  it.each([false, true] as const)(
    "gates promoting a queued message when stopRequested=%s",
    (stopped) => {
      const state = deriveThreadQueueWorkflowState(
        projection({
          ...activeSessionGraph({ steer: true }),
          runs: [
            {
              id: "active",
              ordinal: 1,
              status: "running",
              userMessageId: "first",
              activeAttemptId: "attempt",
            },
            { id: "queued", ordinal: 2, status: "queued", userMessageId: "second" },
          ],
          messages: [
            { id: "first", text: "First" },
            { id: "second", text: "Follow up", attachments: [] },
          ],
          turnItems: stopped ? [{ runId: "active", type: "run_interrupt_request" }] : [],
        }),
      );
      expect(state.canPromoteToSteer).toBe(true);
      expect(
        state.queuedRuns.map(({ run, stopBlocksPromotion }) => [run.id, stopBlocksPromotion]),
      ).toEqual([["queued", stopped]]);
    },
  );

  it("allows sending a held message after a completed turn, not while running", () => {
    const held = deriveThreadQueueWorkflowState(
      projection({
        runs: [
          { id: "previous", status: "completed", ordinal: 1 },
          { id: "queued", status: "queued", userMessageId: "message", ordinal: 2, queueHeld: true },
        ],
        messages: [{ id: "message", text: "Send this" }],
      }),
    );
    expect(held.canSendNow).toBe(true);
    expect(held.canPromoteToSteer).toBe(false);
    expect(held.isHeld).toBe(true);
    expect(
      deriveThreadQueueWorkflowState(
        projection({ runs: [{ id: "active", status: "running", ordinal: 1 }] }),
      ).canSendNow,
    ).toBe(false);
  });

  it("keeps held messages visible and clears the hold when they leave the queue", () => {
    for (const status of ["queued", "cancelled", "starting"] as const) {
      const state = deriveThreadQueueWorkflowState(
        projection({
          runs: [{ id: "held", status, userMessageId: "message", ordinal: 1, queueHeld: true }],
          messages: [{ id: "message", text: "Saved message" }],
        }),
      );
      expect(state.isHeld).toBe(status === "queued");
      expect(state.queuedRuns.map(({ text }) => text)).toEqual(
        status === "queued" ? ["Saved message"] : [],
      );
    }
  });

  it("removes only the promoted head from the visible queue", () => {
    const state = deriveThreadQueueWorkflowState(
      projection({
        thread: { id: "thread", activeProviderThreadId: "provider-thread" },
        runs: [
          {
            id: "promoted",
            status: "starting",
            userMessageId: "message-promoted",
            providerThreadId: "provider-thread",
            ordinal: 2,
            queuePosition: null,
          },
          {
            id: "still-queued",
            status: "queued",
            userMessageId: "message-still-queued",
            providerThreadId: "provider-thread",
            ordinal: 3,
            queuePosition: 2,
          },
        ],
        messages: [
          { id: "message-promoted", text: "Run now" },
          { id: "message-still-queued", text: "Wait longer" },
        ],
      }),
    );
    expect(state.activeRun?.id).toBe("promoted");
    expect(state.queuedRuns.map(({ run, text }) => [run.id, text])).toEqual([
      ["still-queued", "Wait longer"],
    ]);
  });

  it.each(["preparing", "waiting"] as const)(
    "defers steering during setup and blocks it while waiting (%s)",
    (status) => {
      const state = deriveThreadQueueWorkflowState(
        projection({
          ...activeSessionGraph(
            { queued: true, steer: true },
            status === "waiting" ? "completed" : "starting",
          ),
          runs: [
            {
              id: "active",
              status,
              providerThreadId: "provider-thread",
              activeAttemptId: "attempt",
              ordinal: 1,
            },
            { id: "queued", status: "queued", userMessageId: "message", ordinal: 2 },
          ],
          messages: [{ id: "message", text: "Queued" }],
        }),
      );
      expect(state.canPromoteToSteer).toBe(status !== "waiting");
    },
  );

  it("allows native, portable, and capability-unknown exact-run forks", () => {
    const projectedItem = {
      item: { type: "assistant_message", runId: "run", status: "completed" },
    } as never;
    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ nativeFork: true }),
      }),
    ).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem,
        capabilities: capabilities({ portableFork: true }),
      }),
    ).toBe(true);
    expect(canForkProjectedAssistantItem({ projectedItem })).toBe(true);
    expect(
      canForkProjectedAssistantItem({
        projectedItem: {
          item: { type: "assistant_message", runId: "run", status: "running" },
        } as never,
      }),
    ).toBe(false);
  });

  it("merges the newest provider-finished run while waiting, not while a newer run is running", () => {
    expect(
      resolveLatestMergeBackRun({
        runs: [
          { id: "newest-queued", status: "queued", ordinal: 3 },
          { id: "older-completed", status: "completed", ordinal: 1 },
          { id: "newest-finished", status: "waiting", ordinal: 2 },
        ],
      } as never)?.id,
    ).toBe("newest-finished");
    expect(
      resolveLatestMergeBackRun({
        runs: [
          { id: "older-completed", status: "completed", ordinal: 1 },
          { id: "newer-active", status: "running", ordinal: 2 },
        ],
      } as never),
    ).toBeNull();
  });

  it("resolves queued run reorder targets for move up and move down", () => {
    const a = RunId.make("run-a");
    const b = RunId.make("run-b");
    const c = RunId.make("run-c");
    const queued = [a, b, c].map((id) => ({ run: { id } }));
    const targets = (index: number) =>
      queuedRunMoves(queued, index).map((move) => move.beforeRunId);
    expect(targets(0)).toEqual([undefined, c]);
    expect(targets(1)).toEqual([a, null]);
    expect(targets(2)).toEqual([b, undefined]);
    expect(targets(-1)).toEqual([]);
    expect(queuedRunMoves(queued.slice(0, 1), 0)).toEqual([]);
  });
});
