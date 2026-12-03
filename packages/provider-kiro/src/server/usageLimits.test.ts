import { describe, expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { KiroSettings } from "../settings.ts";
import { kiroAccountUsage, readKiroAccountUsage } from "./status.ts";
const decodeSettings = Schema.decodeSync(KiroSettings);
const at = "2026-12-03T00:00:00.000Z";
describe("Kiro account credit limits", () => {
  it.live.each([
    { version: "2.35.1", signedIn: true, engine: "v2" },
    { version: "3.0.0", signedIn: true, engine: null },
    { version: "3.1.0", signedIn: false, engine: null },
    { version: "3.1.0", signedIn: true, engine: "v3" },
  ])(
    "only queries a logged-in CLI with a local usage command ($version, $signedIn)",
    ({ version, signedIn, engine }) =>
      Effect.gen(function* () {
        const system = yield* ChildProcessSpawner.ChildProcessSpawner;
        const node = yield* HostProcess.ExecutablePath;
        const seen: string[][] = [];
        const fake = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command))
              return yield* Effect.die("Unexpected pipeline");
            const args = command.args.map(String);
            seen.push(args);
            const text =
              args[0] === "--version"
                ? "kiro-cli " + version
                : args[0] === "whoami"
                  ? JSON.stringify(signedIn ? { accountType: "BuilderId" } : { account: null })
                  : "Estimated Usage\n50% covered in plan (50 of 100 credits)";
            const code = args[0] === "whoami" && !signedIn ? 1 : 0;
            return yield* system.spawn(
              ChildProcess.make(
                node,
                [
                  "-e",
                  "process.stdout.write(" +
                    JSON.stringify(text) +
                    ");process.exitCode=" +
                    String(code),
                ],
                command.options,
              ),
            );
          }),
        );
        const result = yield* readKiroAccountUsage(
          decodeSettings({ binaryPath: node }),
          yield* HostProcess.Environment,
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake));
        expect(seen.filter((a) => a[0] === "chat")).toEqual(
          engine ? [["chat", "--agent-engine=" + engine, "--no-interactive", "/usage"]] : [],
        );
        expect(result.windows.length).toBe(engine ? 1 : 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it("uses the included credit pair, independently of overages and turn credits", () => {
    const report =
      "Estimated Usage | Kiro Pro\nCycle resets on 2027-01-01T00:00:00Z\nCredits used: 702\n100% covered in plan (500 of 500 credits)\nSession credits: 7";
    expect(kiroAccountUsage(report, at).windows).toEqual([
      {
        id: "plan-credits",
        kind: "monthly",
        label: "Monthly plan credits",
        modelIds: [],
        usedPercent: 100,
        resetsAt: "2027-01-01T00:00:00.000Z",
      },
    ]);
  });
  it("never treats a session count or an unfamiliar table as a zero allowance", () => {
    expect(kiroAccountUsage("Session credits: 0", at).unavailable?.reason).toBe("unsupported");
    expect(kiroAccountUsage("Estimated Usage\nCredits used: 0", at).windows).toEqual([]);
  });
});
