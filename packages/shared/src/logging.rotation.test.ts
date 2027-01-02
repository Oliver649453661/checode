import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect } from "vite-plus/test";

import { makeAsyncRotatingFileSink, RotatingFileSink } from "./logging.ts";

const modes = ["synchronous", "asynchronous"] as const;

const openSink = Effect.fnUntraced(function* (
  mode: (typeof modes)[number],
  filePath: string,
  maxBytes: number,
  maxFiles: number,
) {
  if (mode === "synchronous") {
    const sink = new RotatingFileSink({ filePath, maxBytes, maxFiles });
    return {
      write: (chunk: string) => Effect.sync(() => sink.write(chunk)),
    };
  }
  return yield* makeAsyncRotatingFileSink({ filePath, maxBytes, maxFiles });
});

effectIt.layer(NodeServices.layer)("log rotation recovery", (it) => {
  it.effect.each(
    modes.flatMap((mode) => [
      { mode, active: false, backup: false },
      { mode, active: true, backup: true },
    ]),
  )(
    "$mode sink recovers staged history with active=$active and backup=$backup",
    ({ mode, active, backup }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const filePath = path.join(directory, "provider.log");
        yield* fs.writeFileString(`${filePath}.rotating`, "staged");
        if (active) yield* fs.writeFileString(filePath, "active");
        if (backup) yield* fs.writeFileString(`${filePath}.1`, "backup");

        const sink = yield* openSink(mode, filePath, 6, 3);
        yield* sink.write("next");

        expect(yield* fs.exists(`${filePath}.rotating`)).toBe(false);
        expect(yield* fs.readFileString(filePath)).toBe("next");
        expect(yield* fs.readFileString(`${filePath}.1`)).toBe(active ? "active" : "staged");
        if (active) expect(yield* fs.readFileString(`${filePath}.2`)).toBe("staged");
        if (backup) expect(yield* fs.readFileString(`${filePath}.3`)).toBe("backup");
      }),
  );
});
