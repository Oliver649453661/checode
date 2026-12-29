/**
 * DesktopManagedPolicy - the administrator's managed policy as the desktop app reads it, at most
 * once: every desktop check needs the same answer.
 *
 * @module DesktopManagedPolicy
 */
import type { ManagedPolicyDocument } from "@cheche/contracts";
import {
  ManagedPolicyFileError,
  readManagedPolicy,
  WindowsRegistry,
  WindowsRegistryError,
  type RegistryKey,
  type RegistryValue,
} from "@cheche/shared/managedPolicyFile";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { ChildProcessSpawner } from "effect/process";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";

type FoundPolicy = Effect.Success<ReturnType<typeof readManagedPolicy>>;
const isManagedPolicyFileError = Schema.is(ManagedPolicyFileError);

// (HKEY)(LONG)0x80000002, sign-extended to 64 bits.
const HKEY_LOCAL_MACHINE = -0x7ffffffe;
const KEY_READ = 0x20019;
const KEY_WOW64_64KEY = 0x100;
const REG_SZ = 1;
const REG_DWORD = 4;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_MORE_DATA = 234;
const ERROR_NO_MORE_ITEMS = 259;
const MAX_NAME_CHARS = 16_384;

type KoffiModule = Pick<typeof import("koffi"), "load" | "out" | "pointer">;

class Win32RegistryFailure extends Schema.TaggedError<Win32RegistryFailure>()(
  "Win32RegistryFailure",
  { code: Schema.Number },
) {
  override get message(): string {
    return `Windows error ${this.code}`;
  }
}

const isWin32RegistryFailure = Schema.is(Win32RegistryFailure);

const callAsync = (fn: { async: (...args: Array<unknown>) => void }, ...args: Array<unknown>) =>
  new Promise<number>((resolve, reject) => {
    fn.async(...args, (error: Error | null, code: number) =>
      error ? reject(error) : resolve(code),
    );
  });

/**
 * Reads HKLM keys off the main thread via koffi `.async(...)` so cold-boot policy checks overlap
 * with Electron startup without blocking the event loop or pulling ffi-rs into the desktop bundle.
 */
export const layerKoffiWindowsRegistry = (loadKoffi: () => Promise<KoffiModule>) =>
  Layer.effect(
    WindowsRegistry,
    Effect.gen(function* () {
      const architecture = yield* HostProcess.Architecture;
      const loadApi = yield* Effect.cached(
        Effect.tryPromise({
          try: async () => {
            if (architecture !== "x64" && architecture !== "arm64") {
              throw new Error(`no registry access on ${architecture}`);
            }
            const koffi = await loadKoffi();
            const advapi32 = koffi.load("advapi32.dll");
            return {
              openKey: advapi32.func("__stdcall", "RegOpenKeyExW", "int32", [
                "intptr_t",
                "str16",
                "uint32",
                "uint32",
                koffi.out(koffi.pointer("void *")),
              ]),
              enumValue: advapi32.func("__stdcall", "RegEnumValueW", "int32", [
                "void *",
                "uint32",
                "void *",
                "void *",
                "void *",
                "void *",
                "void *",
                "void *",
              ]),
              enumKey: advapi32.func("__stdcall", "RegEnumKeyExW", "int32", [
                "void *",
                "uint32",
                "void *",
                "void *",
                "void *",
                "void *",
                "void *",
                "void *",
              ]),
              closeKey: advapi32.func("__stdcall", "RegCloseKey", "int32", ["void *"]),
            };
          },
          catch: (cause) => new WindowsRegistryError({ cause }),
        }),
      );

      const readKeyAsync = async (
        api: Effect.Success<typeof loadApi>,
        subkey: string,
      ): Promise<RegistryKey | undefined> => {
        const handleOut: [unknown] = [null];
        const opened = await callAsync(
          api.openKey,
          HKEY_LOCAL_MACHINE,
          subkey,
          0,
          KEY_READ | KEY_WOW64_64KEY,
          handleOut,
        );
        if (opened === ERROR_FILE_NOT_FOUND) return undefined;
        if (opened !== 0) throw new Win32RegistryFailure({ code: opened });
        const key = handleOut[0];
        if (key == null) throw new Win32RegistryFailure({ code: ERROR_FILE_NOT_FOUND });
        try {
          const name = Buffer.alloc(MAX_NAME_CHARS * 2);
          const chars = Buffer.alloc(4);
          const type = Buffer.alloc(4);
          const bytes = Buffer.alloc(4);
          let data = Buffer.alloc(64 * 1024);
          const values: Array<RegistryValue> = [];
          for (let index = 0; ; index++) {
            const attempt = () => {
              chars.writeUInt32LE(MAX_NAME_CHARS, 0);
              bytes.writeUInt32LE(data.length, 0);
              return callAsync(api.enumValue, key, index, name, chars, null, type, data, bytes);
            };
            let code = await attempt();
            if (code === ERROR_MORE_DATA) {
              data = Buffer.alloc(bytes.readUInt32LE(0));
              code = await attempt();
            }
            if (code === ERROR_NO_MORE_ITEMS) break;
            if (code !== 0) throw new Win32RegistryFailure({ code });
            const valueName = name.subarray(0, chars.readUInt32LE(0) * 2).toString("utf16le");
            const stored = data.subarray(0, bytes.readUInt32LE(0));
            const valueType = type.readUInt32LE(0);
            values.push(
              valueType === REG_SZ
                ? {
                    name: valueName,
                    type: "REG_SZ",
                    data: stored.toString("utf16le").replace(/\0+$/, ""),
                  }
                : valueType === REG_DWORD && stored.length === 4
                  ? { name: valueName, type: "REG_DWORD", data: stored.readUInt32LE(0) }
                  : { name: valueName, type: "other" },
            );
          }
          const subkeys: Array<string> = [];
          for (let index = 0; ; index++) {
            chars.writeUInt32LE(MAX_NAME_CHARS, 0);
            const code = await callAsync(
              api.enumKey,
              key,
              index,
              name,
              chars,
              null,
              null,
              null,
              null,
            );
            if (code === ERROR_NO_MORE_ITEMS) break;
            if (code !== 0) throw new Win32RegistryFailure({ code });
            subkeys.push(name.subarray(0, chars.readUInt32LE(0) * 2).toString("utf16le"));
          }
          return { values, subkeys };
        } finally {
          await callAsync(api.closeKey, key).catch(() => undefined);
        }
      };

      return WindowsRegistry.of({
        readMachineKey: Effect.fn("WindowsRegistry.readMachineKey")(function* (subkey) {
          const api = yield* loadApi;
          return yield* Effect.tryPromise({
            try: () => readKeyAsync(api, subkey),
            catch: (cause) =>
              new WindowsRegistryError(
                isWin32RegistryFailure(cause) ? { code: cause.code, cause } : { cause },
              ),
          });
        }),
      });
    }),
  );

export class DesktopManagedPolicy extends Context.Service<
  DesktopManagedPolicy,
  {
    /** The policy on this machine, undefined without one; fails when it cannot be used. */
    readonly read: Effect.Effect<FoundPolicy, ManagedPolicyFileError>;
  }
>()("@cheche/desktop/app/DesktopManagedPolicy") {}

export const layer = Layer.effect(
  DesktopManagedPolicy,
  Effect.gen(function* () {
    const { platform } = yield* DesktopEnvironment.DesktopEnvironment;
    const read = yield* Effect.cached(
      readManagedPolicy(platform).pipe(
        Effect.provideService(FileSystem.FileSystem, yield* FileSystem.FileSystem),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          yield* ChildProcessSpawner.ChildProcessSpawner,
        ),
        Effect.provideService(WindowsRegistry, yield* WindowsRegistry),
      ),
    );
    return DesktopManagedPolicy.of({ read });
  }),
).pipe(Layer.provide(layerKoffiWindowsRegistry(() => import("koffi"))));

/** A machine with `policy` deployed, one whose policy cannot be used, or none. */
export const layerTest = (policy?: ManagedPolicyDocument | ManagedPolicyFileError) =>
  Layer.succeed(
    DesktopManagedPolicy,
    DesktopManagedPolicy.of({
      read:
        policy === undefined
          ? Effect.undefined
          : isManagedPolicyFileError(policy)
            ? Effect.fail(policy)
            : Effect.succeed({ source: "/test/policy.json", document: policy }),
    }),
  );
