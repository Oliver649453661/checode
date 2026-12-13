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

/** @public */
export const make = (
  sink: TraceSink,
  options: { readonly sampleRoutineSpans: boolean },
): BrowserTraceCollector["Service"] =>
  BrowserTraceCollector.of({
    record: Effect.fnUntraced(function* (records) {
      yield* Effect.sync(() => {
        for (const record of records) {
          // Match the local tracer. A routine name alone does not make an interruption,
          // attached log event or unmarked span safe to discard.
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
