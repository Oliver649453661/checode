import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopUpdateMarker from "./DesktopUpdateMarker.ts";

it.effect("waits only until expiry without deleting another launcher's update marker", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const marker = yield* DesktopUpdateMarker.DesktopUpdateMarker;
    const file = yield* fs.makeTempFileScoped();
    yield* fs.writeFileString(file, JSON.stringify({ startedAt: 0, expiresAt: 60_000 }));
    yield* TestClock.setTime(8_000);
    assert.deepStrictEqual(yield* marker.remainingWait(file), Option.some(52_000));
    yield* TestClock.setTime(60_000);
    assert.isTrue(Option.isNone(yield* marker.remainingWait(file)));
    assert.isTrue(yield* fs.exists(file));
  }).pipe(Effect.provide(DesktopUpdateMarker.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
);
