import { Data, Effect, Fiber, Layer, Stream } from 'effect';
import { describe, expect, it } from 'vitest';
import { CaptureLayer } from '../internal/capture.ts';
import { makeLayer, TelemetryEvents } from './events.ts';

class OutOfStock extends Data.TaggedError('OutOfStock')<{}> {}

// Short windows: the same behaviour as the defaults (30 s, 10 s), in a test's time.
const TestEvents = makeLayer({ repeatWindowMs: 400, partialTraceDelayMs: 300, tickMs: 50 }).pipe(
  Layer.provideMerge(CaptureLayer),
);

const run = <A, E>(effect: Effect.Effect<A, E, TelemetryEvents>) =>
  effect.pipe(Effect.provide(TestEvents), Effect.runPromise);

const reserve = new OutOfStock().pipe(Effect.withSpan('Inventory.reserve'), Effect.exit);

describe('trace.failed', () => {
  it('sends a failure once, then once more with how many times it repeated within the window', () =>
    run(
      Effect.gen(function* () {
        const events = yield* TelemetryEvents;
        const subscription = yield* events.subscribe('trace.failed', {});
        const start = events.poll({ subscription, cursor: null });

        yield* reserve;
        yield* reserve;
        yield* reserve;
        const first = events.poll({ subscription, cursor: start.cursor });
        expect(first.events).toHaveLength(1);
        expect(first.events[0]?.data).not.toHaveProperty('repeated');

        yield* Effect.sleep('600 millis');
        const second = events.poll({ subscription, cursor: first.cursor });
        expect(second.events).toHaveLength(1);
        expect(second.events[0]?.data).toMatchObject({
          repeated: 2,
          failures: [expect.objectContaining({ span: 'Inventory.reserve', tag: 'OutOfStock' })],
        });

        // Nothing repeated in the next window: nothing more is sent.
        yield* Effect.sleep('600 millis');
        expect(events.poll({ subscription, cursor: second.cursor }).events).toEqual([]);
      }),
    ));

  it('sends a trace still running after a defect as it is, and not again when it ends', () =>
    run(
      Effect.gen(function* () {
        const events = yield* TelemetryEvents;
        const subscription = yield* events.subscribe('trace.failed', {});
        const start = events.poll({ subscription, cursor: null });

        // A worker loop under one span: a step fails, the loop goes on.
        const worker = yield* Effect.gen(function* () {
          yield* Effect.die(new Error('step broke')).pipe(
            Effect.withSpan('Worker.step'),
            Effect.exit,
          );
          yield* Effect.sleep('700 millis');
        }).pipe(Effect.withSpan('Worker.loop'), Effect.forkChild);

        yield* Effect.sleep('500 millis');
        const partial = events.poll({ subscription, cursor: start.cursor });
        expect(partial.events).toHaveLength(1);
        expect(partial.events[0]?.data).toMatchObject({
          status: 'running',
          name: 'Worker.loop',
          note: expect.stringContaining('still running'),
        });

        yield* Fiber.await(worker);
        expect(events.poll({ subscription, cursor: partial.cursor }).events).toEqual([]);
      }),
    ));

  it('filters by the subscription arguments, and refuses arguments that do not fit', () =>
    run(
      Effect.gen(function* () {
        const events = yield* TelemetryEvents;
        const refunds = yield* events.subscribe('trace.failed', { span_name: 'refund' });
        const start = events.poll({ subscription: refunds, cursor: null });
        yield* Effect.fail('declined').pipe(Effect.withSpan('Refunds.create'), Effect.exit);
        yield* Effect.fail('broken').pipe(Effect.withSpan('Orders.create'), Effect.exit);
        const polled = events.poll({ subscription: refunds, cursor: start.cursor });
        expect(polled.events.map((event) => event.data['name'])).toEqual(['Refunds.create']);

        const invalid = yield* Effect.flip(events.subscribe('log.written', { min_level: 'INFO' }));
        expect(invalid._tag).toBe('InvalidEventArguments');
      }),
    ));
});

describe('cursors', () => {
  it('replay what a reconnecting client missed, and say when some are gone', () =>
    run(
      Effect.gen(function* () {
        const events = yield* TelemetryEvents;
        const subscription = yield* events.subscribe('log.written', { min_level: 'WARN' });
        const start = events.poll({ subscription, cursor: null });
        yield* Effect.logWarning('first');
        yield* Effect.logError('second');
        yield* Effect.logInfo('below the level: not an event');

        const page = events.poll({ subscription, cursor: start.cursor, maxEvents: 1 });
        expect(page.events.map((event) => event.data['message'])).toEqual(['first']);
        expect(page.hasMore).toBe(true);
        const rest = events.poll({ subscription, cursor: page.cursor });
        expect(rest.events.map((event) => event.data['message'])).toEqual(['second']);
        expect(rest.hasMore).toBe(false);

        // A cursor from another run of the program (before a restart).
        expect(events.poll({ subscription, cursor: '00000000-3' })).toMatchObject({
          events: [],
          truncated: true,
        });
      }),
    ));
});

describe('which failures wake the agent', () => {
  it('a handled error only with include_handled, an interruption only with include_interruptions', () =>
    run(
      Effect.gen(function* () {
        const events = yield* TelemetryEvents;
        const failed = yield* events.subscribe('trace.failed', {});
        const everything = yield* events.subscribe('trace.failed', {
          include_handled: true,
          include_interruptions: true,
        });
        const start = events.poll({ subscription: failed, cursor: null });

        // A 404: the program caught its expected error.
        yield* new OutOfStock().pipe(
          Effect.withSpan('Inventory.reserve'),
          Effect.catchTag('OutOfStock', () => Effect.void),
          Effect.withSpan('GET /reserve'),
        );
        yield* Effect.interrupt.pipe(Effect.withSpan('Job.cancelled'), Effect.exit);

        expect(events.poll({ subscription: failed, cursor: start.cursor }).events).toEqual([]);
        const all = events.poll({ subscription: everything, cursor: start.cursor });
        expect(all.events.map((event) => [event.data['name'], event.data['handled']])).toEqual([
          ['GET /reserve', true],
          ['Job.cancelled', false],
        ]);
      }),
    ));
});

describe('trace.completed', () => {
  it('sends every trace that ends, or only the slow ones', () =>
    run(
      Effect.gen(function* () {
        const events = yield* TelemetryEvents;
        const slow = yield* events.subscribe('trace.completed', { min_duration_ms: 100 });
        const all = yield* events.subscribe('trace.completed', {});
        const start = events.poll({ subscription: all, cursor: null });
        yield* Effect.void.pipe(Effect.withSpan('Fast.op'));
        yield* Effect.sleep('150 millis').pipe(Effect.withSpan('Slow.op'));

        const names = (subscription: typeof all) =>
          events
            .poll({ subscription, cursor: start.cursor })
            .events.map((event) => event.data['name']);
        expect(names(all)).toEqual(['Fast.op', 'Slow.op']);
        expect(names(slow)).toEqual(['Slow.op']);
      }),
    ));
});

describe('push streams', () => {
  it('confirm first, replay what was missed since the cursor, then deliver as it happens', () =>
    run(
      Effect.gen(function* () {
        const events = yield* TelemetryEvents;
        const subscription = yield* events.subscribe('log.written', {});
        const start = events.poll({ subscription, cursor: null });
        yield* Effect.logError('while disconnected');

        const items = yield* events
          .stream({ subscription, cursor: start.cursor })
          .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
        yield* Effect.sleep('20 millis');
        yield* Effect.logError('live');
        const received = yield* Fiber.join(items);

        expect(received[0]).toMatchObject({ _tag: 'Active', truncated: false });
        expect(
          received.slice(1).map((item) => item._tag === 'Event' && item.occurrence.data['message']),
        ).toEqual(['while disconnected', 'live']);
      }),
    ));
});
