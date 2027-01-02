// @effect-diagnostics nodeBuiltinImport:off -- tests pure-Node FFI resolution and realpath fallback in windowsProcessAlive.
import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

import * as FfiRs from "ffi-rs";
import { describe, expect, it, vi } from "vite-plus/test";

import { hasWindowsProcessInSnapshot, isProcessAlive } from "./windowsProcessAlive.ts";

const makeSnapshotBinding = (entries: ReadonlyArray<number>, endErrno = 18) => {
  let index = 0;
  return {
    DataType: FfiRs.DataType,
    open: () => {},
    load: (call: {
      readonly funcName: string;
      readonly paramsValue: ReadonlyArray<unknown>;
      readonly errno?: boolean;
    }) => {
      const reply = (value: number, errnoCode: number) =>
        call.errno ? { value, errnoCode } : value;
      if (call.funcName === "CreateToolhelp32Snapshot") {
        index = 0;
        return 1n;
      }
      if (call.funcName === "Process32FirstW" || call.funcName === "Process32NextW") {
        if (index >= entries.length) return reply(0, endErrno);
        const buf = call.paramsValue[1] as Buffer;
        buf.writeUInt32LE(entries[index++]!, 8);
        return reply(1, 0);
      }
      return 1;
    },
  } as unknown as typeof FfiRs;
};

describe("windowsProcessAlive", () => {
  it("stays 100% pure Node with zero effect imports", () => {
    const source = NodeFS.readFileSync(
      NodeURL.fileURLToPath(new URL("./windowsProcessAlive.ts", import.meta.url)),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']effect(?:\/|["'])/);
  });

  it("falls back to realpathSync on import.meta.url when running behind a junction", () => {
    const triedBases: Array<string> = [];
    const binding = makeSnapshotBinding([process.pid, 4242]);
    const junctionPath = "C:\\junction\\app\\windowsProcessAlive.js";
    const realPath = "D:\\real\\app\\windowsProcessAlive.js";

    const alive = hasWindowsProcessInSnapshot(4242, {
      arch: "x64",
      resolveFfi: {
        moduleUrl: NodeURL.pathToFileURL(junctionPath).href,
        execPath: "C:\\junction\\che.exe",
        realpathSync: (filePath) => (filePath === junctionPath ? realPath : filePath),
        createRequire: ((base: string | URL) => {
          const baseText = String(base);
          triedBases.push(baseText);
          return ((specifier: string) => {
            if (specifier === "ffi-rs" && baseText === realPath) return binding;
            throw new Error(`cannot resolve ${specifier} from ${baseText}`);
          }) as NodeRequire;
        }) as typeof import("node:module").createRequire,
      },
    });

    expect(alive).toBe(true);
    expect(triedBases).toEqual([NodeURL.pathToFileURL(junctionPath).href, realPath]);
  });

  it("falls back to realpathSync on process.execPath for a Node SEA launched via a junction", () => {
    const triedBases: Array<string> = [];
    const binding = makeSnapshotBinding([process.pid]);
    const junctionExe = "C:\\junction\\bin\\che.exe";
    const realExe = "D:\\real\\bin\\che.exe";

    const alive = hasWindowsProcessInSnapshot(4242, {
      arch: "x64",
      resolveFfi: {
        moduleUrl: "sea://entrypoint",
        execPath: junctionExe,
        realpathSync: (filePath) => (filePath === junctionExe ? realExe : filePath),
        createRequire: ((base: string | URL) => {
          const baseText = String(base);
          triedBases.push(baseText);
          return ((specifier: string) => {
            if (specifier === "ffi-rs" && baseText === realExe) return binding;
            throw new Error(`cannot resolve ${specifier} from ${baseText}`);
          }) as NodeRequire;
        }) as typeof import("node:module").createRequire,
      },
    });

    expect(alive).toBe(false);
    expect(triedBases).toEqual(["sea://entrypoint", junctionExe, realExe]);
  });

  it("conservatively falls back to null -> true on Windows EPERM when all require bases fail", () => {
    const targetPid = process.pid + 100_000;
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    });
    const failingResolve = {
      moduleUrl: "sea://entrypoint",
      execPath: "C:\\missing\\che.exe",
      realpathSync: () => {
        throw new Error("ENOENT");
      },
      createRequire: (() => {
        throw new Error("cannot createRequire");
      }) as typeof import("node:module").createRequire,
    };
    try {
      expect(
        hasWindowsProcessInSnapshot(targetPid, { arch: "x64", resolveFfi: failingResolve }),
      ).toBeNull();
      expect(
        isProcessAlive(targetPid, { platform: "win32", arch: "x64", resolveFfi: failingResolve }),
      ).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  });
});
