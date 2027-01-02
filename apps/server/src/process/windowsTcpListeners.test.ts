// @effect-diagnostics nodeBuiltinImport:off -- binds real local sockets on Windows to verify iphlpapi FFI reads.
import * as NodeNet from "node:net";

import * as HostProcess from "@cheche/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FfiRs from "ffi-rs";

import type * as ProcessRunner from "../processRunner.ts";
import * as WindowsTcpListeners from "./windowsTcpListeners.ts";

const writeIpv4ListenerTable = (
  buf: Buffer,
  rows: ReadonlyArray<{
    readonly ip: readonly [number, number, number, number];
    readonly port: number;
    readonly pid: number;
  }>,
) => {
  buf.writeUInt32LE(rows.length, 0);
  rows.forEach((row, index) => {
    const offset = 4 + index * 24;
    buf.writeUInt32LE(2, offset); // MIB_TCP_STATE_LISTEN
    buf[offset + 4] = row.ip[0];
    buf[offset + 5] = row.ip[1];
    buf[offset + 6] = row.ip[2];
    buf[offset + 7] = row.ip[3];
    buf.writeUInt16BE(row.port, offset + 8);
    buf.writeUInt32LE(row.pid, offset + 20);
  });
};

const writeIpv6ListenerTable = (
  buf: Buffer,
  rows: ReadonlyArray<{
    readonly addr: ReadonlyArray<number>;
    readonly port: number;
    readonly pid: number;
  }>,
) => {
  buf.writeUInt32LE(rows.length, 0);
  rows.forEach((row, index) => {
    const offset = 4 + index * 56;
    for (let i = 0; i < 16; i += 1) {
      buf[offset + i] = row.addr[i] ?? 0;
    }
    buf.writeUInt16BE(row.port, offset + 20);
    buf.writeUInt32LE(row.pid, offset + 52);
  });
};

describe("queryWindowsTcpListeners", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "reads IPv4 and IPv6 TCP listeners via iphlpapi FFI without spawning netstat",
    () =>
      Effect.gen(function* () {
        const bindServer = (host: string) =>
          Effect.acquireRelease(
            Effect.promise(
              () =>
                new Promise<{ readonly server: NodeNet.Server; readonly port: number }>(
                  (resolve, reject) => {
                    const server = NodeNet.createServer();
                    server.once("error", reject);
                    server.listen(0, host, () => {
                      const address = server.address();
                      if (address === null || typeof address === "string") {
                        server.close();
                        reject(new Error(`Unexpected socket address for ${host}`));
                        return;
                      }
                      resolve({ server, port: address.port });
                    });
                  },
                ),
            ),
            ({ server }) =>
              Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
          );
        const v4 = yield* bindServer("127.0.0.1");
        const v6 = yield* bindServer("::1");
        const runner: ProcessRunner.ProcessRunner["Service"] = {
          run: () => Effect.die("unexpected fallback"),
        };
        const listeners = yield* WindowsTcpListeners.queryWindowsTcpListeners(
          runner,
          "netstat.exe",
        );
        expect(listeners).not.toBeNull();
        expect(listeners).toContainEqual({ port: v4.port, pid: process.pid });
        expect(listeners).toContainEqual({ port: v6.port, pid: process.pid });
      }).pipe(Effect.scoped),
  );

  it.effect("recognizes IPv4-mapped IPv6 local addresses after resizing a full native table", () =>
    Effect.gen(function* () {
      let v4Attempt = 0;
      const runner: ProcessRunner.ProcessRunner["Service"] = {
        run: () => Effect.die(new Error("netstat must not run")),
      };
      const binding = {
        DataType: FfiRs.DataType,
        load: (call: { readonly paramsValue: ReadonlyArray<unknown> }) => {
          const buf = call.paramsValue[0] as Buffer;
          const sizeBuf = call.paramsValue[1] as Buffer;
          const family = call.paramsValue[3] as number;
          if (family === 2) {
            v4Attempt += 1;
            if (v4Attempt === 1) {
              sizeBuf.writeUInt32LE(5000, 0);
              return 122; // ERROR_INSUFFICIENT_BUFFER
            }
            writeIpv4ListenerTable(buf, [{ ip: [127, 0, 0, 1], port: 3000, pid: 10 }]);
            return 0;
          }
          writeIpv6ListenerTable(buf, [
            {
              addr: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 127, 0, 0, 1],
              port: 3001,
              pid: 11,
            },
            {
              addr: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0],
              port: 3002,
              pid: 12,
            },
            {
              addr: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 192, 168, 1, 5],
              port: 3003,
              pid: 13,
            },
          ]);
          return 0;
        },
      } as unknown as typeof FfiRs;

      const listeners = yield* WindowsTcpListeners.queryWindowsTcpListeners(
        runner,
        "netstat.exe",
      ).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(WindowsTcpListeners.NativeBinding, binding),
      );
      expect(listeners).toEqual([
        { port: 3000, pid: 10 },
        { port: 3001, pid: 11 },
        { port: 3002, pid: 12 },
      ]);
    }),
  );

  it.effect(
    "parses IPv4-mapped IPv6 local listeners case-insensitively in netstat fallback and rejects non-local ones",
    () =>
      Effect.gen(function* () {
        const runner: ProcessRunner.ProcessRunner["Service"] = {
          run: (input) =>
            Effect.succeed({
              stdout:
                input.args.at(-1) === "tcpv6"
                  ? [
                      "  TCP    [::ffff:127.0.0.1]:5175       [::]:0                 LISTENING       201",
                      "  TCP    [::FFFF:0.0.0.0]:5176         [::]:0                 LISTENING       202",
                      "  TCP    [::ffff:192.168.1.5]:5179     [::]:0                 LISTENING       205",
                    ].join("\r\n") + "\r\n"
                  : "",
              stderr: "",
              code: null,
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            }),
        };
        const listeners = yield* WindowsTcpListeners.queryWindowsTcpListeners(
          runner,
          "netstat.exe",
        ).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(WindowsTcpListeners.NativeBinding, null),
        );
        expect(listeners).toEqual([
          { port: 5175, pid: 201 },
          { port: 5176, pid: 202 },
        ]);
      }),
  );
});
