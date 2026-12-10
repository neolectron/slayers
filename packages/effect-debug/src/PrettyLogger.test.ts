import { ConfigProvider, Effect, Layer, Logger } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DevelopmentLoggerLayer,
  LoggerLayer,
  makeDevelopmentLoggerLayer,
  type PrettySpanLog,
} from './PrettyLogger.ts';

const withoutDurations = (output: string) => output.replaceAll(/(?:\d+\.\d+|\d+)ms/g, '<duration>');
const testLoggerLayer = DevelopmentLoggerLayer.pipe(
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        NODE_ENV: 'development',
        FORCE_COLOR: '0',
      }),
    ),
  ),
);

describe('DevelopmentLoggerLayer', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('renders nested spans, logs, and span events in their natural order', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.logInfo('before child');
        yield* Effect.gen(function* () {
          yield* Effect.logInfo('inside child').pipe(
            Effect.annotateLogs({ 'app.operation': 'load', 'app.entity.id': 'customer-1' }),
          );
          const span = yield* Effect.currentSpan;
          yield* Effect.sync(() => span.event('cache.hit', 0n, { hit: true }));
        }).pipe(Effect.withSpan('ChildService.load', { kind: 'client' }));
        yield* Effect.logWarning('after child');
      }).pipe(
        Effect.withSpan('app.http GET', {
          kind: 'server',
          attributes: { 'url.path': '/customers' },
        }),
        Effect.provide(testLoggerLayer),
      ),
    );

    expect(log).toHaveBeenCalledOnce();
    expect(withoutDurations(String(log.mock.calls[0]?.[0]))).toBe(`
◆ ← app.http GET /customers  ✓ <duration>
├─ ● INFO  before child
├─ ◇ → ChildService.load  ✓ <duration>
│  ├─ ● INFO  inside child { app.operation=load app.entity.id=customer-1 }
│  └─ ↳ EVENT cache.hit { hit=true }
└─ ▲ WARN  after child`);
  });

  it('hands each finished tree to a custom writer, with and without colors', async () => {
    const written: Array<PrettySpanLog> = [];
    const layer = makeDevelopmentLoggerLayer((log) => written.push(log)).pipe(
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ NODE_ENV: 'development' }))),
    );

    await Effect.runPromise(
      Effect.logInfo('hello').pipe(Effect.withSpan('Greeter.greet'), Effect.provide(layer)),
    );

    expect(written).toHaveLength(1);
    expect(written[0]?.status).toBe('success');
    expect(written[0]?.text).toContain('\x1b[');
    expect(withoutDurations(written[0]?.plainText ?? '')).toBe(
      `\n◆ Greeter.greet  ✓ <duration>\n└─ ● INFO  hello`,
    );
  });

  it('marks a failed root span and writes the tree to stderr', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await Effect.runPromiseExit(
      Effect.logError('could not save').pipe(
        Effect.andThen(Effect.fail('boom')),
        Effect.withSpan('CustomerService.save'),
        Effect.provide(testLoggerLayer),
      ),
    );

    expect(error).toHaveBeenCalledOnce();
    expect(withoutDurations(String(error.mock.calls[0]?.[0]))).toBe(
      `\n◆ CustomerService.save  ✗ ERROR <duration>\n└─ ■ ERROR could not save`,
    );
  });
});

describe('production LoggerLayer', () => {
  afterEach(() => vi.restoreAllMocks());

  it('preserves an installed exporter and writes only one JSON console record', async () => {
    const exported: string[] = [];
    const exporter = Logger.make(({ message }) => {
      exported.push(String(message));
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const layer = LoggerLayer.pipe(
      Layer.provideMerge(Logger.layer([Logger.defaultLogger, Logger.tracerLogger, exporter])),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ NODE_ENV: 'production' }))),
    );

    await Effect.runPromise(
      Effect.logInfo('production exporter regression').pipe(Effect.provide(layer)),
    );

    expect(exported).toEqual(['production exporter regression']);
    expect(consoleLog).toHaveBeenCalledOnce();
    expect(JSON.parse(String(consoleLog.mock.calls[0]?.[0]))).toMatchObject({
      message: 'production exporter regression',
      level: 'INFO',
    });
  });
});
