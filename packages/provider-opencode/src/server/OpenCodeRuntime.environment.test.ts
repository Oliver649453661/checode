import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

describe("resolveOpenCodeServerPassword", () => {
  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

function overrideHostConfigContent(value: string) {
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  process.env.OPENCODE_CONFIG_CONTENT = value;
  return () => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  };
}

const startWithCapturedEnv = (options: {
  readonly prefix: string;
  readonly receivedName: string;
  readonly envVar: string;
  readonly port: number;
  readonly environment: NodeJS.ProcessEnv;
  readonly beforeStart?: () => () => void;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: options.prefix });
    const windows = path.sep === "\\";
    const binaryPath = path.join(tempDir, windows ? "opencode.cmd" : "opencode");
    const receivedPath = path.join(tempDir, options.receivedName);
    yield* fs.writeFileString(
      binaryPath,
      [
        windows ? "@echo off" : "#!/bin/sh",
        windows
          ? `> "%~dp0${options.receivedName}" <nul set /p "=%${options.envVar}%"`
          : `printf %s "$${options.envVar}" > "${receivedPath}"`,
        `echo "opencode server listening on http://127.0.0.1:${options.port}"`,
        "",
      ].join(windows ? "\r\n" : "\n"),
    );
    yield* fs.chmod(binaryPath, 0o755);

    const restore = options.beforeStart?.();
    const server = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
      Effect.flatMap((runtime) =>
        runtime.startOpenCodeServerProcess({
          binaryPath,
          directory: tempDir,
          port: options.port,
          environment: options.environment,
          verify: () => Effect.succeed("1.0.0"),
        }),
      ),
      restore ? Effect.ensuring(Effect.sync(restore)) : (effect) => effect,
      Effect.provide(OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest))),
    );
    return { server, received: yield* fs.readFileString(receivedPath) };
  }).pipe(Effect.provide(NodeServices.layer));

const HOST_PATH = process.env.PATH;

describe("startOpenCodeServerProcess", () => {
  it.effect("gives a server started without a configured password a generated one", () =>
    Effect.gen(function* () {
      const { server, received } = yield* startWithCapturedEnv({
        prefix: "che-opencode-password-",
        receivedName: "received",
        envVar: "OPENCODE_SERVER_PASSWORD",
        port: 4096,
        environment: { PATH: HOST_PATH, OPENCODE_SERVER_PASSWORD: "" },
      });

      expect(server.serverPassword).toMatch(/^[\w-]{43}$/);
      expect(received).toBe(server.serverPassword);
    }),
  );

  it.effect(
    "does not inherit host OPENCODE_CONFIG_CONTENT when an explicit environment omits it",
    () =>
      Effect.gen(function* () {
        const { received } = yield* startWithCapturedEnv({
          prefix: "che-opencode-config-",
          receivedName: "received-config",
          envVar: "OPENCODE_CONFIG_CONTENT",
          port: 4097,
          environment: { PATH: HOST_PATH },
          beforeStart: () => overrideHostConfigContent('{"host":"leaked"}'),
        });

        expect(received).toBe("{}");
      }),
  );
});
