// @effect-diagnostics nodeBuiltinImport:off -- spawns a real child process on Windows to verify native PEB reads.
import * as NodeChildProcess from "node:child_process";

import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";

import * as WindowsProcessEnvironment from "./windowsProcessEnvironment.ts";

it.effect("escapes single quotes in PowerShell fallback", () =>
  Effect.gen(function* () {
    let encodedScript = "";
    const runner = {
      run: (input: { readonly args?: ReadonlyArray<string> }) => {
        const index = input.args?.indexOf("-EncodedCommand") ?? -1;
        encodedScript = index >= 0 ? (input.args?.[index + 1] ?? "") : "";
        return Effect.succeed({
          stdout: "42\t10\t1\tval\tnode app.js\n",
          stderr: "",
          code: null,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        });
      },
    };

    const result = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      runner,
      {},
      [42],
      "CHE'TEST_VAR",
    ).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Architecture, "x64"),
      Effect.provideService(WindowsProcessEnvironment.NativeBinding, null),
    );

    const decoded = Buffer.from(encodedScript, "base64").toString("utf16le");
    expect(decoded).toContain("'CHE''TEST_VAR'");
    expect(result?.get(42)).toEqual({
      parentPid: 10,
      value: "val",
      commandLine: "node app.js",
    });
  }),
);

const nativeHost =
  HostProcess.Platform.defaultValue() === "win32" &&
  ["x64", "arm64"].includes(HostProcess.Architecture.defaultValue());

it.live.skipIf(!nativeHost)("reads process environments through FFI without PowerShell", () =>
  Effect.gen(function* () {
    const marker = "che-peb-native-test-marker";
    const child = yield* Effect.acquireRelease(
      Effect.sync(() =>
        NodeChildProcess.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", marker], {
          stdio: "ignore",
          env: {
            ...process.env,
            CHECODE_AGENT_THREAD_ID: "thread-native-ffi-1",
            CHECODE_EMPTY_TEST_VAR: "",
          },
        }),
      ),
      (proc) => Effect.sync(() => proc.kill()),
    );
    const pid = child.pid!;
    const runner = {
      run: () => Effect.die(new Error("native FFI is available; PowerShell must not run")),
    };

    const found = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      runner,
      process.env,
      [pid, process.pid, 999_999_999],
      "checode_agent_thread_id",
    );
    const childRow = found?.get(pid);
    assert.strictEqual(childRow?.parentPid, process.pid);
    assert.strictEqual(childRow?.value, "thread-native-ffi-1");
    assert.include(childRow?.commandLine, marker);
    assert.isFalse(found?.has(999_999_999));

    const empty = yield* WindowsProcessEnvironment.queryWindowsProcessEnvironments(
      runner,
      process.env,
      [pid],
      "CHECODE_EMPTY_TEST_VAR",
    );
    assert.strictEqual(empty?.get(pid)?.value, "");
  }).pipe(Effect.scoped),
);
