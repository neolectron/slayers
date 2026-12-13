import { NodeServices } from '@effect/platform-node';
import { ConfigProvider, Data, Effect, Layer } from 'effect';
import { HttpServerResponse } from 'effect/http';
import { HttpRouter } from 'effect/http';
import { afterAll, describe, expect, it } from 'vitest';
import {
  LiveTelemetry,
  LiveTelemetryHttpLayer,
  LiveTelemetryLayer,
  makeLiveTelemetryHttpLayer,
} from './LiveTelemetry.ts';

// NODE_ENV=production proves the layers do what they say whatever the environment.
const TestConfig = ConfigProvider.layer(
  ConfigProvider.fromUnknown({ NODE_ENV: 'production', FORCE_COLOR: '0' }),
);
const TestLiveTelemetryLayer = LiveTelemetryLayer.pipe(Layer.provide(TestConfig));
const TestLiveTelemetryHttpLayer = LiveTelemetryHttpLayer.pipe(
  Layer.provide([TestConfig, NodeServices.layer]),
  Layer.provideMerge(TestLiveTelemetryLayer),
);
const server = HttpRouter.toWebHandler(TestLiveTelemetryHttpLayer, { disableLogger: true });

afterAll(() => server.dispose());

describe('LiveTelemetryHttpLayer', () => {
  it('serves the self-contained runtime visualizer, even with NODE_ENV=production', async () => {
    const response = await server.handler(new Request('http://localhost/_debug/telemetry'));

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain('Effect live telemetry');
  });

  it('mounts at a custom path: the page, every module it loads, and its data move with it', async () => {
    const custom = HttpRouter.toWebHandler(
      makeLiveTelemetryHttpLayer({ path: '/admin/telemetry' }).pipe(
        Layer.provide([TestConfig, NodeServices.layer]),
        Layer.provideMerge(TestLiveTelemetryLayer),
      ),
      { disableLogger: true },
    );
    try {
      const get = (path: string) => custom.handler(new Request(`http://localhost${path}`));
      const page = await (await get('/admin/telemetry')).text();
      expect(page).toContain('<base href="/admin/telemetry/" />');
      // Every URL the page loads (preloads, import map, app, styles) is under the new path.
      const urls = [
        // `data:,` is the inline empty favicon, not a request.
        ...page.matchAll(/(?:href|src)="(?!data:)([^"]+)"/g),
        ...Object.values(
          JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(page)?.[1] ?? '{}').imports,
        ).map((url) => [, url]),
      ].map(([, url]) => new URL(String(url), 'http://localhost/admin/telemetry/').pathname);
      expect(urls.length).toBeGreaterThan(10);
      expect(urls.filter((url) => !url.startsWith('/admin/telemetry/'))).toEqual([]);
      const statuses = await Promise.all(
        [...new Set(urls)].slice(0, 30).map(async (url) => (await get(url)).status),
      );
      expect(new Set(statuses)).toEqual(new Set([200]));
      expect((await get('/admin/telemetry/api/snapshot.json')).status).toBe(200);
      expect((await get('/_debug/telemetry')).status).toBe(404);
    } finally {
      await custom.dispose();
    }
  });

  it('exposes a read-only machine-readable runtime snapshot', async () => {
    const response = await server.handler(
      new Request('http://localhost/_debug/telemetry/api/snapshot.json'),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      activeTraces: [],
      completedTraces: [],
    });
  });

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

  it('records an application request with its nested spans and logs, but not dashboard polls', async () => {
    const app = HttpRouter.toWebHandler(
      Layer.mergeAll(
        TestLiveTelemetryHttpLayer,
        HttpRouter.add(
          'GET',
          '/orders/:id',
          Effect.logInfo('loading order').pipe(
            Effect.andThen(Effect.void.pipe(Effect.withSpan('Orders.load'))),
            Effect.as(HttpServerResponse.text('ok')),
          ),
        ),
      ).pipe(Layer.provideMerge(TestLiveTelemetryLayer)),
      { disableLogger: true },
    );
    try {
      expect((await app.handler(new Request('http://localhost/orders/42'))).status).toBe(200);
      const snapshot = await (
        await app.handler(new Request('http://localhost/_debug/telemetry/api/snapshot.json'))
      ).json();

      expect(snapshot.activeTraces).toEqual([]);
      expect(snapshot.completedTraces).toHaveLength(1);
      const [trace] = snapshot.completedTraces;
      expect(trace).toMatchObject({ status: 'success' });
      expect(trace.name).toContain('/orders/42');
      const root = trace.spans.find((span: { spanId: string }) => span.spanId === trace.rootSpanId);
      expect(root.logs).toMatchObject([{ level: 'INFO', message: 'loading order' }]);
      expect(trace.spans).toContainEqual(
        expect.objectContaining({ name: 'Orders.load', parentSpanId: root.spanId }),
      );
      expect(snapshot.operations).toEqual([
        expect.objectContaining({ name: 'Orders.load', kind: 'internal', calls: 1, failures: 0 }),
        expect.objectContaining({ name: 'GET /orders/:id', kind: 'server', calls: 1 }),
      ]);
      expect(snapshot.calls).toEqual([{ from: 'GET /orders/:id', to: 'Orders.load', calls: 1 }]);
    } finally {
      await app.dispose();
    }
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
