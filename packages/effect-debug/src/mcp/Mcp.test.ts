/**
 * The MCP server as an agent uses it: a real HTTP server, a program that fails in the ways a
 * program fails, and a client that speaks JSON-RPC and SSE on the wire, with no MCP SDK in between.
 */
import { createServer } from 'node:http';
import { NodeHttpServer } from '@effect/platform-node';
import { ConfigProvider, Data, Effect, Layer, ManagedRuntime, Metric } from 'effect';
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Dashboard from '../Dashboard.ts';
import * as Mcp from '../Mcp.ts';

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly id: string }> {}
class RefundRefused extends Data.TaggedError('RefundRefused')<{}> {}
class OutOfStock extends Data.TaggedError('OutOfStock')<{}> {}

const ordersServed = Metric.counter('orders_served', { description: 'Orders answered' });

const Routes = Layer.mergeAll(
  HttpRouter.add(
    'GET',
    '/orders/:id',
    Effect.gen(function* () {
      yield* Effect.logWarning('order lookup is slow');
      return yield* new OrderNotFound({ id: '42' });
    }).pipe(Effect.withSpan('Orders.get')),
  ),
  HttpRouter.add('GET', '/refund', new RefundRefused().pipe(Effect.withSpan('Refunds.create'))),
  HttpRouter.add('GET', '/reserve', new OutOfStock().pipe(Effect.withSpan('Inventory.reserve'))),
  HttpRouter.add(
    'GET',
    '/pay',
    Effect.die(new Error('card processor exploded')).pipe(
      Effect.withSpan('Payments.charge'),
      // As HttpLogger logs a 500: the same cause, once more.
      Effect.tapCause((cause) => Effect.logError('payment failed', cause)),
    ),
  ),
  HttpRouter.add(
    'GET',
    '/ok',
    Effect.gen(function* () {
      yield* Metric.update(ordersServed, 1);
      yield* Effect.logInfo('served');
      return HttpServerResponse.text('ok');
    }).pipe(Effect.withSpan('Orders.list')),
  ),
);

const startServer = async () => {
  const runtime = ManagedRuntime.make(
    HttpRouter.serve(Routes, { disableLogger: true }).pipe(
      Layer.provideMerge(Mcp.layer.pipe(Layer.provideMerge(Dashboard.layer))),
      Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: '127.0.0.1' })),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ EFFECT_DEBUG_PORT: '0' }))),
    ),
  );
  const { address, debug } = await runtime.runPromise(
    Effect.all({
      address: Effect.map(Effect.service(HttpServer.HttpServer), (server) => server.address),
      debug: Effect.map(Effect.service(Dashboard.Server), (server) => server.url),
    }),
  );
  if (!('port' in address)) throw new Error('Expected an internet address');
  return { url: `http://127.0.0.1:${address.port}`, debug, runtime };
};

let server: Awaited<ReturnType<typeof startServer>>;
beforeAll(async () => {
  server = await startServer();
});
afterAll(() => server.runtime.dispose());

/** On the debug server, a port of its own. */
const mcpUrl = () => `${server.debug}/mcp`;

/** The JSON-RPC messages of a response, whether it answered in JSON or in SSE. */
const messages = async (response: Response) => {
  const text = await response.text();
  if (!(response.headers.get('content-type') ?? '').includes('text/event-stream'))
    return [JSON.parse(text)];
  return text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => JSON.parse(line.slice('data:'.length)));
};

let nextId = 1;
const post = (body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) =>
  fetch(mcpUrl(), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });

/** An `initialize`-era session (MCP 2025-06-18), as most clients still speak it. */
const connect = async () => {
  const response = await post({
    jsonrpc: '2.0',
    id: nextId++,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-agent', version: '1' },
    },
  });
  const [initialized] = await messages(response);
  const sessionId = response.headers.get('mcp-session-id');
  const headers: Record<string, string> = {
    'mcp-protocol-version': '2025-06-18',
    ...(sessionId === null ? {} : { 'mcp-session-id': sessionId }),
  };
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, headers);
  const request = async (method: string, params: unknown) => {
    const [message] = await messages(
      await post({ jsonrpc: '2.0', id: nextId++, method, params }, headers),
    );
    return message;
  };
  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const message = await request('tools/call', { name, arguments: args });
    expect(message.error).toBeUndefined();
    return (message.result.content as Array<{ type: string; text: string }>)
      .map((part) => part.text)
      .join('\n');
  };
  return { initialized, request, callTool };
};

const get = (path: string) => fetch(`${server.url}${path}`).then((response) => response.status);

/** The SSE frames of an open `events/stream` response, read until `until` returns true. */
const sse = (response: Response) => {
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const frames: Array<any> = [];
  let buffer = '';
  const read = async (until: (frames: Array<any>) => boolean, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!until(frames)) {
      if (Date.now() > deadline) throw new Error(`Timed out with frames ${JSON.stringify(frames)}`);
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<{ value: undefined; done: false }>((resolve) =>
          setTimeout(() => resolve({ value: undefined, done: false }), 200),
        ),
      ]);
      if (done) break;
      buffer += value ?? '';
      const parts = buffer.split('\n\n');
      buffer = parts.pop() ?? '';
      for (const part of parts) {
        if (part.startsWith('data:')) frames.push(JSON.parse(part.slice('data:'.length)));
      }
    }
    return frames;
  };
  return { read };
};

describe('the MCP server', () => {
  it('announces its tools, its guide and the Events extension', async () => {
    const { initialized, request } = await connect();
    expect(initialized.result.capabilities.extensions).toEqual({
      'io.modelcontextprotocol/events': {},
    });
    expect(initialized.result.instructions).toContain('trace.failed');
    const tools = await request('tools/list', {});
    expect(tools.result.tools.map((tool: { name: string }) => tool.name).toSorted()).toEqual([
      'error_detail',
      'find_errors',
      'get_metrics',
      'inspect_span',
      'inspect_trace',
      'overview',
      'search_logs',
      'search_traces',
    ]);
    expect(
      tools.result.tools.every(
        (tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint,
      ),
    ).toBe(true);
  });

  it('finds the failed trace, reads it as a tree with its cause, and groups its errors', async () => {
    expect(await get('/orders/42')).toBe(500);
    expect(await get('/pay')).toBe(500);
    expect(await get('/ok')).toBe(200);
    const { callTool } = await connect();

    const failed = await callTool('search_traces', { status: 'failure', span_name: 'Orders.get' });
    const traceId = /^([0-9a-f]{32}) · /m.exec(failed)?.[1];
    expect(failed).toContain('failed in Orders.get: OrderNotFound');
    expect(traceId).toBeDefined();

    const tree = await callTool('inspect_trace', { trace_id: traceId });
    expect(tree).toContain('GET /orders/:id');
    expect(tree).toMatch(/◇ Orders\.get {2}✗ ERROR \[error OrderNotFound\]/);
    expect(tree).toContain('WARN order lookup is slow');
    // The cause, where the failure started.
    expect(tree).toMatch(/OrderNotFound[\s\S]*id/);

    const errors = await callTool('find_errors');
    expect(errors).toMatch(/· error OrderNotFound in Orders\.get · 1×/);
    expect(errors).toMatch(/· defect in Payments\.charge · 1×/);
    const fingerprint = /^([0-9a-f]{8}) · defect in Payments\.charge/m.exec(errors)?.[1];
    const detail = await callTool('error_detail', { fingerprint });
    // A defect's cause has its stack trace: where it broke, without Node's own frames.
    expect(detail).toMatch(/card processor exploded[\s\S]*at .*Mcp\.test\.ts/);
    expect(detail).not.toMatch(/at .*node:/);

    const payId = /^([0-9a-f]{32}) · .* · GET \/pay /m.exec(
      await callTool('search_traces', { span_name: 'Payments.charge' }),
    )?.[1];
    const payTree = await callTool('inspect_trace', { trace_id: payId });
    // Printed once, where it started; the log of it points there.
    expect(payTree.split('card processor exploded')).toHaveLength(2);
    expect(payTree).toContain(
      'ERROR payment failed (cause: the failure of Payments.charge, above)',
    );

    const spanId = /◇ Orders\.get .* span=([0-9a-f]+)/.exec(tree)?.[1];
    const span = await callTool('inspect_span', { trace_id: traceId, span_id: spanId });
    expect(span).toContain('failure: error OrderNotFound');

    const overview = await callTool('overview');
    expect(overview).toContain('Warning: this telemetry is kept in memory only');
    expect(overview).toMatch(/Orders\.get · internal · 1 · 1 ·/);
  });

  it('finds the logs written outside any span: an error printed in the console', async () => {
    await server.runtime.runPromise(Effect.logError('worker lost its database connection'));
    const { callTool } = await connect();
    const logs = await callTool('search_logs', { min_level: 'ERROR', search: 'database' });
    expect(logs).toContain('ERROR worker lost its database connection · outside any span');
    expect(await callTool('find_errors')).toMatch(
      /· log in outside any span · 1×[\s\S]*ERROR worker lost its database connection/,
    );
  });

  it('reads the metrics', async () => {
    const { callTool } = await connect();
    expect(await callTool('get_metrics', { search: 'orders' })).toMatch(
      /orders_served \(counter\) = [1-9]\d* · Orders answered/,
    );
  });

  it('keeps its own requests out of the telemetry it answers about', async () => {
    const { callTool } = await connect();
    expect(await callTool('search_traces', { span_name: '/mcp' })).toBe('No traces match.');
  });
});

describe('MCP Events', () => {
  /** MCP 2026-07-28: stateless, the method in a header and the client in `_meta`. */
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'test-agent', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {
      extensions: { 'io.modelcontextprotocol/events': {} },
    },
  };
  const eventsRequest = (method: string, params: Record<string, unknown>, signal?: AbortSignal) =>
    post(
      { jsonrpc: '2.0', id: nextId++, method, params: { ...params, _meta: meta } },
      {
        'mcp-protocol-version': '2026-07-28',
        'mcp-method': method,
        ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
      },
      signal,
    );

  it('are advertised by server/discover and listed by events/list', async () => {
    const [discovered] = await messages(
      await post(
        { jsonrpc: '2.0', id: nextId++, method: 'server/discover', params: { _meta: meta } },
        { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' },
      ),
    );
    expect(discovered.result.capabilities.extensions).toHaveProperty(
      'io.modelcontextprotocol/events',
    );
    const [list] = await messages(await eventsRequest('events/list', {}));
    expect(list.result.events.map((event: { name: string }) => event.name)).toEqual([
      'trace.failed',
      'log.written',
      'trace.completed',
    ]);
    expect(list.result.events[0].delivery).toEqual(['push', 'poll']);
    expect(list.result.events[0].inputSchema.properties).toHaveProperty('error_tag');
  });

  it('wake a subscriber with the whole failed trace and its cause, pushed as it ends', async () => {
    const abort = new AbortController();
    const response = await eventsRequest(
      'events/stream',
      { name: 'trace.failed', arguments: { error_tag: 'RefundRefused' }, cursor: null },
      abort.signal,
    );
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const stream = sse(response);
    const first = await stream.read((frames) => frames.length >= 1);
    expect(first[0]).toMatchObject({
      method: 'notifications/events/active',
      params: { truncated: false, heartbeatMs: 15_000 },
    });

    // The other failure does not match error_tag: only the refund arrives.
    await get('/reserve');
    await get('/refund');
    const frames = await stream.read((frames) =>
      frames.some((frame) => frame.method === 'notifications/events/event'),
    );
    abort.abort();
    const events = frames.filter((frame) => frame.method === 'notifications/events/event');
    expect(events).toHaveLength(1);
    const event = events[0].params;
    expect(event.name).toBe('trace.failed');
    expect(event._meta['io.modelcontextprotocol/subscriptionId']).toBeDefined();
    expect(event.data.failures).toEqual([
      expect.objectContaining({ span: 'Refunds.create', kind: 'error', tag: 'RefundRefused' }),
    ]);
    expect(event.data.tree).toContain('GET /refund');
    expect(event.data.tree).toMatch(/◇ Refunds\.create {2}✗ ERROR \[error RefundRefused\]/);
  });

  it('send the same failure again within 30 seconds only once', async () => {
    const poll = async (cursor: string | null) => {
      const [answer] = await messages(
        await eventsRequest('events/poll', {
          name: 'trace.failed',
          arguments: { span_name: 'Inventory.reserve' },
          cursor,
        }),
      );
      return answer.result;
    };
    // Reserved once by the test above: within the window, these three are only counted.
    const start = await poll(null);
    await get('/reserve');
    await get('/reserve');
    await get('/reserve');
    const after = await poll(start.cursor);
    expect(after).toMatchObject({ events: [], truncated: false, hasMore: false });
  });

  it('deliver logs written outside any span', async () => {
    const [start] = await messages(
      await eventsRequest('events/poll', {
        name: 'log.written',
        arguments: { search: 'disk' },
        cursor: null,
      }),
    );
    await server.runtime.runPromise(Effect.logError('disk full'));
    const [poll] = await messages(
      await eventsRequest('events/poll', {
        name: 'log.written',
        arguments: { search: 'disk' },
        cursor: start.result.cursor,
      }),
    );
    expect(poll.result.events).toEqual([
      expect.objectContaining({
        name: 'log.written',
        data: expect.objectContaining({
          level: 'ERROR',
          message: 'disk full',
          outside_any_span: true,
        }),
      }),
    ]);
  });

  it('tell a client back from a restart that events may be missing', async () => {
    const [poll] = await messages(
      await eventsRequest('events/poll', { name: 'trace.failed', cursor: 'deadbeef-12' }),
    );
    expect(poll.result).toMatchObject({ events: [], truncated: true, hasMore: false });
  });

  it('refuse what they do not offer, with the SEP-3415 errors', async () => {
    const [unknown] = await messages(await eventsRequest('events/poll', { name: 'nope' }));
    expect(unknown.error).toMatchObject({ code: -32023, data: { kind: 'event' } });
    const [invalid] = await messages(
      await eventsRequest('events/poll', { name: 'log.written', arguments: { min_level: 'LOUD' } }),
    );
    expect(invalid.error.code).toBe(-32602);
    const [webhook] = await messages(
      await eventsRequest('events/subscribe', { name: 'trace.failed', delivery: {} }),
    );
    expect(webhook.error).toMatchObject({ code: -32026, data: { feature: 'deliveryMode' } });
  });
});
