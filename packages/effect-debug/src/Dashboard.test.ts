import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigProvider, Effect, Layer, ManagedRuntime } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppLayer } from '../test/graph-fixture/src/main.ts';
import { OrdersService } from '../test/graph-fixture/src/orders/orders.service.ts';
import { TelemetryApi } from './dashboard/client/api.ts';
import {
  buildArchitectureNodes,
  buildGraph,
  buildNodeIdByProgramId,
  buildProgramBySpanName,
  buildTraceNodeIdBySpanId,
} from './dashboard/client/telemetry.ts';
import * as Dashboard from './Dashboard.ts';
import { generate } from './graph/generate.ts';
import * as ServiceMap from './ServiceMap.ts';

const fixtureProject = path.resolve(
  fileURLToPath(import.meta.url),
  '../../test/graph-fixture/tsconfig.json',
);

// NODE_ENV=production proves the layer does what it says whatever the environment; port 0 takes
// any free port.
const config = (values: Record<string, string>) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown({ NODE_ENV: 'production', FORCE_COLOR: '0', ...values }),
  );
const TestDashboard = Dashboard.layer.pipe(Layer.provide(config({ EFFECT_DEBUG_PORT: '0' })));

describe('Dashboard.layer', () => {
  const runtime = ManagedRuntime.make(TestDashboard);
  let url: string;
  beforeAll(async () => {
    url = (await runtime.runPromise(Effect.service(Dashboard.Server))).url;
  });
  afterAll(() => runtime.dispose());

  it('serves the page at the root of its own port, every module it loads, and its data', async () => {
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(`${url}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    const page = await response.text();
    expect(page).toContain('Effect live telemetry');
    expect(page).toContain('<base href="/" />');
    const urls = [
      // `data:,` is the inline empty favicon, not a request.
      ...[...page.matchAll(/(?:href|src)="(?!data:)([^"]+)"/g)].map((match) => match[1]),
      ...Object.values(
        JSON.parse(/<script type="importmap">(.*?)<\/script>/s.exec(page)?.[1] ?? '{}').imports,
      ),
    ].map((value) => new URL(String(value), `${url}/`).href);
    expect(urls.length).toBeGreaterThan(10);
    const statuses = await Promise.all(
      [...new Set(urls)].slice(0, 30).map(async (href) => (await fetch(href)).status),
    );
    expect(new Set(statuses)).toEqual(new Set([200]));
  });

  it('answers a read-only snapshot, with no layers outside ServiceMap.observe', async () => {
    const response = await fetch(`${url}/api/snapshot.json`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject({
      activeTraces: [],
      completedTraces: [],
      layers: [],
    });
    expect(await (await fetch(`${url}/api/service-graph.json`)).json()).toBe(null);
  });
});

describe('the app next to the dashboard', () => {
  it('records the app requests, and never the debug server own requests', async () => {
    const app = HttpRouter.toWebHandler(
      HttpRouter.add(
        'GET',
        '/orders/:id',
        Effect.logInfo('loading order').pipe(
          Effect.andThen(Effect.void.pipe(Effect.withSpan('Orders.load'))),
          Effect.as(HttpServerResponse.text('ok')),
        ),
      ).pipe(
        Layer.provideMerge(
          // Captures the URL of the debug server while the layers build.
          Layer.effectDiscard(
            Effect.map(Effect.service(Dashboard.Server), (server) => {
              debugUrl = server.url;
            }),
          ).pipe(Layer.provideMerge(TestDashboard)),
        ),
      ),
      { disableLogger: true },
    );
    let debugUrl = '';
    try {
      // The app's first request builds its layers, the dashboard among them.
      expect((await app.handler(new Request('http://localhost/orders/41'))).status).toBe(200);
      const url = debugUrl;
      // The dashboard is polled before and after: its requests must stay out of the data.
      await fetch(`${url}/`);
      expect((await app.handler(new Request('http://localhost/orders/42'))).status).toBe(200);
      await fetch(`${url}/api/snapshot.json`);
      const snapshot = await (await fetch(`${url}/api/snapshot.json`)).json();

      expect(snapshot.completedTraces).toHaveLength(2);
      const [trace] = snapshot.completedTraces;
      expect(trace).toMatchObject({ status: 'success' });
      expect(trace.name).toContain('/orders/42');
      const root = trace.spans.find((span: { spanId: string }) => span.spanId === trace.rootSpanId);
      expect(root.logs).toMatchObject([{ level: 'INFO', message: 'loading order' }]);
      expect(trace.spans).toContainEqual(
        expect.objectContaining({ name: 'Orders.load', parentSpanId: root.spanId }),
      );
      expect(snapshot.operations).toEqual([
        expect.objectContaining({ name: 'Orders.load', kind: 'internal', calls: 2, failures: 0 }),
        expect.objectContaining({ name: 'GET /orders/:id', kind: 'server', calls: 2 }),
      ]);
      expect(snapshot.calls).toEqual([{ from: 'GET /orders/:id', to: 'Orders.load', calls: 2 }]);
    } finally {
      await app.dispose();
    }
  });
});

describe('EFFECT_DEBUG_PORT', () => {
  it('falls back to a free port when the asked one is taken: the app still starts', async () => {
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve));
    const address = taken.address();
    if (address === null || typeof address === 'string') throw new Error('Expected a port');
    const runtime = ManagedRuntime.make(
      Dashboard.layer.pipe(Layer.provide(config({ EFFECT_DEBUG_PORT: String(address.port) }))),
    );
    try {
      const { url } = await runtime.runPromise(Effect.service(Dashboard.Server));
      expect(url).not.toContain(`:${address.port}`);
      expect((await fetch(`${url}/api/snapshot.json`)).status).toBe(200);
    } finally {
      await runtime.dispose();
      taken.close();
    }
  });
});

describe('the whole chain: analyzer → file → dashboard → page', () => {
  it('joins the static graph, the layers built and the spans by service key', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'effect-debug-chain-'));
    try {
      const file = path.join(directory, 'graph.json');
      writeFileSync(file, JSON.stringify(generate({ project: fixtureProject })));
      const { snapshot, serviceGraph } = await Effect.gen(function* () {
        yield* (yield* OrdersService).place('42');
        const { url } = yield* Effect.service(Dashboard.Server);
        // What the page does: its own API client, decoding with its own schemas.
        const api = yield* Effect.service(TelemetryApi).pipe(
          Effect.provide(TelemetryApi.layer(`${url}/`)),
        );
        return { snapshot: yield* api.snapshot, serviceGraph: yield* api.serviceGraph };
      }).pipe(
        Effect.provide([AppLayer, Dashboard.layer]),
        ServiceMap.observe,
        Effect.provide(config({ EFFECT_DEBUG_PORT: '0', EFFECT_DEBUG_SERVICE_GRAPH: file })),
        Effect.runPromise,
      );
      const graph = buildGraph(serviceGraph.graph, snapshot.operations, snapshot.layers);
      // One node per service key, whatever told of it.
      expect(graph.services.map((service) => [service.id, service.name])).toEqual([
        ['service:fixture/BillingRepository', 'BillingRepository'],
        ['service:fixture/BillingService', 'BillingService'],
        ['service:fixture/OrdersService', 'OrdersService'],
      ]);
      expect(graph.builtNodeIds.toSorted()).toEqual([
        'service:fixture/BillingRepository',
        'service:fixture/BillingService',
        'service:fixture/OrdersService',
      ]);
      // The spans landed on the services the static graph names them after.
      const nodes = buildArchitectureNodes(graph);
      const programs = buildProgramBySpanName(graph);
      const nodeOf = buildTraceNodeIdBySpanId(
        snapshot.completedTraces[0] ?? null,
        programs,
        buildNodeIdByProgramId(nodes, programs),
      );
      expect([...new Set(nodeOf.values())].toSorted()).toEqual([
        'service:fixture/BillingRepository',
        'service:fixture/BillingService',
        'service:fixture/OrdersService',
      ]);
      expect(graph.edges).toContainEqual({
        from: 'service:fixture/OrdersService',
        to: 'service:fixture/BillingService',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
