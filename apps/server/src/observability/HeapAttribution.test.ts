import { routineSpan } from "@cheche/shared/routineSpan";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as HeapAttribution from "./HeapAttribution.ts";

const MB = 1024 * 1024;

function makeRecordingTracer() {
  const spans: Array<Tracer.NativeSpan> = [];
  const baseAttribute = Tracer.NativeSpan.prototype.attribute;
  const baseEnd = Tracer.NativeSpan.prototype.end;
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return { tracer, spans, baseAttribute, baseEnd };
}

it.effect("skips heapUsed and closure wrapping on routine child spans", () =>
  Effect.gen(function* () {
    const { tracer, spans, baseAttribute, baseEnd } = makeRecordingTracer();
    let heapBytes = 100 * MB;
    let heapCalls = 0;
    const attribution = yield* HeapAttribution.make(tracer, () => {
      heapCalls += 1;
      return heapBytes;
    });

    yield* Effect.gen(function* () {
      const callsBeforeChildren = heapCalls;
      assert.equal(callsBeforeChildren, 1);

      for (let index = 0; index < 20; index += 1) {
        yield* Effect.void.pipe(
          Effect.withSpan(`routine.child.${index}`, { attributes: routineSpan }),
        );
      }
      yield* Effect.void.pipe(Effect.withSpan("sqlite"));
      yield* Effect.void.pipe(Effect.withSpan("nested.child"));

      assert.equal(heapCalls, callsBeforeChildren);
      heapBytes += 12 * MB;
    }).pipe(Effect.withSpan("root.request"), Effect.withTracer(attribution.tracer));

    assert.equal(heapCalls, 2);
    const rootSpan = spans.find((span) => span.name === "root.request");
    assert.isDefined(rootSpan);
    assert.equal(rootSpan?.attributes.get("memory.heap_growth_bytes"), 12 * MB);

    const routineChildren = spans.filter((span) => span.name.startsWith("routine.child."));
    assert.equal(routineChildren.length, 20);
    for (const child of routineChildren) {
      assert.strictEqual(child.attribute, baseAttribute);
      assert.strictEqual(child.end, baseEnd);
      assert.isUndefined(child.attributes.get("memory.heap_growth_bytes"));
    }
  }),
);

it.effect("tracks spans whose parent already ended and respects SkipHeapAttribution", () =>
  Effect.gen(function* () {
    const { tracer, spans, baseAttribute, baseEnd } = makeRecordingTracer();
    let heapBytes = 200 * MB;
    let heapCalls = 0;
    const attribution = yield* HeapAttribution.make(tracer, () => {
      heapCalls += 1;
      return heapBytes;
    });

    const endedParent = yield* Effect.currentSpan.pipe(
      Effect.withSpan("server.startup"),
      Effect.withTracer(attribution.tracer),
    );
    assert.equal(endedParent.status._tag, "Ended");
    const callsAfterStartup = heapCalls;

    yield* Effect.sync(() => {
      heapBytes += 16 * MB;
    }).pipe(
      Effect.withSpan("background.sweep", { parent: endedParent }),
      Effect.withTracer(attribution.tracer),
    );
    assert.equal(heapCalls, callsAfterStartup + 2);
    const sweepSpan = spans.find((span) => span.name === "background.sweep");
    assert.equal(sweepSpan?.attributes.get("memory.heap_growth_bytes"), 16 * MB);

    const callsBeforeOptOut = heapCalls;
    yield* Effect.void.pipe(
      Effect.withSpan("opted.out.root", {
        root: true,
        annotations: Context.make(HeapAttribution.SkipHeapAttribution, true),
      }),
      Effect.withTracer(attribution.tracer),
    );
    assert.equal(heapCalls, callsBeforeOptOut);
    const optedOutSpan = spans.find((span) => span.name === "opted.out.root");
    assert.strictEqual(optedOutSpan?.attribute, baseAttribute);
    assert.strictEqual(optedOutSpan?.end, baseEnd);
  }),
);

it.effect("reports root span suspects on heap spikes without sampling the spike span itself", () =>
  Effect.gen(function* () {
    const { tracer, spans } = makeRecordingTracer();
    let heapBytes = 100 * MB;
    const attribution = yield* HeapAttribution.make(tracer, () => heapBytes);

    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* attribution.run;
        yield* TestClock.adjust(Duration.seconds(1));

        yield* Effect.sync(() => {
          heapBytes += 140 * MB;
        }).pipe(
          Effect.withSpan("heavy.operation", { root: true }),
          Effect.withTracer(attribution.tracer),
        );

        yield* TestClock.adjust(Duration.seconds(1));
      }),
    );

    const spikeSpan = spans.find((span) => span.name === "server.heap.spike");
    assert.isDefined(spikeSpan);
    assert.deepEqual(spikeSpan?.attributes.get("suspects"), ["heavy.operation +140 MB"]);
  }),
);
