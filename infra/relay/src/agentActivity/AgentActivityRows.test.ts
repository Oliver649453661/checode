import type { RelayAgentActivityState } from "@cheche/contracts/relay";
import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RelayDb from "../db.ts";
import * as AgentActivityRows from "./AgentActivityRows.ts";

describe("AgentActivityRows", () => {
  it.effect("writes encoded JSONB objects directly without stringify/parse round-trips", () => {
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

    const state: RelayAgentActivityState = {
      environmentId: "env-1" as RelayAgentActivityState["environmentId"],
      threadId: "thread-1" as RelayAgentActivityState["threadId"],
      projectTitle: "Project",
      threadTitle: "Thread",
      modelTitle: "gpt-5.4",
      phase: "running",
      headline: "Running",
      updatedAt: "2026-12-29T00:00:00.000Z",
      deepLink: "/threads/env-1/thread-1",
    };

    return Effect.gen(function* () {
      const stringifySpy = vi.spyOn(JSON, "stringify");
      const parseSpy = vi.spyOn(JSON, "parse");
      try {
        const rows = yield* AgentActivityRows.AgentActivityRows;
        yield* rows.upsert({ environmentPublicKey: "pk-1", state });
        expect(stringifySpy).not.toHaveBeenCalled();
        expect(parseSpy).not.toHaveBeenCalled();
      } finally {
        stringifySpy.mockRestore();
        parseSpy.mockRestore();
      }
      expect(insertedValues).toHaveLength(1);
      expect(insertedValues[0]?.stateJson).toEqual(state);
    }).pipe(
      Effect.provide(
        AgentActivityRows.layer.pipe(Layer.provide(Layer.succeed(RelayDb.RelayDb, fakeDb))),
      ),
    );
  });
});
