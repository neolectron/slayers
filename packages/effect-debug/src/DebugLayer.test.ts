import { ConfigProvider, Effect, Layer } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DebugLayer } from './DebugLayer.ts';
import { LiveTelemetry } from './LiveTelemetry.ts';

const program = Effect.gen(function* () {
  yield* Effect.logInfo('inside').pipe(Effect.withSpan('Child'), Effect.withSpan('Root'));
  return yield* (yield* LiveTelemetry).snapshot;
});

describe('DebugLayer', () => {
  afterEach(() => vi.restoreAllMocks());

  it('feeds both the terminal tree and the dashboard from the same spans', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const snapshot = await program.pipe(
      Effect.provide(
        DebugLayer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ FORCE_COLOR: '0' }))),
        ),
      ),
      Effect.runPromise,
    );

    expect(log).toHaveBeenCalledOnce();
    expect(String(log.mock.calls[0]?.[0])).toContain('└─ ◇ Child');
    expect(snapshot.completedTraces.map((trace) => trace.spans.map((span) => span.name))).toEqual([
      ['Root', 'Child'],
    ]);
  });
});
