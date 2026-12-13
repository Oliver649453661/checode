// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";

const userService = "/user.slice/user-1001.slice/user@1001.service";

it.each([
  [
    "mirrors the system manager's kill policy onto the user manager's root slice",
    { cgroup: userService, mode: "kill", limit: "4252017622", duration: "" },
    "--user set-property --runtime -- -.slice ManagedOOMMemoryPressure=kill ManagedOOMMemoryPressureLimit=99.00%",
  ],
  [
    "leaves the slice alone when oomd is not told to kill",
    { cgroup: userService, mode: "auto", limit: "0", duration: "infinity" },
    undefined,
  ],
])("%s", (_name, system, expected) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "che-oomd-"));
  try {
    const calls = NodePath.join(root, "calls");
    NodeFS.writeFileSync(
      NodePath.join(root, "systemctl"),
      [
        "#!/bin/sh",
        'echo "$*" >>"$CALLS"',
        'case "$*" in',
        '  *ControlGroup*) echo "$CGROUP" ;;',
        '  *ManagedOOMMemoryPressureLimit*) echo "$LIMIT" ;;',
        '  *ManagedOOMMemoryPressureDurationUSec*) echo "$DURATION" ;;',
        '  *ManagedOOMMemoryPressure\\ *) echo "$MODE" ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const windows = NodePath.sep === "\\";
    const script = windows
      ? `PATH="$(cygpath -u "$FIXTURE_BIN"):/usr/bin:/bin"\n${RESTORE_OOMD_WATCH_SCRIPT}`
      : RESTORE_OOMD_WATCH_SCRIPT;
    const result = NodeChildProcess.spawnSync(windows ? "sh" : "/bin/sh", ["-c", script], {
      encoding: "utf8",
      env: {
        PATH: windows ? process.env.PATH : `${root}:/usr/bin:/bin`,
        FIXTURE_BIN: root,
        CALLS: calls.replaceAll(NodePath.sep, "/"),
        CGROUP: system.cgroup,
        MODE: system.mode,
        LIMIT: system.limit,
        DURATION: system.duration,
      },
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const setProperty = NodeFS.readFileSync(calls, "utf8")
      .split("\n")
      .find((call) => call.includes("set-property"));
    expect(setProperty).toBe(expected);
  } finally {
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});
