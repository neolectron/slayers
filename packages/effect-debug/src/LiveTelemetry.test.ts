import { ConfigProvider, Data, Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { LiveTelemetry, LiveTelemetryLayer } from './LiveTelemetry.ts';

// NODE_ENV=production proves the layers do what they say whatever the environment.
const TestConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ NODE_ENV: 'production', FORCE_COLOR: '0' }),
);
const TestLiveTelemetryLayer = LiveTelemetryLayer.pipe(Layer.provide(TestConfig));
describe('LiveTelemetryLayer', () => {
  it('retains completed traces only inside the live layer and respects Effect config', async () => {
    const telemetryLayer = LiveTelemetryLayer.pipe(
      Layer.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            EFFECT_DEBUG_TRACE_LIMIT: 1,
            EFFECT_DEBUG_TRACE_ENTRY_LIMIT: 1,
          }),
        ),
      ),
    );
    const snapshot = await Effect.runPromise(
      Effect.gen(function* () {
        const telemetry = yield* LiveTelemetry;
        yield* Effect.void.pipe(Effect.withSpan('first'));
        yield* Effect.void.pipe(Effect.withSpan('second'));
        return yield* telemetry.snapshot;
      }).pipe(Effect.provide(telemetryLayer)),
    );

    expect(snapshot.activeTraces).toEqual([]);
    expect(snapshot.completedTraces).toMatchObject([
      { name: 'second', spans: [{ name: 'second' }] },
    ]);
  });
});

describe('why a span failed', () => {
  class OrderNotFound extends Data.TaggedError('OrderNotFound')<{}> {}

  it('is recorded on the span: an error with its tag and cause, a defect with its cause, an interruption', async () => {
    const snapshot = await Effect.gen(function* () {
      yield* new OrderNotFound().pipe(Effect.withSpan('error'), Effect.exit);
      yield* Effect.die('broken').pipe(Effect.withSpan('defect'), Effect.exit);
      yield* Effect.interrupt.pipe(Effect.withSpan('interruption'), Effect.exit);
      yield* Effect.void.pipe(Effect.withSpan('success'));
      return yield* (yield* LiveTelemetry).snapshot;
    }).pipe(Effect.provide(TestLiveTelemetryLayer), Effect.runPromise);

    expect(
      snapshot.completedTraces.map((trace) => [trace.name, trace.spans[0]?.failure]).toReversed(),
    ).toEqual([
      [
        'error',
        { kind: 'error', tag: 'OrderNotFound', cause: expect.stringContaining('OrderNotFound') },
      ],
      // With the stack trace: where it broke.
      ['defect', { kind: 'defect', cause: expect.stringMatching(/broken[\s\S]*at /) }],
      ['interruption', { kind: 'interruption' }],
      ['success', undefined],
    ]);
  });
});
