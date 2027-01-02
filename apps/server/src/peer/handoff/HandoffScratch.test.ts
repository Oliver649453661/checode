import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";
import { pack, unpack } from "./HandoffScratch.ts";

const folders = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-scratch-archive-" });
  const source = path.join(root, "source");
  const target = path.join(root, "target");
  for (const dir of [source, target]) yield* fs.makeDirectory(dir);
  return { fs, path, root, source, target };
});

it.effect("round-trips long UTF-8 paths, binary data, empty folders and nested ignore rules", () =>
  Effect.gen(function* () {
    const { fs, path, root, source, target } = yield* folders;
    const name = "工作".repeat(18);
    yield* fs.makeDirectory(path.join(source, name));
    yield* fs.makeDirectory(path.join(source, "empty"));
    yield* fs.writeFileString(path.join(source, ".gitignore"), "*.log\n");
    yield* fs.writeFileString(path.join(source, name, ".gitignore"), "!keep.log\nignore.txt\n");
    yield* fs.writeFile(path.join(source, name, "keep.log"), new Uint8Array([0, 255, 1]));
    for (const omitted of ["ignore.txt", ".ENV", "other.log", ".env.production"]) {
      yield* fs.writeFileString(path.join(source, name, omitted), "omitted");
    }
    const archive = yield* pack(root, source, root);
    assert.equal(Number((yield* fs.stat(archive.bundlePath)).size), archive.bundleBytes);
    yield* unpack(archive.bundlePath, target);
    assert.deepEqual((yield* fs.readDirectory(path.join(target, name))).toSorted(), [
      ".gitignore",
      "keep.log",
    ]);
    assert.deepEqual([...(yield* fs.readFile(path.join(target, name, "keep.log")))], [0, 255, 1]);
    assert.deepEqual(yield* fs.readDirectory(path.join(target, "empty")), []);
    assert.equal((yield* Effect.flip(unpack(archive.bundlePath, target))).code, "invalid_request");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses the scratch root, nested workspaces, hard links, and oversized sources", () =>
  Effect.gen(function* () {
    const { fs, path, root, source, target } = yield* folders;
    const nested = path.join(source, "nested");
    yield* fs.makeDirectory(nested);
    for (const candidate of [null, root, nested]) {
      assert.equal((yield* Effect.flip(pack(root, candidate, target))).reason, "refused");
    }
    const file = path.join(source, "large");
    yield* fs.writeFileString(file, "x");
    yield* fs.link(file, path.join(source, "copy"));
    assert.equal((yield* Effect.flip(pack(root, source, target))).reason, "refused");
    yield* fs.remove(path.join(source, "copy"));
    yield* fs.truncate(file, MAX_HANDOFF_BUNDLE_BYTES + 1);
    assert.equal((yield* Effect.flip(pack(root, source, root))).reason, "refused");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["notes.txt", ".gitignore"])(
  "refuses a replaced directory before reading %s even when the file matches its stat",
  (name) =>
    Effect.gen(function* () {
      const { fs, path, root, source, target } = yield* folders;
      const nested = path.join(source, "nested");
      const replacement = path.join(root, "replacement");
      for (const dir of [nested, replacement]) yield* fs.makeDirectory(dir);
      const file = path.join(nested, name);
      yield* fs.writeFileString(file, "original");
      yield* fs.writeFileString(path.join(replacement, name), "external");
      let replaced = false;
      const swapped = FileSystem.makeNoop({
        ...fs,
        lstat: (candidate) =>
          Effect.gen(function* () {
            if (candidate === file && !replaced) {
              replaced = true;
              yield* fs.rename(nested, path.join(root, "previous"));
              yield* fs.rename(replacement, nested);
            }
            return yield* fs.lstat(candidate);
          }),
      });
      const error = yield* pack(root, source, target).pipe(
        Effect.provideService(FileSystem.FileSystem, swapped),
        Effect.flip,
      );
      assert.isTrue(replaced);
      assert.equal(error.reason, "refused");
      assert.notInclude(yield* fs.readFileString(path.join(target, "scratch.tar")), "external");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a path resolving outside the validated folder after opening", () =>
  Effect.gen(function* () {
    const { fs, path, root, source, target } = yield* folders;
    const file = path.join(source, "data");
    yield* fs.writeFileString(file, "external");
    let opened = false;
    const redirected = FileSystem.makeNoop({
      ...fs,
      open: (candidate, options) =>
        fs.open(candidate, options).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (candidate === file) opened = true;
            }),
          ),
        ),
      realPath: (candidate) =>
        opened && candidate === file
          ? Effect.succeed(path.join(root, "external"))
          : fs.realPath(candidate),
    });
    const error = yield* pack(root, source, target).pipe(
      Effect.provideService(FileSystem.FileSystem, redirected),
      Effect.flip,
    );
    assert.isTrue(opened);
    assert.equal(error.reason, "refused");
    assert.notInclude(yield* fs.readFileString(path.join(target, "scratch.tar")), "external");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("matches Windows ignore files, scoped rules and exceptions regardless of casing", () =>
  Effect.gen(function* () {
    const { fs, path, root, source, target } = yield* folders;
    const sub = path.join(source, "Logs");
    yield* fs.makeDirectory(sub);
    yield* fs.writeFileString(path.join(source, ".GITIGNORE"), "*.log\n");
    yield* fs.writeFileString(path.join(sub, ".GitIgnore"), "!keep.Log\nPRIVATE.txt\n");
    for (const name of ["PRIVATE.LOG", "Keep.LOG", "private.TXT"]) {
      yield* fs.writeFileString(path.join(sub, name), name);
    }
    const archive = yield* pack(root, source, root).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
    );
    yield* unpack(archive.bundlePath, target);
    assert.deepEqual((yield* fs.readDirectory(path.join(target, "Logs"))).toSorted(), [
      ".GitIgnore",
      "Keep.LOG",
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["win32", "linux"] as const)(
  "preserves POSIX classes and negation in .gitignore on %s",
  (platform) =>
    Effect.gen(function* () {
      const { fs, path, root, source, target } = yield* folders;
      yield* fs.writeFileString(
        path.join(source, ".gitignore"),
        "[[:upper:]]*.ts\n!keep.ts\n[![:lower:]]*.log\n",
      );
      for (const name of ["Orchestrator.ts", "other.TS", "Keep.ts", "1.ts", "Debug.log", "1.log"]) {
        yield* fs.writeFileString(path.join(source, name), name);
      }
      const archive = yield* pack(root, source, root).pipe(
        Effect.provideService(HostProcess.Platform, platform),
      );
      yield* unpack(archive.bundlePath, target);
      assert.deepEqual(
        (yield* fs.readDirectory(target)).toSorted(),
        platform === "win32"
          ? [".gitignore", "1.ts", "Debug.log", "Keep.ts"]
          : [".gitignore", "1.ts", "other.TS"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each(["bytes", "rules"])("bounds .gitignore %s", (limit) =>
  Effect.gen(function* () {
    const { fs, path, root, source, target } = yield* folders;
    const file = path.join(source, ".gitignore");
    yield* fs.writeFileString(
      file,
      limit === "bytes" ? "#".repeat(128 * 1024 + 1) : "a\n".repeat(4097),
    );
    const error = yield* Effect.flip(pack(root, source, target));
    assert.equal(error.reason, "refused");
    assert.include(error.message, ".gitignore");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("rejects untrusted archive names, links and damaged headers before writing", () =>
  Effect.gen(function* () {
    const { fs, path, root, source, target } = yield* folders;
    yield* fs.writeFileString(path.join(source, "notes.txt"), "content");
    const archive = yield* pack(root, source, root);
    const original = yield* fs.readFile(archive.bundlePath);
    for (const name of [
      "./../escape",
      "./.env",
      "./C:/escape",
      "./foo\\bar",
      "./link",
      "./bad-checksum",
    ]) {
      const bytes = Buffer.from(original);
      const header = bytes.subarray(512, 1024);
      header.fill(0, 0, 100);
      header.write(name, 0);
      if (name === "./link") header.write("2", 156);
      header.fill(32, 148, 156);
      const sum = header.reduce((total, value) => total + value, 0);
      if (name !== "./bad-checksum") header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
      yield* fs.writeFile(archive.bundlePath, bytes);
      assert.equal(
        (yield* Effect.flip(unpack(archive.bundlePath, target))).code,
        "invalid_request",
      );
      assert.deepEqual(yield* fs.readDirectory(target), []);
    }
    assert.isFalse(yield* fs.exists(path.join(root, "escape")));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
