import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@cheche/contracts";
import type * as ProviderAdapter from "@cheche/provider-core/server/ProviderAdapter";
import { acpSelectionTransition } from "@cheche/provider-core/server/selectionTransition";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSwitch from "./ProviderSwitchService.ts";

const driver = ProviderDriverKind.make("codex");
const currentId = ProviderInstanceId.make("codex_primary");
const now = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");
const noModelSwitch = {
  ...CodexProviderCapabilitiesV2,
  sessions: { ...CodexProviderCapabilitiesV2.sessions, supportsModelSwitchInSession: false },
};

const baseProjection = (): OrchestrationV2ThreadProjection =>
  ({
    thread: {
      id: ThreadId.make("thread_switch"),
      modelSelection: { instanceId: currentId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      worktreePath: "/repo",
    },
    providerSessions: [
      {
        id: ProviderSessionId.make("session_primary"),
        providerInstanceId: currentId,
        status: "ready",
        cwd: "/repo",
        capabilities: noModelSwitch,
        updatedAt: now,
      },
    ],
    providerThreads: [],
  }) as unknown as OrchestrationV2ThreadProjection;

const deadSession = (
  id: string,
  status: "stopped" | "error",
  offsetSec = 1,
  capabilities = noModelSwitch,
) => ({
  ...baseProjection().providerSessions[0]!,
  id: ProviderSessionId.make(id),
  status,
  capabilities,
  updatedAt: DateTime.add(now, { seconds: offsetSec }),
});

const deadNative = (capabilities = noModelSwitch): OrchestrationV2ThreadProjection => ({
  ...baseProjection(),
  thread: {
    ...baseProjection().thread,
    activeProviderThreadId: ProviderThreadId.make("pt:native"),
  },
  providerSessions: [deadSession("dead", "stopped", 1, capabilities)],
  providerThreads: [
    {
      id: ProviderThreadId.make("pt:native"),
      driver,
      providerInstanceId: currentId,
      providerSessionId: ProviderSessionId.make("dead"),
      appThreadId: ThreadId.make("thread_switch"),
      ownerNodeId: null,
      nativeThreadRef: { driver, nativeId: "native:abc", strength: "strong" },
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    },
  ],
});

const layerTest = (
  metadata: Readonly<Record<string, { continuationKey: string }>>,
  planSelectionTransition: ProviderAdapter.ProviderAdapterV2["Service"]["planSelectionTransition"] = () =>
    Effect.succeed({ type: "restart_session" }),
) =>
  ProviderSwitch.layer.pipe(
    Layer.provide(
      Layer.succeed(
        ProviderAdapterRegistry.ProviderAdapterRegistryV2,
        ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
          get: (instanceId) =>
            metadata[instanceId] === undefined
              ? Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                )
              : Effect.succeed({
                  instanceId,
                  driver,
                  getCapabilities: () => Effect.succeed(noModelSwitch),
                  planSelectionTransition,
                  openSession: () => Effect.die(new Error("unused")),
                }),
          list: () =>
            Effect.succeed(Object.keys(metadata).map((id) => ProviderInstanceId.make(id))),
          getMetadata: (instanceId) =>
            metadata[instanceId] === undefined
              ? Effect.fail(
                  new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
                )
              : Effect.succeed({
                  driver,
                  continuationKey: metadata[instanceId]!.continuationKey,
                  enabled: true,
                  capabilities: noModelSwitch,
                }),
        }),
      ),
    ),
  );

it.effect(
  "picks newest live session, falls back to native thread, and checks instance compatibility",
  () =>
    Effect.gen(function* () {
      const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
      const newerLive = ProviderSessionId.make("session_newer_live");
      const liveResult = yield* service.plan({
        projection: {
          ...baseProjection(),
          providerSessions: [
            ...baseProjection().providerSessions,
            {
              ...baseProjection().providerSessions[0]!,
              id: newerLive,
              updatedAt: DateTime.add(now, { seconds: 1 }),
            },
            deadSession("dead", "stopped", 2),
          ],
        },
        targetModelSelection: { instanceId: currentId, model: "gpt-5.2-codex" },
      });
      assert.equal(liveResult.transition.type, "restart_and_resume");
      assert.deepEqual(liveResult.releaseProviderSessionIds, [newerLive]);

      assert.equal(
        (yield* service.plan({
          projection: {
            ...baseProjection(),
            providerSessions: [deadSession("d1", "stopped"), deadSession("d2", "error", 2)],
          },
          targetModelSelection: { instanceId: currentId, model: "gpt-5.2-codex" },
        })).transition.type,
        "create_with_handoff",
      );
      assert.equal(
        (yield* service.plan({
          projection: deadNative(),
          targetModelSelection: { instanceId: currentId, model: "gpt-5.2-codex" },
        })).transition.type,
        "restart_and_resume",
      );
      assert.equal(
        (yield* service.plan({
          projection: baseProjection(),
          targetModelSelection: {
            instanceId: ProviderInstanceId.make("codex_compatible"),
            model: "gpt-5.1-codex",
          },
        })).transition.type,
        "restart_and_resume",
      );
      assert.equal(
        (yield* service.plan({
          projection: baseProjection(),
          targetModelSelection: {
            instanceId: ProviderInstanceId.make("codex_incompatible"),
            model: "gpt-5.1-codex",
          },
        })).transition.type,
        "create_with_handoff",
      );
    }).pipe(
      Effect.provide(
        layerTest({
          [currentId]: { continuationKey: "codex:primary" },
          codex_compatible: { continuationKey: "codex:primary" },
          codex_incompatible: { continuationKey: "codex:other" },
        }),
      ),
    ),
);

it.effect("applies next-turn model switch only when negotiated or detached, else rejects", () =>
  Effect.gen(function* () {
    const service = yield* ProviderSwitch.ProviderSwitchServiceV2;
    assert.equal(
      (yield* service.plan({
        projection: deadNative(CodexProviderCapabilitiesV2),
        targetModelSelection: { instanceId: currentId, model: "gpt-5.2-codex" },
      })).transition.type,
      "switch_model_in_session",
    );
    assert.equal(
      (yield* service.plan({
        projection: { ...deadNative(), providerSessions: [] },
        targetModelSelection: { instanceId: currentId, model: "gpt-5.2-codex" },
      })).transition.type,
      "switch_model_in_session",
    );
    assert.instanceOf(
      yield* service
        .plan({
          projection: deadNative(),
          targetModelSelection: { instanceId: currentId, model: "gpt-5.2-codex" },
        })
        .pipe(Effect.flip),
      ProviderSwitch.ProviderSwitchPlanError,
    );
  }).pipe(
    Effect.provide(
      layerTest({ [currentId]: { continuationKey: "codex:primary" } }, (i) =>
        Effect.succeed(acpSelectionTransition(i)),
      ),
    ),
  ),
);
