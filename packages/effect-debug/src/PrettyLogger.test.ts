import { Config, ConfigProvider, Effect, Layer, Logger, References } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LogLevelLayer,
  makePrettyLoggerLayer,
  PrettyLoggerLayer,
  type PrettySpanLog,
} from './PrettyLogger.ts';

const withoutDurations = (output: string) => output.replaceAll(/(?:\d+\.\d+|\d+)ms/g, '<duration>');
const withConfig = (config: Record<string, string>) =>
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config)));
const testLoggerLayer = PrettyLoggerLayer.pipe(withConfig({ FORCE_COLOR: '0' }));

describe('PrettyLoggerLayer', () => {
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
    const layer = makePrettyLoggerLayer((log) => written.push(log)).pipe(withConfig({}));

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

describe('EFFECT_DEBUG_TERMINAL_PATTERN', () => {
  it('hides the spans it does not match: their logs join the nearest shown ancestor', async () => {
    const written: Array<PrettySpanLog> = [];
    await Effect.runPromise(
      Effect.logInfo('inside hidden').pipe(
        Effect.withSpan('db.query'),
        Effect.andThen(Effect.logInfo('inside shown').pipe(Effect.withSpan('Orders.load'))),
        Effect.withSpan('Orders.get'),
        Effect.provide(
          makePrettyLoggerLayer((log) => written.push(log)).pipe(
            withConfig({ EFFECT_DEBUG_TERMINAL_PATTERN: '^Orders' }),
          ),
        ),
      ),
    );

    expect(written.map((log) => withoutDurations(log.plainText))).toEqual([
      `
◆ Orders.get  ✓ <duration>
├─ ● INFO  inside hidden
└─ ◇ Orders.load  ✓ <duration>
   └─ ● INFO  inside shown`,
    ]);
  });
});

describe('EFFECT_DEBUG_TERMINAL_FLUSH', () => {
  it('prints a long trace as it goes, and only what is new each time', async () => {
    const written: Array<PrettySpanLog> = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.logInfo('tick 1').pipe(Effect.withSpan('Worker.step'));
        yield* Effect.sleep('80 millis');
        yield* Effect.logInfo('tick 2').pipe(Effect.withSpan('Worker.step'));
      }).pipe(
        Effect.withSpan('Worker.run'),
        Effect.provide(
          makePrettyLoggerLayer((log) => written.push(log)).pipe(
            withConfig({ EFFECT_DEBUG_TERMINAL_FLUSH: '40 millis' }),
          ),
        ),
      ),
    );

    expect(written.map((log) => withoutDurations(log.plainText))).toEqual([
      `
◆ Worker.run  … running
└─ ◇ Worker.step  ✓ <duration>
   └─ ● INFO  tick 1`,
      `
◆ Worker.run  ✓ <duration>
└─ ◇ Worker.step  ✓ <duration>
   └─ ● INFO  tick 2`,
    ]);
  });
});

describe('the logger layers ignore NODE_ENV', () => {
  afterEach(() => vi.restoreAllMocks());

  it('renders the tree when NODE_ENV=production', async () => {
    const written: Array<PrettySpanLog> = [];
    const layer = makePrettyLoggerLayer((log) => written.push(log)).pipe(
      withConfig({ NODE_ENV: 'production' }),
    );

    await Effect.runPromise(
      Effect.logInfo('hello').pipe(Effect.withSpan('Greeter.greet'), Effect.provide(layer)),
    );

    expect(written.map((log) => withoutDurations(log.plainText))).toEqual([
      `\n◆ Greeter.greet  ✓ <duration>\n└─ ● INFO  hello`,
    ]);
  });
});

describe('LogLevelLayer', () => {
  const minimumLevel = (config: Record<string, string>) =>
    Effect.runPromise(
      Effect.service(References.MinimumLogLevel).pipe(
        Effect.provide(LogLevelLayer.pipe(withConfig(config))),
      ),
    );

  it('reads LOG_LEVEL', async () => {
    expect(await minimumLevel({ LOG_LEVEL: 'Debug' })).toBe('Debug');
  });

  it('defaults to Info whatever NODE_ENV says', async () => {
    expect(await minimumLevel({ NODE_ENV: 'development' })).toBe('Info');
  });
});

describe('choosing a logger from NODE_ENV, as the README shows', () => {
  afterEach(() => vi.restoreAllMocks());

  // The README's snippet, as is.
  const LoggerLayer = Layer.unwrap(
    Config.String('NODE_ENV').pipe(
      Config.withDefault('development'),
      Effect.map((env) =>
        env === 'development' ? PrettyLoggerLayer : Logger.layer([Logger.consoleJson]),
      ),
    ),
  );
  const run = (config: Record<string, string>) => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    return Effect.runPromise(
      Effect.logInfo('hello').pipe(
        Effect.withSpan('Greeter.greet'),
        Effect.provide(LoggerLayer.pipe(withConfig({ FORCE_COLOR: '0', ...config }))),
      ),
    ).then(() => consoleLog.mock.calls.map(([line]) => withoutDurations(String(line))));
  };

  it('prints a tree in development', async () => {
    expect(await run({})).toEqual([`\n◆ Greeter.greet  ✓ <duration>\n└─ ● INFO  hello`]);
  });

  it('prints JSON lines in production', async () => {
    const [line] = await run({ NODE_ENV: 'production' });
    expect(JSON.parse(line ?? '')).toMatchObject({ message: 'hello', level: 'INFO' });
  });
});
