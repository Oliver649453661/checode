import { expect, it } from "@effect/vitest";
import * as NetService from "@cheche/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as AutomaticPort from "./automaticPort.ts";

it.effect("WSL avoids Windows listeners on both the default and fallback loopback ports", () =>
  Effect.gen(function* () {
    let next = 50_000;
    const select = yield* AutomaticPort.make.pipe(
      Effect.provideService(NetService.NetService, {
        ...NetService.make(),
        findAvailablePort: (preferred) => Effect.sync(() => preferred || next++),
      }),
      Effect.provide(
        FileSystem.layerNoop({
          readFileString: () => Effect.succeed("6.6-microsoft-standard-WSL2"),
        }),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: ({ command, args }) =>
          Effect.succeed({
            stdout:
              command === "wslpath"
                ? "/mnt/c/Windows/System32/netstat.exe"
                : args.includes("tcpv6")
                  ? "  TCP    [::1]:50000    [::]:0    LISTENING    4242"
                  : "  TCP    127.0.0.1:3773    0.0.0.0:0    LISTENING    4242",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
      }),
    );
    expect(yield* select(3773, undefined)).toBe(50_001);
    expect(yield* select(3773, "100.64.0.7")).toBe(3773);
  }),
);
