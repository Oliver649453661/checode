import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, type PersistedSavedEnvironmentRecord } from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopSavedEnvironments from "./DesktopSavedEnvironments.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

const savedRegistryRecord: PersistedSavedEnvironmentRecord = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.com/",
  wsBaseUrl: "wss://remote.example.com/",
  createdAt: "2026-04-09T00:00:00.000Z",
  lastConnectedAt: "2026-04-09T01:00:00.000Z",
  desktopSsh: {
    alias: "devbox",
    hostname: "devbox.example.com",
    username: "julius",
    port: 22,
  },
};

const seedRegistry = Effect.fn(function* (encryptedBearerToken: string) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
  yield* fileSystem.writeFileString(
    environment.savedEnvironmentRegistryPath,
    JSON.stringify({ version: 1, records: [{ ...savedRegistryRecord, encryptedBearerToken }] }),
  );
});

const withSavedEnvironments = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopSavedEnvironments.DesktopSavedEnvironments>,
  availableSecretStorage = true,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "che-desktop-saved-environments-test-",
    });
    const layerDependencies = Layer.mergeAll(
      DesktopEnvironment.layer({
        dirname: "/repo/apps/desktop/src",
        homeDirectory: baseDir,
        platform: "darwin",
        processArch: "x64",
        appVersion: "1.2.3",
        appPath: "/repo",
        isPackaged: true,
        resourcesPath: "/missing/resources",
        runningUnderArm64Translation: false,
      }).pipe(
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ CHECODE_HOME: baseDir })),
        ),
      ),
      Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
        isEncryptionAvailable: Effect.succeed(availableSecretStorage),
        encryptString: (value) => Effect.succeed(textEncoder.encode(`enc:${value}`)),
        decryptString: (value) => {
          const decoded = textDecoder.decode(value);
          return decoded.startsWith("enc:")
            ? Effect.succeed(decoded.slice("enc:".length))
            : Effect.fail(
                new ElectronSafeStorage.ElectronSafeStorageDecryptError({
                  cause: new Error("invalid secret"),
                }),
              );
        },
        selectedStorageBackend: Effect.succeedNone,
      } satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]),
      NodeServices.layer,
    );
    return yield* effect.pipe(
      Effect.provide(DesktopSavedEnvironments.layer.pipe(Layer.provideMerge(layerDependencies))),
    );
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopSavedEnvironments", () => {
  it.effect("loads lenient saved environment registry documents", () =>
    withSavedEnvironments(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const savedEnvironments = yield* DesktopSavedEnvironments.DesktopSavedEnvironments;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.savedEnvironmentRegistryPath,
          `{
            // Comments and trailing commas match browser saved environments.
            "version": 1,
            "records": [
              {
                "environmentId": "${savedRegistryRecord.environmentId}",
                "label": "Remote environment",
                "httpBaseUrl": "https://remote.example.com/",
                "wsBaseUrl": "wss://remote.example.com/",
                "createdAt": "2026-04-09T00:00:00.000Z",
                "lastConnectedAt": "2026-04-09T01:00:00.000Z",
                "desktopSsh": { "alias": "devbox", "hostname": "devbox.example.com", "username": "julius", "port": 22, },
              },
            ],
          }\n`,
        );
        assert.deepEqual(yield* savedEnvironments.getRegistry, [savedRegistryRecord]);
      }),
    ),
  );

  it.effect("reads encrypted secrets only when secure storage is available", () =>
    Effect.gen(function* () {
      const token = Base64.encode(textEncoder.encode("enc:bearer-token"));
      yield* withSavedEnvironments(
        Effect.gen(function* () {
          const savedEnvironments = yield* DesktopSavedEnvironments.DesktopSavedEnvironments;
          yield* seedRegistry(token);
          assert.deepEqual(
            yield* savedEnvironments.getSecret(savedRegistryRecord.environmentId),
            Option.some("bearer-token"),
          );
        }),
        true,
      );
      yield* withSavedEnvironments(
        Effect.gen(function* () {
          const savedEnvironments = yield* DesktopSavedEnvironments.DesktopSavedEnvironments;
          yield* seedRegistry(token);
          assert.deepEqual(
            yield* savedEnvironments.getSecret(savedRegistryRecord.environmentId),
            Option.none(),
          );
        }),
        false,
      );
    }),
  );
});
