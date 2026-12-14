import { ConfigProvider, Effect, Layer, Logger } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { describe, expect, it } from 'vitest';
import { LiveTelemetry, LiveTelemetryLayer, makeLiveTelemetryLayer } from './LiveTelemetry.ts';
import * as Dashboard from './Dashboard.ts';
import * as TelemetryStore from './TelemetryStore.ts';

const program = Effect.gen(function* () {
  yield* Effect.logInfo('loading');
  yield* Effect.void.pipe(Effect.withSpan('Orders.load'));
}).pipe(Effect.withSpan('Orders.get'));

/** A store that keeps every entry in an array: what any custom store receives. */
const arrayStore = () => {
  const entries: Array<TelemetryStore.TelemetryEntry> = [];
  const layer = Layer.succeed(TelemetryStore.TelemetryStore)({
    record: (entry) => entries.push(entry),
    snapshot: Effect.sync(() => TelemetryStore.snapshotOf(entries)),
    persistent: true,
  });
  return { entries, layer };
};

describe('a custom TelemetryStore', () => {
  it('receives every span, log and end as plain entries, and answers the dashboard', async () => {
    const { entries, layer } = arrayStore();
    const snapshot = await Effect.gen(function* () {
      yield* program;
      return yield* (yield* LiveTelemetry).snapshot;
    }).pipe(Effect.provide(makeLiveTelemetryLayer(layer)), Effect.runPromise);

    expect(entries.map((entry) => entry._tag)).toEqual([
      'SpanStarted',
      // Effect's tracer logger also adds each log to its span as an event: recorded once, as a log.
      'LogWritten',
      'SpanStarted',
      'SpanEnded',
      'SpanEnded',
    ]);
    // Plain JSON: a store can save them as they are.
    expect(JSON.parse(JSON.stringify(entries))).toEqual(entries);
    expect(snapshot.completedTraces.map((trace) => trace.name)).toEqual(['Orders.get']);
    expect(snapshot.calls).toEqual([{ from: 'Orders.get', to: 'Orders.load', calls: 1 }]);
  });

  it('snapshotOf the saved entries gives what the memory store shows', async () => {
    const { entries, layer } = arrayStore();
    await program.pipe(Effect.provide(makeLiveTelemetryLayer(layer)), Effect.runPromise);
    const fromMemory = await Effect.gen(function* () {
      const telemetry = yield* LiveTelemetry;
      yield* program;
      return yield* telemetry.snapshot;
    }).pipe(Effect.provide(LiveTelemetryLayer), Effect.runPromise);

    const shape = (
      snapshot: TelemetryStore.TelemetryEntry[] | Omit<typeof fromMemory, 'layers'>,
    ) =>
      'completedTraces' in snapshot
        ? {
            traces: snapshot.completedTraces.map((trace) => ({
              name: trace.name,
              status: trace.status,
              spans: trace.spans.map((span) => [span.name, span.logs.map((log) => log.message)]),
            })),
            operations: snapshot.operations.map((operation) => [operation.name, operation.calls]),
            calls: snapshot.calls,
          }
        : undefined;
    expect(shape(TelemetryStore.snapshotOf(entries))).toEqual(shape(fromMemory));
  });

  it('a store that cannot answer makes the dashboard data answer 503, and the app keeps going', async () => {
    const failing = Layer.succeed(TelemetryStore.TelemetryStore)({
      record: () => undefined,
      snapshot: Effect.fail(new TelemetryStore.TelemetryStoreError({ cause: 'database down' })),
      persistent: false,
    });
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
        Layer.provideMerge(
          Dashboard.make(failing).pipe(
            Layer.provide(
              ConfigProvider.layer(ConfigProvider.fromUnknown({ EFFECT_DEBUG_PORT: '0' })),
            ),
          ),
        ),
      ),
      { disableLogger: true },
    );
    try {
      const hello = await app.handler(new Request('http://localhost/hello'));
      expect(await hello.text()).toBe('hi');
      expect((await fetch(`${url}/api/snapshot.json`)).status).toBe(503);
    } finally {
      await app.dispose();
    }
  });
});

describe('TelemetryStore.batched', () => {
  const makeBatched = (options: { readonly capacity?: number; readonly failWrites?: boolean }) => {
    const written: Array<ReadonlyArray<TelemetryStore.TelemetryEntry>> = [];
    const warnings: Array<string> = [];
    const layer = TelemetryStore.batched({
      write: (entries) =>
        options.failWrites === true
          ? Effect.fail('database down')
          : Effect.gen(function* () {
              // A real client traces its queries: they must not land in the telemetry.
              yield* Effect.void.pipe(Effect.withSpan('db.insert'));
              written.push(entries);
            }),
      snapshot: Effect.sync(() => TelemetryStore.snapshotOf(written.flat())),
      interval: '50 millis',
      ...(options.capacity === undefined ? {} : { capacity: options.capacity }),
    }).pipe(
      Layer.provide(
        Logger.layer([Logger.make(({ message }) => void warnings.push(String(message)))]),
      ),
    );
    return { written, warnings, layer };
  };

  it('queues entries without writing, writes them in the background, and once more on close', async () => {
    const { written, layer } = makeBatched({});
    const seen = await Effect.gen(function* () {
      yield* program;
      const before = written.length;
      yield* Effect.sleep('120 millis');
      const after = written.flat().length;
      yield* program;
      return { before, after };
    }).pipe(Effect.provide(makeLiveTelemetryLayer(layer)), Effect.runPromise);

    expect(seen.before).toBe(0);
    expect(seen.after).toBe(5);
    // The second run was still queued when the program ended: the close wrote it.
    expect(written.flat()).toHaveLength(10);
    expect(written.flat().some((entry) => 'name' in entry && entry.name === 'db.insert')).toBe(
      false,
    );
  });

  it('drops what is discarded (a trace tail sampling drops) before writing it', async () => {
    // Real entries: two runs of the program, captured.
    const captured = arrayStore();
    await Effect.all([program, program.pipe(Effect.withSpan('Other.run'))]).pipe(
      Effect.provide(makeLiveTelemetryLayer(captured.layer)),
      Effect.runPromise,
    );
    const dropped = captured.entries.find((entry) => entry.traceId !== undefined)?.traceId;
    if (dropped === undefined) throw new Error('Expected entries');

    const { written, layer } = makeBatched({});
    await Effect.gen(function* () {
      const store = yield* TelemetryStore.TelemetryStore;
      for (const entry of captured.entries) store.record(entry);
      store.record({ _tag: 'TraceDiscarded', at: 0, traceId: dropped });
    }).pipe(Effect.provide(layer), Effect.runPromise);

    const names = written
      .flat()
      .flatMap((entry) => (entry._tag === 'SpanStarted' ? [entry.name] : []));
    expect(names).toEqual(['Other.run', 'Orders.get', 'Orders.load']);
  });

  it('drops past its capacity and logs how many; a failed write is logged, not thrown', async () => {
    const full = makeBatched({ capacity: 2 });
    await program.pipe(Effect.provide(makeLiveTelemetryLayer(full.layer)), Effect.runPromise);
    expect(full.written.flat()).toHaveLength(2);
    expect(full.warnings).toContain('Telemetry store queue full: dropped 3 entries');

    const failing = makeBatched({ failWrites: true });
    const result = await program.pipe(
      Effect.as('done'),
      Effect.provide(makeLiveTelemetryLayer(failing.layer)),
      Effect.runPromise,
    );
    expect(result).toBe('done');
    expect(failing.warnings).toContain('Telemetry store write failed: lost 5 entries');
  });
});
