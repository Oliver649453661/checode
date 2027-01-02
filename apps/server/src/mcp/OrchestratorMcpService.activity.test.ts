import {
  EnvironmentId,
  NodeId,
  type OrchestratorMcpThreadReadResult,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  SECRET_REQUEST_UNSAVED_NOTE,
  ThreadId,
  TurnItemId,
} from "@cheche/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";

import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";

const layerOrchestratorService = OrchestratorMcpService.layer.pipe(
  Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
  Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
  Layer.provide(
    Layer.mergeAll(
      ServerSettings.layerTest(),
      NodeCrypto.layer,
      ProviderAdapterRegistry.layerFromAdapters([]),
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(RemoteDelegation.RemoteDelegation)({}),
    ),
  ),
);
const layerRead = layerOrchestratorService.pipe(
  Layer.provide(
    Layer.merge(
      Layer.mock(SecretRequests.SecretRequests)({}),
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Effect.succeed({ tasks: [] }),
      }),
    ),
  ),
);
const layerSecrets = layerOrchestratorService.pipe(
  Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
);

const makeActivityReadLayer = (
  projection: OrchestrationV2ThreadProjection,
  getTimelinePage: ThreadManagementService.ThreadManagementService["Service"]["getTimelinePage"],
) =>
  layerRead.pipe(
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getTimelinePage,
        getThreadRecords: () => Effect.succeed(projection),
        getProjectThreadRecords: () => Effect.succeed(projection),
        getRunCount: () => Effect.succeed(projection.runs.length),
        getThreadShell: () =>
          Effect.succeed(projection.thread as unknown as OrchestrationV2ThreadShell),
      } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
    ),
  );

const environmentId = EnvironmentId.make("environment-mcp-orchestrator-detail");
const projectId = ProjectId.make("project-mcp-orchestrator-detail");
const parentThreadId = ThreadId.make("thread-mcp-orchestrator-parent");
const childThreadId = ThreadId.make("thread-mcp-orchestrator-child");
const activeRunId = RunId.make("run-mcp-active");
const cancelledRunId = RunId.make("run-mcp-cancelled");
const taskId = NodeId.make("node-mcp-task-1");
const now = DateTime.makeUnsafe("2026-08-04T12:00:00.000Z");

const customCodexInstanceId = ProviderInstanceId.make("codex-custom-workspace");
const parentInstanceId = ProviderInstanceId.make("codex");

const makeScope = (): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "provider-session-mcp-orchestrator-detail",
  thread: {
    threadId: parentThreadId,
    providerSessionId: "provider-session-mcp-orchestrator-detail",
    providerInstanceId: parentInstanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

function baseThread(input: {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}) {
  return {
    id: input.threadId,
    projectId,
    title: input.title,
    createdBy: "user" as const,
    creationSource: "mcp" as const,
    modelSelection: {
      instanceId: input.instanceId,
      model: input.model,
    },
    runtimeMode: "full-access" as const,
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    archivedAt: null,
    deletedAt: null,
    providerInstanceId: input.instanceId,
    createdAt: now,
    updatedAt: now,
  };
}

function makeRun(input: {
  readonly id: RunId;
  readonly ordinal: number;
  readonly status: "running" | "waiting" | "cancelled" | "queued" | "completed" | "failed";
  readonly instanceId?: ProviderInstanceId;
}) {
  return {
    id: input.id,
    ordinal: input.ordinal,
    status: input.status,
    modelSelection: {
      instanceId: input.instanceId ?? parentInstanceId,
      model: "gpt-5.4",
    },
    providerInstanceId: input.instanceId ?? parentInstanceId,
    requestedAt: now,
    startedAt: input.status === "cancelled" || input.status === "queued" ? null : now,
    completedAt: input.status === "cancelled" || input.status === "completed" ? now : null,
  };
}

const activeProjection = () =>
  ({
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [makeRun({ id: activeRunId, ordinal: 1, status: "running" })],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  }) as unknown as OrchestrationV2ThreadProjection;
it.effect(
  "readThread preserves caller access errors and matches shell status and latestRunId",
  () => {
    let callerUnavailable = false;
    let shellState: Pick<
      OrchestrationV2ThreadShell,
      "status" | "latestRunId" | "activeRunId" | "activityRunStatus"
    > = {
      status: "running",
      latestRunId: activeRunId,
      activeRunId,
      activityRunStatus: "running",
    };
    let pendingBackgroundTasks: OrchestrationV2ThreadShell["pendingBackgroundTasks"] = [
      {
        taskId: "task-subagent",
        kind: "subagent",
        parentTaskId: "task-parent",
        providerInstanceId: parentInstanceId,
        childThreadId,
      },
    ];
    const projection = {
      thread: {
        ...baseThread({
          threadId: parentThreadId,
          title: "Parent",
          instanceId: parentInstanceId,
          model: "gpt-5.4",
        }),
      },
      runs: [
        makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
        makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
      ],
      visibleTurnItems: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      contextTransfers: [],
      subagents: [],
      updatedAt: now,
    } as unknown as OrchestrationV2ThreadProjection;

    const layer = layerRead.pipe(
      Layer.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getTimelinePage: () =>
            Effect.succeed({ items: [], totalItems: 0, hasMore: false, hasEarlier: false }),
          getThreadRecords: (threadId) =>
            callerUnavailable
              ? Effect.fail(
                  new Orchestrator.OrchestratorProjectionError({
                    threadId,
                    cause: "Caller unavailable",
                  }),
                )
              : threadId === parentThreadId
                ? Effect.succeed(projection)
                : Effect.die(`unexpected thread ${threadId}`),
          getThreadShell: (threadId) =>
            callerUnavailable
              ? Effect.die("A failed caller read must not reach the target")
              : Effect.succeed(
                  threadId === parentThreadId
                    ? ({
                        ...projection.thread,
                        ...shellState,
                        pinnedAt: now,
                        blockedOnThreadWait: true,
                        pendingBackgroundTasks,
                      } as unknown as OrchestrationV2ThreadShell)
                    : null,
                ),
          getProjectThreadRecords: (input) =>
            input.threadId === parentThreadId
              ? Effect.succeed(projection)
              : Effect.die(`unexpected thread ${input.threadId}`),
          getRunCount: () => Effect.succeed(projection.runs.length),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
      ),
    );
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const result = yield* service.readThread(makeScope(), { threadId: parentThreadId });
      expect(result.thread.status).toBe("running");
      expect(result.thread.latestRunId).toBe(activeRunId);
      expect(result.thread.activeRunId).toBe(activeRunId);
      expect(result.thread.pinned).toBe(true);
      expect(result.thread.blockedOnThreadWait).toBe(true);
      expect(result.thread.pendingBackgroundTasks).toEqual([
        { taskId: "task-subagent", kind: "subagent", childThreadId },
      ]);
      Object.assign(projection, {
        runs: [
          makeRun({ id: activeRunId, ordinal: 1, status: "waiting" }),
          makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
        ],
      });
      shellState = {
        status: "waiting",
        latestRunId: activeRunId,
        activeRunId: null,
        activityRunStatus: "waiting",
      };
      const waitingRun = yield* service.readThread(makeScope(), { threadId: parentThreadId });
      expect(waitingRun.thread.status).toBe("waiting");
      expect(waitingRun.thread.latestRunId).toBe(activeRunId);
      expect(waitingRun.thread.activeRunId).toBe(activeRunId);

      Object.assign(projection, {
        runs: [
          makeRun({ id: activeRunId, ordinal: 1, status: "completed" }),
          makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" }),
        ],
      });
      shellState = {
        status: "completed",
        latestRunId: activeRunId,
        activeRunId: null,
        activityRunStatus: null,
      };
      const awaiting = yield* service.readThread(makeScope(), { threadId: parentThreadId });
      expect(awaiting.thread.status).toBe("waiting");
      expect(awaiting.thread.latestRunId).toBe(activeRunId);

      Object.assign(projection, {
        runs: [makeRun({ id: activeRunId, ordinal: 1, status: "failed" })],
      });
      shellState = {
        status: "failed",
        latestRunId: activeRunId,
        activeRunId: null,
        activityRunStatus: null,
      };
      const failed = yield* service.readThread(makeScope(), { threadId: parentThreadId });
      expect(failed.thread.status).toBe("failed");

      Object.assign(projection, {
        runs: [makeRun({ id: cancelledRunId, ordinal: 2, status: "cancelled" })],
      });
      shellState = {
        status: "completed",
        latestRunId: activeRunId,
        activeRunId: null,
        activityRunStatus: null,
      };
      // An unawaited command (a dev server) does not hold the thread once its turn ends.
      pendingBackgroundTasks = [{ taskId: "dev-server", kind: "command" }];
      const released = yield* service.readThread(makeScope(), {
        threadId: parentThreadId,
        runLimit: 1,
      });
      expect(released.thread.status).toBe("completed");
      expect(released.thread.latestRunId).toBe(activeRunId);

      callerUnavailable = true;
      const denied = yield* service
        .readThread({ ...makeScope(), capabilities: new Set() }, { threadId: parentThreadId })
        .pipe(Effect.flip);
      expect(denied.code).toBe("capability_denied");
      const missingCaller = yield* service
        .readThread(makeScope(), { threadId: parentThreadId })
        .pipe(Effect.flip);
      expect(missingCaller.code).toBe("orchestration_error");
    }).pipe(Effect.provide(layer));
  },
);

it.effect("readThread redacts webhook URLs and signature secrets from tool history", () => {
  const projection = activeProjection();
  const webhookToolItemId = TurnItemId.make("turn-item-mcp-webhook-tool");
  const webhookToken = "wJalrXUtnFEMI_K7MDENG-bPxRfiCYEXAMPLEKEY1234";
  const row = {
    position: 0,
    visibility: "visible",
    sourceThreadId: parentThreadId,
    sourceItemId: webhookToolItemId,
    item: {
      runId: activeRunId,
      status: "completed",
      updatedAt: now,
      type: "dynamic_tool",
      toolName: "schedule_task",
      input: {
        prompt: "Triage {{body.action}}",
        schedule: {
          type: "webhook",
          signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "", secret: "s3" },
        },
      },
      output: {
        webhookUrl: `https://relay.test/v1/hooks/0123456789abcdef/task-1/${webhookToken}`,
        path: `/api/hooks/task-1/${webhookToken}`,
      },
    },
  };
  const layer = makeActivityReadLayer(projection, () =>
    Effect.succeed({
      items: [row] as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
      totalItems: 1,
      hasMore: false,
      hasEarlier: false,
    }),
  );
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const webhookTool = yield* service.readThread(makeScope(), {
      threadId: parentThreadId,
      view: "activity",
      itemId: webhookToolItemId,
      maxCharsPerItem: 2_000,
    });
    const webhookToolText = webhookTool.items[0]?.text ?? "";
    expect(webhookToolText).toContain("/v1/hooks/0123456789abcdef/task-1/[withheld]");
    expect(webhookToolText).toContain("/api/hooks/task-1/[withheld]");
    expect(webhookToolText).not.toContain(webhookToken);
    expect(webhookToolText).not.toContain('"s3"');
  }).pipe(Effect.provide(layer));
});

it.effect("readThread returns the newest items that fit the response budget", () => {
  const projection = activeProjection();
  const rows = Array.from({ length: 100 }, (_, position) => ({
    position,
    visibility: "local",
    sourceThreadId: parentThreadId,
    sourceItemId: TurnItemId.make(`turn-item-mcp-long-${position}`),
    item: {
      type: "reasoning",
      runId: activeRunId,
      status: "completed",
      title: null,
      text: "x".repeat(1_500),
      updatedAt: now,
    },
  }));
  const layer = makeActivityReadLayer(projection, () =>
    Effect.succeed({
      items: rows as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
      totalItems: 3_000,
      hasMore: false,
      hasEarlier: true,
    }),
  );
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const read = {
      threadId: parentThreadId,
      view: "activity" as const,
      limit: 100,
      maxCharsPerItem: 1_500,
    };
    const result = yield* service.readThread(makeScope(), read);
    const fromStart = yield* service.readThread(makeScope(), { ...read, afterPosition: -1 });
    // Claude Code saves results over ~50k chars of this JSON to a file instead of showing them.
    expect(JSON.stringify(result).length).toBeLessThan(31_000);
    expect(result.items.length).toBeLessThan(100);
    expect(result.items.at(-1)?.position).toBe(99);
    expect(result.earlierPosition).toBe(result.items[0]?.position);
    expect(result.hasMore).toBe(false);
    expect(fromStart.items[0]?.position).toBe(0);
    expect(fromStart.hasMore).toBe(true);
    expect(fromStart.nextPosition).toBe(fromStart.items.at(-1)?.position);
  }).pipe(Effect.provide(layer));
});

it.effect(
  "readThread keeps an activity page within an MCP client's output limit and pages the rest",
  () => {
    const projection = activeProjection();
    const rows = Array.from({ length: 60 }, (_, position) => ({
      position,
      visibility: "visible",
      sourceThreadId: parentThreadId,
      sourceItemId: TurnItemId.make(`turn-item-mcp-reasoning-${position}`),
      item: {
        type: "reasoning",
        runId: activeRunId,
        status: "completed",
        // Command titles can carry a whole command.
        title: position === 1 ? "標".repeat(60_000) : null,
        text: position === 0 ? "😀a".repeat(30_000) : `${position} `.padEnd(3_000, "x"),
        updatedAt: now,
      },
    }));

    const layer = makeActivityReadLayer(projection, (_threadId, options) => {
      const after =
        options.itemId === undefined
          ? rows.filter((row) => row.position > (options.afterPosition ?? -1))
          : rows.filter((row) => row.sourceItemId === options.itemId);
      return Effect.succeed({
        items: after.slice(
          0,
          options.limit,
        ) as unknown as OrchestrationV2ThreadProjection["visibleTurnItems"],
        totalItems: rows.length,
        hasMore: after.length > options.limit,
        hasEarlier: false,
      });
    });
    return Effect.gen(function* () {
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      const positions: Array<number> = [];
      let afterPosition: number | undefined;
      for (let page = 0; page < rows.length; page++) {
        const result = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          limit: 100,
          maxCharsPerItem: 1_500,
          afterPosition: afterPosition ?? -1,
        });
        // Claude Code rejects MCP results over 25k tokens; CJK text is about a token per char.
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
        if (page === 0) expect(result.hasMore).toBe(true);
        positions.push(...result.items.map((item) => item.position));
        if (!result.hasMore) break;
        afterPosition = result.nextPosition ?? undefined;
      }
      expect(positions).toEqual(rows.map((row) => row.position));

      const longText = rows[0]!.item.text;
      const pages: Array<string> = [];
      let textOffset: number | null = 0;
      while (textOffset !== null) {
        const result: OrchestratorMcpThreadReadResult = yield* service.readThread(makeScope(), {
          threadId: parentThreadId,
          view: "activity",
          itemId: rows[0]!.sourceItemId,
          textOffset,
          maxCharsPerItem: 50_000,
        });
        expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(50_000);
        const [item] = result.items;
        expect(item?.text?.isWellFormed()).toBe(true);
        pages.push(item!.text!);
        textOffset = item!.nextTextOffset ?? null;
      }
      expect(pages.length).toBeGreaterThan(1);
      expect(pages.join("")).toBe(longText);
    }).pipe(Effect.provide(layer));
  },
);

it.effect("readThread and sendToThread reach threads in other projects", () => {
  let parentShell: OrchestrationV2ThreadShell | null = null;
  let parentRuns: ReadonlyArray<unknown> = [
    makeRun({ id: RunId.make("run-parent-live"), ordinal: 1, status: "running" }),
  ];
  const foreignProjectId = ProjectId.make("project-mcp-orchestrator-foreign");
  const foreignThreadId = ThreadId.make("thread-mcp-orchestrator-foreign");
  const parentProjection = {
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    get runs() {
      return parentRuns;
    },
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
  } as unknown as OrchestrationV2ThreadProjection;
  const foreignProjection = (threadId: ThreadId) =>
    ({
      thread: {
        ...baseThread({
          threadId,
          title: "Foreign",
          instanceId: parentInstanceId,
          model: "gpt-5.4",
        }),
        projectId: foreignProjectId,
      },
      runs: [],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "inherited",
          sourceThreadId: threadId,
          sourceItemId: "item-1",
          item: {
            id: "item-1",
            type: "assistant_message",
            messageId: "assistant-1",
            status: "completed",
            title: null,
            text: "Foreign thread said hello",
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      contextTransfers: [],
      subagents: [],
      updatedAt: now,
    }) as unknown as OrchestrationV2ThreadProjection;

  const layer = layerOrchestratorService.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadRecords: (threadId) => {
            if (threadId === parentThreadId) return Effect.succeed(parentProjection);
            if (threadId === foreignThreadId) return Effect.succeed(foreignProjection(threadId));
            return Effect.die(`unexpected thread ${threadId}`);
          },
          getThreadShell: (threadId) =>
            Effect.succeed(
              threadId === foreignThreadId
                ? (foreignProjection(threadId).thread as unknown as OrchestrationV2ThreadShell)
                : threadId === parentThreadId
                  ? parentShell
                  : null,
            ),
          getTimelinePage: (threadId) =>
            Effect.succeed({
              items: foreignProjection(threadId).visibleTurnItems,
              totalItems: 1,
              hasMore: false,
              hasEarlier: false,
            }),
          getRunCount: (threadId) => Effect.succeed(foreignProjection(threadId).runs.length),
          getProjectThreadRecords: (input) =>
            input.threadId === foreignThreadId && input.projectId === foreignProjectId
              ? Effect.succeed(foreignProjection(input.threadId))
              : Effect.fail(
                  new ThreadManagementService.ThreadManagementThreadNotFoundError({
                    projectId: input.projectId,
                    threadId: input.threadId,
                  }),
                ),
          sendToThread: () =>
            Effect.succeed({
              run: { id: "run-foreign", status: "queued" },
              delivery: "started",
            } as unknown as ThreadManagementService.ThreadManagementSendResult),
        } satisfies Partial<ThreadManagementService.ThreadManagementService["Service"]>),
        Layer.mock(SecretRequests.SecretRequests)({}),
        Layer.mock(ScheduledTaskService.ScheduledTaskService)({
          list: () =>
            Effect.succeed({
              tasks: [
                {
                  id: "task-foreign",
                  projectId: foreignProjectId,
                  runtimeMode: "approval-required",
                  interactionMode: "default",
                } as never,
              ],
            }),
        } satisfies Partial<ScheduledTaskService.ScheduledTaskService["Service"]>),
      ),
    ),
  );

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const foreign = yield* service.readThread(makeScope(), { threadId: foreignThreadId });
    expect(foreign.thread.threadId).toBe(foreignThreadId);
    expect(foreign.thread.projectId).toBe(foreignProjectId);
    expect(foreign.items.map((item) => item.text)).toEqual(["Foreign thread said hello"]);

    const sent = yield* service.sendToThread(makeScope(), {
      threadId: foreignThreadId,
      message: "hi",
    });
    expect(sent.threadId).toBe(foreignThreadId);

    parentRuns = [];
    yield* service.readThread(makeScope(), { threadId: foreignThreadId });
    const stale = yield* service
      .sendToThread(makeScope(), { threadId: foreignThreadId, message: "hi again" })
      .pipe(Effect.flip);
    expect(stale.code).toBe("parent_not_active");
    const staleInterrupt = yield* service
      .interruptThread(makeScope(), { threadId: foreignThreadId })
      .pipe(Effect.flip);
    expect(staleInterrupt.code).toBe("parent_not_active");

    const staleSchedule = yield* service
      .scheduleTask(makeScope(), {
        projectId: foreignProjectId,
        prompt: "check in later",
        schedule: { type: "interval", everyMs: 3_600_000 },
      })
      .pipe(Effect.flip);
    expect(staleSchedule.code).toBe("parent_not_active");
    const staleUpdate = yield* service
      .updateScheduledTask(makeScope(), {
        scheduledTaskId: ScheduledTaskId.make("task-foreign"),
        enabled: false,
      })
      .pipe(Effect.flip);
    expect(staleUpdate.code).toBe("parent_not_active");
    const staleDelete = yield* service
      .deleteScheduledTask(makeScope(), { scheduledTaskId: ScheduledTaskId.make("task-foreign") })
      .pipe(Effect.flip);
    expect(staleDelete.code).toBe("parent_not_active");

    const backgroundTasks = [
      {
        taskId: "background-subagent",
        kind: "subagent" as const,
        providerInstanceId: parentInstanceId,
      },
    ];
    parentShell = {
      ...liveThreadShell(parentThreadId, { activeRunId: null }),
      pendingBackgroundTasks: backgroundTasks,
    };
    const backgroundSent = yield* service.sendToThread(makeScope(), {
      threadId: foreignThreadId,
      message: "background",
    });
    expect(backgroundSent.threadId).toBe(foreignThreadId);
    const delegate = yield* service
      .delegateTask(makeScope(), { task: "requires a run" })
      .pipe(Effect.flip);
    expect(delegate.code).toBe("parent_not_active");
    const create = yield* service
      .createThreads(makeScope(), { threads: [{ prompt: "requires a run" }] })
      .pipe(Effect.flip);
    expect(create.code).toBe("parent_not_active");
    const secret = yield* service
      .requestSecret(makeScope(), { label: "Secret", reason: "requires a run" })
      .pipe(Effect.flip);
    expect(secret.code).toBe("parent_not_active");

    parentShell = { ...parentShell, providerInstanceId: customCodexInstanceId };
    const switchedScope = {
      ...makeScope(),
      thread: { ...makeScope().thread!, providerInstanceId: customCodexInstanceId },
    };
    const switched = yield* service
      .sendToThread(switchedScope, { threadId: foreignThreadId, message: "wrong owner" })
      .pipe(Effect.flip);
    expect(switched.code).toBe("parent_not_active");
    const mismatched = yield* service
      .sendToThread(makeScope(), { threadId: foreignThreadId, message: "stale provider" })
      .pipe(Effect.flip);
    expect(mismatched.code).toBe("parent_not_active");

    parentShell = liveThreadShell(parentThreadId);
    const restarted = yield* service.sendToThread(makeScope(), {
      threadId: foreignThreadId,
      message: "new run",
    });
    expect(restarted.threadId).toBe(foreignThreadId);

    parentShell = {
      ...parentShell,
      activeRunId: null,
      pendingBackgroundTasks: backgroundTasks,
      archivedAt: now,
    };
    const archived = yield* service
      .sendToThread(makeScope(), { threadId: foreignThreadId, message: "archived" })
      .pipe(Effect.flip);
    expect(archived.code).toBe("parent_not_active");

    parentShell = { ...parentShell, archivedAt: null, pendingBackgroundTasks: [] };
    const stopped = yield* service
      .sendToThread(makeScope(), { threadId: foreignThreadId, message: "after stop" })
      .pipe(Effect.flip);
    expect(stopped.code).toBe("parent_not_active");
  }).pipe(Effect.provide(layer));
});

const makeSecretLayer = (
  threads: Partial<ThreadManagementService.ThreadManagementService["Service"]>,
  secrets: Partial<SecretRequests.SecretRequests["Service"]> = {},
) =>
  layerSecrets.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)(threads),
        Layer.mock(SecretRequests.SecretRequests)(secrets),
      ),
    ),
  );

const makeSecretProjection = (overrides: Record<string, unknown> = {}) =>
  ({
    thread: baseThread({
      threadId: parentThreadId,
      title: "Parent",
      instanceId: parentInstanceId,
      model: "gpt-5.4",
    }),
    runs: [{ ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }), rootNodeId: taskId }],
    visibleTurnItems: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    contextTransfers: [],
    subagents: [],
    updatedAt: now,
    ...overrides,
  }) as unknown as OrchestrationV2ThreadProjection;

it.effect("requestSecret saves a pasted value to a file without opening a card", () => {
  const projection = makeSecretProjection();
  const dispatched: Array<unknown> = [];
  const saved: Array<{
    readonly requestNamespace: string;
    readonly requestKey: string;
    readonly value: string;
  }> = [];
  const file = "/home/user/.che/userdata/secrets/files/0123456789abcdef0123456789abcdef";

  const layer = makeSecretLayer(
    {
      getThreadRecords: (threadId) =>
        threadId === parentThreadId
          ? Effect.succeed(projection)
          : Effect.die(`unexpected thread ${threadId}`),
      getThreadShell: (threadId) =>
        Effect.succeed(
          threadId === parentThreadId
            ? (projection.thread as unknown as OrchestrationV2ThreadShell)
            : null,
        ),
      dispatch: (command) => Effect.sync(() => void dispatched.push(command) as never),
    },
    {
      savePasted: (input) =>
        Effect.sync(() => {
          saved.push({
            requestNamespace: input.requestNamespace,
            requestKey: input.requestKey,
            value: input.value,
          });
          return file;
        }),
    },
  );
  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const result = yield* service.requestSecret(makeScope(), {
      label: "Pixel PIN",
      reason: "Unlocks the test phone.",
      value: "482916",
      clientRequestId: "pin-1",
    });
    expect(result).toEqual({ status: "saved", file });
    expect(JSON.stringify(result)).not.toContain("482916");
    expect(saved).toEqual([
      {
        requestNamespace: "provider-session-mcp-orchestrator-detail",
        requestKey: "pin-1",
        value: "482916",
      },
    ]);
    expect(dispatched).toEqual([]);

    const asRef = yield* service
      .requestSecret(makeScope(), {
        label: "Pixel PIN",
        reason: "Unlocks the test phone.",
        value: "482916",
        delivery: "secretRef",
      })
      .pipe(Effect.flip);
    expect(asRef.code).toBe("invalid_request");
    expect(asRef.message).not.toContain("482916");
    expect(saved).toHaveLength(1);
    expect(dispatched).toEqual([]);
  }).pipe(Effect.provide(layer));
});

it.effect("decline, cancellation and timeout leave no secret pending", () =>
  Effect.gen(function* () {
    const outcomes = ["declined", "cancelled", "pending"] as const;
    const results = yield* Effect.forEach(outcomes, (outcome) => {
      const dispatched: Array<{
        readonly type: string;
        readonly turnItemId?: string;
        readonly secretStatus?: string;
      }> = [];
      const projection = () => {
        const card = dispatched.find((command) => command.type === "secret_request.record");
        return makeSecretProjection({
          turnItems:
            card === undefined
              ? []
              : [{ type: "secret_request", id: card.turnItemId, secretStatus: outcome }],
        });
      };
      let steerWaits = 0;
      const layer = makeSecretLayer({
        getThreadRecords: () => Effect.sync(projection),
        getThreadShell: () =>
          Effect.sync(() => projection().thread as unknown as OrchestrationV2ThreadShell),
        dispatch: (command) => Effect.sync(() => void dispatched.push(command) as never),
        awaitActiveSteerDelivery: () =>
          Effect.sync(() => {
            steerWaits += 1;
          }).pipe(Effect.andThen(Effect.never)),
      });
      return Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const request = yield* service
          .requestSecret(makeScope(), {
            label: "Staging password",
            reason: "Signs in the QA account.",
            delivery: "file",
            timeoutMs: 1_000,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("2 seconds");
        const result = yield* Fiber.join(request);
        return { result, recorded: dispatched.map((command) => command.secretStatus), steerWaits };
      }).pipe(Effect.provide(layer));
    });
    expect(results).toEqual([
      {
        result: { status: "declined", note: SECRET_REQUEST_UNSAVED_NOTE.declined },
        recorded: ["pending"],
        steerWaits: 0,
      },
      {
        result: { status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled },
        recorded: ["pending"],
        steerWaits: 1,
      },
      {
        result: { status: "timed_out", note: SECRET_REQUEST_UNSAVED_NOTE.timed_out },
        recorded: ["pending", "cancelled"],
        steerWaits: 0,
      },
    ]);
  }),
);

it.effect("requestSecret cancels its card when a steering restart supersedes the request", () => {
  const originalRoot = NodeId.make("node-mcp-secret-root-original");
  const steeredRoot = NodeId.make("node-mcp-secret-root-steered");
  const dispatched: Array<{
    readonly type: string;
    readonly turnItemId?: TurnItemId;
    readonly nodeId?: NodeId;
    readonly secretStatus?: string;
  }> = [];
  let steered = false;
  const projection = () => {
    const card = dispatched.find(
      (command) => command.type === "secret_request.record" && command.secretStatus === "pending",
    );
    return makeSecretProjection({
      runs: [
        {
          ...makeRun({ id: activeRunId, ordinal: 1, status: "running" }),
          rootNodeId: steered ? steeredRoot : originalRoot,
          activeAttemptId: RunAttemptId.make("attempt-mcp-secret-original"),
        },
      ],
      turnItems:
        card === undefined
          ? []
          : [{ type: "secret_request", id: card.turnItemId, secretStatus: "pending" }],
    });
  };
  const layer = makeSecretLayer({
    getThreadRecords: () => Effect.sync(projection),
    getThreadShell: () =>
      Effect.sync(() => projection().thread as unknown as OrchestrationV2ThreadShell),
    dispatch: (command) =>
      Effect.sync(() => {
        dispatched.push(command as (typeof dispatched)[number]);
        // The user steers right after the card opens, replacing the run's root.
        if (command.type === "secret_request.record" && command.secretStatus === "pending") {
          steered = true;
        }
        return undefined as never;
      }),
  });

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    const result = yield* service.requestSecret(makeScope(), {
      label: "Booking details",
      reason: "To check the passenger in.",
      timeoutMs: 60_000,
    });
    // The wait ended the moment its attempt was superseded instead of blocking
    // the agent's turn until the timeout, and the card closed with it.
    expect(result).toEqual({ status: "cancelled", note: SECRET_REQUEST_UNSAVED_NOTE.cancelled });
    const records = dispatched.filter((command) => command.type === "secret_request.record");
    expect(records.map((command) => command.secretStatus)).toEqual(["pending", "cancelled"]);
    expect(records.every((command) => command.nodeId === originalRoot)).toBe(true);
  }).pipe(Effect.provide(layer));
});

it.effect("requestSecret delivers a fields card as one file per field", () => {
  const dispatched: Array<{
    readonly type: string;
    readonly turnItemId?: string;
    readonly secretStatus?: string;
  }> = [];
  const files = {
    email: "/home/user/.che/userdata/secrets/files/0123456789abcdef0123456789abcdef",
    password: "/home/user/.che/userdata/secrets/files/fedcba9876543210fedcba9876543210",
  };
  const projection = () => {
    const card = dispatched.find((command) => command.type === "secret_request.record");
    return makeSecretProjection({
      turnItems:
        card === undefined
          ? []
          : [{ type: "secret_request", id: card.turnItemId, secretStatus: "saved" }],
    });
  };
  const layer = makeSecretLayer(
    {
      getThreadRecords: () => Effect.sync(projection),
      getThreadShell: () =>
        Effect.sync(() => projection().thread as unknown as OrchestrationV2ThreadShell),
      dispatch: (command) => Effect.sync(() => void dispatched.push(command) as never),
    },
    { saveToFile: () => Effect.succeed({ files }) },
  );
  const fields = [
    { name: "email", label: "Email", secret: false },
    { name: "password", label: "Password" },
  ];

  return Effect.gen(function* () {
    const service = yield* OrchestratorMcpService.OrchestratorMcpService;
    for (const conflicting of [{ delivery: "secretRef" as const }, { value: "pw" }]) {
      const refused = yield* service
        .requestSecret(makeScope(), {
          label: "Staging login",
          reason: "Signs in the QA account.",
          fields,
          ...conflicting,
        })
        .pipe(Effect.flip);
      expect(refused.code).toBe("invalid_request");
    }
    expect(dispatched).toEqual([]);

    const result = yield* service.requestSecret(makeScope(), {
      label: "Staging login",
      reason: "Signs in the QA account.",
      fields,
    });
    expect(result).toEqual({ status: "saved", files });
    expect(dispatched[0]).toMatchObject({
      type: "secret_request.record",
      secretStatus: "pending",
      delivery: "file",
      fields,
    });
  }).pipe(Effect.provide(layer));
});
