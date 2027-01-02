import * as AgentActivityAlerts from "./agentActivityAlerts.ts";
import { ThreadId } from "@cheche/contracts";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
} from "@cheche/contracts/relay";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  makeApnsDeliveryJobPayload,
  signApnsDeliveryJob,
  type SignedApnsDeliveryJob,
} from "./apnsDeliveryJobs.ts";
import * as DeliveryAttempts from "./DeliveryAttempts.ts";
import * as LiveActivities from "./LiveActivities.ts";
import * as RelayConfiguration from "../Config.ts";
import * as ApnsDeliveryQueue from "./ApnsDeliveryQueue.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";
import * as ApnsDeliveries from "./ApnsDeliveries.ts";
import * as ApnsClient from "./ApnsClient.ts";
import * as ApnsProviderTokens from "./ApnsProviderTokens.ts";

const config = RelayConfiguration.RelayConfiguration.of({
  relayIssuer: "https://relay.example.test",
  apns: {
    environment: "sandbox",
    teamId: "team-id",
    keyId: "key-id",
    privateKey: Redacted.make("not-a-private-key"),
    bundleId: "com.cheche.checode.dev",
  },
  apnsDeliveryJobSigningSecret: Redacted.make("job-signing-secret"),
  clerkSecretKey: Redacted.make("clerk-secret"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "che-code-relay",
  cloudMintPrivateKey: Redacted.make("cloud-private-key"),
  cloudMintPublicKey: "cloud-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
});
const apnsKey = NodeCrypto.generateKeyPairSync("ec", {
  namedCurve: "P-256",
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const signingConfig = RelayConfiguration.RelayConfiguration.of({
  ...config,
  apns: { ...config.apns!, privateKey: Redacted.make(apnsKey.privateKey) },
});

const state: RelayAgentActivityState = {
  environmentId: "env" as RelayAgentActivityState["environmentId"],
  threadId: "thread" as RelayAgentActivityState["threadId"],
  projectTitle: "Project",
  threadTitle: "Thread",
  modelTitle: "gpt-5.4",
  phase: "running",
  headline: "Running",
  updatedAt: "1970-01-01T00:00:00.000Z",
  deepLink: "/",
};
const aggregate: RelayAgentActivityAggregateState = {
  title: "CheCode",
  subtitle: "Agent work in progress",
  activeCount: 1,
  updatedAt: state.updatedAt,
  activities: [
    {
      environmentId: state.environmentId,
      threadId: state.threadId,
      projectTitle: state.projectTitle,
      threadTitle: state.threadTitle,
      modelTitle: state.modelTitle,
      phase: state.phase,
      status: "Working",
      updatedAt: state.updatedAt,
      deepLink: state.deepLink,
    },
  ],
};
const prefsJson = (liveActivitiesEnabled: boolean, notificationsEnabled = true) =>
  JSON.stringify({
    liveActivitiesEnabled,
    notificationsEnabled,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  });
const enabledPrefs = prefsJson(true);
const laDisabledPrefs = prefsJson(false);
const allDisabledPrefs = prefsJson(false, false);

const target: LiveActivities.TargetRow = {
  user_id: "dev:julius",
  device_id: "device-1",
  platform: "ios",
  ios_major_version: 18,
  app_version: "1.0.0",
  bundle_id: null,
  aps_environment: null,
  push_token: null,
  push_to_start_token: "start-token",
  preferences_json: enabledPrefs,
  activity_push_token: "activity-token",
  remote_start_queued_at: null,
  remote_started_at: "1970-01-01T00:00:00.000Z",
  ended_at: null,
  last_aggregate_json: null,
  last_live_activity_delivery_at: null,
};
const pushOnly = {
  ...target,
  push_token: "apns-device-token",
  push_to_start_token: null,
  activity_push_token: null,
  remote_started_at: null,
};
const inputAggregate: RelayAgentActivityAggregateState = {
  ...aggregate,
  activities: [{ ...aggregate.activities[0]!, phase: "waiting_for_input", status: "Input" }],
};
const doneAggregate: RelayAgentActivityAggregateState = {
  ...aggregate,
  activeCount: 0,
  activities: [{ ...aggregate.activities[0]!, phase: "completed", status: "Done" }],
};
const note = {
  title: "Thread",
  body: "Input: Project",
  environmentId: "env",
  threadId: "thread",
  deepLink: "/",
};

const signJob = (
  opts: Partial<Parameters<typeof makeApnsDeliveryJobPayload>[0]> & {
    readonly kind: Parameters<typeof makeApnsDeliveryJobPayload>[0]["kind"];
    readonly jobId: string;
  },
  secret = config.apnsDeliveryJobSigningSecret,
) =>
  signApnsDeliveryJob({
    secret,
    payload: makeApnsDeliveryJobPayload({
      userId: target.user_id,
      deviceId: target.device_id,
      token: opts.kind === "push_notification" ? "apns-device-token" : "activity-token",
      aggregate: opts.kind === "live_activity_update" ? aggregate : null,
      createdAt: state.updatedAt,
      expiresAt: "1970-01-01T00:10:00.000Z",
      ...opts,
    }),
  });

function layerFor(input: {
  readonly attempts?: Array<DeliveryAttempts.DeliveryAttemptInput>;
  readonly sourceJobClaims?: ReadonlyMap<string, DeliveryAttempts.DeliverySourceJobClaimResult>;
  readonly queuedJobs?: Array<SignedApnsDeliveryJob>;
  readonly invalidatedTokens?: Array<
    Parameters<LiveActivities.LiveActivities["Service"]["invalidateDeliveryToken"]>[0]
  >;
  readonly currentTargets?: ReadonlyArray<LiveActivities.TargetRow>;
  readonly config?: RelayConfiguration.RelayConfiguration["Service"];
  readonly activityStates?: ReadonlyArray<RelayAgentActivityState>;
  readonly currentActivityStates?: ReadonlyArray<RelayAgentActivityState>;
  readonly execute?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>;
}) {
  const attempts = input.attempts ?? [];
  return ApnsDeliveries.layer.pipe(
    Layer.provideMerge(NodeCryptoLayer.layerMac),
    Layer.provide(ApnsClient.layer),
    Layer.provide(ApnsProviderTokens.layer),
    Layer.provide(ApnsDeliveryQueue.layer.pipe(Layer.provide(NodeCryptoLayer.layer))),
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AgentActivityRows.AgentActivityRows, {
          upsert: () => Effect.void,
          remove: () => Effect.void,
          pruneTerminal: () => Effect.void,
          listForUser: () => Effect.succeed([...(input.activityStates ?? [state])]),
          getForUserThread: ({ environmentId, threadId }) =>
            Effect.succeed(
              (input.currentActivityStates ?? input.activityStates ?? [state]).find(
                (c) => c.environmentId === environmentId && c.threadId === threadId,
              ) ?? null,
            ),
        }),
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, {
          send: (body) => Effect.sync(() => void input.queuedJobs?.push(body)),
        }),
        Layer.succeed(DeliveryAttempts.DeliveryAttempts, {
          pruneExpired: Effect.succeed(0),
          claimSourceJob: (attempt) =>
            Effect.sync(
              () =>
                input.sourceJobClaims?.get(attempt.sourceJobId) ??
                (attempts.push(attempt), "claimed" as const),
            ),
          completeSourceJob: (completion) =>
            Effect.sync(() => {
              const row = attempts.find((a) => a.sourceJobId === completion.sourceJobId);
              if (row) Object.assign(row, completion);
            }),
        }),
        Layer.succeed(LiveActivities.LiveActivities, {
          register: () => Effect.void,
          listTargets: () => Effect.succeed(input.currentTargets ?? [target]),
          listDeliveryTargetsForEnvironment: () => Effect.die("unused"),
          listIdleArmedTargets: () => Effect.succeed([]),
          markDelivery: () => Effect.void,
          invalidateDeliveryToken: (inv) =>
            Effect.sync(() => void input.invalidatedTokens?.push(inv)),
        }),
        RelayConfiguration.layer(input.config ?? config),
        input.execute
          ? Layer.succeed(HttpClient.HttpClient, HttpClient.make(input.execute))
          : FetchHttpClient.layer,
      ),
    ),
  );
}

describe("ApnsDeliveries", () => {
  it.effect.each([
    {
      label: "connecting becomes working",
      rows: [{ ...aggregate.activities[0]!, phase: "starting" as const, status: "Connecting" }],
      next: aggregate,
      nowMs: 5_000,
      queued: 1,
    },
    {
      label: "a settled terminal row leaves",
      rows: [
        aggregate.activities[0]!,
        {
          ...aggregate.activities[0]!,
          threadId: ThreadId.make("finished"),
          phase: "completed" as const,
          status: "Done",
        },
      ],
      next: aggregate,
      nowMs: 5_000,
      queued: 1,
    },
    {
      label: "timestamp-only inside window",
      rows: aggregate.activities,
      next: {
        ...aggregate,
        updatedAt: "1970-01-01T00:00:04.000Z",
        activities: [{ ...aggregate.activities[0]!, updatedAt: "1970-01-01T00:00:04.000Z" }],
      },
      nowMs: 5_000,
      queued: 0,
    },
    {
      label: "timestamp-only after window",
      rows: aggregate.activities,
      next: {
        ...aggregate,
        updatedAt: "1970-01-01T00:00:04.000Z",
        activities: [{ ...aggregate.activities[0]!, updatedAt: "1970-01-01T00:00:04.000Z" }],
      },
      nowMs: 19_000,
      queued: 1,
    },
  ])("handles throttling: $label", ({ rows, next, nowMs, queued }) => {
    const queuedJobs: SignedApnsDeliveryJob[] = [];
    return Effect.gen(function* () {
      const res = yield* (yield* ApnsDeliveries.ApnsDeliveries).sendForTarget({
        target: {
          ...target,
          last_aggregate_json: JSON.stringify({ ...aggregate, activities: rows }),
          last_live_activity_delivery_at: "1970-01-01T00:00:04.000Z",
        },
        aggregate: next,
        nowMs,
      });
      expect(res?.kind ?? null).toBe(queued ? "live_activity_update" : null);
      expect(queuedJobs).toHaveLength(queued);
      if (queued) expect(queuedJobs[0]?.payload.alert ?? null).toBeNull();
    }).pipe(Effect.provide(layerFor({ queuedJobs })));
  });

  it.effect(
    "respects Live Activity and notification permissions and describes only the published thread for push-only alerts",
    () => {
      const queuedJobs: SignedApnsDeliveryJob[] = [];
      const unrelated: RelayAgentActivityState = {
        ...state,
        threadId: "other-thread" as RelayAgentActivityState["threadId"],
        threadTitle: "Other thread",
        projectTitle: "Other project",
        deepLink: "/threads/env/other-thread",
      };
      return Effect.gen(function* () {
        const d = yield* ApnsDeliveries.ApnsDeliveries;
        const laOff = yield* d.sendForTarget({
          target: { ...target, push_token: "apns-device-token", preferences_json: laDisabledPrefs },
          aggregate: inputAggregate,
          state: { ...state, phase: "waiting_for_input" },
          nowMs: 5_000,
        });
        expect(laOff?.kind).toBe("live_activity_end");
        expect(queuedJobs.map((j) => j.payload.kind)).toEqual([
          "live_activity_end",
          "push_notification",
        ]);
        queuedJobs.length = 0;

        yield* d.sendForTarget({
          target: {
            ...target,
            push_token: "apns-device-token",
            preferences_json: allDisabledPrefs,
          },
          aggregate: inputAggregate,
          state: { ...state, phase: "waiting_for_input" },
          nowMs: 5_000,
        });
        expect(queuedJobs.map((j) => j.payload.kind)).toEqual(["live_activity_end"]);
        queuedJobs.length = 0;

        yield* d.sendForTarget({
          target: pushOnly,
          aggregate: doneAggregate,
          state: { ...state, phase: "completed" },
          nowMs: 5_000,
        });
        yield* d.sendForTarget({
          target: pushOnly,
          aggregate: doneAggregate,
          state: null,
          nowMs: 6_000,
        });
        yield* d.sendForTarget({
          target: pushOnly,
          aggregate: doneAggregate,
          state: unrelated,
          nowMs: 7_000,
        });
        yield* d.sendForTarget({
          target: pushOnly,
          aggregate: doneAggregate,
          state: { ...unrelated, phase: "waiting_for_input" },
          nowMs: 8_000,
        });
        expect(queuedJobs.map((j) => j.payload)).toMatchObject([
          {
            kind: "push_notification",
            notification: { title: "Thread", body: "Done: Project", threadId: "thread" },
          },
          {
            kind: "push_notification",
            notification: {
              title: "Other thread",
              body: "Input: Other project",
              threadId: "other-thread",
              deepLink: "/threads/env/other-thread",
            },
          },
        ]);
      }).pipe(Effect.provide(layerFor({ queuedJobs })));
    },
  );

  it.effect.each([
    { phase: "running", updatedAt: state.updatedAt, disabled: false, sends: false },
    { phase: "completed", updatedAt: state.updatedAt, disabled: false, sends: false },
    { phase: "completed", updatedAt: "1969-12-31T23:44:00.000Z", disabled: false, sends: true },
    { phase: "running", updatedAt: state.updatedAt, disabled: true, sends: true },
  ] as const)(
    "rechecks queued contentless end: $phase at $updatedAt disabled=$disabled",
    ({ phase, updatedAt, disabled, sends }) => {
      const requests: HttpClientRequest.HttpClientRequest[] = [];
      return Effect.gen(function* () {
        const res = yield* (yield* ApnsDeliveries.ApnsDeliveries).processSignedJob(
          yield* signJob({ kind: "live_activity_end", jobId: "job-end-1" }),
        );
        expect(res.ok).toBe(true);
        expect(requests).toHaveLength(sends ? 1 : 0);
        if (sends && requests[0]?.body._tag === "Uint8Array") {
          const { aps } = JSON.parse(new TextDecoder().decode(requests[0].body.body));
          expect([aps.event, aps.alert, aps.sound]).toEqual(["end", undefined, undefined]);
        }
      }).pipe(
        Effect.provide(
          layerFor({
            config: signingConfig,
            currentTargets: [
              { ...target, preferences_json: disabled ? laDisabledPrefs : enabledPrefs },
            ],
            activityStates: [{ ...state, phase, updatedAt }],
            execute: (req) =>
              Effect.sync(
                () => (
                  requests.push(req),
                  HttpClientResponse.fromWeb(req, new Response("", { status: 200 }))
                ),
              ),
          }),
        ),
      );
    },
  );

  it.effect(
    "processes signed push jobs, skips duplicates and stale tokens, and invalidates 410 tokens",
    () => {
      const waiting = { ...state, phase: "waiting_for_input" as const };
      return Effect.gen(function* () {
        const attempts: DeliveryAttempts.DeliveryAttemptInput[] = [];
        let apnsCalls = 0;
        const okJob = yield* signJob({
          kind: "push_notification",
          jobId: "job-push-1",
          notification: { ...note, phase: waiting.phase, updatedAt: waiting.updatedAt },
        });
        const ok = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) =>
          d.processSignedJob(okJob),
        ).pipe(
          Effect.provide(
            layerFor({
              attempts,
              currentTargets: [{ ...target, push_token: "apns-device-token" }],
              config: signingConfig,
              currentActivityStates: [waiting],
              execute: (req) =>
                Effect.sync(
                  () => (
                    apnsCalls++,
                    HttpClientResponse.fromWeb(req, new Response("", { status: 200 }))
                  ),
                ),
            }),
          ),
        );
        expect([ok.ok, apnsCalls, attempts[0]?.apnsStatus]).toEqual([true, 1, 200]);

        let dupCalls = 0;
        const dupJob = yield* signJob({
          kind: "push_notification",
          jobId: "job-dup",
          notification: note,
        });
        const dup = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) =>
          d.processSignedJob(dupJob),
        ).pipe(
          Effect.provide(
            layerFor({
              sourceJobClaims: new Map([["job-dup", "completed"]]),
              config: signingConfig,
              execute: (req) =>
                Effect.sync(
                  () => (
                    dupCalls++,
                    HttpClientResponse.fromWeb(req, new Response("", { status: 200 }))
                  ),
                ),
            }),
          ),
        );
        expect([dup.apnsReason, dupCalls]).toEqual(["Duplicate APNs delivery job skipped.", 0]);

        const staleAttempts: DeliveryAttempts.DeliveryAttemptInput[] = [];
        const staleJob = yield* signJob({
          kind: "live_activity_update",
          jobId: "job-stale",
          token: "stale-token",
        });
        const stale = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) =>
          d.processSignedJob(staleJob),
        ).pipe(
          Effect.provide(
            layerFor({
              attempts: staleAttempts,
              config: signingConfig,
              execute: (req) =>
                Effect.sync(() =>
                  HttpClientResponse.fromWeb(req, new Response("", { status: 200 })),
                ),
            }),
          ),
        );
        expect([stale.apnsReason, staleAttempts[0]?.apnsReason]).toEqual([
          "Stale APNs delivery job skipped.",
          "Stale APNs delivery job skipped.",
        ]);

        const invalidatedTokens: Array<
          Parameters<LiveActivities.LiveActivities["Service"]["invalidateDeliveryToken"]>[0]
        > = [];
        const goneJob = yield* signJob({
          kind: "live_activity_update",
          jobId: "job-410",
          token: "activity-token",
        });
        const gone = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) =>
          d.processSignedJob(goneJob),
        ).pipe(
          Effect.provide(
            layerFor({
              invalidatedTokens,
              config: signingConfig,
              execute: (req) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    req,
                    Response.json({ reason: "Unregistered" }, { status: 410 }),
                  ),
                ),
            }),
          ),
        );
        expect([gone.ok, gone.apnsStatus, gone.apnsReason]).toEqual([false, 410, "Unregistered"]);
        expect(invalidatedTokens).toMatchObject([
          { userId: target.user_id, deviceId: target.device_id, kind: "live_activity_update" },
        ]);
      }).pipe(Effect.provide(NodeCryptoLayer.layerMac));
    },
  );

  it.effect("delivers to other devices without reordering a device's queued jobs", () =>
    Effect.gen(function* () {
      const attempts: DeliveryAttempts.DeliveryAttemptInput[] = [];
      const requests: string[] = [];
      let firstReq = true;
      const firstStarted = yield* Deferred.make<void>();
      const otherDone = yield* Deferred.make<void>();
      const devices = [
        { ...target, push_token: "first-token" },
        { ...target, device_id: "device-2", push_token: "other-token" },
      ];
      const jobs = yield* Effect.forEach([devices[0]!, devices[0]!, devices[1]!], (d, i) =>
        signJob({
          kind: "push_notification",
          deviceId: d.device_id,
          token: d.push_token,
          notification: { ...note, body: "Done", threadId: `thread-${i}` },
          jobId: `job-${i}`,
        }),
      );
      const batch = yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) =>
        d.processBatch(Stream.fromIterable(jobs.map((body) => ({ body })))),
      ).pipe(
        Effect.provide(
          layerFor({
            attempts,
            currentTargets: devices,
            config: signingConfig,
            execute: (req) =>
              Effect.gen(function* () {
                requests.push(req.url.split("/").at(-1)!);
                if (req.url.endsWith("/other-token")) yield* Deferred.succeed(otherDone, undefined);
                else if (firstReq) {
                  firstReq = false;
                  yield* Deferred.succeed(firstStarted, undefined);
                  yield* Deferred.await(otherDone);
                }
                return HttpClientResponse.fromWeb(req, new Response("", { status: 200 }));
              }),
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(firstStarted);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(batch);
      expect(requests.indexOf("other-token")).toBeLessThan(requests.lastIndexOf("first-token"));
      expect(
        attempts.filter((a) => a.deviceId === target.device_id).map((a) => a.sourceJobId),
      ).toEqual(["job-0", "job-1"]);
    }).pipe(Effect.provide(NodeCryptoLayer.layerMac)),
  );

  it.effect("alerts on fast completion when not replayed and suppresses replay alerts", () =>
    Effect.gen(function* () {
      const old = {
        ...aggregate,
        activeCount: 0,
        activities: [
          {
            ...aggregate.activities[0]!,
            threadId: "old" as RelayAgentActivityState["threadId"],
            phase: "completed" as const,
          },
        ],
      };
      const device = { ...target, last_aggregate_json: JSON.stringify(old) };
      const liveJobs: SignedApnsDeliveryJob[] = [];
      yield* Effect.gen(function* () {
        const d = yield* ApnsDeliveries.ApnsDeliveries;
        yield* d.sendForTarget({ target: device, aggregate, nowMs: 0 });
        yield* d.sendForTarget({ target: device, aggregate: doneAggregate, nowMs: 0 });
      }).pipe(Effect.provide(layerFor({ queuedJobs: liveJobs, currentTargets: [device] })));
      expect(liveJobs.some((x) => x.payload.alert != null)).toBe(true);

      const replayJobs: SignedApnsDeliveryJob[] = [];
      yield* Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (d) =>
        d.sendForTarget({
          target: {
            ...target,
            last_aggregate_json: JSON.stringify({
              ...aggregate,
              activities: [
                {
                  ...aggregate.activities[0]!,
                  threadId: "other" as RelayAgentActivityState["threadId"],
                },
              ],
            }),
          },
          aggregate: doneAggregate,
          nowMs: 0,
          replay: true,
        }),
      ).pipe(Effect.provide(layerFor({ queuedJobs: replayJobs })));
      expect([replayJobs.length, replayJobs[0]?.payload.alert]).toEqual([1, undefined]);
    }),
  );

  it.effect.each(
    (["live_activity_update", "push_notification"] as const).flatMap((kind) =>
      (["bundle", "environment", "legacy"] as const).map((changed) => ({ kind, changed })),
    ),
  )("routes $kind using current registration with $changed metadata", ({ kind, changed }) => {
    const requests: HttpClientRequest.HttpClientRequest[] = [];
    return Effect.gen(function* () {
      const res = yield* (yield* ApnsDeliveries.ApnsDeliveries).processSignedJob(
        yield* signJob({
          kind,
          token: "unchanged-token",
          ...(changed === "legacy"
            ? {}
            : { bundleId: "com.cheche.checode.dev", apsEnvironment: "sandbox" as const }),
          ...(kind === "push_notification" ? { notification: note } : {}),
          jobId: `metadata-${kind}-${changed}`,
        }),
      );
      expect(res.ok).toBe(true);
      expect(requests[0]?.url).toBe(
        `${changed === "environment" ? "https://api.push.apple.com" : "https://api.sandbox.push.apple.com"}/3/device/unchanged-token`,
      );
      expect(requests[0]?.headers["apns-topic"]).toBe(
        `${changed === "bundle" ? "com.cheche.checode.preview" : "com.cheche.checode.dev"}${kind === "live_activity_update" ? ".push-type.liveactivity" : ""}`,
      );
    }).pipe(
      Effect.provide(
        layerFor({
          config: signingConfig,
          currentTargets: [
            {
              ...target,
              push_token: "unchanged-token",
              activity_push_token: "unchanged-token",
              bundle_id:
                changed === "bundle" ? "com.cheche.checode.preview" : "com.cheche.checode.dev",
              aps_environment: changed === "environment" ? "production" : "sandbox",
            },
          ],
          execute: (req) =>
            Effect.sync(
              () => (
                requests.push(req),
                HttpClientResponse.fromWeb(req, new Response("", { status: 200 }))
              ),
            ),
        }),
      ),
    );
  });
});

describe("live activity alert decisions", () => {
  const preferences = {
    liveActivitiesEnabled: true,
    notificationsEnabled: true,
    notifyOnApproval: true,
    notifyOnInput: true,
    notifyOnCompletion: true,
    notifyOnFailure: true,
  };
  const attentionRow = {
    ...aggregate.activities[0]!,
    threadId: "thread-2" as RelayAgentActivityState["threadId"],
    threadTitle: "Blocked thread",
    phase: "waiting_for_approval" as const,
    status: "Approval",
  };
  const next = {
    ...aggregate,
    activeCount: 0,
    activities: [
      attentionRow,
      { ...aggregate.activities[0]!, phase: "completed" as const, status: "Done" },
    ],
  };

  it("alerts only on transitions from a delivered baseline and honors notifyOnCompletion", () => {
    expect(
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: aggregate,
        nextAggregate: {
          ...aggregate,
          activeCount: 2,
          activities: [...aggregate.activities, attentionRow],
        },
        preferences,
      }),
    ).toEqual({ title: "Blocked thread", body: "Approval: Project" });
    expect(
      AgentActivityAlerts.alertForAttentionTransition({
        previousAggregate: null,
        nextAggregate: { ...aggregate, activities: [attentionRow] },
        preferences,
      }),
    ).toBeNull();
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: aggregate,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toEqual({ title: "Thread", body: "Done: Project" });
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: aggregate,
        nextAggregate: next,
        preferences: { ...preferences, notifyOnCompletion: false },
        nowMs: 0,
      }),
    ).toBeNull();
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: null,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toBeNull();
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: next,
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toBeNull();
    expect(
      AgentActivityAlerts.alertForNewlyTerminal({
        previousAggregate: { ...aggregate, activities: [attentionRow] },
        nextAggregate: next,
        preferences,
        nowMs: 0,
      }),
    ).toBeNull();
  });
});
