import { assert, describe, it } from "@effect/vitest";
import { DesktopUpdateStateSchema } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronUpdater from "../electron/ElectronUpdater.ts";
import * as DesktopUpdatePolicy from "./DesktopUpdatePolicy.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { flushCallbacks, makeHarness } from "./updatesTestHarness.ts";

const encodeUpdateState = Schema.encodeEffect(DesktopUpdateStateSchema);

const nextPublishedState = (emit: () => void) =>
  Effect.gen(function* () {
    const updates = yield* DesktopUpdates.DesktopUpdates;
    const { changes } = yield* updates.subscribe;
    const published = yield* Stream.runHead(changes).pipe(Effect.forkChild);
    emit();
    yield* Fiber.join(published);
    return yield* updates.getState;
  });

const withHarness = <A, E>(
  harness: ReturnType<typeof makeHarness>,
  body: Effect.Effect<
    A,
    E,
    DesktopUpdates.DesktopUpdates | DesktopState.DesktopState | Scope.Scope
  >,
) => Effect.scoped(body).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));

describe("DesktopUpdates", () => {
  it.effect("installs the retained download when a stale feed offers an older release", () => {
    let published: string | null = "1.2.5";
    let installedVersion: string | null | undefined;
    const harness = makeHarness({
      checkForUpdates: Effect.sync(() => harness.emit("update-available", { version: published })),
      downloadUpdate: Effect.sync(() => harness.emit("update-downloaded", { version: "1.2.5" })),
      quitAndInstall: Effect.sync(() => {
        installedVersion = harness.sentStates.at(-1)?.downloadedVersion;
      }),
    });

    return withHarness(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("poll");
        yield* updates.download;
        yield* flushCallbacks;

        published = "1.2.4";
        const result = yield* updates.installPrepared("1.2.5");
        assert.isTrue(result.accepted);
        assert.equal(harness.downloadCount(), 1);
        assert.equal(installedVersion, "1.2.5");
      }),
    );
  });

  // regression: #19291 an install that did apply was still flagged as not applied
  it.effect("flags only installs that did not apply across startup and checks", () =>
    Effect.gen(function* () {
      const failed = makeHarness({
        installRecord: JSON.stringify({ fromVersion: "1.2.3", targetVersion: "1.2.4" }),
      });
      yield* withHarness(
        failed,
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
          assert.isDefined(failed.previousInstallRecord());
          failed.emit("update-available", { version: "1.2.4" });
          yield* flushCallbacks;
          assert.equal((yield* updates.getState).notAppliedVersion, "1.2.4");
        }),
      );

      const applied = makeHarness({
        installRecord: JSON.stringify({ fromVersion: "1.2.2", targetVersion: "1.2.3" }),
      });
      yield* withHarness(
        applied,
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          assert.isUndefined((yield* updates.getState).notAppliedVersion);
          assert.isUndefined(applied.previousInstallRecord());
        }),
      );
    }),
  );

  it.effect("keeps windows and restarts backends when quitAndInstall fails", () => {
    const harness = makeHarness({
      quitAndInstall: Effect.fail(
        new ElectronUpdater.ElectronUpdaterQuitAndInstallError({
          channel: "latest",
          isSilent: true,
          isForceRunAfter: true,
          cause: new Error("installer refused"),
        }),
      ),
    });

    return withHarness(
      harness,
      Effect.gen(function* () {
        const desktopState = yield* DesktopState.DesktopState;
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        assert.isTrue((yield* updates.install).accepted);
        assert.isFalse(yield* Ref.get(desktopState.quitting));
        assert.deepEqual(harness.installSteps, [
          "closeSshTunnels",
          "quitAndInstall",
          "startBackend",
        ]);
        assert.equal(harness.updateRestartMarkers.size, 0);
        assert.isUndefined(harness.updateInProgressMarker());
        assert.equal(harness.installRecords.size, 0);
      }),
    );
  });

  it.effect("restores only desired-running instances after an installer error event", () => {
    const starts: string[] = [];
    const stops: string[] = [];
    const makeInstance = (id: DesktopBackendPool.BackendInstanceId, initiallyRunning: boolean) => {
      let desiredRunning = initiallyRunning;
      return {
        id,
        label: Effect.succeed(id),
        currentConfig: Effect.succeedNone,
        start: Effect.sync(() => {
          starts.push(id);
          desiredRunning = true;
        }),
        stop: () =>
          Effect.sync(() => {
            stops.push(id);
            desiredRunning = false;
          }),
        snapshot: Effect.sync(() => ({
          desiredRunning,
          ready: false,
          activePid: Option.none(),
          restartAttempt: 0,
          restartScheduled: false,
        })),
        waitForReady: () => Effect.succeed(true),
      } satisfies DesktopBackendPool.DesktopBackendInstance;
    };
    const primary = makeInstance(DesktopBackendPool.PRIMARY_INSTANCE_ID, false);
    const wsl = makeInstance(DesktopBackendPool.BackendInstanceId("wsl:default"), true);
    const harness = makeHarness({ backendInstances: [primary, wsl] });

    return withHarness(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        harness.emit("update-downloaded", { version: "1.2.4" });
        yield* flushCallbacks;

        yield* updates.install;
        assert.sameMembers(stops, [primary.id, wsl.id]);
        const { changes } = yield* updates.subscribe;
        const recovered = yield* Stream.runHead(changes).pipe(Effect.forkChild);
        yield* flushCallbacks;
        harness.emit("error", new Error("native installer refused"));
        assert.equal(Option.getOrThrow(yield* Fiber.join(recovered)).errorContext, "install");
        assert.deepEqual(starts, [wsl.id]);
      }),
    );
  });

  it.effect("offers nothing below a track switch's checked release", () => {
    const harness = makeHarness({
      appVersion: "1.2.4-nightly.20261027.1",
      beforeSetUpdateChannel: Effect.void,
    });

    return withHarness(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.setChannel("latest", { minimumVersion: "1.2.3" });

        harness.emit("update-available", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).availableVersion);
        harness.emit("update-downloaded", { version: "1.2.2" });
        yield* flushCallbacks;
        assert.isNull((yield* updates.getState).downloadedVersion);

        harness.emit("update-available", { version: "1.2.3" });
        yield* flushCallbacks;
        assert.equal((yield* updates.getState).availableVersion, "1.2.3");
      }),
    );
  });

  it.effect("keeps a saved Nightly track across a restart without crossing on its own", () => {
    const harness = makeHarness({ savedChannel: "nightly" });

    return withHarness(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* updates.check("startup");
        const state = yield* nextPublishedState(() =>
          harness.emit("update-available", { version: "1.2.4-nightly.20261027.1" }),
        );
        assert.equal(state.channel, "nightly");
        assert.isNull(state.availableVersion);
        assert.equal(state.status, "error");
        assert.deepEqual(state.trackMismatch, { buildChannel: "latest" });
        assert.deepEqual(harness.checkAllowedDowngrade, [false]);
      }),
    );
  });
});

describe("describeUpdateErrorCause", () => {
  it("removes URLs, credentials, response bodies, and headers from summaries", () => {
    const messages = [
      "Cannot download https://user:url-secret@example.com/update?token=query-secret, status 403",
      "Request failed: Bearer bearer-secret",
      "Request failed: Basic basic-secret",
      "Request failed: Authorization: Bearer header-secret",
      "Request failed: Cookie=session-secret",
      "Request failed: api_key=\"key-secret\" password='password-secret' access_token=token-secret",
      '404 Not Found\n{"body":"body-secret"}\nHeaders: cookie=header-secret',
      "Request failed\rHeaders: cookie=header-secret",
    ];
    for (const message of messages) {
      const summary = DesktopUpdates.describeUpdateErrorCause(new Error(message));
      assert.include(summary, "Error:");
      assert.notInclude(summary, "secret");
      assert.notInclude(summary, "https://");
      assert.notInclude(summary, "Headers:");
    }
    assert.equal(
      DesktopUpdates.describeUpdateErrorCause("404 Not Found\nbody-secret"),
      "404 Not Found",
    );
  });
});

describe("DesktopUpdates under a managed policy", () => {
  const message = "Example Corp manages CheCode updates.";
  const managed = (
    policy: Partial<DesktopUpdatePolicy.UpdatePolicy>,
  ): DesktopUpdatePolicy.UpdatePolicy => ({
    ...DesktopUpdatePolicy.unmanagedUpdatePolicy,
    message,
    ...policy,
  });

  it.effect("never checks when updates are off", () => {
    const harness = makeHarness({ policy: managed({ mode: "off" }) });

    return withHarness(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        yield* TestClock.adjust("10 minutes");

        const state = yield* updates.getState;
        assert.equal(state.status, "disabled");
        assert.isFalse((yield* updates.check("menu")).checked);
        assert.deepEqual(yield* updates.disabledReason, Option.some(message));
        assert.equal(harness.checkCount(), 0);
        assert.equal(harness.listenerCount(), 0);
      }),
    );
  });

  it.effect("updates from the administrator's feed despite mock flag", () => {
    const harness = makeHarness({
      env: { CHECODE_DESKTOP_MOCK_UPDATES: "true" },
      policy: managed({ feedUrl: "https://updates.example.com/checode" }),
    });

    return withHarness(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        assert.equal((yield* updates.getState).status, "idle");
        assert.deepEqual(harness.feedUrls(), [
          { provider: "generic", url: "https://updates.example.com/checode" },
        ]);
      }),
    );
  });

  it.effect("refuses nightly and holds a nightly install until switched to stable", () =>
    Effect.gen(function* () {
      const stable = makeHarness({ policy: managed({ allowNightly: false }) });
      yield* withHarness(
        stable,
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          const error = yield* updates.setChannel("nightly").pipe(Effect.flip);
          assert.equal(error._tag, "DesktopUpdateChannelManagedError");
          assert.equal((yield* updates.getState).channel, "latest");
        }),
      );

      const nightly = makeHarness({
        appVersion: "1.2.3-nightly.20261028.1",
        policy: managed({ allowNightly: false, feedUrl: "https://updates.example.com/checode" }),
      });
      yield* withHarness(
        nightly,
        Effect.gen(function* () {
          const updates = yield* DesktopUpdates.DesktopUpdates;
          yield* updates.configure;
          yield* TestClock.adjust("10 minutes");

          const held = yield* updates.getState;
          assert.equal(held.status, "disabled");
          assert.isTrue(held.channelBlockedByPolicy);
          assert.isTrue((yield* encodeUpdateState(held)).channelBlockedByPolicy);
          assert.equal(nightly.checkCount(), 0);

          const switched = yield* updates.setChannel("latest");
          assert.equal(switched.channel, "latest");
          assert.isTrue(switched.enabled);
          assert.equal(nightly.checkCount(), 1);
        }),
      );
    }),
  );

  it.effect("defaults auto-updates off when CHECODE_DISABLE_AUTO_UPDATE is unset", () => {
    const harness = makeHarness({
      policy: {
        mode: "auto",
        feedUrl: "https://updates.example.com/checode",
        allowNightly: true,
        message: null,
      },
      env: {
        CHECODE_DISABLE_AUTO_UPDATE: undefined,
        CHECODE_DESKTOP_MOCK_UPDATES: undefined,
      },
    });

    return withHarness(
      harness,
      Effect.gen(function* () {
        const updates = yield* DesktopUpdates.DesktopUpdates;
        yield* updates.configure;
        const state = yield* updates.getState;
        assert.isFalse(state.enabled);
        assert.equal(state.status, "disabled");
        assert.include(state.message ?? "", "CHECODE_DISABLE_AUTO_UPDATE=false");
        assert.deepEqual(harness.feedUrls(), []);
      }),
    );
  });
});
