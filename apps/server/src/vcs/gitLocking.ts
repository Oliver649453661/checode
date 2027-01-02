import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";

import { makeKeyedLease } from "../workspace/workspaceLease.ts";

// Only transient "another process holds the lock" errors are safe to retry;
// CAS mismatches (`cannot lock ref ...: is at X but expected Y`) and permission errors are not.
const GIT_LOCK_CONTENTION_PATTERNS: ReadonlyArray<RegExp> = [
  /unable to create [^\r\n]*\.lock['"]?: file exists/i,
  /could not lock config file [^\r\n]*: file exists/i,
];

const GIT_LOCK_CONTENTION_RETRY_DELAYS_MS = [50, 150, 350, 800] as const;

export const gitLockContentionRetrySchedule = Schedule.recurs(
  GIT_LOCK_CONTENTION_RETRY_DELAYS_MS.length,
).pipe(
  Schedule.addDelay(({ output }) =>
    Effect.succeed(
      Duration.millis(
        GIT_LOCK_CONTENTION_RETRY_DELAYS_MS[output] ?? GIT_LOCK_CONTENTION_RETRY_DELAYS_MS.at(-1)!,
      ),
    ),
  ),
);

export function isGitLockContentionStderr(stderr: string): boolean {
  return GIT_LOCK_CONTENTION_PATTERNS.some((pattern) => pattern.test(stderr));
}

export function normalizeGitLockKey(target: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? target.replaceAll("/", "\\").toLowerCase() : target;
}

const rawGitRefMetadataLease = makeKeyedLease();

/** Serializes ref metadata mutations per git common dir across VcsProcess and GitVcsDriverCore. */
export const withGitRefMetadataLease = <A, E, R>(
  gitCommonDir: string,
  platform: NodeJS.Platform,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  rawGitRefMetadataLease(normalizeGitLockKey(gitCommonDir, platform), effect);
