import type { RelayAgentActivityAggregateState } from "@cheche/contracts/relay";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RelayDb from "../db.ts";
import * as LiveActivities from "./LiveActivities.ts";

describe("LiveActivities", () => {
  it.effect(
    "writes aggregate JSONB directly in markDelivery without stringify/parse round-trips",
    () => {
      const insertedValues: Array<Record<string, unknown>> = [];
      const fakeDb = {
        insert: () => ({
          values: (values: Record<string, unknown>) => {
            insertedValues.push(values);
            return {
              onConflictDoUpdate: () => Effect.void,
            };
          },
        }),
      } as unknown as RelayDb.RelayDb["Service"];

      const aggregate: RelayAgentActivityAggregateState = {
        title: "1 active thread",
        subtitle: "Project",
        activeCount: 1,
        updatedAt: "2026-12-29T00:00:00.000Z",
        activities: [
          {
            environmentId:
              "env-1" as RelayAgentActivityAggregateState["activities"][number]["environmentId"],
            threadId:
              "thread-1" as RelayAgentActivityAggregateState["activities"][number]["threadId"],
            projectTitle: "Project",
            threadTitle: "Thread",
            modelTitle: "gpt-5.4",
            phase: "running",
            status: "Working",
            updatedAt: "2026-12-29T00:00:00.000Z",
            deepLink: "/threads/env-1/thread-1",
          },
        ],
      };

      return Effect.gen(function* () {
        const stringifySpy = vi.spyOn(JSON, "stringify");
        const parseSpy = vi.spyOn(JSON, "parse");
        try {
          const service = yield* LiveActivities.LiveActivities;
          yield* service.markDelivery({
            userId: "user-1",
            deviceId: "device-1",
            kind: "live_activity_update",
            aggregate,
            deliveredAt: "2026-12-29T00:00:00.000Z",
          });
          expect(stringifySpy).not.toHaveBeenCalled();
          expect(parseSpy).not.toHaveBeenCalled();
        } finally {
          stringifySpy.mockRestore();
          parseSpy.mockRestore();
        }
        expect(insertedValues).toHaveLength(1);
        expect(insertedValues[0]?.lastAggregateJson).toEqual(aggregate);
      }).pipe(
        Effect.provide(
          LiveActivities.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
        ),
      );
    },
  );

  it.effect("normalizes both object and pre-serialized JSONB columns in listTargets", () => {
    const fakeDb = {
      select: () => ({
        from: () => ({
          leftJoin: () => ({
            where: () =>
              Effect.succeed([
                {
                  user_id: "user-1",
                  device_id: "dev-obj",
                  platform: "ios",
                  ios_major_version: 18,
                  app_version: "1.0.0",
                  bundle_id: null,
                  aps_environment: null,
                  push_token: null,
                  push_to_start_token: null,
                  preferences_json: { notifyOnApproval: true },
                  activity_push_token: null,
                  remote_start_queued_at: null,
                  remote_started_at: null,
                  ended_at: null,
                  last_aggregate_json: { activeCount: 1 },
                  last_live_activity_delivery_at: null,
                },
                {
                  user_id: "user-1",
                  device_id: "dev-str",
                  platform: "android",
                  ios_major_version: null,
                  app_version: "1.0.0",
                  bundle_id: null,
                  aps_environment: null,
                  push_token: "fcm-tok",
                  push_to_start_token: null,
                  preferences_json: '{"notifyOnApproval":false}',
                  activity_push_token: null,
                  remote_start_queued_at: null,
                  remote_started_at: null,
                  ended_at: null,
                  last_aggregate_json: null,
                  last_live_activity_delivery_at: null,
                },
              ]),
          }),
        }),
      }),
    } as unknown as RelayDb.RelayDb["Service"];

    return Effect.gen(function* () {
      const service = yield* LiveActivities.LiveActivities;
      const targets = yield* service.listTargets({ userId: "user-1" });
      expect(targets[0]?.preferences_json).toBe('{"notifyOnApproval":true}');
      expect(targets[0]?.last_aggregate_json).toBe('{"activeCount":1}');
      expect(targets[1]?.preferences_json).toBe('{"notifyOnApproval":false}');
      expect(targets[1]?.last_aggregate_json).toBeNull();
    }).pipe(
      Effect.provide(
        LiveActivities.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });
});
