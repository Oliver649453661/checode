import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopTelemetryCancelDesktopUpdate,
  DesktopTelemetryCommitDesktopUpdate,
  DesktopTelemetryRequestDesktopUpdate,
  DesktopUpdateStatusReport,
} from "@cheche/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopRemoteUpdates from "./DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { makeHarness } from "./updatesTestHarness.ts";

// Updater runPromise handlers need real microtasks between test-runtime fiber yields.
const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i += 1) {
    yield* Effect.yieldNow;
    yield* Effect.promise(() => Promise.resolve());
  }
});

const request = (requestId: string): DesktopTelemetryRequestDesktopUpdate => ({
  version: 1,
  type: "requestDesktopUpdate",
  requestId,
});

const commit = (requestId: string): DesktopTelemetryCommitDesktopUpdate => ({
  version: 1,
  type: "commitDesktopUpdate",
  requestId,
});

const terminalReports = (reports: DesktopUpdateStatusReport[]) =>
  reports.filter((report) => report.outcome !== undefined);

function runRemoteUpdatesTest(
  harness: ReturnType<typeof makeHarness>,
  body: (context: {
    readonly reports: DesktopUpdateStatusReport[];
    readonly requests: Queue.Queue<DesktopTelemetryRequestDesktopUpdate>;
    readonly commits: Queue.Queue<DesktopTelemetryCommitDesktopUpdate>;
    readonly cancellations: Queue.Queue<DesktopTelemetryCancelDesktopUpdate>;
  }) => Effect.Effect<void, never, DesktopUpdates.DesktopUpdates | DesktopState.DesktopState>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<DesktopTelemetryRequestDesktopUpdate>();
      const commits = yield* Queue.unbounded<DesktopTelemetryCommitDesktopUpdate>();
      const cancellations = yield* Queue.unbounded<DesktopTelemetryCancelDesktopUpdate>();
      const reports: DesktopUpdateStatusReport[] = [];
      const publisher = DesktopTelemetryPublisher.DesktopTelemetryPublisher.of({
        latest: Effect.succeedNone,
        changes: Stream.empty,
        encoded: Stream.empty,
        handleControlForSource: () => Effect.void,
        removeControlSource: () => Effect.void,
        publishUpdateReport: (report) => Effect.sync(() => void reports.push(report)),
        updateRequests: Stream.fromQueue(requests),
        updateCommits: Stream.fromQueue(commits),
        updateCancellations: Stream.fromQueue(cancellations),
      });

      yield* (yield* DesktopUpdates.DesktopUpdates).configure;
      yield* DesktopRemoteUpdates.listen.pipe(
        Effect.provideService(DesktopTelemetryPublisher.DesktopTelemetryPublisher, publisher),
      );
      yield* settle;
      yield* body({ reports, requests, commits, cancellations });
    }),
  ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
}

describe("DesktopRemoteUpdates", () => {
  it.effect(
    "recovers a prepared update without renewing its lease and blocks conflicting tracks",
    () => {
      const harness = makeHarness();

      return runRemoteUpdatesTest(harness, ({ reports, requests, commits }) =>
        Effect.gen(function* () {
          yield* Queue.offer(requests, request("req-1"));
          yield* settle;
          harness.emit("update-available", { version: "1.2.4" });
          yield* settle;
          harness.emit("update-downloaded", { version: "1.2.4" });
          yield* settle;
          assert.equal(terminalReports(reports)[0]?.outcome, "ready-to-install");

          yield* Queue.offer(requests, {
            ...request("req-other-track"),
            channel: "nightly",
            targetVersion: "1.2.4-nightly.20261027.1",
          });
          yield* settle;
          assert.equal(terminalReports(reports)[1]?.outcome, "failed");
          assert.equal(
            terminalReports(reports)[1]?.reason,
            "A prepared desktop update is already in progress.",
          );

          yield* TestClock.adjust(Duration.minutes(4));
          harness.emit("update-available", { version: "1.2.4" });
          yield* settle;
          yield* Queue.offer(requests, request("req-retry"));
          yield* settle;
          assert.equal(terminalReports(reports)[2]?.preparedRequestId, "req-1");
          assert.equal(harness.downloadCount(), 1);

          yield* TestClock.adjust(Duration.minutes(1));
          yield* Queue.offer(commits, commit("req-1"));
          yield* settle;
          assert.equal(
            terminalReports(reports)[3]?.reason,
            "This desktop update is no longer prepared.",
          );
          assert.equal(harness.quitAndInstalls(), 0);

          yield* Queue.offer(requests, request("req-new"));
          yield* settle;
          yield* Queue.offer(commits, commit("req-new"));
          yield* settle;
          assert.equal(harness.quitAndInstalls(), 1);
        }),
      );
    },
  );

  it.effect(
    "refuses a track crossing whose feed has only an older build, and never offers it later",
    () => {
      const harness = makeHarness({ beforeSetUpdateChannel: Effect.void });

      return runRemoteUpdatesTest(harness, ({ reports, requests }) =>
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          const older = "1.2.4-nightly.20261020.1";
          yield* Queue.offer(requests, {
            ...request("req-older"),
            channel: "nightly",
            targetVersion: "1.2.4-nightly.20261027.1",
          });
          yield* settle;
          harness.emit("update-available", { version: older });
          yield* settle;
          harness.emit("update-available", { version: older });
          yield* settle;

          assert.deepEqual(
            terminalReports(reports).map((report) => [report.outcome, report.reason]),
            [["failed", "The desktop app found no build of 1.2.4-nightly.20261027.1."]],
          );
          assert.equal((yield* updates.getState).channel, "nightly");

          yield* Queue.offer(requests, request("req-plain"));
          yield* settle;
          harness.emit("update-available", { version: older });
          yield* settle;
          assert.isNull((yield* updates.getState).availableVersion);
          assert.equal(harness.downloadCount(), 0);
        }),
      );
    },
  );

  it.effect("does not run the installer twice for a repeated commit", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ requests, commits }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-repeat"));
        yield* settle;
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;

        yield* Queue.offer(commits, commit("req-repeat"));
        yield* settle;
        yield* Queue.offer(commits, commit("req-repeat"));
        yield* settle;
        assert.equal(harness.quitAndInstalls(), 1);
      }),
    );
  });

  it.effect("does not install after cancellation wins the commit claim", () => {
    const harness = makeHarness();

    return runRemoteUpdatesTest(harness, ({ reports, requests, commits, cancellations }) =>
      Effect.gen(function* () {
        yield* Queue.offer(requests, request("req-cancel"));
        yield* settle;
        harness.emit("update-available", { version: "1.2.4" });
        yield* settle;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* settle;

        yield* Queue.offer(cancellations, {
          version: 1,
          type: "cancelDesktopUpdate",
          requestId: "req-cancel",
        });
        yield* settle;
        yield* Queue.offer(commits, commit("req-cancel"));
        yield* settle;

        assert.equal(harness.quitAndInstalls(), 0);
        assert.deepEqual(
          terminalReports(reports)
            .filter((report) => report.requestId === "req-cancel")
            .map((report) => report.outcome),
          ["ready-to-install", "failed"],
        );
      }),
    );
  });
});
