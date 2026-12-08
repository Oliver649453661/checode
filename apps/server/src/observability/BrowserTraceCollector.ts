import {
  isDroppableRoutineOtlpRecord,
  type TraceRecord,
  type TraceSink,
} from "@cheche/shared/observability";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export class BrowserTraceCollector extends Context.Service<
  BrowserTraceCollector,
  {
    readonly record: (records: ReadonlyArray<TraceRecord>) => Effect.Effect<void>;
  }
>()("che/observability/BrowserTraceCollector") {}

const ROUTINE_BROWSER_SPANS = new Set([
  "EnvironmentRegistry.getEntry",
  "EnvironmentRegistry.withLeaseLock",
  "EnvironmentRegistry.acquireSupervisor",
  "EnvironmentRpc.currentSession",
  "EnvironmentRpc.authorize",
  "RelayEnvironmentDiscovery.checkRegistrations",
  "EnvironmentShellState.makeSubscribeInput",
]);

function isDroppableBrowserTrace(record: TraceRecord): boolean {
  if (record.type !== "otlp-span") return false;
  if (!ROUTINE_BROWSER_SPANS.has(record.name)) return false;
  if (record.durationMs >= 10) return false;
  if (record.status && record.status.code !== "0" && record.status.code !== "UNSET") return false;
  return !record.spanId.endsWith("00");
}

/** @public */
export const make = (
  sink: TraceSink,
  options: { readonly sampleRoutineSpans: boolean },
): BrowserTraceCollector["Service"] =>
  BrowserTraceCollector.of({
    record: Effect.fnUntraced(function* (records) {
      yield* Effect.sync(() => {
        for (const record of records) {
          if (isDroppableBrowserTrace(record)) continue;
          if (
            options.sampleRoutineSpans &&
            record.type === "otlp-span" &&
            isDroppableRoutineOtlpRecord(record)
          ) {
            continue;
          }
          sink.push(record);
        }
      });
    }),
  });

export const layer = (sink: TraceSink, options: { readonly sampleRoutineSpans: boolean }) =>
  Layer.succeed(BrowserTraceCollector, make(sink, options));
