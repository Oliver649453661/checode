import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2Command,
  type OrchestrationV2GetThreadProjectionInput,
  type OrchestrationV2ThreadLaunchInput,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { RpcClientError } from "effect/rpc";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { isLostTransportCause } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { v2Now, v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import {
  forkSideChat,
  interruptThreadTurn,
  promoteQueuedRun,
  resumeThreadQueue,
  revertThreadCheckpoint,
  startThreadTurn,
  stopThreadSession,
} from "./commands.ts";

const layerRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((n) => new Uint8Array(n)),
);
class Refused extends Schema.TaggedError<Refused>()("Refused", {}) {}
const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("env-1"),
  label: "Test",
  httpBaseUrl: "https://env.example.test",
  wsBaseUrl: "wss://env.example.test",
});
const CONNECTED = { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "connected" as const };
const socketLost = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "socket closed",
      cause: new Error("socket closed"),
    }),
  });

const makeSupervisor = Effect.fn("TestCommands.sup")(function* (input: {
  readonly commands: OrchestrationV2Command[];
  readonly launches?: OrchestrationV2ThreadLaunchInput[];
  readonly projection?: OrchestrationV2ThreadProjection;
  readonly projectionInputs?: OrchestrationV2GetThreadProjectionInput[];
  readonly advertiseThreadStop?: boolean;
}) {
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (c: OrchestrationV2Command) =>
      Effect.sync(() => {
        input.commands.push(c);
        return { sequence: input.commands.length };
      }),
    [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (
      r: OrchestrationV2GetThreadProjectionInput,
    ) =>
      Effect.sync(() => {
        input.projectionInputs?.push(r);
        return input.projection ?? v2Projection;
      }),
    [ORCHESTRATION_V2_WS_METHODS.launchThread]: (l: OrchestrationV2ThreadLaunchInput) =>
      Effect.sync(() => {
        input.launches?.push(l);
        return {
          threadId: l.threadId ?? v2ThreadId,
          projection: input.projection ?? v2Projection,
          resumed: false,
        };
      }),
  } as unknown as WsRpcProtocolClient;
  const session: RpcSession.RpcSession = {
    client,
    initialConfig: Effect.succeed({
      environment: {
        capabilities: {
          repositoryIdentity: true,
          ...(input.advertiseThreadStop ? { threadStop: true } : {}),
        },
      },
    } as never),
    subscribeServerConfig: (i = {}) => client.subscribeServerConfig(i),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>(CONNECTED),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
});

const startTurn = (
  input: Omit<
    Parameters<typeof startThreadTurn>[0],
    "threadId" | "message" | "runtimeMode" | "interactionMode"
  > & { readonly messageId?: MessageId; readonly text?: string },
) =>
  startThreadTurn({
    ...input,
    threadId: v2ThreadId,
    message: {
      messageId: input.messageId ?? MessageId.make(`m-${input.commandId}`),
      role: "user",
      text: input.text ?? "hello",
      attachments: [],
    },
    runtimeMode: "full-access",
    interactionMode: "default",
  });

describe("V2 environment commands", () => {
  it.effect(
    "dispatches queue resume/start, checkpoint rollback ordinal 0, existing worktree launch, delivery intents, and continuation fallback text",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const projInputs: OrchestrationV2GetThreadProjectionInput[] = [];
        const scopeId = CheckpointScopeId.make("root");
        const checkpointId = CheckpointId.make("cp-0");
        const projection: OrchestrationV2ThreadProjection = {
          ...v2Projection,
          checkpoints: [
            {
              id: checkpointId,
              threadId: v2ThreadId,
              scopeId,
              runId: null,
              nodeId: NodeId.make("n1"),
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make("refs/che/start"),
              status: "ready",
              files: [],
              capturedAt: v2Now,
            },
            {
              id: CheckpointId.make("cp-repo"),
              threadId: v2ThreadId,
              scopeId: CheckpointScopeId.make("repo"),
              runId: null,
              nodeId: NodeId.make("n1"),
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make("refs/che/repo"),
              status: "ready",
              files: [],
              capturedAt: v2Now,
            },
          ],
          checkpointScopes: [
            {
              id: CheckpointScopeId.make("repo"),
              threadId: v2ThreadId,
              runId: null,
              nodeId: NodeId.make("n1"),
              parentScopeId: scopeId,
              providerThreadId: null,
              kind: "manual",
              ordinalWithinParent: 1,
              advancesAppRunCount: false,
              cwd: "/w/api",
              label: "api",
              repositoryPath: "/w/api",
              createdAt: v2Now,
            },
          ],
        };
        const sup = yield* makeSupervisor({
          commands,
          launches,
          projection,
          projectionInputs: projInputs,
        });
        const run = <A, E>(
          e: Effect.Effect<
            A,
            E,
            EnvironmentSupervisor.EnvironmentSupervisor | SecureRandom.SecureRandom
          >,
        ) => e.pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, sup));

        yield* run(
          resumeThreadQueue({
            commandId: CommandId.make("q1"),
            threadId: v2ThreadId,
            runId: RunId.make("sel"),
          }),
        );
        yield* run(resumeThreadQueue({ commandId: CommandId.make("q2"), threadId: v2ThreadId }));
        expect(commands.map((c) => c.type)).toEqual(["queued-run.start", "queue.resume"]);

        yield* run(
          revertThreadCheckpoint({
            commandId: CommandId.make("rb"),
            threadId: v2ThreadId,
            turnCount: 0,
          }),
        );
        expect(commands.at(-1)).toEqual({
          type: "checkpoint.rollback",
          commandId: "rb",
          threadId: v2ThreadId,
          scopeId,
          checkpointId,
        });

        yield* run(
          startTurn({
            commandId: CommandId.make("l1"),
            titleSeed: "Go",
            bootstrap: {
              createThread: {
                projectId: ProjectId.make("p"),
                title: "T",
                modelSelection: v2Projection.thread.modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "feat",
                worktreePath: "/wt/feat",
                createdAt: "2026-06-20T00:00:00.000Z",
                group: { id: "g1", name: "G" },
              },
            },
          }),
        );
        expect(launches[0]).toMatchObject({
          title: "Go",
          generateTitle: true,
          group: { id: "g1", name: "G" },
          workspaceStrategy: {
            type: "existing_worktree",
            worktreePath: "/wt/feat",
            branch: "feat",
          },
        });

        projInputs.length = 0;
        for (const [mode, expectedType] of [
          ["start", "start_immediately"],
          ["queue", "queue_after_active"],
          ["auto", "start_immediately"],
          ["steer", "start_immediately"],
          ["restart", "start_immediately"],
        ] as const) {
          yield* run(
            startTurn({
              commandId: CommandId.make(`c-${mode}`),
              text: mode,
              titleSeed: mode,
              dispatchMode: mode,
            }),
          );
          expect(commands.at(-1)).toMatchObject({
            type: "message.dispatch",
            titleSeed: mode,
            dispatchMode: { type: expectedType },
            ...(mode === "queue" || mode === "start" ? {} : { deliveryIntent: mode }),
          });
        }
        expect(projInputs).toEqual([]);

        const runId = RunId.make("run-int");
        yield* run(
          startTurn({
            commandId: CommandId.make("r-empty"),
            manualContinuationOfRunId: runId,
            text: "",
            dispatchMode: "start",
          }),
        );
        yield* run(
          startTurn({
            commandId: CommandId.make("r-text"),
            manualContinuationOfRunId: runId,
            text: "Keep going",
            dispatchMode: "start",
          }),
        );
        expect(commands.slice(-2)).toEqual([
          expect.objectContaining({ text: "Continue where you left off." }),
          expect.objectContaining({ text: "Keep going" }),
        ]);
      }).pipe(Effect.provide(layerRandom)),
  );

  it.effect.each([
    ["protocol error", socketLost()],
    ["session close", Effect.failCause(Cause.interrupt())],
  ] as const)(
    "retries lost dispatch on %s with same commandId and caps retries / live timeout / backoff hold",
    ([, loss]) =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const sup = yield* makeSupervisor({ commands });
        const healthy = Option.getOrThrow(yield* SubscriptionRef.get(sup.session));
        const lost = yield* Deferred.make<void>();
        yield* SubscriptionRef.set(
          sup.session,
          Option.some({
            ...healthy,
            client: {
              ...healthy.client,
              [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (c: OrchestrationV2Command) =>
                Effect.gen(function* () {
                  commands.push(c);
                  yield* SubscriptionRef.set(sup.session, Option.none());
                  yield* Deferred.succeed(lost, undefined);
                  return yield* loss;
                }),
            } as unknown as WsRpcProtocolClient,
          }),
        );
        const f = yield* startTurn({ commandId: CommandId.make("cmd-lost") }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, sup),
          Effect.forkChild,
        );
        yield* Deferred.await(lost);
        yield* SubscriptionRef.set(sup.session, Option.some(healthy));
        expect(Exit.isSuccess(yield* Fiber.await(f))).toBe(true);
        expect(commands.map((c) => c.commandId)).toEqual(["cmd-lost", "cmd-lost"]);

        // Repeated loss caps at 3 attempts.
        commands.length = 0;
        const dyingClient: WsRpcProtocolClient = {
          ...healthy.client,
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (c: OrchestrationV2Command) =>
            Effect.gen(function* () {
              commands.push(c);
              yield* SubscriptionRef.set(
                sup.session,
                Option.some({ ...healthy, client: dyingClient }),
              );
              return yield* socketLost();
            }),
        } as unknown as WsRpcProtocolClient;
        yield* SubscriptionRef.set(sup.session, Option.some({ ...healthy, client: dyingClient }));
        const exit = yield* startTurn({ commandId: CommandId.make("cmd-cap") }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, sup),
          Effect.exit,
        );
        expect(commands).toHaveLength(3);
        assert(Exit.isFailure(exit));
        expect(isLostTransportCause(exit.cause)).toBe(true);

        // Live silent socket times out after 1 minute.
        yield* SubscriptionRef.set(
          sup.session,
          Option.some({
            ...healthy,
            client: {
              ...healthy.client,
              [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: () => Effect.never,
            } as unknown as WsRpcProtocolClient,
          }),
        );
        const silent = yield* startTurn({ commandId: CommandId.make("cmd-silent") }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, sup),
          Effect.flip,
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 minute");
        expect((yield* Fiber.join(silent))._tag).toBe("EnvironmentRpcUnavailableError");
      }).pipe(Effect.provide(layerRandom)),
  );

  it.effect(
    "holds resendAfterSocketLoss across backoff, resends turn sends on close, and never resends server Refused",
    () =>
      Effect.gen(function* () {
        const commands: OrchestrationV2Command[] = [];
        const sup = yield* makeSupervisor({ commands });
        const healthy = Option.getOrThrow(yield* SubscriptionRef.get(sup.session));
        const lostClient = {
          ...healthy.client,
          [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (c: OrchestrationV2Command) =>
            Effect.gen(function* () {
              commands.push(c);
              yield* SubscriptionRef.set(sup.session, Option.none());
              return yield* socketLost();
            }),
        } as unknown as WsRpcProtocolClient;
        yield* SubscriptionRef.set(sup.session, Option.some({ ...healthy, client: lostClient }));
        const waiting = yield* startTurn({
          commandId: CommandId.make("hold"),
          resendAfterSocketLoss: true,
        }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, sup),
          Effect.flip,
          Effect.forkChild,
        );
        yield* SubscriptionRef.set(sup.state, { ...CONNECTED, phase: "backoff" as const });
        yield* TestClock.adjust("2 minutes");
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* SubscriptionRef.set(sup.state, AVAILABLE_CONNECTION_STATE);
        expect((yield* Fiber.join(waiting))._tag).toBe("RpcClientError");

        const sends = [
          [
            ORCHESTRATION_V2_WS_METHODS.launchThread,
            (id: CommandId) =>
              startTurn({
                commandId: id,
                messageId: MessageId.make(id),
                bootstrap: {
                  createThread: {
                    projectId: ProjectId.make("p"),
                    title: "T",
                    modelSelection: v2Projection.thread.modelSelection,
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    branch: null,
                    worktreePath: null,
                    createdAt: "2026-06-20T00:00:00.000Z",
                  },
                },
              }),
          ],
          [
            ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
            (id: CommandId) =>
              forkSideChat({
                commandId: id,
                sourceThreadId: v2ThreadId,
                targetThreadId: ThreadId.make("side"),
              }),
          ],
          [
            ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
            (id: CommandId) =>
              promoteQueuedRun({
                commandId: id,
                threadId: v2ThreadId,
                queuedRunId: RunId.make("q"),
                targetRunId: RunId.make("r"),
              }),
          ],
        ] as const;
        for (const [method, send] of sends) {
          const payloads: Array<{ readonly commandId: CommandId }> = [];
          const lost = yield* Deferred.make<void>();
          const orig = (
            healthy.client as unknown as Record<string, (i: unknown) => Effect.Effect<unknown>>
          )[method]!;
          const c = {
            ...healthy.client,
            [method]: (i: { readonly commandId: CommandId }) =>
              Effect.gen(function* () {
                payloads.push(i);
                if (payloads.length > 1) return yield* orig(i);
                yield* SubscriptionRef.set(sup.session, Option.none());
                yield* Deferred.succeed(lost, undefined);
                return yield* Effect.failCause(Cause.interrupt());
              }),
          } as unknown as WsRpcProtocolClient;
          yield* SubscriptionRef.set(sup.session, Option.some({ ...healthy, client: c }));
          const f = yield* send(CommandId.make("ts")).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, sup),
            Effect.forkChild,
          );
          yield* Deferred.await(lost);
          yield* SubscriptionRef.set(sup.session, Option.some({ ...healthy, client: c }));
          expect(Exit.isSuccess(yield* Fiber.await(f))).toBe(true);
          expect(payloads.map((p) => p.commandId)).toEqual(["ts", "ts"]);
        }

        const refPayloads: unknown[] = [];
        const refClient = {
          ...healthy.client,
          [ORCHESTRATION_V2_WS_METHODS.launchThread]: (i: unknown) =>
            Effect.sync(() => void refPayloads.push(i)).pipe(
              Effect.andThen(Effect.fail(new Refused())),
            ),
        } as unknown as WsRpcProtocolClient;
        yield* SubscriptionRef.set(sup.session, Option.some({ ...healthy, client: refClient }));
        const refExit = yield* sends[0][1](CommandId.make("refused")).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, sup),
          Effect.exit,
        );
        expect(refPayloads).toHaveLength(1);
        assert(Exit.isFailure(refExit));
        expect(isLostTransportCause(refExit.cause)).toBe(false);
      }).pipe(Effect.provide(layerRandom)),
  );

  it.effect(
    "handles Stop for PR watches, background runs, native/app-owned subagents, thread.stop, and targeted projection reads",
    () =>
      Effect.gen(function* () {
        const link = {
          host: "github.com",
          repository: "o/r",
          url: "https://github.com/o/r/pull/7",
          source: "agent" as const,
          linkedAt: "2026-10-05T00:00:00.000Z",
          snapshot: null,
          stack: null,
        };
        const watch = {
          startedAt: "2026-10-05T00:00:00.000Z",
          headSha: null,
          failedChecks: [],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-10-05T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const cmds1: OrchestrationV2Command[] = [];
        const s1 = yield* makeSupervisor({
          commands: cmds1,
          projection: {
            ...v2Projection,
            thread: {
              ...v2Projection.thread,
              pullRequests: [
                { ...link, number: 7, watch },
                { ...link, number: 8 },
              ],
            },
          },
        });
        yield* interruptThreadTurn({ threadId: v2ThreadId }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, s1),
        );
        expect(cmds1).toEqual([
          expect.objectContaining({
            type: "thread.pull-request.watch",
            number: 7,
            watching: false,
          }),
        ]);

        for (const status of ["waiting", "completed", "rolled_back"] as const) {
          const cmds: OrchestrationV2Command[] = [];
          const s = yield* makeSupervisor({
            commands: cmds,
            projection: {
              ...v2Projection,
              runs: [
                {
                  id: RunId.make("rw"),
                  threadId: v2ThreadId,
                  ordinal: 1,
                  providerInstanceId: v2Projection.thread.providerInstanceId,
                  modelSelection: v2Projection.thread.modelSelection,
                  providerThreadId: null,
                  userMessageId: MessageId.make("mw"),
                  rootNodeId: null,
                  activeAttemptId: null,
                  status,
                  requestedAt: v2Now,
                  startedAt: v2Now,
                  completedAt: null,
                  checkpointId: null,
                  contextHandoffId: null,
                },
              ],
              turnItems: [
                {
                  id: TurnItemId.make("bg"),
                  threadId: v2ThreadId,
                  runId: RunId.make("rw"),
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "running",
                  title: null,
                  startedAt: v2Now,
                  completedAt: null,
                  updatedAt: v2Now,
                  type: "command_execution",
                  input: "dev",
                },
              ],
            },
          });
          yield* interruptThreadTurn({ threadId: v2ThreadId }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, s),
          );
          expect(cmds.map((c) => c.type)).toEqual(
            status === "rolled_back" ? [] : ["run.interrupt"],
          );
        }

        const subId = NodeId.make("sub");
        const appCmds: OrchestrationV2Command[] = [];
        const appSup = yield* makeSupervisor({
          commands: appCmds,
          advertiseThreadStop: true,
          projection: {
            ...v2Projection,
            subagents: [
              {
                id: subId,
                threadId: v2ThreadId,
                runId: RunId.make("pr"),
                parentNodeId: NodeId.make("o"),
                origin: "app_owned",
                createdBy: "agent",
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                providerThreadId: null,
                childThreadId: ThreadId.make("child"),
                nativeTaskRef: null,
                prompt: "W",
                title: null,
                model: null,
                result: null,
                status: "running",
                startedAt: v2Now,
                completedAt: null,
                updatedAt: v2Now,
              },
            ],
          },
        });
        yield* interruptThreadTurn({
          commandId: CommandId.make("ls"),
          threadId: v2ThreadId,
          subagentId: subId,
          runId: RunId.make("pr"),
        }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, appSup));
        expect(appCmds.map((c) => [c.type, "threadId" in c ? c.threadId : undefined])).toEqual([
          ["subagent.stop", v2ThreadId],
          ["thread.stop", "child"],
        ]);

        const tInputs: OrchestrationV2GetThreadProjectionInput[] = [];
        const tSup = yield* makeSupervisor({
          commands: [],
          projectionInputs: tInputs,
          projection: {
            ...v2Projection,
            providerSessions: [
              {
                id: ProviderSessionId.make("s"),
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: v2Projection.thread.providerInstanceId,
                status: "ready",
                cwd: "/w",
                model: "m",
                capabilities: {
                  sessions: {},
                  threads: {},
                  turns: {},
                  streaming: {},
                  tools: {},
                  approvals: {},
                  planning: {},
                  subagents: {},
                  context: {},
                  checkpointing: {},
                  identity: {},
                  runtimePolicy: { enforcement: "client-boundary" },
                } as never,
                extensionStatuses: [],
                createdAt: v2Now,
                updatedAt: v2Now,
                lastError: null,
              },
            ],
          },
        });
        yield* stopThreadSession({ commandId: CommandId.make("ss"), threadId: v2ThreadId }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, tSup),
        );
        expect(tInputs[0]).toEqual({
          threadId: v2ThreadId,
          acceptPrunedOffWindowMessages: true,
          fields: ["providerSessions"],
        });
      }).pipe(Effect.provide(layerRandom)),
  );
});
