import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import * as IdAllocator from "@cheche/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@cheche/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@cheche/provider-core/server/ProviderContinuationRequests";
import * as FeatureFlags from "@cheche/shared/FeatureFlags";
import * as TestSourceControlHost from "@cheche/source-control-testing/TestSourceControlHost";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const threadId = ThreadId.make("thread-provider-continuation");
const providerThreadId = ProviderThreadId.make("provider-thread-continuation");
const driver = ProviderDriverKind.make("continuation-test");
const parentRunId = RunId.make("run-parent");
const delegatedMessageId = MessageId.make("message-delegated");
const baseProjection = {
  thread: { archivedAt: null, deletedAt: null },
  messages: [],
} as unknown as OrchestrationV2ThreadProjection;

const delegatedProjection = (disposition: "open" | "stopped" | "disposed" = "open") =>
  ({
    ...baseProjection,
    runs: [
      {
        id: parentRunId,
        delegatedCompletion: {
          disposition,
          nextGeneration: 2,
          delivery: { generation: 1, messageId: delegatedMessageId, taskIds: ["task-1", "task-2"] },
        },
      },
    ],
  }) as unknown as OrchestrationV2ThreadProjection;

const makeRealThreadsLayer = () => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "pcont-" });
  const layerSettings = ServerSettings.layerTest();
  const layerDb = SqlitePersistence.layerMemory.pipe(Layer.provide(layerPlatform));
  const layerVcs = VcsDriverRegistry.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const layerSourceControl = SourceControlProviderRegistry.layer.pipe(
    Layer.provide(
      Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
    ),
    Layer.provide(layerVcs),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(
      TestSourceControlHost.layer({
        process: { run: () => Effect.succeed(TestSourceControlHost.processOutput("")) },
      }),
    ),
  );
  const layerInstances = ProviderInstanceRegistry.layer<never>({
    drivers: [],
    configMap: {},
  }).pipe(
    Layer.provide(
      Layer.merge(ModelManifest.layerTest, SecretResolver.layer.pipe(Layer.provide(layerSettings))),
    ),
  );
  return RuntimeLayer.layer.pipe(
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provide(layerDb),
    Layer.provide(CheckpointStore.layer.pipe(Layer.provide(layerVcs))),
    Layer.provide(layerSourceControl),
    Layer.provide(layerConfig),
    Layer.provide(layerSettings),
    Layer.provide(layerInstances),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(FeatureFlags.layerTest()),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(layerPlatform),
    Layer.orDie,
  );
};

const layerTest = (
  dispatched: Queue.Queue<unknown>,
  getThreadRecords: () => Effect.Effect<OrchestrationV2ThreadProjection>,
  options: {
    readonly beforeDispatch?: (id: ThreadId) => Effect.Effect<void>;
    readonly dispatch?: ThreadManagementService.ThreadManagementService["Service"]["dispatch"];
  } = {},
) =>
  Layer.merge(
    ProviderContinuationRequests.layer,
    ProviderContinuationService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          ProviderContinuationRequests.layer,
          Layer.effect(
            ThreadManagementService.ThreadManagementService,
            Effect.map(ThreadManagementService.ThreadManagementService, (real) => ({
              ...real,
              getThreadRecords,
              dispatch:
                options.dispatch ??
                ((cmd) =>
                  ("threadId" in cmd
                    ? (options.beforeDispatch?.(cmd.threadId) ?? Effect.void)
                    : Effect.void
                  ).pipe(Effect.andThen(Queue.offer(dispatched, cmd)), Effect.as({} as never))),
            })),
          ).pipe(Layer.provide(makeRealThreadsLayer())),
        ),
      ),
    ),
  );

describe("ProviderContinuationService", () => {
  it.effect(
    "recovers an unaccepted steer with its delivery identity and skips stopped/disposed/persisted wakes",
    () =>
      Effect.gen(function* () {
        const dispatched = yield* Queue.unbounded<unknown>();
        const interruptedRunId = RunId.make("interrupted-run");
        const recovered = {
          ...delegatedProjection(),
          runs: [
            ...delegatedProjection().runs,
            { id: interruptedRunId, status: "interrupted", userMessageId: MessageId.make("orig") },
          ],
          messages: [
            {
              id: delegatedMessageId,
              runId: interruptedRunId,
              delegatedCompletion: { parentRunId, generation: 1, taskIds: [] },
            },
          ],
        } as unknown as OrchestrationV2ThreadProjection;
        yield* Effect.gen(function* () {
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          yield* requests.offer({
            threadId,
            providerThreadId,
            driver,
            detail: null,
            delivery: "message_text",
            delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
          });
          const cmd = (yield* Queue.take(dispatched)) as {
            messageId: MessageId;
            delegatedCompletion: { generation: number; taskIds: readonly string[] };
          };
          assert.equal(cmd.messageId, delegatedMessageId);
          assert.deepEqual(cmd.delegatedCompletion.taskIds, ["task-1", "task-2"]);
        }).pipe(
          Effect.provide(layerTest(dispatched, () => Effect.succeed(recovered))),
          Effect.scoped,
        );

        for (const proj of [
          delegatedProjection("stopped"),
          delegatedProjection("disposed"),
          {
            ...delegatedProjection(),
            messages: [{ id: delegatedMessageId }],
          } as unknown as OrchestrationV2ThreadProjection,
        ]) {
          const empty = yield* Queue.unbounded<unknown>();
          yield* Effect.gen(function* () {
            const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
            yield* requests.offer({
              threadId,
              providerThreadId,
              driver,
              detail: null,
              delivery: "message_text",
              delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
            });
            yield* Effect.yieldNow;
            yield* Effect.yieldNow;
            assert.isTrue(Option.isNone(yield* Queue.poll(empty)));
          }).pipe(Effect.provide(layerTest(empty, () => Effect.succeed(proj))), Effect.scoped);
        }
      }),
  );

  it.effect("disposes a disabled-instance delegated wake once and never retries", () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const cleared = yield* Ref.make(false);
      const disposed = yield* Queue.unbounded<unknown>();
      const layer = layerTest(disposed, () => Effect.succeed(delegatedProjection()), {
        dispatch: (cmd) =>
          cmd.type === "message.dispatch"
            ? Ref.update(attempts, (c) => c + 1).pipe(
                Effect.andThen(
                  Effect.fail(
                    new ThreadManagementService.ThreadManagementProviderInstanceDisabledError({
                      projectId: ProjectId.make("project-disabled"),
                      instanceId: ProviderInstanceId.make("instance-disabled"),
                    }) as never,
                  ),
                ),
              )
            : Queue.offer(disposed, cmd).pipe(Effect.as({} as never)),
      });
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId,
          driver,
          detail: null,
          delivery: "message_text",
          clearIfCurrent: () => Ref.set(cleared, true),
          delegatedCompletion: { parentRunId, generation: 1, messageId: delegatedMessageId },
        });
        yield* Effect.yieldNow;
        const items = [
          (yield* Queue.take(disposed)) as { taskId: string },
          (yield* Queue.take(disposed)) as { taskId: string },
        ];
        assert.equal(yield* Ref.get(attempts), 1);
        assert.isTrue(yield* Ref.get(cleared));
        assert.deepEqual(
          items.map((i) => i.taskId),
          ["task-1", "task-2"],
        );
        yield* TestClock.adjust("1 hour");
        assert.equal(yield* Ref.get(attempts), 1);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
  );

  it.effect("keeps blocked threads from delaying unrelated wakes", () =>
    Effect.gen(function* () {
      const q2 = yield* Queue.unbounded<unknown>();
      const blocked = ThreadId.make("blocked");
      const times = new Map<ThreadId, number>();
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({ threadId: blocked, providerThreadId, driver, detail: null });
        yield* requests.offer({ threadId, providerThreadId, driver, detail: null });
        yield* TestClock.adjust("10 minutes");
        yield* Queue.take(q2);
        yield* Queue.take(q2);
        assert.equal(times.get(blocked), 10 * 60 * 1000);
        assert.equal(times.get(threadId), 0);
      }).pipe(
        Effect.provide(
          layerTest(q2, () => Effect.succeed(baseProjection), {
            beforeDispatch: (id) =>
              (id === blocked ? Effect.sleep("10 minutes") : Effect.void).pipe(
                Effect.andThen(Clock.currentTimeMillis),
                Effect.map((now) => void times.set(id, now)),
              ),
          }),
        ),
        Effect.scoped,
      );
    }),
  );
});
