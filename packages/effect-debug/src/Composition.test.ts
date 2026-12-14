import { ConfigProvider, Effect, Layer, Tracer } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Dashboard from './Dashboard.ts';
import { LiveTelemetry, LiveTelemetryLayer } from './LiveTelemetry.ts';
import { makePrettyLoggerLayer, type PrettySpanLog } from './PrettyLogger.ts';
import { makeDebugLayer } from './DebugLayer.ts';
import * as TelemetryStore from './TelemetryStore.ts';

const withoutDurations = (output: string) => output.replaceAll(/(?:\d+\.\d+|\d+)ms/g, '<duration>');
const TestConfig = ConfigProvider.layer(ConfigProvider.fromUnknown({ EFFECT_DEBUG_PORT: '0' }));

const program = Effect.gen(function* () {
  yield* Effect.logInfo('outer');
  yield* Effect.logInfo('inner').pipe(Effect.withSpan('Child.run'));
}).pipe(Effect.withSpan('Root.run'));

describe.each([
  ['pretty logger outside', 'outside'],
  ['live telemetry outside', 'inside'],
] as const)('PrettyLogger stacked with LiveTelemetry (%s)', (_, prettyPosition) => {
  it('keeps one nested tree in both, with logs on their spans', async () => {
    const written: Array<PrettySpanLog> = [];
    const pretty = makePrettyLoggerLayer((log) => written.push(log)).pipe(
      Layer.provide(TestConfig),
    );
    const live = LiveTelemetryLayer.pipe(Layer.provide(TestConfig));
    // The layer provided last is built first, so it is the one decorated by the other.
    const layer =
      prettyPosition === 'outside'
        ? live.pipe(Layer.provideMerge(pretty))
        : pretty.pipe(Layer.provideMerge(live));

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const telemetry = yield* LiveTelemetry;
        yield* program;
        return yield* telemetry.snapshot;
      }).pipe(Effect.provide(layer)),
    );

    expect(written.map((log) => withoutDurations(log.plainText))).toEqual([
      `
◆ Root.run  ✓ <duration>
├─ ● INFO  outer
└─ ◇ Child.run  ✓ <duration>
   └─ ● INFO  inner`,
    ]);
    expect(snapshot.completedTraces).toHaveLength(1);
    const [trace] = snapshot.completedTraces;
    const root = trace?.spans.find((span) => span.name === 'Root.run');
    const child = trace?.spans.find((span) => span.name === 'Child.run');
    expect(child?.parentSpanId).toBe(root?.spanId);
    expect(root?.logs.map((log) => log.message)).toEqual(['outer']);
    expect(child?.logs.map((log) => log.message)).toEqual(['inner']);
  });
});

describe('the dashboard', () => {
  it('never prints its own requests in the terminal, only the app ones', async () => {
    const written: Array<PrettySpanLog> = [];
    const Config = ConfigProvider.layer(ConfigProvider.fromUnknown({ EFFECT_DEBUG_PORT: '0' }));
    const pretty = makePrettyLoggerLayer((log) => written.push(log)).pipe(Layer.provide(Config));
    let url = '';
    const app = HttpRouter.toWebHandler(
      HttpRouter.add('GET', '/hello', Effect.succeed(HttpServerResponse.text('hi'))).pipe(
        Layer.provideMerge(
          Layer.effectDiscard(
            Effect.map(Effect.service(Dashboard.Server), (server) => {
              url = server.url;
            }),
          ),
        ),
        Layer.provideMerge(Dashboard.layer.pipe(Layer.provide(Config))),
        Layer.provideMerge(pretty),
      ),
      { disableLogger: true },
    );
    try {
      await app.handler(new Request('http://localhost/hello'));
      await fetch(`${url}/`);
      await fetch(`${url}/api/snapshot.json`);
      await app.handler(new Request('http://localhost/hello'));
    } finally {
      await app.dispose();
    }
    expect(written.map((log) => withoutDurations(log.plainText))).toEqual([
      '\n◆ ← GET /hello  ✓ <duration>',
      '\n◆ ← GET /hello  ✓ <duration>',
    ]);
  });
});

describe('one capture for both', () => {
  afterEach(() => vi.restoreAllMocks());

  it('side by side in Layer.mergeAll, both see the same spans', async () => {
    const written: Array<PrettySpanLog> = [];
    const layer = Layer.mergeAll(
      makePrettyLoggerLayer((log) => written.push(log)),
      LiveTelemetryLayer,
    ).pipe(Layer.provide(TestConfig));

    const snapshot = await Effect.gen(function* () {
      yield* program;
      return yield* (yield* LiveTelemetry).snapshot;
    }).pipe(Effect.provide(layer), Effect.runPromise);

    expect(written).toHaveLength(1);
    expect(snapshot.completedTraces.map((trace) => trace.name)).toEqual(['Root.run']);
  });

  it('records each log once, and still hands it to the decorated tracer as a span event', async () => {
    const events: Array<string> = [];
    // Stands for an exporter such as Otlp: the tracer the capture decorates.
    const ExporterTracer = Layer.effect(
      Tracer.Tracer,
      Effect.map(Effect.tracer, (native) =>
        Tracer.make({
          context: native.context,
          span(options) {
            const span = native.span(options);
            const event = span.event.bind(span);
            span.event = (name, startTime, attributes) => {
              events.push(name);
              event(name, startTime, attributes);
            };
            return span;
          },
        }),
      ),
    );
    const entries: Array<TelemetryStore.TelemetryEntry> = [];
    const store = Layer.succeed(TelemetryStore.TelemetryStore)({
      record: (entry) => entries.push(entry),
      snapshot: Effect.sync(() => TelemetryStore.snapshotOf(entries)),
      persistent: true,
    });

    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await program.pipe(
      Effect.provide(
        makeDebugLayer(store).pipe(Layer.provide(TestConfig), Layer.provideMerge(ExporterTracer)),
      ),
      Effect.runPromise,
    );

    expect(events).toEqual(['outer', 'inner']);
    expect(entries.filter((entry) => entry._tag === 'SpanEvent')).toEqual([]);
    expect(
      entries.flatMap((entry) => (entry._tag === 'LogWritten' ? [entry.message] : [])),
    ).toEqual(['outer', 'inner']);
  });
});
