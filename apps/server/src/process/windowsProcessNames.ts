import * as HostProcess from "@cheche/shared/HostProcess";
import { routineSpan } from "@cheche/shared/observability";
import { windowsSystem32Path } from "@cheche/shared/windowsSystem";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type * as ProcessRunner from "../processRunner.ts";
import { ResourceMonitorBinary } from "../resourceTelemetry/ResourceMonitorBinary.ts";

const encodePids = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.Number)));
const decodeNative = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Array(Schema.Tuple([Schema.Number, Schema.String, Schema.NullOr(Schema.Number)])),
  ),
);
type Image = { readonly name: string; readonly startedAt: number | null };

export const makeWindowsProcessNameReader = Effect.fn("WindowsProcessNames.make")(function* (
  runner: ProcessRunner.ProcessRunner["Service"],
  config?: { readonly cacheTtlMs?: number },
) {
  const cacheTtlMs = config?.cacheTtlMs ?? 1_000;
  const binary = yield* Effect.serviceOption(ResourceMonitorBinary);
  const nativePath = yield* Effect.cached(
    Option.isSome(binary)
      ? Effect.option(binary.value.resolve)
      : Effect.succeed(Option.none<string>()),
  );
  const tasklist = windowsSystem32Path(yield* HostProcess.Environment, "tasklist.exe");
  let cached = new Map<number, Image>();
  let expiresAt = 0;
  let nativeUnsupported = false;
  let retryNativeAt = 0;
  let checkedPids: ReadonlySet<number> = new Set();
  return Effect.fn("WindowsProcessNames.read", { attributes: routineSpan })(function* (
    pids: ReadonlySet<number>,
  ) {
    if (pids.size === 0) return new Map<number, Image>();
    const now = yield* Clock.currentTimeMillis;
    if (expiresAt > now && [...pids].every((pid) => checkedPids.has(pid))) return cached;
    const next = new Map<number, Image>();
    const remember = () => {
      checkedPids = new Set(pids);
      cached = next;
      expiresAt = now + cacheTtlMs;
      return next;
    };
    const options = { timeout: Duration.seconds(2), maxOutputBytes: 4 * 1024 * 1024 };
    const native =
      nativeUnsupported || now < retryNativeAt ? Option.none<string>() : yield* nativePath;
    if (Option.isSome(native)) {
      const result = yield* runner
        .run({
          ...options,
          command: native.value,
          args: ["--process-names"],
          stdin: encodePids([...pids]),
        })
        .pipe(Effect.option);
      if (
        Option.isNone(result) ||
        result.value.timedOut ||
        result.value.stdoutTruncated ||
        (result.value.code !== null && result.value.code !== 0)
      ) {
        retryNativeAt = now + 60_000;
      } else {
        const rows = decodeNative(result.value.stdout);
        if (Option.isSome(rows)) {
          for (const [pid, name, startedAt] of rows.value) {
            if (!pids.has(pid)) continue;
            const previous = cached.get(pid);
            next.set(
              pid,
              startedAt !== null && previous?.startedAt === startedAt
                ? previous
                : { name: name.replace(/\.exe$/i, ""), startedAt },
            );
          }
          return remember();
        }
        // Older helpers speak only the telemetry protocol.
        nativeUnsupported = true;
      }
    }
    const result = yield* runner
      .run({ ...options, command: tasklist, args: ["/FO", "CSV", "/NH"] })
      .pipe(Effect.option);
    if (
      Option.isNone(result) ||
      result.value.timedOut ||
      (result.value.code !== null && result.value.code !== 0)
    )
      return next;
    for (const line of result.value.stdout.split(/\r?\n/)) {
      const match = /^"((?:[^"]|"")+)","(\d+)"/.exec(line.trim());
      if (match && !match[1]!.includes("\uFFFD") && pids.has(Number(match[2]))) {
        next.set(Number(match[2]), {
          name: match[1]!.replace(/""/g, '"').replace(/\.exe$/i, ""),
          startedAt: null,
        });
      }
    }
    return remember();
  });
});
