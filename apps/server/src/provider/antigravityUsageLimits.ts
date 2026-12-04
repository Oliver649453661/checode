// @effect-diagnostics-next-line nodeBuiltinImport:off - Windows directory junctions require node:fs/promises symlink type.
import * as NodeFSP from "node:fs/promises";
import type {
  ServerProviderModel,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@cheche/contracts";
import { type CommandResult, spawnAndCollect } from "@cheche/provider-core/server/snapshotProbe";
import {
  makeUnavailableUsageLimits,
  makeUsageLimits,
} from "@cheche/provider-core/server/usageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import { stripAntigravityAuthEnvironment } from "./antigravityAuthSupport.ts";

const Bucket = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.String),
  window: Schema.optionalKey(Schema.String),
  remaining_fraction: Schema.optionalKey(Schema.Number),
  reset_time: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
});
const Group = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.optionalKey(Schema.String),
  buckets: Schema.Array(Schema.Unknown),
});
const decodeBucket = Schema.decodeUnknownOption(Bucket);
const decodeGroup = Schema.decodeUnknownOption(Group);
const decodeUsage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      status: Schema.Literal("SUCCESS"),
      command: Schema.Struct({
        name: Schema.Literal("usage"),
        data: Schema.Struct({ groups: Schema.Array(Schema.Unknown) }),
      }),
    }),
  ),
);

class AntigravityUsageLinkError extends Schema.TaggedError<AntigravityUsageLinkError>()(
  "AntigravityUsageLinkError",
  { path: Schema.String, cause: Schema.Defect() },
) {}

const failed = (checkedAt: string, message = "Antigravity could not read this account's quota.") =>
  makeUnavailableUsageLimits({
    checkedAt,
    reason: "probeFailed",
    message,
  });

export function antigravityCliUsageLimits(
  { code, stdout, stderr }: CommandResult,
  checkedAt: string,
  models: ReadonlyArray<ServerProviderModel>,
): ServerProviderUsageLimits {
  if (code !== 0) {
    if (/unknown command|flag provided but not defined|unknown flag/i.test(stderr))
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: "Update Antigravity CLI to read quotas with agy usage --json.",
      });
    if (
      /not eligible for Antigravity,\s+because it is not (?:currently )?available in your location/i.test(
        stderr,
      )
    )
      return failed(
        checkedAt,
        "Antigravity CLI reported a regional restriction while checking the remaining quota.",
      );
    return failed(checkedAt);
  }
  const result = decodeUsage(stdout);
  if (Option.isNone(result)) return failed(checkedAt);
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const rawGroup of result.value.command.data.groups) {
    const group = decodeGroup(rawGroup);
    if (Option.isNone(group)) continue;
    // The CLI lists the members by display name. An unrecognised group may display a bar,
    // but must never mark every model on the account as exhausted.
    const members = new Set(
      (group.value.description ?? "")
        .replace(/^Models within this group:\s*/i, "")
        .split(",")
        .map((name) => name.trim().toLowerCase()),
    );
    const modelIds = models.flatMap((model) =>
      members.has(model.name.toLowerCase()) || members.has(model.slug.toLowerCase())
        ? [model.slug, ...(model.aliases ?? [])]
        : [],
    );
    for (const raw of group.value.buckets) {
      const bucket = decodeBucket(raw);
      if (Option.isNone(bucket)) continue;
      const {
        id,
        window,
        name,
        remaining_fraction: remaining,
        reset_time: reset,
        disabled,
      } = bucket.value;
      if (
        disabled ||
        remaining === undefined ||
        !Number.isFinite(remaining) ||
        remaining < 0 ||
        remaining > 1
      )
        continue;
      const kind = window === "5h" ? "session" : window === "weekly" ? "weekly" : "other";
      const duration = kind === "session" ? 300 : kind === "weekly" ? 10_080 : undefined;
      const label = kind === "session" ? "5h" : kind === "weekly" ? "Weekly" : name || window || id;
      const resetMs = reset ? Date.parse(reset) : NaN;
      windows.set(id, {
        id,
        kind,
        label: group.value.name + " · " + label,
        modelIds,
        usedPercent: (1 - remaining) * 100,
        ...(resetMs > 0 && Number.isFinite(resetMs)
          ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(resetMs)) }
          : {}),
        ...(duration === undefined ? {} : { windowDurationMins: duration }),
      });
    }
  }
  if (windows.size === 0 && result.value.command.data.groups.length > 0) return failed(checkedAt);
  return makeUsageLimits({ checkedAt, windows: windows.values() });
}

export const readAntigravityCliUsageLimits = Effect.fn("Antigravity.readCliUsageLimits")(
  function* (input: {
    readonly executable: string;
    readonly profileDirectory: string;
    readonly cacheDirectory: string;
    readonly platform: NodeJS.Platform;
    readonly environment: NodeJS.ProcessEnv;
    readonly models: ReadonlyArray<ServerProviderModel>;
  }) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    return yield* Effect.gen(function* () {
      const accountData = path.join(input.profileDirectory, "antigravity-acp");
      if (!(yield* fs.exists(path.join(accountData, "antigravity-oauth-token"))))
        return failed(checkedAt);
      yield* fs.makeDirectory(input.cacheDirectory, { recursive: true });
      const home = yield* fs.makeTempDirectoryScoped({
        directory: input.cacheDirectory,
        prefix: "agy-quota-",
      });
      const gemini = path.join(home, ".gemini");
      yield* fs.makeDirectory(gemini, { mode: 0o700 });
      const alias = path.join(gemini, "antigravity-cli");
      // 'agy usage' always opens HOME/.gemini/antigravity-cli. Only the disposable home
      // has a link; agy itself reads and renews the same credentials as this ACP instance.
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            NodeFSP.symlink(accountData, alias, input.platform === "win32" ? "junction" : "dir"),
          catch: (cause) => new AntigravityUsageLinkError({ path: alias, cause }),
        }),
        () =>
          Effect.tryPromise({
            try: () => NodeFSP.unlink(alias),
            catch: (cause) => new AntigravityUsageLinkError({ path: alias, cause }),
          }).pipe(Effect.ignore({ log: true })),
      );
      const env = stripAntigravityAuthEnvironment(input.environment);
      const run = yield* spawnAndCollect(
        input.executable,
        ChildProcess.make(
          input.executable,
          ["--log-file", path.join(home, "usage.log"), "usage", "--json"],
          {
            cwd: home,
            extendEnv: false,
            shell: false,
            env: {
              ...env,
              HOME: home,
              USERPROFILE: home,
              GEMINI_HOME: gemini,
              AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
              AGY_CLI_DISABLE_AUTO_UPDATE: "true",
            },
          },
        ),
        { maxStdoutBytes: 256 * 1024 },
      );
      return antigravityCliUsageLimits(run, checkedAt, input.models);
    }).pipe(
      Effect.scoped,
      Effect.timeout("20 seconds"),
      Effect.orElseSucceed(() => failed(checkedAt)),
    );
  },
);
