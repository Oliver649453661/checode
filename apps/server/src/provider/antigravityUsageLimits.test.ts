import { describe, expect, it } from "@effect/vitest";
import {
  antigravityCliUsageLimits,
  readAntigravityCliUsageLimits,
} from "./antigravityUsageLimits.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@cheche/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import type { ServerProviderModel } from "@cheche/contracts";
import { createModelCapabilities } from "@cheche/shared/model";

const at = "2026-12-03T10:00:00.000Z";
const capabilities = createModelCapabilities({ optionDescriptors: [] });
const models: readonly ServerProviderModel[] = [
  {
    slug: "gemini-4-neon",
    name: "Gemini 4 Neon",
    isCustom: false,
    aliases: ["antigravity-default"],
    capabilities,
  },
  { slug: "claude-opus", name: "Claude Opus", isCustom: false, capabilities },
];
const report = (groups: unknown[]) => ({
  code: 0,
  stdout: JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } }),
  stderr: "",
});
describe("agy usage --json", () => {
  it.live("runs the quota command against the ACP account and cleans up its temporary home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const node = yield* HostProcess.ExecutablePath;
      const systemEnv = yield* HostProcess.Environment;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "che-test-account-quota-" });
      const data = path.join(root, "antigravity-acp");
      const cache = path.join(root, "cache");
      yield* fs.makeDirectory(data);
      yield* fs.writeFileString(path.join(data, "antigravity-oauth-token"), "fixture");
      yield* fs.writeFileString(
        path.join(data, "mock-quota.json"),
        report([{ name: "Gemini", buckets: [{ id: "g", remaining_fraction: 0.25 }] }]).stdout,
      );
      const wrapped = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (!ChildProcess.isStandardCommand(command))
            return yield* Effect.die("unexpected pipeline");
          const homeDir = command.options.env?.HOME;
          expect(typeof homeDir).toBe("string");
          expect(command.args).toEqual([
            "--log-file",
            path.join(typeof homeDir === "string" ? homeDir : "", "usage.log"),
            "usage",
            "--json",
          ]);
          expect(command.options.env).toMatchObject({
            HTTPS_PROXY: "http://127.0.0.1:7897",
            AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
          });
          expect(command.options.env?.GEMINI_API_KEY).toBeUndefined();
          expect(command.options.extendEnv).toBe(false);
          return yield* spawner.spawn(
            ChildProcess.make(
              node,
              [
                "-e",
                'process.stdout.write(require("node:fs").readFileSync(require("node:path").join(require("node:os").homedir(), ".gemini", "antigravity-cli", "mock-quota.json")))',
              ],
              command.options,
            ),
          );
        }),
      );
      const result = yield* readAntigravityCliUsageLimits({
        executable: node,
        profileDirectory: root,
        cacheDirectory: cache,
        platform,
        environment: {
          ...systemEnv,
          GEMINI_API_KEY: "unused-fixture",
          HTTPS_PROXY: "http://127.0.0.1:7897",
        },
        models: [],
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, wrapped));
      expect(result.windows[0]?.usedPercent).toBe(75);
      expect(yield* fs.readDirectory(cache)).toEqual([]);
      expect(yield* fs.readFileString(path.join(data, "antigravity-oauth-token"))).toBe("fixture");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it("keeps quota groups distinct, preserves zero remaining, and omits the unused epoch reset", () => {
    const limits = antigravityCliUsageLimits(
      report([
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon",
          buckets: [
            {
              id: "gemini-5h",
              window: "5h",
              remaining_fraction: 0,
              reset_time: "2026-12-03T12:00:00Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus",
          buckets: [
            {
              id: "3p-weekly",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ]),
      at,
      models,
    );
    expect(limits.windows).toEqual([
      {
        id: "gemini-5h",
        label: "Gemini Models · 5h",
        kind: "session",
        modelIds: ["gemini-4-neon", "antigravity-default"],
        usedPercent: 100,
        windowDurationMins: 300,
        resetsAt: "2026-12-03T12:00:00.000Z",
      },
      {
        id: "3p-weekly",
        label: "Claude and GPT models · Weekly",
        kind: "weekly",
        modelIds: ["claude-opus"],
        usedPercent: 0,
        windowDurationMins: 10080,
      },
    ]);
  });
  it("shows new groups without applying them to unrelated models and does not invent missing quotas", () => {
    const limits = antigravityCliUsageLimits(
      report([
        {
          name: "New group",
          buckets: [
            { id: "new", remaining_fraction: 0.75 },
            { id: "missing" },
            { id: "invalid", remaining_fraction: 3 },
            { id: "disabled", remaining_fraction: 0, disabled: true },
          ],
        },
      ]),
      at,
      models,
    );
    expect(limits.windows).toEqual([
      { id: "new", kind: "other", label: "New group · new", usedPercent: 25, modelIds: [] },
    ]);
    expect(
      antigravityCliUsageLimits({ code: 0, stdout: "{}", stderr: "" }, at, models).unavailable
        ?.reason,
    ).toBe("probeFailed");
    expect(antigravityCliUsageLimits(report([]), at, models).windows).toEqual([]);
  });
  it.each([
    {
      stderr:
        "Error: Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.",
      reason: "probeFailed",
      message:
        "Antigravity CLI reported a regional restriction while checking the remaining quota.",
    },
    {
      stderr: "Error: Eligibility check failed: request timed out",
      reason: "probeFailed",
      message: "Antigravity could not read this account's quota.",
    },
    {
      stderr: "unknown flag: --json",
      reason: "unsupported",
      message: "Update Antigravity CLI to read quotas with agy usage --json.",
    },
  ])("classifies quota command failures: $stderr", ({ stderr, reason, message }) => {
    const limits = antigravityCliUsageLimits({ code: 1, stdout: "", stderr }, at, models);
    expect(limits.windows).toEqual([]);
    expect(limits.unavailable).toEqual({ reason, message });
  });
});
