import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Effect, Layer } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { describe, expect, it } from 'vitest';
import { LiveTelemetry, LiveTelemetryHttpLayer, LiveTelemetryLayer } from './LiveTelemetry.ts';
import { makeDevelopmentLoggerLayer, type PrettySpanLog } from './PrettyLogger.ts';

const withoutDurations = (output: string) => output.replaceAll(/(?:\d+\.\d+|\d+)ms/g, '<duration>');
const DevelopmentConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ NODE_ENV: 'development' }),
);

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
    const pretty = makeDevelopmentLoggerLayer((log) => written.push(log)).pipe(
      Layer.provide(DevelopmentConfig),
    );
    const live = LiveTelemetryLayer.pipe(Layer.provide(DevelopmentConfig));
    // The layer provided last is built first, so it is the one decorated by the other.
    const layer =
      prettyPosition === 'outside'
        ? live.pipe(Layer.provideMerge(pretty))
        : pretty.pipe(Layer.provideMerge(live));

    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const telemetry = yield* LiveTelemetry;
        yield* program;
        return telemetry.snapshot();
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

const runDashboardAndApp = async (config: Record<string, string>) => {
  const written: Array<PrettySpanLog> = [];
  const Config = ConfigProvider.layer(ConfigProvider.fromUnknown(config));
  const pretty = makeDevelopmentLoggerLayer((log) => written.push(log)).pipe(Layer.provide(Config));
  const live = LiveTelemetryLayer.pipe(Layer.provide(Config));
  const app = HttpRouter.toWebHandler(
    Layer.mergeAll(
      LiveTelemetryHttpLayer.pipe(Layer.provide([Config, NodeServices.layer])),
      HttpRouter.add('GET', '/hello', Effect.succeed(HttpServerResponse.text('hi'))),
    ).pipe(Layer.provideMerge(live), Layer.provideMerge(pretty)),
    { disableLogger: true },
  );
  try {
    await app.handler(new Request('http://localhost/_debug/telemetry'));
    await app.handler(new Request('http://localhost/_debug/telemetry/api/snapshot.json'));
    await app.handler(new Request('http://localhost/hello'));
  } finally {
    await app.dispose();
  }
  return written.map((log) => withoutDurations(log.plainText));
};

describe('the dashboard', () => {
  it('does not print its own polling requests in the terminal by default', async () => {
    expect(await runDashboardAndApp({ NODE_ENV: 'development' })).toEqual([
      '\n◆ ← GET /hello  ✓ <duration>',
    ]);
  });

  it('prints them when EFFECT_SPAN_LOG_DASHBOARD is true', async () => {
    expect(
      await runDashboardAndApp({ NODE_ENV: 'development', EFFECT_SPAN_LOG_DASHBOARD: 'true' }),
    ).toEqual([
      '\n◆ ← GET /_debug/telemetry  ✓ <duration>',
      '\n◆ ← GET /_debug/telemetry/api/snapshot.json  ✓ <duration>',
      '\n◆ ← GET /hello  ✓ <duration>',
    ]);
  });
});
