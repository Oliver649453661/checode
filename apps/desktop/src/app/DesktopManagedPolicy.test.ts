import * as HostProcess from "@cheche/shared/HostProcess";
import { WindowsRegistry } from "@cheche/shared/managedPolicyFile";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layerKoffiWindowsRegistry } from "./DesktopManagedPolicy.ts";

describe("DesktopManagedPolicy koffi async WindowsRegistry", () => {
  it.effect(
    "reads values, resizes on ERROR_MORE_DATA, lists subkeys, and closes handle off-thread",
    () => {
      const asyncCalls: string[] = [];
      let closedHandle: unknown = null;
      const fakeHandle = { fake: "hkey" };
      const largeString = "x".repeat(70_000);

      const fakeKoffi = {
        out: (type: unknown) => type,
        pointer: (type: unknown) => type,
        load: () => ({
          func: (_cc: string, name: string) => {
            const fn = () => {
              throw new Error(`unexpected synchronous call to ${name}`);
            };
            fn.async = (...args: unknown[]) => {
              const cb = args.at(-1) as (error: Error | null, code: number) => void;
              asyncCalls.push(name);
              if (name === "RegOpenKeyExW") {
                const subkey = args[1] as string;
                const outHandle = args[4] as [unknown];
                if (subkey === "SOFTWARE\\Missing") {
                  queueMicrotask(() => cb(null, 2));
                  return;
                }
                outHandle[0] = fakeHandle;
                queueMicrotask(() => cb(null, 0));
                return;
              }
              if (name === "RegEnumValueW") {
                const index = args[1] as number;
                const nameBuf = args[2] as Buffer;
                const charsBuf = args[3] as Buffer;
                const typeBuf = args[5] as Buffer;
                const dataBuf = args[6] as Buffer;
                const bytesBuf = args[7] as Buffer;
                if (index === 0) {
                  const valueName = "Organization";
                  nameBuf.write(valueName, 0, "utf16le");
                  charsBuf.writeUInt32LE(valueName.length, 0);
                  typeBuf.writeUInt32LE(1, 0);
                  const encoded = Buffer.from(`${largeString}\0`, "utf16le");
                  if (dataBuf.length < encoded.length) {
                    bytesBuf.writeUInt32LE(encoded.length, 0);
                    queueMicrotask(() => cb(null, 234));
                    return;
                  }
                  encoded.copy(dataBuf);
                  bytesBuf.writeUInt32LE(encoded.length, 0);
                  queueMicrotask(() => cb(null, 0));
                  return;
                }
                if (index === 1) {
                  const valueName = "Telemetry";
                  nameBuf.write(valueName, 0, "utf16le");
                  charsBuf.writeUInt32LE(valueName.length, 0);
                  typeBuf.writeUInt32LE(4, 0);
                  dataBuf.writeUInt32LE(0, 0);
                  bytesBuf.writeUInt32LE(4, 0);
                  queueMicrotask(() => cb(null, 0));
                  return;
                }
                queueMicrotask(() => cb(null, 259));
                return;
              }
              if (name === "RegEnumKeyExW") {
                const index = args[1] as number;
                const nameBuf = args[2] as Buffer;
                const charsBuf = args[3] as Buffer;
                if (index === 0) {
                  const subkey = "Clients";
                  nameBuf.write(subkey, 0, "utf16le");
                  charsBuf.writeUInt32LE(subkey.length, 0);
                  queueMicrotask(() => cb(null, 0));
                  return;
                }
                queueMicrotask(() => cb(null, 259));
                return;
              }
              if (name === "RegCloseKey") {
                closedHandle = args[0];
                queueMicrotask(() => cb(null, 0));
                return;
              }
              queueMicrotask(() => cb(new Error(`unexpected ${name}`), -1));
            };
            return fn;
          },
        }),
      } as unknown as typeof import("koffi");

      const testLayer = layerKoffiWindowsRegistry(() => Promise.resolve(fakeKoffi)).pipe(
        Layer.provide(Layer.succeed(HostProcess.Architecture, "x64")),
      );

      return Effect.gen(function* () {
        const registry = yield* WindowsRegistry;
        const missing = yield* registry.readMachineKey("SOFTWARE\\Missing");
        assert.isUndefined(missing);

        const found = yield* registry.readMachineKey("SOFTWARE\\Policies\\Cheche\\CheCode");
        assert.isDefined(found);
        assert.deepEqual(found.values, [
          { name: "Organization", type: "REG_SZ", data: largeString },
          { name: "Telemetry", type: "REG_DWORD", data: 0 },
        ]);
        assert.deepEqual(found.subkeys, ["Clients"]);
        assert.strictEqual(closedHandle, fakeHandle);
        assert.include(asyncCalls, "RegOpenKeyExW");
        assert.include(asyncCalls, "RegEnumValueW");
        assert.include(asyncCalls, "RegEnumKeyExW");
        assert.include(asyncCalls, "RegCloseKey");
      }).pipe(Effect.provide(testLayer));
    },
  );

  if (HostProcess.Platform.defaultValue() === "win32") {
    it.effect("reads real Windows HKLM keys asynchronously via koffi", () =>
      Effect.gen(function* () {
        const registry = yield* WindowsRegistry;
        const missing = yield* registry.readMachineKey(
          "SOFTWARE\\Policies\\Cheche\\CheCode-Definitely-Missing-Key",
        );
        assert.isUndefined(missing);

        const currentVersion = yield* registry.readMachineKey(
          "SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion",
        );
        assert.isDefined(currentVersion);
        assert.isTrue(currentVersion.values.length > 0);
      }).pipe(
        Effect.provide(
          layerKoffiWindowsRegistry(() => import("koffi")).pipe(
            Layer.provide(
              Layer.succeed(HostProcess.Architecture, HostProcess.Architecture.defaultValue()),
            ),
          ),
        ),
      ),
    );
  }
});
