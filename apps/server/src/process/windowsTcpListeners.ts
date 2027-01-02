import * as HostProcess from "@cheche/shared/HostProcess";
import { routineSpan } from "@cheche/shared/observability";
import { LSOF_LOCAL_HOST_TOKENS } from "@cheche/shared/preview";
import { resolveNativeModule } from "@cheche/shared/windowsProcessAlive";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as ProcessRunner from "../processRunner.ts";

const NETSTAT_TIMEOUT = Duration.seconds(5);
/** `netstat -ano` lists every connection, not just listeners; ~80 bytes per row, sized for ~200k rows. */
const NETSTAT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const IPHLPAPI = "che-tcp-iphlpapi";
const AF_INET = 2;
const AF_INET6 = 23;
const TCP_TABLE_OWNER_PID_LISTENER = 3;
const ERROR_NOT_SUPPORTED = 50;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_NO_DATA = 232;
const MIB_TCPROW_OWNER_PID_BYTES = 24;
const MIB_TCP6ROW_OWNER_PID_BYTES = 56;

export interface WindowsTcpListener {
  readonly port: number;
  readonly pid: number | null;
}

/** Lazily loads `ffi-rs` and opens iphlpapi.dll on first use; returns null if unavailable. */
export const NativeBinding = Context.Reference<typeof import("ffi-rs") | null>(
  "che/process/windowsTcpListeners/NativeBinding",
  {
    defaultValue: () => {
      try {
        const loaded = resolveNativeModule<typeof import("ffi-rs")>("ffi-rs", {
          moduleUrl: import.meta.url,
        });
        if (loaded === null) return null;
        loaded.open({ library: IPHLPAPI, path: "iphlpapi.dll" });
        return loaded;
      } catch {
        return null;
      }
    },
  },
);

const isLocalIpv4 = (buf: Buffer, offset: number): boolean => {
  const a = buf[offset];
  const b = buf[offset + 1];
  const c = buf[offset + 2];
  const d = buf[offset + 3];
  return (a === 0 && b === 0 && c === 0 && d === 0) || (a === 127 && b === 0 && c === 0 && d === 1);
};

const isLocalIpv6 = (buf: Buffer, offset: number): boolean => {
  for (let i = 0; i < 10; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  // Recognize IPv4-mapped IPv6 local addresses (::ffff:127.0.0.1 and ::ffff:0.0.0.0).
  if (buf[offset + 10] === 0xff && buf[offset + 11] === 0xff) {
    return isLocalIpv4(buf, offset + 12);
  }
  for (let i = 10; i < 15; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  const last = buf[offset + 15];
  return last === 0 || last === 1;
};

const readNativeWindowsTcpListeners = (
  loaded: typeof import("ffi-rs"),
): ReadonlyArray<WindowsTcpListener> | null => {
  try {
    const { DataType, load } = loaded;
    const sizeBuf = Buffer.alloc(4);
    const queryTable = (addressFamily: number): Buffer | null => {
      let buf = Buffer.allocUnsafe(4096);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        sizeBuf.writeUInt32LE(buf.length, 0);
        const status = load({
          library: IPHLPAPI,
          funcName: "GetExtendedTcpTable",
          retType: DataType.U32,
          paramsType: [
            DataType.U8Array,
            DataType.U8Array,
            DataType.I32,
            DataType.U32,
            DataType.U32,
            DataType.U32,
          ],
          paramsValue: [buf, sizeBuf, 0, addressFamily, TCP_TABLE_OWNER_PID_LISTENER, 0],
        }) as number;
        if (status === 0) return buf;
        if (
          status === ERROR_NO_DATA ||
          (addressFamily === AF_INET6 && status === ERROR_NOT_SUPPORTED)
        ) {
          return Buffer.alloc(4);
        }
        if (status !== ERROR_INSUFFICIENT_BUFFER) return null;
        const needed = sizeBuf.readUInt32LE(0);
        if (needed <= 0 || needed > NETSTAT_MAX_OUTPUT_BYTES) return null;
        buf = Buffer.allocUnsafe(Math.min(NETSTAT_MAX_OUTPUT_BYTES, needed + 1024));
      }
      return null;
    };

    const listeners: Array<WindowsTcpListener> = [];
    const v4 = queryTable(AF_INET);
    if (v4 === null || v4.length < 4) return null;
    const v4Count = v4.readUInt32LE(0);
    if (4 + v4Count * MIB_TCPROW_OWNER_PID_BYTES > v4.length) return null;
    for (let i = 0; i < v4Count; i += 1) {
      const offset = 4 + i * MIB_TCPROW_OWNER_PID_BYTES;
      if (!isLocalIpv4(v4, offset + 4)) continue;
      const port = v4.readUInt16BE(offset + 8);
      if (port <= 0 || port >= 65536) continue;
      const pid = v4.readUInt32LE(offset + 20);
      listeners.push({ port, pid: pid > 0 ? pid : null });
    }

    const v6 = queryTable(AF_INET6);
    if (v6 === null || v6.length < 4) return null;
    const v6Count = v6.readUInt32LE(0);
    if (4 + v6Count * MIB_TCP6ROW_OWNER_PID_BYTES > v6.length) return null;
    for (let i = 0; i < v6Count; i += 1) {
      const offset = 4 + i * MIB_TCP6ROW_OWNER_PID_BYTES;
      if (!isLocalIpv6(v6, offset)) continue;
      const port = v6.readUInt16BE(offset + 20);
      if (port <= 0 || port >= 65536) continue;
      const pid = v6.readUInt32LE(offset + 52);
      listeners.push({ port, pid: pid > 0 ? pid : null });
    }
    return listeners;
  } catch {
    return null;
  }
};

const WINDOWS_LOCAL_HOST_TOKENS: ReadonlySet<string> = new Set([
  ...LSOF_LOCAL_HOST_TOKENS,
  "::",
  "[::ffff:127.0.0.1]",
  "[::ffff:0.0.0.0]",
  "::ffff:127.0.0.1",
  "::ffff:0.0.0.0",
]);

const parseWindowsTcpListenerLine = (line: string): WindowsTcpListener | null => {
  // Foreign port `:0` identifies a listening TCP socket regardless of Windows locale.
  const fields = line.trim().split(/\s+/);
  if (fields.length < 4 || fields[0]?.toUpperCase() !== "TCP") return null;
  const localEndpoint = fields[1] ?? "";
  const foreignEndpoint = fields[2] ?? "";
  if (!foreignEndpoint.endsWith(":0")) return null;
  const lastColon = localEndpoint.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const host = localEndpoint.slice(0, lastColon).toLowerCase();
  if (!WINDOWS_LOCAL_HOST_TOKENS.has(host)) return null;
  const port = Number(localEndpoint.slice(lastColon + 1));
  if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;
  const pid = Number(fields.at(-1));
  return { port, pid: Number.isInteger(pid) && pid > 0 ? pid : null };
};

const parseWindowsTcpListeners = (raw: string): ReadonlyArray<WindowsTcpListener> =>
  raw.split(/\r?\n/g).flatMap((line) => {
    const listener = parseWindowsTcpListenerLine(line);
    return listener === null ? [] : [listener];
  });

const exitedWithError = (result: ProcessRunner.ProcessRunOutput): boolean =>
  result.code !== null && result.code !== 0;

/** Resolves to `null` when both native FFI and netstat fallback fail. */
export const queryWindowsTcpListeners = Effect.fn("windowsTcpListeners.query", {
  attributes: routineSpan,
})(function* (processRunner: ProcessRunner.ProcessRunner["Service"], netstatCommand: string) {
  // A POSIX `/mnt/.../netstat.exe` path comes from WSL interop querying the Windows host.
  if ((yield* HostProcess.Platform) === "win32" && !netstatCommand.startsWith("/")) {
    const binding = yield* NativeBinding;
    if (binding !== null) {
      const native = yield* Effect.sync(() => readNativeWindowsTcpListeners(binding));
      if (native !== null) return native;
    }
  }
  const runNetstat = (protocol: "tcp" | "tcpv6") =>
    processRunner.run({
      command: netstatCommand,
      args: ["-ano", "-p", protocol],
      timeout: NETSTAT_TIMEOUT,
      maxOutputBytes: NETSTAT_MAX_OUTPUT_BYTES,
    });
  const [tcp4, tcp6] = yield* Effect.all([runNetstat("tcp"), runNetstat("tcpv6")], {
    concurrency: 2,
  });
  // Fail when IPv4 fails, but tolerate tcpv6 errors on IPv6-disabled Windows hosts.
  if (exitedWithError(tcp4)) return null;
  return parseWindowsTcpListeners(
    exitedWithError(tcp6) ? tcp4.stdout : `${tcp4.stdout}\n${tcp6.stdout}`,
  );
});
