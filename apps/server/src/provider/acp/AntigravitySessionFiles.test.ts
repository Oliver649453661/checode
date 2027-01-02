// @effect-diagnostics nodeBuiltinImport:off -- fixtures write a native session database.
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  antigravitySessionBelongsToOtherWorkspace,
  removeAntigravitySessionFiles,
  retireAntigravityRuntimeTempDirs,
} from "./AntigravitySessionFiles.ts";

const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";

const varint = (value: number): number[] => {
  const bytes: number[] = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  return [...bytes, value];
};
const protoField = (number: number, value: string | Uint8Array) => {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
};
const proto = (...parts: number[][]) => Uint8Array.from(parts.flat());

function writeNativeSessionDb(dbPath: string, blob: Uint8Array) {
  const database = new NodeSqlite.DatabaseSync(dbPath);
  try {
    database.exec("CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)");
    database
      .prepare("INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)")
      .run("main", blob);
  } finally {
    database.close();
  }
}

const makeNativeSessionFixture = Effect.fn("makeNativeSessionFixture")(function* (
  workspacePaths: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-session-files-" });
  const profileDirectory = path.join(root, "profile");
  const acpDirectory = path.join(profileDirectory, "antigravity-acp");
  const conversations = path.join(acpDirectory, "conversations");
  const base = path.join(conversations, SESSION_ID);
  const brain = path.join(acpDirectory, "brain", SESSION_ID);
  const annotationFile = path.join(acpDirectory, "annotations", `${SESSION_ID}.pbtxt`);

  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.makeDirectory(path.dirname(annotationFile), { recursive: true });
  yield* fs.makeDirectory(brain, { recursive: true });

  const uris = workspacePaths.map((entry) => NodeURL.pathToFileURL(entry).href);
  writeNativeSessionDb(
    `${base}.db`,
    proto(
      ...uris.map((uri) => protoField(1, proto(protoField(1, uri)))),
      protoField(6, SESSION_ID),
      ...uris.map((uri) => protoField(7, uri)),
    ),
  );
  yield* fs.writeFileString(`${base}.db-wal`, "wal");
  yield* fs.writeFileString(`${base}.db-shm`, "shm");
  yield* fs.writeFileString(path.join(brain, "output.txt"), "artifact");
  yield* fs.writeFileString(annotationFile, "annotation");
  return { profileDirectory, base, brain, annotationFile };
});

const makeMetaFixture = Effect.fn("makeMetaFixture")(function* (metaCwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-meta-" });
  const profileDirectory = path.join(root, "profile");
  const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
  const base = path.join(conversations, SESSION_ID);
  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.writeFileString(`${base}.db`, "db");
  yield* fs.writeFileString(`${base}.meta`, JSON.stringify({ cwd: metaCwd }));
  return { profileDirectory, base };
});

it.layer(NodeServices.layer)("AntigravitySessionFiles", (it) => {
  it.effect(
    "removes Antigravity 1.5+ session files without a .meta sidecar when the DB matches cwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "che-antigravity-setup-" });
        const realCwd = yield* fs.realPath(cwd);
        const fixture = yield* makeNativeSessionFixture([realCwd, cwd]);

        yield* removeAntigravitySessionFiles({
          profileDirectory: fixture.profileDirectory,
          sessionId: SESSION_ID,
          cwd,
        });
        for (const removed of [
          `${fixture.base}.db`,
          `${fixture.base}.db-wal`,
          `${fixture.base}.db-shm`,
          fixture.brain,
          fixture.annotationFile,
        ]) {
          expect(yield* fs.exists(removed)).toBe(false);
        }
        expect(yield* fs.exists(path.dirname(fixture.base))).toBe(true);
      }),
  );

  it.effect("keeps a 1.5+ session DB for another workspace or with an additional workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const projectCwd = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-project-" });
      const helperCwd = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-helper-" });
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-attachments-" });

      for (const [workspacePaths, cwd] of [
        [[projectCwd], helperCwd],
        [[helperCwd, attachmentsDir], helperCwd],
      ] as const) {
        const fixture = yield* makeNativeSessionFixture(workspacePaths);
        yield* removeAntigravitySessionFiles({
          profileDirectory: fixture.profileDirectory,
          sessionId: SESSION_ID,
          cwd,
        });
        expect(yield* fs.exists(`${fixture.base}.db`)).toBe(true);
        expect(yield* fs.exists(fixture.brain)).toBe(true);
        expect(yield* fs.exists(fixture.annotationFile)).toBe(true);
      }
    }),
  );

  it.effect(
    "checks recorded workspaces, Windows .meta casing, and rejects relative .meta cwd",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-checkout-" });
        const worktree = yield* fs.makeTempDirectoryScoped({ prefix: "che-agy-worktree-" });
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({
          prefix: "che-agy-attachments-",
        });
        const db = yield* makeNativeSessionFixture([checkout, attachmentsDir]);
        expect(
          yield* antigravitySessionBelongsToOtherWorkspace({
            profileDirectory: db.profileDirectory,
            sessionId: SESSION_ID,
            cwd: checkout,
          }),
        ).toBe(false);
        expect(
          yield* antigravitySessionBelongsToOtherWorkspace({
            profileDirectory: db.profileDirectory,
            sessionId: SESSION_ID,
            cwd: worktree,
          }),
        ).toBe(true);

        const winMeta = yield* makeMetaFixture("C:\\Work\\Project");
        expect(
          yield* antigravitySessionBelongsToOtherWorkspace({
            profileDirectory: winMeta.profileDirectory,
            sessionId: SESSION_ID,
            cwd: "c:/work/project",
          }).pipe(Effect.provide(NodePath.layerWin32)),
        ).toBe(false);
        expect(
          yield* antigravitySessionBelongsToOtherWorkspace({
            profileDirectory: winMeta.profileDirectory,
            sessionId: SESSION_ID,
            cwd: "c:/work/other",
          }).pipe(Effect.provide(NodePath.layerWin32)),
        ).toBe(true);
        yield* removeAntigravitySessionFiles({
          profileDirectory: winMeta.profileDirectory,
          sessionId: SESSION_ID,
          cwd: "c:/work/project",
        }).pipe(Effect.provide(NodePath.layerWin32));
        expect(yield* fs.exists(`${winMeta.base}.meta`)).toBe(false);

        const relMeta = yield* makeMetaFixture(".");
        for (const cwd of [process.cwd(), path.resolve(".")]) {
          expect(
            yield* antigravitySessionBelongsToOtherWorkspace({
              profileDirectory: relMeta.profileDirectory,
              sessionId: SESSION_ID,
              cwd,
            }),
          ).toBe(true);
          yield* removeAntigravitySessionFiles({
            profileDirectory: relMeta.profileDirectory,
            sessionId: SESSION_ID,
            cwd,
          });
        }
        expect(yield* fs.exists(`${relMeta.base}.meta`)).toBe(true);
        expect(yield* fs.exists(`${relMeta.base}.db`)).toBe(true);
      }),
  );

  it.effect("moves runtime temp leftovers aside at once and deletes older retirees later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped();
      const runtimeTemp = path.join(parent, "abc123");
      const orphan = path.join(runtimeTemp, "run-orphan", "_MEI123");
      yield* fs.makeDirectory(orphan, { recursive: true });
      yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
      yield* fs.makeDirectory(path.join(parent, "abc123.old-unfinished", "runtime"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(parent, "other-instance"));

      const removeRetired = yield* retireAntigravityRuntimeTempDirs(runtimeTemp);
      expect(yield* fs.exists(runtimeTemp)).toBe(false);
      expect(
        (yield* fs.readDirectory(parent)).filter((e) => e.startsWith("abc123.old-")),
      ).toHaveLength(2);
      yield* removeRetired;
      expect((yield* fs.readDirectory(parent)).toSorted()).toEqual(["other-instance"]);
    }),
  );
});
