import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type OrchestrationV2ShellSnapshot,
  type ServerConfig,
} from "@cheche/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";

import { createNitroEnvironmentCacheStore } from "./environmentCacheStore.ts";
import { createEnvironmentQueryStore, hashQueryKey, queryCachePath } from "./queryCache.ts";

describe("createEnvironmentQueryStore", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");

  it.effect("serves memory hits immediately and survives cold reloads from disk", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      let reads = 0;
      const backend = {
        readFile: async (path: string) => {
          reads += 1;
          return files.get(path);
        },
        writeFile: async (path: string, contents: string) => {
          files.set(path, contents);
        },
      };

      const first = createEnvironmentQueryStore(backend);
      yield* first.store.save(envA, '["pull-requests","list"]', '{"entries":[1]}');
      const memoryHit = yield* first.store.load(envA, '["pull-requests","list"]');
      expect(memoryHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(0);

      // Simulate a cold restart with a fresh in-memory cache over the same disk files.
      const reopened = createEnvironmentQueryStore(backend);
      const diskHit = yield* reopened.store.load(envA, '["pull-requests","list"]');
      expect(diskHit).toEqual(Option.some('{"entries":[1]}'));
      expect(reads).toBe(1);
    }),
  );

  it.effect("clears only the target environment and ignores corrupt or mismatched files", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (path) => files.get(path),
        writeFile: async (path, contents) => {
          files.set(path, contents);
        },
      });

      yield* queryStore.store.save(envA, "key-1", "payload-a");
      yield* queryStore.store.save(envB, "key-1", "payload-b");

      queryStore.clearEnvironment(envA);
      files.clear();

      expect(yield* queryStore.store.load(envA, "key-1")).toEqual(Option.none());
      expect(yield* queryStore.store.load(envB, "key-1")).toEqual(Option.some("payload-b"));

      // Corrupt disk payload returns None safely.
      const key = "corrupt-key";
      files.set(`${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`, "{bad json");
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());

      // Mismatched envelope key returns None safely (protects against hash collisions).
      files.set(
        `${encodeURIComponent(envA)}/queries/${hashQueryKey(key)}.json`,
        JSON.stringify({ key: "different-key", payload: "wrong" }),
      );
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());
    }),
  );

  it.effect(
    "does not let an in-flight disk load overwrite a newer save or abort its deferred disk write",
    () =>
      Effect.gen(function* () {
        const key = '["pull-requests","list"]';
        const path = queryCachePath(envA, key);
        const files = new Map<string, string>([
          [path, JSON.stringify({ key, payload: "stale-v1" })],
        ]);
        const readGate = Promise.withResolvers<void>();
        const idleGate = Promise.withResolvers<void>();
        const queryStore = createEnvironmentQueryStore({
          readFile: async (requestedPath) => {
            await readGate.promise;
            return files.get(requestedPath);
          },
          writeFile: async (targetPath, contents) => {
            files.set(targetPath, contents);
          },
          waitUntilIdle: Effect.promise(() => idleGate.promise),
        });

        const staleLoad = yield* queryStore.store
          .load(envA, key)
          .pipe(Effect.forkChild({ startImmediately: true }));
        const freshSave = yield* queryStore.store
          .save(envA, key, "fresh-v2")
          .pipe(Effect.forkChild({ startImmediately: true }));

        readGate.resolve();
        expect(yield* Fiber.join(staleLoad)).toEqual(Option.some("fresh-v2"));
        expect(yield* queryStore.store.load(envA, key)).toEqual(Option.some("fresh-v2"));

        idleGate.resolve();
        yield* Fiber.join(freshSave);
        expect(JSON.parse(files.get(path)!)).toEqual({ key, payload: "fresh-v2" });
      }),
  );

  it.effect(
    "persists a deferred save even after LRU eviction and drops writes overtaken by newer saves or clear",
    () =>
      Effect.gen(function* () {
        const files = new Map<string, string>();
        let idleGate = Promise.withResolvers<void>();
        const queryStore = createEnvironmentQueryStore({
          maxEntries: 1,
          readFile: async (path) => files.get(path),
          writeFile: async (path, contents) => {
            files.set(path, contents);
          },
          waitUntilIdle: Effect.suspend(() => Effect.promise(() => idleGate.promise)),
        });

        // Save key-a while paused on scroll idle, then evict it from memory with key-b.
        const firstGate = idleGate;
        const saveA = yield* queryStore.store
          .save(envA, "key-a", "payload-a")
          .pipe(Effect.forkChild({ startImmediately: true }));
        idleGate = Promise.withResolvers<void>();
        const secondGate = idleGate;
        const saveB = yield* queryStore.store
          .save(envA, "key-b", "payload-b")
          .pipe(Effect.forkChild({ startImmediately: true }));
        firstGate.resolve();
        secondGate.resolve();
        yield* Fiber.join(saveA);
        yield* Fiber.join(saveB);
        expect(JSON.parse(files.get(queryCachePath(envA, "key-a"))!)).toEqual({
          key: "key-a",
          payload: "payload-a",
        });

        // An older save overtaken by a newer save or clear must not write stale data.
        idleGate = Promise.withResolvers<void>();
        const overtakenGate = idleGate;
        const oldSave = yield* queryStore.store
          .save(envA, "key-c", "old")
          .pipe(Effect.forkChild({ startImmediately: true }));
        idleGate = Promise.withResolvers<void>();
        const newerGate = idleGate;
        const newSave = yield* queryStore.store
          .save(envA, "key-c", "new")
          .pipe(Effect.forkChild({ startImmediately: true }));
        newerGate.resolve();
        yield* Fiber.join(newSave);
        overtakenGate.resolve();
        yield* Fiber.join(oldSave);
        expect(JSON.parse(files.get(queryCachePath(envA, "key-c"))!)).toEqual({
          key: "key-c",
          payload: "new",
        });

        idleGate = Promise.withResolvers<void>();
        const clearedGate = idleGate;
        const clearedSave = yield* queryStore.store
          .save(envA, "key-d", "ghost")
          .pipe(Effect.forkChild({ startImmediately: true }));
        queryStore.clearEnvironment(envA);
        clearedGate.resolve();
        yield* Fiber.join(clearedSave);
        expect(files.has(queryCachePath(envA, "key-d"))).toBe(false);
      }),
  );

  it.effect("returns None when clearEnvironment runs during an in-flight disk load", () =>
    Effect.gen(function* () {
      const key = "cleared-during-read";
      const path = queryCachePath(envA, key);
      const files = new Map<string, string>([[path, JSON.stringify({ key, payload: "stale" })]]);
      const readGate = Promise.withResolvers<void>();
      const queryStore = createEnvironmentQueryStore({
        readFile: async (requestedPath) => {
          await readGate.promise;
          return files.get(requestedPath);
        },
        writeFile: async (targetPath, contents) => {
          files.set(targetPath, contents);
        },
      });

      const inFlight = yield* queryStore.store
        .load(envA, key)
        .pipe(Effect.forkChild({ startImmediately: true }));
      queryStore.clearEnvironment(envA);
      files.delete(path);
      readGate.resolve();

      expect(yield* Fiber.join(inFlight)).toEqual(Option.none());
      expect(yield* queryStore.store.load(envA, key)).toEqual(Option.none());
    }),
  );
});

describe("createNitroEnvironmentCacheStore write ordering", () => {
  const envA = EnvironmentId.make("env-a");
  const makeShell = (snapshotSequence: number): OrchestrationV2ShellSnapshot => ({
    schemaVersion: 1,
    snapshotSequence,
    projects: [
      {
        id: ProjectId.make("project-1"),
        title: "Project",
        workspaceRoot: "/repo",
        repositoryIdentity: null,
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-07-29T12:00:00.000Z",
        updatedAt: "2026-07-29T12:00:00.000Z",
      },
    ],
    threads: [],
    archivedThreads: [],
  });
  const makeConfig = (cwd: string): ServerConfig => ({
    environment: {
      environmentId: envA,
      label: "Host",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: true },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "che_session",
    },
    cwd,
    keybindingsConfigPath: "/tmp/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/tmp/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: DEFAULT_SERVER_SETTINGS,
  });

  it.effect("drops shell and server-config writes overtaken by a newer save or clear", () =>
    Effect.gen(function* () {
      const files = new Map<string, string>();
      let gate = Promise.withResolvers<void>();
      const store = createNitroEnvironmentCacheStore({
        readCacheFile: async (path) => files.get(path),
        writeCacheFile: async (path, contents) => {
          files.set(path, contents);
        },
        removeCacheFiles: async (path) => {
          for (const key of files.keys()) {
            if (key === path || key.startsWith(`${path}/`)) files.delete(key);
          }
        },
        waitUntilIdle: Effect.suspend(() => Effect.promise(() => gate.promise)),
        yieldToHost: Effect.void,
      });

      const oldShellGate = gate;
      const oldShell = yield* store
        .saveShell(envA, makeShell(1))
        .pipe(Effect.forkChild({ startImmediately: true }));
      gate = Promise.withResolvers<void>();
      const newShellGate = gate;
      const newShell = yield* store
        .saveShell(envA, makeShell(2))
        .pipe(Effect.forkChild({ startImmediately: true }));
      newShellGate.resolve();
      yield* Fiber.join(newShell);
      oldShellGate.resolve();
      yield* Fiber.join(oldShell);
      expect(Option.getOrThrow(yield* store.loadShell(envA)).snapshotSequence).toBe(2);

      gate = Promise.withResolvers<void>();
      const clearedShellGate = gate;
      const clearedShell = yield* store
        .saveShell(envA, makeShell(3))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* store.clear(envA);
      clearedShellGate.resolve();
      yield* Fiber.join(clearedShell);
      expect(yield* store.loadShell(envA)).toEqual(Option.none());

      gate = Promise.withResolvers<void>();
      const oldConfigGate = gate;
      const oldConfig = yield* store
        .saveServerConfig(envA, makeConfig("/old"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      gate = Promise.withResolvers<void>();
      const newConfigGate = gate;
      const newConfig = yield* store
        .saveServerConfig(envA, makeConfig("/new"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      newConfigGate.resolve();
      yield* Fiber.join(newConfig);
      oldConfigGate.resolve();
      yield* Fiber.join(oldConfig);
      expect(Option.getOrThrow(yield* store.loadServerConfig(envA)).cwd).toBe("/new");

      gate = Promise.withResolvers<void>();
      const clearedConfigGate = gate;
      const clearedConfig = yield* store
        .saveServerConfig(envA, makeConfig("/ghost"))
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* store.clear(envA);
      clearedConfigGate.resolve();
      yield* Fiber.join(clearedConfig);
      expect(yield* store.loadServerConfig(envA)).toEqual(Option.none());
    }),
  );
});
