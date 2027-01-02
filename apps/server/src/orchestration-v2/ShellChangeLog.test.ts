import { describe, expect, it } from "@effect/vitest";
import type { ApplicationStoredEvent } from "@cheche/contracts";
import * as Effect from "effect/Effect";

import { makeShellChangeLog, shellReplayFromChanges } from "./ShellChangeLog.ts";
import {
  coalesceShellApplicationEvents,
  planShellResume,
  shouldPublishShellApplicationEvent,
  toShellApplicationEvent,
} from "./ShellStream.ts";

const threadEvent = (sequence: number, threadId: string, type: string, payload: object = {}) =>
  ({ sequence, commandId: null, event: { threadId, type, payload } }) as ApplicationStoredEvent;
const projectEvent = (sequence: number, projectId: string, type: string) =>
  ({ sequence, aggregateKind: "project", aggregateId: projectId, type }) as ApplicationStoredEvent;
const created = (sequence: number, threadId: string, subagent: boolean) =>
  threadEvent(sequence, threadId, "thread.created", {
    lineage: { relationshipToParent: subagent ? "subagent" : null },
  });
const rng = (seed: number) => {
  let state = seed;
  return (n: number) => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0) % n;
};
const UPDATES: ReadonlyArray<readonly [string, object?]> = [
  ["message.updated"],
  ["turn-item.updated", { type: "command_execution" }],
  ["turn-item.updated", { type: "secret_request" }],
  ["run.updated"],
  ["thread.settled"],
  ["thread.deleted"],
];

describe("ShellChangeLog", () => {
  it("matches replaying and coalescing events after any cursor", () => {
    const next = rng(7);
    const events: Array<ApplicationStoredEvent> = [
      created(1, "parent", false),
      created(2, "child", true),
      projectEvent(3, "project:a", "project.created"),
    ];
    for (let sequence = 4; sequence <= 1_000; sequence++) {
      if (sequence === 500) {
        events.push(created(sequence, "late-child", true));
        continue;
      }
      if (next(20) === 0) {
        events.push(
          projectEvent(
            sequence,
            "project:a",
            next(4) === 0 ? "project.deleted" : "project.meta-updated",
          ),
        );
        continue;
      }
      const threads = sequence > 500 ? ["parent", "child", "late-child"] : ["parent", "child"];
      const [type, payload] = UPDATES[next(UPDATES.length)]!;
      events.push(threadEvent(sequence, threads[next(threads.length)]!, type, payload));
    }
    const log = makeShellChangeLog();
    log.record(events);
    for (const afterSequence of [0, 3, 499, 500, 995, 1_000]) {
      const replayedIds = new Set(["child"]);
      const loggedIds = new Set(["child"]);
      const expected = coalesceShellApplicationEvents(
        events
          .filter(
            (e) => e.sequence > afterSequence && shouldPublishShellApplicationEvent(e, replayedIds),
          )
          .map(toShellApplicationEvent),
      );
      expect(
        shellReplayFromChanges(log.changesAfter(afterSequence)!.changes, afterSequence, loggedIds),
      ).toEqual(expected);
      expect(loggedIds).toEqual(replayedIds);
    }
  });

  it.effect(
    "uses changes for large gaps and falls back to snapshot on eviction, gap, or duplicate",
    () =>
      Effect.gen(function* () {
        const plan = (
          log: ReturnType<typeof makeShellChangeLog>,
          after: number,
          head: number,
          bytes = 0,
        ) =>
          planShellResume(
            {
              prunedThroughSequence: Effect.succeed(0),
              getReplayStats: () =>
                Effect.succeed({ eventCount: head - after, rawPayloadBytes: bytes }),
              shellChangesAfter: (afterSequence) =>
                Effect.sync(() => log.changesAfter(afterSequence)),
            },
            after,
            head,
          );
        const large = makeShellChangeLog();
        const ids = Array.from({ length: 10 }, (_, i) => `t:${i}`);
        large.record(ids.map((id, i) => created(i + 1, id, i < 8)));
        large.record(
          Array.from({ length: 5_000 }, (_, i) =>
            threadEvent(11 + i, ids[i % ids.length]!, "run.updated"),
          ),
        );
        expect((yield* plan(large, 10, 5_010)).kind).toBe("changes");
        expect((yield* plan(large, 4_500, 5_010)).kind).toBe("events");

        const capped = makeShellChangeLog(10);
        const over = (after: number, head: number) =>
          plan(capped, after, head, Number.MAX_SAFE_INTEGER).pipe(Effect.map((r) => r.kind));
        expect(yield* over(0, 5)).toBe("snapshot");
        capped.record(
          Array.from({ length: 11 }, (_, i) => threadEvent(i + 1, `t:${i}`, "run.updated")),
        );
        expect(yield* over(0, 11)).toBe("snapshot");
        expect(yield* over(1, 11)).toBe("changes");
        expect(yield* over(1, 12)).toBe("snapshot");
        capped.record([threadEvent(13, "t:0", "run.updated")]);
        expect(yield* over(11, 13)).toBe("snapshot");
        capped.record([threadEvent(13, "t:1", "run.updated")]);
        expect(yield* over(12, 13)).toBe("snapshot");
      }),
  );
});
