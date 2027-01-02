import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CodexSettings, ProviderInstanceId } from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { symlinksSupported } from "@cheche/shared/testing/symlinks";
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeWalConflictError,
  codexHomeConfig,
  codexLaunchEnvironment,
  materializeCodexShadowHome,
  normalizeCodexEnvironment,
  resolveCodexHomeLayout,
  resolveCodexInstanceHomeLayout,
  withCodexSqliteHome,
} from "./CodexHomeLayout.ts";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const makeTempDir = Effect.fn("CodexHomeLayout.test.makeTempDir")(function* (prefix: string) {
  return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix });
});
const writeTextFile = Effect.fn("CodexHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fs.writeFileString(filePath, contents);
});

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  describe("resolveCodexHomeLayout", () => {
    it.effect(
      "isolates secondary credentials while keeping shared continuation keys and env casing",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const root = yield* makeTempDir("checode-codex-layout-");
          const shared = path.join(root, "primary");
          const separate = path.join(root, "explicit");
          const resolve = (id: string, env: NodeJS.ProcessEnv, homePath = "") =>
            resolveCodexInstanceHomeLayout(
              root,
              ProviderInstanceId.make(id),
              codexHomeConfig(
                decodeCodexSettings({ homePath }),
                normalizeCodexEnvironment(env, "win32"),
              ),
            );

          expect(yield* resolve("codex", { CODEX_HOME: shared })).toMatchObject({
            mode: "direct",
            effectiveHomePath: shared,
          });
          expect(yield* resolve("codex_plus", { Codex_Home: shared })).toMatchObject({
            mode: "authOverlay",
            sharedHomePath: shared,
            effectiveHomePath: path.join(root, "providers", "codex", "codex_plus", "shadow"),
          });
          expect(yield* resolve("codex_plus", { CODEX_HOME: shared }, separate)).toMatchObject({
            mode: "direct",
            effectiveHomePath: separate,
          });

          const shadowHome = path.join(root, "shadow");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: shared, shadowHomePath: shadowHome }),
          );
          expect(layout.continuationKey).toBe(`codex:home:${shared}`);
          const mixed = {
            codex_sqlite_home: "/custom",
            CheCode_Codex_Launch_Args: "--profile work",
          };
          expect(codexLaunchEnvironment(layout, normalizeCodexEnvironment(mixed, "win32"))).toEqual(
            {
              CODEX_HOME: shadowHome,
              CODEX_SQLITE_HOME: "/custom",
            },
          );
          expect(codexLaunchEnvironment(layout, normalizeCodexEnvironment(mixed, "linux"))).toEqual(
            {
              ...mixed,
              CODEX_HOME: shadowHome,
              CODEX_SQLITE_HOME: shared,
            },
          );
          expect(
            withCodexSqliteHome(
              layout,
              normalizeCodexEnvironment({ ...mixed, CODEX_SQLITE_HOME: undefined }, "win32"),
            ).CODEX_SQLITE_HOME,
          ).toBe(shared);
        }),
    );
  });

  describe("materializeCodexShadowHome", () => {
    it.effect.skipIf(!symlinksSupported)(
      "preflights legacy SQLite links and preserves private WAL data and custom links",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const shared = yield* makeTempDir("che-codex-shared-");
          const shadow = yield* makeTempDir("che-codex-shadow-");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: shared, shadowHomePath: shadow }),
          );
          const custom = path.join(shadow, "custom.sqlite");
          yield* writeTextFile(path.join(shared, "other.sqlite"), "custom database");
          yield* fs.symlink(path.join(shared, "other.sqlite"), custom);
          const legacyLinks = [
            "first.sqlite",
            "first.sqlite-wal",
            "state.sqlite",
            "state.sqlite-shm",
          ];
          for (const name of legacyLinks) {
            yield* writeTextFile(path.join(shared, name), "shared");
            yield* fs.symlink(path.join(shared, name), path.join(shadow, name));
          }
          const wal = path.join(shadow, "state.sqlite-wal");
          yield* writeTextFile(wal, "pending");
          for (const targetWal of [false, true]) {
            if (targetWal) yield* writeTextFile(path.join(shared, "state.sqlite-wal"), "different");
            expect(yield* materializeCodexShadowHome(layout).pipe(Effect.flip)).toBeInstanceOf(
              CodexShadowHomeWalConflictError,
            );
            expect(yield* fs.readFileString(wal)).toBe("pending");
            for (const name of legacyLinks) {
              expect((yield* fs.lstat(path.join(shadow, name))).type).toBe("SymbolicLink");
            }
          }
          yield* fs.writeFileString(wal, "");
          yield* materializeCodexShadowHome(layout);
          expect(yield* fs.exists(path.join(shadow, "first.sqlite-wal"))).toBe(false);
          expect(yield* fs.readFileString(path.join(shared, "first.sqlite-wal"))).toBe("shared");
          expect(yield* fs.readFileString(custom)).toBe("custom database");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "materializes shared state links while keeping auth and memories private",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("checode-codex-shared-");
          const shadowHome = path.join(yield* makeTempDir("checode-codex-shadow-root-"), "shadow");

          yield* fs.makeDirectory(path.join(sharedHome, "sessions"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(
            path.join(sharedHome, "models_cache.json"),
            '{"models":["shared"]}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite"), "shared database");
          yield* writeTextFile(path.join(sharedHome, "memories_v2", "note.md"), "main v2");
          yield* fs.makeDirectory(shadowHome, { recursive: true });
          yield* fs.symlink(
            path.join(sharedHome, "state_5.sqlite"),
            path.join(shadowHome, "state_5.sqlite"),
          );
          yield* fs.symlink(
            path.join(sharedHome, "models_cache.json"),
            path.join(shadowHome, "models_cache.json"),
          );
          yield* fs.symlink(
            path.join(sharedHome, "memories_v2"),
            path.join(shadowHome, "memories_v2"),
          );
          yield* writeTextFile(path.join(shadowHome, "local.sqlite"), "local database");
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          expect(yield* fs.realPath(path.join(shadowHome, "sessions"))).toBe(
            yield* fs.realPath(path.join(sharedHome, "sessions")),
          );
          expect(yield* fs.exists(path.join(shadowHome, "models_cache.json"))).toBe(false);
          expect(yield* fs.exists(path.join(shadowHome, "memories_v2"))).toBe(false);
          expect(
            (yield* fs.readDirectory(shadowHome)).filter((e) => e.includes(".sqlite")),
          ).toEqual(["local.sqlite"]);
          expect(
            (yield* fs.readLink(path.join(shadowHome, "auth.json")).pipe(Effect.result))._tag,
          ).toBe("Failure");
          expect(yield* fs.readFileString(path.join(shadowHome, "auth.json"))).toContain("shadow");

          const configFile = path.join(shadowHome, "config.toml");
          if ((yield* HostProcess.Platform) === "win32") {
            expect(yield* fs.readFileString(configFile)).toBe('model = "gpt-5-codex"\n');
            expect((yield* fs.readLink(configFile).pipe(Effect.result))._tag).toBe("Failure");
          } else {
            expect(yield* fs.readLink(configFile)).toBe(path.join(sharedHome, "config.toml"));
          }
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "replaces sqlite maintenance lock and rejects real shadow files on POSIX",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("checode-codex-shared-");
          const shadowHome = path.join(yield* makeTempDir("checode-codex-shadow-root-"), "shadow");
          const sharedLock = path.join(sharedHome, ".sqlite-maintenance.lock");
          const shadowLock = path.join(shadowHome, ".sqlite-maintenance.lock");
          yield* writeTextFile(sharedLock, "");
          yield* writeTextFile(shadowLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
          );
          expect(yield* fs.readLink(shadowLock)).toBe(sharedLock);

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "local"\n');
          const conflict = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.flip,
          );
          expect(conflict).toBeInstanceOf(CodexShadowHomeEntryConflictError);
          expect(conflict).toMatchObject({ entryName: "config.toml" });
        }),
    );

    it.effect("rejects shadow homes that point at the shared home", () =>
      Effect.gen(function* () {
        const sharedHome = yield* makeTempDir("checode-codex-shared-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: sharedHome }),
        );
        expect(yield* materializeCodexShadowHome(layout).pipe(Effect.flip)).toBeInstanceOf(
          CodexShadowHomePathConflictError,
        );
      }),
    );
  });
});
