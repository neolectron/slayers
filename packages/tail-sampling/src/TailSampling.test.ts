import { DebugLayer, LiveTelemetry } from '@slayers/effect-debug';
import { ConfigProvider, Data, Effect, Layer, Tracer } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { Otlp } from 'effect/observability';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as TailSampling from './TailSampling.ts';

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{}> {}

const config = (values: Record<string, unknown>) =>
  ConfigProvider.layer(ConfigProvider.fromUnknown(values));

interface Exported {
  /** Span names, in the order they reached the collector. */
  readonly spans: Array<{ readonly name: string; readonly attributes: Record<string, unknown> }>;
  readonly logs: Array<{ readonly body: unknown; readonly attributes: Record<string, unknown> }>;
}

type OtlpAttribute = { readonly key: string; readonly value: Record<string, unknown> };
const attributesOf = (attributes: ReadonlyArray<OtlpAttribute> = []) =>
  Object.fromEntries(attributes.map(({ key, value }) => [key, Object.values(value)[0]]));

/** Effect's own OTLP exporter, sending to a collector that keeps what it receives. */
const otlp = (exported: Exported) =>
  Otlp.layerJson({ baseUrl: 'http://collector.test', resource: { serviceName: 'test' } }).pipe(
    Layer.provide(
      Layer.succeed(HttpClient.HttpClient)(
        HttpClient.make((request) =>
          Effect.sync(() => {
            const body = request.body;
            if (body._tag === 'Uint8Array') {
              const data = JSON.parse(new TextDecoder().decode(body.body));
              for (const resource of data.resourceSpans ?? []) {
                for (const scope of resource.scopeSpans) {
                  for (const span of scope.spans) {
                    exported.spans.push({
                      name: span.name,
                      attributes: attributesOf(span.attributes),
                    });
                  }
                }
              }
              for (const resource of data.resourceLogs ?? []) {
                for (const scope of resource.scopeLogs) {
                  for (const log of scope.logRecords) {
                    exported.logs.push({
                      body: Object.values(log.body)[0],
                      attributes: attributesOf(log.attributes),
                    });
                  }
                }
              }
            }
            return HttpClientResponse.fromWeb(request, new Response('{}'));
          }),
        ),
      ),
    ),
  );

/** Runs `program` with `TailSampling.layer` over the OTLP exporter, then closes both. */
const exportOf = async <A, E>(
  program: Effect.Effect<A, E>,
  values: Record<string, unknown> = {},
): Promise<Exported> => {
  const exported: Exported = { spans: [], logs: [] };
  await program.pipe(
    Effect.exit,
    Effect.provide(
      TailSampling.layer.pipe(Layer.provideMerge(otlp(exported)), Layer.provide(config(values))),
    ),
    Effect.runPromise,
  );
  return exported;
};

const rootsOf = (exported: Exported) =>
  exported.spans.filter((span) => TailSampling.decisionAttribute in span.attributes);

describe('TailSampling.layer over Effect OTLP exporter', () => {
  // Nothing by chance: what is kept is kept for a reason.
  const none = { EFFECT_SAMPLE_RATE: 0 };

  it('drops a healthy trace whole: no span, no log', async () => {
    const exported = await exportOf(
      Effect.logInfo('fine').pipe(Effect.withSpan('child'), Effect.withSpan('healthy')),
      none,
    );
    expect(exported).toEqual({ spans: [], logs: [] });
  });

  it('keeps a failed trace whole, its logs with the annotations they were written with', async () => {
    const exported = await exportOf(
      Effect.gen(function* () {
        yield* Effect.logInfo('loading').pipe(Effect.annotateLogs({ 'order.id': '42' }));
        yield* Effect.void.pipe(Effect.withSpan('Orders.load'));
        return yield* new OrderNotFound();
      }).pipe(Effect.withSpan('Orders.get')),
      none,
    );
    expect(exported.spans.map((span) => span.name)).toEqual(['Orders.load', 'Orders.get']);
    expect(rootsOf(exported)[0]?.attributes).toMatchObject({
      [TailSampling.decisionAttribute]: 'keep',
      [TailSampling.reasonAttribute]: 'error',
    });
    expect(exported.logs).toEqual([
      expect.objectContaining({
        body: 'loading',
        attributes: expect.objectContaining({ 'order.id': '42' }),
      }),
    ]);
  });

  it.each([
    [
      'a defect',
      Effect.die('broken').pipe(Effect.withSpan('child'), Effect.withSpan('root')),
      'defect',
    ],
    [
      'a 5xx',
      Effect.annotateCurrentSpan('http.response.status_code', 503).pipe(Effect.withSpan('root')),
      'server-error',
    ],
    ['an error log', Effect.logError('lost the order').pipe(Effect.withSpan('root')), 'error-log'],
    ['a keep mark', Effect.void.pipe(TailSampling.keep, Effect.withSpan('root')), 'marked'],
    ['a slow root', Effect.sleep('60 millis').pipe(Effect.withSpan('root')), 'slow'],
  ] as const)('keeps a trace with %s', async (_, program, reason) => {
    const exported = await exportOf(program, { ...none, EFFECT_SAMPLE_SLOW: '50 millis' });
    expect(rootsOf(exported).map((span) => span.attributes[TailSampling.reasonAttribute])).toEqual([
      reason,
    ]);
  });

  it('does not keep an interruption', async () => {
    const exported = await exportOf(Effect.interrupt.pipe(Effect.withSpan('root')), none);
    expect(exported.spans).toEqual([]);
  });

  it('with EFFECT_SAMPLE_ERRORS=false, an expected error is a healthy answer; a defect is not', async () => {
    const values = { ...none, EFFECT_SAMPLE_ERRORS: false };
    expect(
      (await exportOf(new OrderNotFound().pipe(Effect.withSpan('root')), values)).spans,
    ).toEqual([]);
    expect(
      (await exportOf(Effect.die('broken').pipe(Effect.withSpan('root')), values)).spans,
    ).toHaveLength(1);
  });

  it('keeps every trace by default, but a drop mark takes it out', async () => {
    const exported = await exportOf(
      Effect.gen(function* () {
        yield* Effect.void.pipe(Effect.withSpan('GET /orders'));
        yield* Effect.logInfo('ok').pipe(TailSampling.drop, Effect.withSpan('GET /health'));
      }),
    );
    expect(exported.spans.map((span) => span.name)).toEqual(['GET /orders']);
    expect(exported.logs).toEqual([]);
  });

  it('a drop mark does not hide a failure', async () => {
    const exported = await exportOf(
      Effect.die('down').pipe(TailSampling.drop, Effect.withSpan('GET /health')),
    );
    expect(exported.spans.map((span) => span.name)).toEqual(['GET /health']);
  });

  it('decides alike in every process: by the trace id, at the same rate', async () => {
    const decisions = await Promise.all(
      Array.from({ length: 40 }, async (_, index) => {
        const traceId = ((index * 0x9e3779b1) >>> 0).toString(16).padStart(8, '0').repeat(4);
        const parent = Tracer.externalSpan({ traceId, spanId: '0'.repeat(16), sampled: true });
        const program = Effect.void.pipe(Effect.withSpan('handler', { parent }));
        const first = await exportOf(program, { EFFECT_SAMPLE_RATE: 0.5 });
        const second = await exportOf(program, { EFFECT_SAMPLE_RATE: 0.5 });
        return [first.spans.length, second.spans.length];
      }),
    );
    for (const [first, second] of decisions) expect(first).toBe(second);
    const kept = decisions.filter(([first]) => first === 1).length;
    expect(kept).toBeGreaterThan(5);
    expect(kept).toBeLessThan(35);
  });
});

/** A tracer that records when each span reaches it, as an exporter would see it. */
const recordingTracer = (ended: Array<string>) =>
  Layer.effect(
    Tracer.Tracer,
    Effect.map(Effect.tracer, (native) =>
      Tracer.make({
        context: native.context,
        span(options) {
          const span = native.span(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            ended.push(options.name);
            end(endTime, exit);
          };
          return span;
        },
      }),
    ),
  );

describe('streaming', () => {
  /** `program` sees the names the exporter has seen so far. */
  const run = <A, E>(
    program: (ended: ReadonlyArray<string>) => Effect.Effect<A, E>,
    values: Record<string, unknown>,
  ) => {
    const ended: Array<string> = [];
    const layer = TailSampling.layer.pipe(
      Layer.provideMerge(recordingTracer(ended)),
      Layer.provide(config(values)),
    );
    return {
      ended,
      done: program(ended).pipe(Effect.exit, Effect.provide(layer), Effect.runPromise),
    };
  };

  it('a trace chosen by chance is never held', async () => {
    const { done } = run(
      (ended) =>
        Effect.gen(function* () {
          yield* Effect.void.pipe(Effect.withSpan('first'));
          return [...ended];
        }).pipe(Effect.withSpan('root')),
      { EFFECT_SAMPLE_RATE: 1 },
    );
    const exit = await done;
    expect(exit).toMatchObject({ _tag: 'Success', value: ['first'] });
  });

  it('hands over a held trace the moment it fails, before its root ends', async () => {
    const seen: Array<ReadonlyArray<string>> = [];
    const { ended, done } = run(
      (ended) =>
        Effect.gen(function* () {
          yield* Effect.void.pipe(Effect.withSpan('first'));
          seen.push([...ended]);
          yield* Effect.die('broken').pipe(Effect.withSpan('failing'), Effect.exit);
          seen.push([...ended]);
          yield* Effect.void.pipe(Effect.withSpan('after'));
          seen.push([...ended]);
        }).pipe(Effect.withSpan('root')),
      { EFFECT_SAMPLE_RATE: 0 },
    );
    await done;
    expect(seen).toEqual([[], ['first', 'failing'], ['first', 'failing', 'after']]);
    expect(ended).toEqual(['first', 'failing', 'after', 'root']);
  });

  it('holds a trace at most EFFECT_SAMPLE_SLOW, then streams it before its root ends', async () => {
    const seen: Array<ReadonlyArray<string>> = [];
    const { ended, done } = run(
      (ended) =>
        Effect.gen(function* () {
          yield* Effect.void.pipe(Effect.withSpan('early'));
          seen.push([...ended]);
          yield* Effect.sleep('150 millis');
          seen.push([...ended]);
        }).pipe(Effect.withSpan('long stream')),
      { EFFECT_SAMPLE_RATE: 0, EFFECT_SAMPLE_SLOW: '40 millis' },
    );
    await done;
    expect(seen).toEqual([[], ['early']]);
    expect(ended).toEqual(['early', 'long stream']);
  });

  it('keeps a trace past EFFECT_SAMPLE_MAX_HELD rather than hold more', async () => {
    const { ended, done } = run(
      () =>
        Effect.forEach([1, 2, 3, 4], (index) =>
          Effect.void.pipe(Effect.withSpan(`span ${index}`)),
        ).pipe(Effect.withSpan('root')),
      { EFFECT_SAMPLE_RATE: 0, EFFECT_SAMPLE_MAX_HELD: 2 },
    );
    await done;
    expect(ended).toEqual(['span 1', 'span 2', 'span 3', 'span 4', 'root']);
  });
});

describe('with @slayers/effect-debug on top', () => {
  afterEach(() => vi.restoreAllMocks());

  it('the dashboard keeps what the exporter keeps; the terminal prints everything', async () => {
    const printed: Array<string> = [];
    const exported: Exported = { spans: [], logs: [] };
    vi.spyOn(console, 'log').mockImplementation((line) => void printed.push(String(line)));
    vi.spyOn(console, 'error').mockImplementation((line) => void printed.push(String(line)));
    const values = { EFFECT_SAMPLE_RATE: 0, FORCE_COLOR: '0' };

    const snapshot = await Effect.gen(function* () {
      yield* Effect.logInfo('fine').pipe(Effect.withSpan('healthy'));
      yield* Effect.die('broken').pipe(Effect.withSpan('broken'), Effect.exit);
      return yield* (yield* LiveTelemetry.LiveTelemetry).snapshot;
    }).pipe(
      Effect.provide(
        DebugLayer.pipe(
          Layer.provideMerge(TailSampling.layer),
          Layer.provideMerge(otlp(exported)),
          Layer.provide(config(values)),
        ),
      ),
      Effect.runPromise,
    );

    expect(snapshot.completedTraces.map((trace) => trace.name)).toEqual(['broken']);
    expect(exported.spans.map((span) => span.name)).toEqual(['broken']);
    expect(
      printed.filter((line) => line.includes('◆')).map((line) => line.trim().split('  ')[0]),
    ).toEqual(['◆ healthy', '◆ broken']);
  });
});
