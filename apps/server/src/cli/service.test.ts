import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as BootService from "../cloud/bootService.ts";
import * as ServerConfig from "../config.ts";
import { layer, reconcileService } from "./service.ts";

const reconcile = (
  status: Pick<BootService.BootServiceStatus, "installed" | "installedVersion" | "otherBaseDir">,
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const unitPath = `${config.baseDir}/service`;
    const logPath = `${config.logsDir}/service.log`;
    return yield* reconcileService().pipe(
      Effect.updateService(BootService.BootService, (service) => ({
        ...service,
        status: Effect.succeed({ supported: true, current: false, unitPath, logPath, ...status }),
        install: () =>
          Effect.succeed({ baseDir: config.baseDir, unitPath, logPath, program: ["che"] }),
      })),
      Effect.provide(layer(config)),
      Effect.provideService(HostProcess.Platform, "freebsd"),
      Effect.provideService(HostProcess.HomeDirectory, config.baseDir),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
    );
  });

const services = ServerConfig.layerTest(process.cwd(), { prefix: "che-service-cli-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

it.effect("refuses another home's service before considering a local downgrade", () =>
  Effect.gen(function* () {
    const newer = { installed: true, installedVersion: "999.0.0" };
    expect(
      yield* reconcile({ ...newer, otherBaseDir: "/srv/che" }).pipe(Effect.flip),
    ).toMatchObject({
      _tag: "BootServiceOtherBaseDirError",
      installedBaseDir: "/srv/che",
    });
    expect((yield* reconcile(newer).pipe(Effect.flip))._tag).toBe(
      "BootServiceDowngradeRefusedError",
    );
  }).pipe(Effect.provide(services)),
);

it.effect.each([
  { installed: false, env: "", expected: "CHECODE_LAN=false\n" },
  { installed: true, env: "", expected: "" },
  { installed: false, env: "CHECODE_HOST=::\n", expected: "CHECODE_HOST=::\n" },
])(
  "defaults only new services without an explicit host to local access: %o",
  ({ installed, env, expected }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = `${(yield* ServerConfig.ServerConfig).baseDir}/service.env`;
      yield* fs.writeFileString(path, env);
      yield* reconcile({ installed });
      expect(yield* fs.readFileString(path)).toBe(expected);
    }).pipe(Effect.provide(services)),
);
