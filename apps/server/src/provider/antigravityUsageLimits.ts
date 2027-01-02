import {
  ProviderDriverKind,
  type AntigravitySettings,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@cheche/contracts";
import * as HostProcess from "@cheche/shared/HostProcess";
import { compareSemverVersions } from "@cheche/shared/semver";
import { resolveSpawnCommand } from "@cheche/shared/shell";
import { sortUsageWindows } from "@cheche/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@cheche/provider-core/server/collectStreamText";
import { clampPercent, makeUnavailableUsageLimits } from "@cheche/provider-core/server/usageLimits";

import {
  antigravityUsageEnvironment,
  resolveAntigravityCaBundle,
} from "./antigravityAuthSupport.ts";
import type { AntigravityInstallationError } from "./AntigravityInstallation.ts";

/** The first release with `agy usage`. */
const ANTIGRAVITY_USAGE_MIN_VERSION = "1.5.22";

const PROBE_TIMEOUT_MS = 30_000;

const UPDATE_MESSAGE = `Update Antigravity to ${ANTIGRAVITY_USAGE_MIN_VERSION} or newer to see limits.`;
const SIGN_IN_MESSAGE = "Sign in with Google to see Antigravity limits.";
const FAILED_MESSAGE = "Could not read Antigravity limits. Refresh provider status to retry.";
const EMPTY_QUOTA_MESSAGE = "Antigravity did not return usable quota information.";
const REGIONAL_RESTRICTION_MESSAGE =
  "Antigravity CLI reported a regional restriction while checking the remaining quota.";

const REGIONAL_RESTRICTION_PATTERN =
  /not eligible for Antigravity,\s+because it is not (?:currently )?available in your (?:location|country|region)|not (?:currently )?available in your (?:location|country|region)|unsupported (?:location|country|region)/i;

const UsageBucket = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  window: Schema.optional(Schema.String),
  remaining_fraction: Schema.optional(Schema.Number),
  reset_time: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
});

const UsageOutput = Schema.Struct({
  status: Schema.String,
  command: Schema.Struct({
    name: Schema.Literal("usage"),
    data: Schema.Struct({
      groups: Schema.Array(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          description: Schema.optional(Schema.Unknown),
          buckets: Schema.optional(Schema.Array(UsageBucket)),
        }),
      ),
    }),
  }),
});
const decodeUsageOutput = Schema.decodeUnknownOption(Schema.fromJsonString(UsageOutput));
const TokenFields = Schema.Record(Schema.String, Schema.Unknown);
const decodeToken = Schema.decodeUnknownOption(Schema.fromJsonString(TokenFields));
const isTokenFields = Schema.is(TokenFields);

/** agy's Go decoder uses the last case-insensitive match. Never infer identity from unrelated fields. */
export function storedAntigravityEmail(contents: string): string | undefined {
  if (Buffer.byteLength(contents) > 1024 * 1024) return undefined;
  const record = Option.getOrUndefined(decodeToken(contents));
  if (!record) return undefined;
  const field = (value: typeof TokenFields.Type, key: string) =>
    Object.entries(value).findLast(([name]) => name.toLowerCase() === key)?.[1];
  const token = field(record, "token");
  const raw =
    field(record, "id_token_email") ??
    (isTokenFields(token) ? field(token, "id_token_email") : undefined);
  if (typeof raw !== "string") return undefined;
  const email = raw.trim();
  return email.length <= 320 && /^[^@\s\p{Cc}]+@[^@\s\p{Cc}]+$/u.test(email) ? email : undefined;
}

const WINDOWS: Record<
  string,
  { kind: ServerProviderUsageWindow["kind"]; label: string; mins: number }
> = {
  "5h": { kind: "session", label: "5-hour", mins: 5 * 60 },
  weekly: { kind: "weekly", label: "Weekly", mins: 7 * 24 * 60 },
};

/** Maps `agy usage --json` output; groups such as Gemini and Claude/GPT are metered apart. */
export function parseAntigravityUsageOutput(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits {
  const decoded = decodeUsageOutput(stdout.trim());
  if (Option.isNone(decoded) || decoded.value.status !== "SUCCESS") {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: FAILED_MESSAGE,
    });
  }
  const { groups } = decoded.value.command.data;
  // Managed accounts can return SUCCESS with instructions instead of quota readings.
  // An unexplained empty result is still a failed probe, so it preserves the last good limits.
  if (
    groups.every((group) => group.buckets?.length === 0) &&
    groups.some(
      ({ description }) =>
        typeof description === "string" &&
        /contact your administrator for usage details/i.test(description),
    )
  ) {
    return {
      ...makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message:
          "Google does not report remaining quota for this account. Ask your administrator for usage details.",
      }),
      externalUsage: {
        label: "Antigravity quota",
        url: "https://docs.cloud.google.com/gemini-enterprise/client/team/admin/manage-antigravity",
      },
    };
  }
  const windows: ServerProviderUsageWindow[] = [];
  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled) continue;
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) continue;
      const window = WINDOWS[bucket.window ?? ""];
      const reset = DateTime.make(bucket.reset_time ?? "");
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt =
        Option.isSome(reset) && DateTime.toEpochMillis(reset.value) > 0
          ? DateTime.formatIso(reset.value)
          : undefined;
      windows.push({
        id: bucket.id,
        kind: window?.kind ?? "other",
        label: `${group.name?.trim() || "Antigravity"} · ${window?.label ?? (bucket.name?.trim() || "Quota")}`,
        usedPercent: clampPercent((1 - fraction) * 100),
        ...(resetsAt ? { resetsAt } : {}),
        ...(window ? { windowDurationMins: window.mins } : {}),
      });
    }
  }
  return windows.length > 0
    ? { checkedAt, windows: sortUsageWindows(ProviderDriverKind.make("antigravity"), windows) }
    : makeUnavailableUsageLimits({
        checkedAt,
        reason: "probeFailed",
        message: EMPTY_QUOTA_MESSAGE,
      });
}

export function classifyAntigravityUsageFailure(
  stderr: string,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  if (/please sign in/i.test(stderr)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: SIGN_IN_MESSAGE,
    });
  }
  if (REGIONAL_RESTRICTION_PATTERN.test(stderr)) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "probeFailed",
      message: REGIONAL_RESTRICTION_MESSAGE,
    });
  }
  // An unversioned custom or PATH executable has no known version until it rejects the subcommand.
  if (
    /unexpected argument "usage"|unknown command|flag provided but not defined|unknown flag/i.test(
      stderr,
    )
  ) {
    return makeUnavailableUsageLimits({
      checkedAt,
      reason: "unsupported",
      message: UPDATE_MESSAGE,
    });
  }
  return undefined;
}

function summarizeUsageStderr(stderr: string): string | undefined {
  const firstLine = stderr
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return undefined;
  return firstLine.replace(/Bearer\s+\S+/giu, "Bearer [redacted]").slice(0, 200);
}

function isWindowsTransientRemoveError(error: PlatformError): boolean {
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "EBUSY" ||
    code === "EPERM" ||
    code === "ENOTEMPTY" ||
    error.reason._tag === "Busy" ||
    error.reason._tag === "PermissionDenied"
  );
}

export const makeAntigravityUsageProbe = Effect.fn("makeAntigravityUsageProbe")(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravitySettings["authMethod"];
  readonly environment: NodeJS.ProcessEnv;
  /** The executable sessions use, held for the duration of the read. */
  readonly executable: Effect.Effect<
    { readonly executablePath: string; readonly version: string | null },
    AntigravityInstallationError,
    Scope.Scope
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.environment);
  const profile = path.join(input.profileDirectory, "antigravity-acp");
  const legacy = "antigravity-oauth-token";
  const unified = `${legacy}-unified`;
  const marker = `${unified}-session`;
  const allowUnified = ["", "1", "true", "on"].includes(
    (input.environment.AGY_UNIFIED_LOGIN ?? "").trim().toLowerCase(),
  );
  // agy 1.5.30 can keep both accounts. Only the session marker selects the unified one.
  const activeToken = Effect.gen(function* () {
    if (allowUnified && (yield* fs.exists(path.join(profile, marker)))) return unified;
    return (yield* fs.exists(path.join(profile, legacy))) ? legacy : undefined;
  });
  const tokenIdentity = Effect.fn("AntigravityUsage.tokenIdentity")(function* (file: string) {
    const text = yield* fs.readFileString(file);
    // The CLI can report an address absent from the file. Keep it only for these exact contents.
    const fingerprint = Hex.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(text)),
    );
    return { email: storedAntigravityEmail(text), fingerprint };
  });
  let lastRead:
    | {
        token: string | undefined;
        fingerprint: string | undefined;
        email: string | undefined;
      }
    | undefined;

  // Older builds left a copy in the persistent usage home.
  const removeOldCopy = fs
    .remove(path.join(input.profileDirectory, "usage-home", ".gemini", "antigravity-cli", legacy), {
      force: true,
    })
    .pipe(Effect.ignore);

  const read = Effect.gen(function* () {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    // API-key and Agent Platform sign-ins have no account quota.
    if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business") {
      return makeUnavailableUsageLimits({ checkedAt, reason: "unsupported" });
    }
    yield* removeOldCopy;
    const token = yield* activeToken;
    // A missing credential (or stale unified session marker) must not fall through to another login.
    if (!token || (token === unified && !(yield* fs.exists(path.join(profile, token))))) {
      lastRead = undefined;
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: SIGN_IN_MESSAGE,
      });
    }
    const executable = yield* input.executable;
    if (
      executable.version !== null &&
      compareSemverVersions(executable.version, ANTIGRAVITY_USAGE_MIN_VERSION) < 0
    ) {
      return makeUnavailableUsageLimits({
        checkedAt,
        reason: "unsupported",
        message: UPDATE_MESSAGE,
      });
    }
    // Register cleanup atomically with temp-dir creation, unlinking sensitive files first and
    // retrying transient Windows handle locks without discarding an already-read quota snapshot.
    const usageHome = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ prefix: "che-agy-usage-" }),
      (usageHome) => {
        const retryWindowsLock = {
          times: platform === "win32" ? 4 : 0,
          schedule: Schedule.spaced("100 millis"),
          while: isWindowsTransientRemoveError,
        };
        const usageCliDir = path.join(usageHome, ".gemini", "antigravity-cli");
        const unlinkTargets = [
          path.join(usageCliDir, token),
          ...(token === unified ? [path.join(usageCliDir, marker)] : []),
          path.join(usageHome, "usage.log"),
        ];
        return Effect.gen(function* () {
          yield* Effect.forEach(
            unlinkTargets,
            (target) =>
              fs
                .remove(target, { force: true })
                .pipe(Effect.retry(retryWindowsLock), Effect.ignore),
            { concurrency: "unbounded", discard: true },
          );
          yield* fs
            .remove(usageHome, { recursive: true, force: true })
            .pipe(Effect.retry(retryWindowsLock));
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not remove temporary Antigravity usage directory.", {
              usageHome,
              cause,
            }),
          ),
        );
      },
    );
    const dir = path.join(usageHome, ".gemini", "antigravity-cli");
    const copy = path.join(dir, token);
    const markerCopy = path.join(dir, marker);
    const logFile = path.join(usageHome, "usage.log");
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    yield* fs.copyFile(path.join(profile, token), copy);
    yield* fs.chmod(copy, 0o600);
    if (token === unified) yield* fs.writeFileString(markerCopy, "");
    const stored = yield* tokenIdentity(copy);
    const env = antigravityUsageEnvironment(input.environment, usageHome, caBundlePath, platform);
    const args = ["--log-file", logFile, "usage", "--json"];
    const resolved = yield* resolveSpawnCommand(executable.executablePath, args, { env });
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: usageHome,
        env,
        extendEnv: false,
        shell: resolved.shell,
        stdin: "ignore",
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 256 * 1024 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 16 * 1024 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );

    // The CLI used a private copy. A session may have replaced the original while it ran,
    // even when neither credential carries an email.
    const currentToken = yield* activeToken;
    const currentFingerprint =
      currentToken === token
        ? yield* tokenIdentity(path.join(profile, token)).pipe(
            Effect.map((identity) => identity.fingerprint),
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    if (currentToken !== token || currentFingerprint !== stored.fingerprint) {
      lastRead = undefined;
      return yield* Effect.fail("credentialChanged" as const);
    }
    if (Number(exitCode) === 0) {
      const limits = parseAntigravityUsageOutput(stdout.text, checkedAt);
      if (!limits.windows.length) return limits;

      // The JSON omits identity. Only trust the auth record from this invocation, since
      // credentials can change between separate CLI commands.
      const log = yield* collectUint8StreamText({
        stream: fs.stream(logFile, { bytesToRead: 256 * 1024 }),
      }).pipe(Effect.orElseSucceed(() => undefined));
      const email =
        log?.text.match(
          /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u,
        )?.[1] ?? stored.email;
      lastRead = { token, fingerprint: stored.fingerprint, email };
      return { ...limits, cliEmail: email };
    }
    const classified = classifyAntigravityUsageFailure(stderr.text, checkedAt);
    if (classified !== undefined) {
      if (/please sign in/i.test(stderr.text)) lastRead = undefined;
      return classified;
    }
    const detail = summarizeUsageStderr(stderr.text);
    return yield* Effect.logWarning("Antigravity usage read failed.", {
      exitCode: Number(exitCode),
      ...(detail === undefined ? {} : { detail }),
    }).pipe(
      Effect.as(
        makeUnavailableUsageLimits({ checkedAt, reason: "probeFailed", message: FAILED_MESSAGE }),
      ),
    );
  });

  return {
    probe: read.pipe(
      Effect.scoped,
      Effect.retry({ times: 1, while: (error) => error === "credentialChanged" }),
      Effect.timeout(PROBE_TIMEOUT_MS),
      Effect.catch(() =>
        Effect.map(DateTime.now, (now) =>
          makeUnavailableUsageLimits({
            checkedAt: DateTime.formatIso(now),
            reason: "probeFailed",
            message: FAILED_MESSAGE,
          }),
        ),
      ),
    ),
    // A health check can detect a profile switch before the next quota read.
    accountEmail: Effect.gen(function* () {
      if (input.authMethod !== "oauth-personal" && input.authMethod !== "oauth-business")
        return undefined;
      const token = yield* activeToken;
      const stored = token ? yield* tokenIdentity(path.join(profile, token)) : undefined;
      return lastRead && lastRead.token === token && lastRead.fingerprint === stored?.fingerprint
        ? lastRead.email
        : stored?.email;
    }).pipe(Effect.orElseSucceed(() => undefined)),
    clear: Effect.gen(function* () {
      lastRead = undefined;
      yield* removeOldCopy;
    }),
  };
});
