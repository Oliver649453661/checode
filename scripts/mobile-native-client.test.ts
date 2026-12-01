import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  androidSdk,
  clientStatus,
  ensureClient,
  NativeClientError,
  prebuildAndroid,
  resolveArtifact,
} from "./mobile-native-client.ts";

const caches = [".gradle/history", "app/.cxx/object"];

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const mobile = yield* fs.makeTempDirectoryScoped({ prefix: "mobile-native-client-" });
  const android = path.join(mobile, "android");
  for (const cache of caches) {
    yield* fs.makeDirectory(path.dirname(path.join(android, cache)), { recursive: true });
    yield* fs.writeFileString(path.join(android, cache), cache);
  }
  const cleanPrebuild = Effect.gen(function* () {
    yield* fs.remove(android, { recursive: true });
    yield* fs.makeDirectory(path.join(android, "app"), { recursive: true });
    yield* fs.writeFileString(path.join(android, "app/build.gradle"), "regenerated");
  });
  const assertCachesRestored = Effect.gen(function* () {
    for (const cache of caches) {
      assert.strictEqual(yield* fs.readFileString(path.join(android, cache)), cache);
    }
    assert.deepStrictEqual(yield* fs.readDirectory(mobile), ["android"]);
  });
  return { fs, path, mobile, android, cleanPrebuild, assertCachesRestored };
});

it.layer(NodeServices.layer)("prebuildAndroid", (it) => {
  it.effect("keeps Gradle and native caches through a clean prebuild", () =>
    Effect.gen(function* () {
      const { fs, path, mobile, android, cleanPrebuild, assertCachesRestored } = yield* fixture;

      yield* prebuildAndroid(mobile, cleanPrebuild);

      assert.strictEqual(
        yield* fs.readFileString(path.join(android, "app/build.gradle")),
        "regenerated",
      );
      yield* assertCachesRestored;
    }),
  );

  it.effect("restores the caches and returns the error when prebuild fails", () =>
    Effect.gen(function* () {
      const { mobile, cleanPrebuild, assertCachesRestored } = yield* fixture;
      const failure = new NativeClientError({ message: "prebuild failed" });

      const error = yield* prebuildAndroid(
        mobile,
        cleanPrebuild.pipe(Effect.andThen(Effect.fail(failure))),
      ).pipe(Effect.flip);

      assert.strictEqual(error, failure);
      yield* assertCachesRestored;
    }),
  );
});

it.layer(NodeServices.layer)("androidSdk", (it) => {
  it.effect("skips a configured SDK path that holds no SDK", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "android-sdk-home-" });
      const sdk = path.join(home, "sdk");
      yield* fs.makeDirectory(path.join(sdk, "platform-tools"), { recursive: true });

      const resolved = yield* androidSdk.pipe(
        Effect.provideService(HostProcess.Environment, {
          HOME: home,
          ANDROID_HOME: path.join(home, "stale"),
          ANDROID_SDK_ROOT: sdk,
        }),
      );

      assert.strictEqual(resolved, sdk);
    }),
  );
});

it.layer(NodeServices.layer)("resolveArtifact (local cache mode)", (it) => {
  it.effect("reuses a locally cached APK without reading remote cache credentials", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-home-" });
      const fp = "a".repeat(40);
      const cachedDir = path.join(
        home,
        ".cache/checode/native-clients/artifacts/android/development-x86_64",
        fp,
      );
      yield* fs.makeDirectory(cachedDir, { recursive: true });
      yield* fs.writeFileString(path.join(cachedDir, "app-debug.apk"), "apk-bytes");
      yield* fs.writeFileString(`${cachedDir}.json`, JSON.stringify({ buildMs: 4200 }));

      let built = false;
      const resolved = yield* resolveArtifact(home, "android", "x86_64", fp, () =>
        Effect.sync(() => {
          built = true;
        }),
      );

      assert.strictEqual(built, false);
      assert.strictEqual(resolved.source, "local");
      assert.strictEqual(resolved.buildMs, 4200);
      assert.strictEqual(resolved.file, path.join(cachedDir, "app-debug.apk"));
    }),
  );

  it.effect("builds locally on cache miss and stores build metadata locally", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "native-client-miss-" });
      const fp = "b".repeat(40);

      const resolved = yield* resolveArtifact(home, "android", "arm64-v8a", fp, (_p, _abi, dir) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(dir, { recursive: true });
          yield* fs.writeFileString(path.join(dir, "app-debug.apk"), "built-apk");
        }),
      );

      assert.strictEqual(resolved.source, "build");
      assert.strictEqual(yield* fs.exists(resolved.file), true);
      assert.strictEqual(yield* fs.exists(`${resolved.directory}.json`), true);
    }),
  );

  it.effect("evaluates clientStatus and ensureClient strictly from local binary and record", () =>
    Effect.gen(function* () {
      const fp = "c".repeat(40);
      assert.strictEqual(clientStatus(fp, null, null), "missing");
      assert.strictEqual(clientStatus(fp, "bin-1", null), "unknown");
      assert.strictEqual(
        clientStatus(fp, "bin-1", { fingerprint: "other", binary: "bin-1" }),
        "stale",
      );
      assert.strictEqual(
        clientStatus(fp, "bin-1", { fingerprint: fp, binary: "bin-1" }),
        "compatible",
      );

      let saved: { fingerprint: string; binary: string } | null = null;
      let installedBinary: string | null = null;
      const result = yield* ensureClient({
        fingerprint: Effect.succeed(fp),
        installedBinary: Effect.sync(() => installedBinary),
        readRecord: Effect.succeed(null),
        install: () =>
          Effect.sync(() => {
            installedBinary = "bin-2";
            return "local" as const;
          }),
        saveRecord: (record) =>
          Effect.sync(() => {
            saved = record;
          }),
      });

      assert.strictEqual(result.installed, true);
      assert.strictEqual(result.source, "local");
      assert.deepStrictEqual(saved, { fingerprint: fp, binary: "bin-2" });
    }),
  );
});
