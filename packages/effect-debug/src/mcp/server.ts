/**
 * The MCP server: tools that search what the telemetry store kept (traces, logs, errors grouped,
 * metrics), and MCP Events (SEP-3415) that wake an agent when the program fails. Served on the same
 * debug server as the dashboard, at `/mcp`, in Streamable HTTP.
 *
 * Effect's `McpServer` answers the protocol and the tools. It does not know the Events methods, so a
 * router middleware answers `events/*` on the same URL before the request reaches it.
 */
// `effect/ai` (McpServer, Tool) is unstable: this module follows it, whatever Effect changes.
// @effect-diagnostics unstableApiUsage:off
import { Effect, Layer, Metric, Option, References, Schema, Stream } from 'effect';
import { McpProtocol, McpServer, Tool, Toolkit } from 'effect/ai';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { LiveTelemetry, type LiveTelemetrySnapshot } from '../internal/liveTelemetryService.ts';
import {
  eventDescriptors,
  isEventName,
  type StreamItem,
  type Subscription,
  TelemetryEvents,
} from './events.ts';
import {
  errorDetail,
  findErrors,
  findTrace,
  inspectSpan,
  logLevels,
  overview,
  persistenceWarning,
  renderTrace,
  searchLogs,
  searchTraces,
} from './query.ts';

const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';

const sinceParameter = Schema.optional(
  Schema.String.check(Schema.isPattern(/^\d+(s|m|h|d)$/)).annotate({
    description:
      "How far back: '30s', '15m', '6h', '7d'. Default: everything still retained (since the program started, unless the store is persistent).",
  }),
);
const limitParameter = Schema.optional(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })).annotate({
    description: 'Results per page, 1 to 200. Default 20.',
  }),
);
const offsetParameter = Schema.optional(
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: 'Results to skip: the offset a previous page gave.',
  }),
);
const traceId = Schema.String.annotate({ description: 'The trace id: 32 hex characters.' });

const tool = <const Name extends string, Parameters extends Schema.Struct.Fields>(
  name: Name,
  description: string,
  parameters: Parameters,
) =>
  Tool.make(name, { description, parameters: Schema.Struct(parameters), success: Schema.String })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false)
    .annotate(Tool.OpenWorld, false);

export const DebugToolkit = Toolkit.make(
  tool(
    'overview',
    "Start here. The program's health: traces (failed, running), each operation's calls, failures and p50/p95 durations, the error groups and the latest failed traces.",
    { since: sinceParameter },
  ),
  tool(
    'search_traces',
    'Traces, newest first, one line each: id, start, status, duration, name, and the failure that ended it. Every filter is optional and they combine.',
    {
      since: sinceParameter,
      status: Schema.optional(Schema.Literals(['running', 'success', 'failure'])),
      span_name: Schema.optional(Schema.String).annotate({
        description:
          "A span name, or part of one, in the trace (case-insensitive): 'Orders.get', 'POST /orders'.",
      }),
      error_tag: Schema.optional(Schema.String).annotate({
        description: "A span failed with this error _tag: 'OrderNotFound'.",
      }),
      min_duration_ms: Schema.optional(Schema.Finite),
      max_duration_ms: Schema.optional(Schema.Finite),
      attribute_key: Schema.optional(Schema.String).annotate({
        description: "A span has this attribute: 'http.route', 'user.id'.",
      }),
      attribute_value: Schema.optional(Schema.String).annotate({
        description: 'With attribute_key: the attribute has this value.',
      }),
      text: Schema.optional(Schema.String).annotate({
        description: 'Text anywhere in the trace: ids, span names, attribute values, logs, causes.',
      }),
      limit: limitParameter,
      offset: offsetParameter,
    },
  ),
  tool(
    'inspect_trace',
    'One trace as a tree: every span with its outcome, duration, id and attributes, the logs and events in the order they happened, and the cause (with its stack trace) where a failure started.',
    {
      trace_id: traceId,
      errors_only: Schema.optional(Schema.Boolean).annotate({
        description: 'Only the failed spans and their ancestors, with their warnings and errors.',
      }),
      max_spans: Schema.optional(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2_000 })),
      ),
    },
  ),
  tool(
    'inspect_span',
    'One span in full: every attribute, log, event, and its failure with the cause.',
    { trace_id: traceId, span_id: Schema.String },
  ),
  tool(
    'search_logs',
    'Logs, newest first, those written outside any span included (an error printed in the console). Every filter is optional and they combine.',
    {
      since: sinceParameter,
      min_level: Schema.optional(Schema.Literals(logLevels)),
      search: Schema.optional(Schema.String).annotate({
        description: 'Text in the message or the cause (case-insensitive).',
      }),
      trace_id: Schema.optional(Schema.String),
      span_id: Schema.optional(Schema.String),
      annotation_key: Schema.optional(Schema.String),
      annotation_value: Schema.optional(Schema.String),
      limit: limitParameter,
      offset: offsetParameter,
    },
  ),
  tool(
    'find_errors',
    'The errors, grouped: failed spans by kind (an expected error, a defect), error _tag and the span they started in, and error logs outside a failed trace by message. Each group has a fingerprint, a count, when it was first and last seen, and sample traces.',
    { since: sinceParameter, limit: limitParameter },
  ),
  tool(
    'error_detail',
    'One error group by fingerprint: its full cause with the stack trace, and its latest trace, failed spans only.',
    { fingerprint: Schema.String },
  ),
  tool(
    'get_metrics',
    "The program's Effect metrics as they are now: counters, gauges, histograms, summaries and frequencies, with their attributes.",
    {
      search: Schema.optional(Schema.String).annotate({
        description: 'Text in the metric name or description (case-insensitive).',
      }),
    },
  ),
);

const pageOf = (limit: number | undefined, offset: number | undefined) => ({
  limit: limit ?? 20,
  offset: offset ?? 0,
});

const formatMetric = (metric: Metric.Metric.Snapshot) => {
  const attributes =
    metric.attributes === undefined || Object.keys(metric.attributes).length === 0
      ? ''
      : ` {${Object.entries(metric.attributes)
          .map(([key, value]) => `${key}=${String(value)}`)
          .join(' ')}}`;
  const head = `${metric.id} (${metric.type.toLowerCase()})${attributes}`;
  const description = metric.description === undefined ? '' : ` · ${metric.description}`;
  switch (metric.type) {
    case 'Counter':
      return `${head} = ${String(metric.state.count)}${description}`;
    case 'Gauge':
      return `${head} = ${String(metric.state.value)}${description}`;
    case 'Frequency':
      return `${head}: ${[...metric.state.occurrences]
        .toSorted(([, left], [, right]) => right - left)
        .slice(0, 20)
        .map(([key, count]) => `${key}=${count}`)
        .join(' ')}${description}`;
    case 'Histogram':
    case 'Summary': {
      const { count, min, max, sum } = metric.state;
      const quantiles =
        metric.type === 'Summary'
          ? ` ${metric.state.quantiles
              .map(([quantile, value]) => `p${Math.round(quantile * 100)}=${value ?? '-'}`)
              .join(' ')}`
          : '';
      return `${head}: count=${count} min=${min} max=${max} avg=${count === 0 ? 0 : sum / count}${quantiles}${description}`;
    }
  }
};

const ToolkitHandlers = DebugToolkit.toLayer(
  Effect.gen(function* () {
    const telemetry = yield* LiveTelemetry;
    /**
     * Each answer reads the store's snapshot, with the tracer off: a store that reads a database
     * must not add the agent's questions to the telemetry it answers about.
     */
    const answer = (read: (snapshot: LiveTelemetrySnapshot, now: number) => string) =>
      telemetry.snapshot.pipe(
        Effect.map((snapshot) => read(snapshot, Date.now())),
        Effect.catchTag('TelemetryStoreError', (error) =>
          Effect.succeed(`The telemetry store cannot answer: ${String(error.cause)}`),
        ),
        Effect.withTracerEnabled(false),
      );
    return DebugToolkit.of({
      overview: ({ since }) =>
        answer((snapshot, now) =>
          overview(snapshot, { since, persistent: telemetry.persistent, now }),
        ),
      search_traces: ({ limit, offset, ...filter }) =>
        answer((snapshot, now) => searchTraces(snapshot, filter, pageOf(limit, offset), now)),
      inspect_trace: ({ trace_id, errors_only, max_spans }) =>
        answer((snapshot) => {
          const trace = findTrace(snapshot, trace_id);
          if (trace !== undefined)
            return renderTrace(trace, { errorsOnly: errors_only, maxSpans: max_spans });
          return `No trace ${trace_id}: it was never recorded, or is gone.${
            telemetry.persistent ? '' : ` ${persistenceWarning}`
          }`;
        }),
      inspect_span: ({ trace_id, span_id }) =>
        answer((snapshot) => inspectSpan(snapshot, trace_id, span_id)),
      search_logs: ({ limit, offset, ...filter }) =>
        answer((snapshot, now) => searchLogs(snapshot, filter, pageOf(limit, offset), now)),
      find_errors: ({ since, limit }) =>
        answer((snapshot, now) => findErrors(snapshot, since, limit ?? 20, now)),
      error_detail: ({ fingerprint }) =>
        answer((snapshot, now) => errorDetail(snapshot, fingerprint, now)),
      get_metrics: ({ search }) =>
        Effect.map(Metric.snapshot, (metrics) => {
          const found = metrics.filter(
            (metric) =>
              search === undefined ||
              `${metric.id} ${metric.description ?? ''}`
                .toLowerCase()
                .includes(search.toLowerCase()),
          );
          return found.length === 0
            ? 'No metrics match.'
            : found.map(formatMetric).toSorted().join('\n');
        }),
    });
  }),
);

export const instructions = `Telemetry of this Effect program, recorded as it runs: traces (spans with their attributes, logs, events and failures), logs (those outside any span too), error groups and metrics.

- Start with overview, then search_traces, find_errors or search_logs, and read one trace with inspect_trace (errors_only for a big one).
- A failure says its kind: error (expected, in the error channel, with its _tag), defect (a die or a throw) or interruption. inspect_trace prints the cause with its stack trace in the span where it started.
- To be told when the program fails instead of asking, subscribe to the MCP events: trace.failed (a span failed, with its tree and cause), log.written (a WARN, ERROR or FATAL log) or trace.completed (with min_duration_ms: slow requests).
- Trace and span ids are those of the program's tracer: the same as in your OpenTelemetry backend, if it exports.`;

/** JSON-RPC as the Events methods use it. */
const RpcRequest = Schema.Struct({
  jsonrpc: Schema.Literal('2.0'),
  id: Schema.Union([Schema.String, Schema.Finite]),
  method: Schema.String,
  params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeRpcRequest = Schema.decodeUnknownOption(Schema.fromJsonString(RpcRequest));

const SubscriptionParams = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optional(Schema.Unknown),
  cursor: Schema.optional(Schema.NullOr(Schema.String)),
  maxAgeMs: Schema.optional(Schema.Finite),
  maxEvents: Schema.optional(Schema.Finite),
  heartbeatMs: Schema.optional(Schema.Finite),
});
const decodeSubscriptionParams = Schema.decodeUnknownOption(SubscriptionParams);

/** The SEP-3415 error codes. */
const codes = {
  methodNotFound: -32601,
  invalidParams: -32602,
  headerMismatch: -32020,
  notFound: -32023,
  unsupported: -32026,
} as const;

const rpcError = (
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
  status = 200,
) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } },
    { status },
  );

const rpcResult = (id: string | number, result: Record<string, unknown>) =>
  HttpServerResponse.jsonUnsafe({
    jsonrpc: '2.0',
    id,
    result: { resultType: 'complete', ...result },
  });

/** The heartbeat a stream gets: the client's suggestion, within 5 to 60 seconds. */
const heartbeatOf = (suggested: number | undefined) =>
  Math.min(60_000, Math.max(5_000, suggested ?? 15_000));

/**
 * Answers `events/*` on the MCP endpoint; lets everything else through to `McpServer`. The method
 * is in the `Mcp-Method` header (MCP 2026-07-28), or in the body (earlier revisions): the body is
 * read once, and `McpServer` reads the same bytes after.
 */
const eventsMiddleware = (mcpPath: string) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      // Taken where the layer is built: the router serving the requests may not hold it.
      const events = yield* TelemetryEvents;
      yield* router.addGlobalMiddleware((app) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (new URL(request.url, 'http://mcp').pathname !== mcpPath) return yield* app;
          if (request.method !== 'POST') return yield* app;
          const headerMethod = request.headers['mcp-method'];
          if (headerMethod !== undefined && !headerMethod.startsWith('events/')) return yield* app;
          const body = yield* Effect.orElseSucceed(request.text, () => '');
          const rpc = decodeRpcRequest(body);
          if (Option.isNone(rpc) || !rpc.value.method.startsWith('events/')) return yield* app;
          return yield* answerEvents(rpc.value, request.headers['mcp-name']).pipe(
            Effect.provideService(TelemetryEvents, events),
          );
        }),
      );
    }),
  );

const answerEvents = Effect.fnUntraced(function* (
  rpc: typeof RpcRequest.Type,
  nameHeader: string | undefined,
) {
  const events = yield* TelemetryEvents;
  const { id, method } = rpc;
  if (method === 'events/list') return rpcResult(id, { events: eventDescriptors });
  if (method === 'events/subscribe' || method === 'events/unsubscribe') {
    return rpcError(id, codes.unsupported, 'Webhook delivery is not offered: use push or poll.', {
      feature: 'deliveryMode',
      value: 'webhook',
    });
  }
  if (method !== 'events/poll' && method !== 'events/stream') {
    return rpcError(id, codes.methodNotFound, `Method not found: ${method}`);
  }
  const params = decodeSubscriptionParams(rpc.params ?? {});
  if (Option.isNone(params)) {
    return rpcError(id, codes.invalidParams, 'Expected { name, arguments?, cursor? }.');
  }
  const { name } = params.value;
  if (nameHeader !== undefined && nameHeader !== name) {
    return rpcError(
      id,
      codes.headerMismatch,
      'Mcp-Name does not match params.name.',
      undefined,
      400,
    );
  }
  if (!isEventName(name)) {
    return rpcError(id, codes.notFound, `No event ${name}: events/list lists them.`, {
      kind: 'event',
    });
  }
  const subscribed = yield* Effect.result(events.subscribe(name, params.value.arguments));
  if (subscribed._tag === 'Failure') {
    return rpcError(id, codes.invalidParams, subscribed.failure.message);
  }
  const subscription: Subscription = subscribed.success;
  const cursor = params.value.cursor ?? null;
  if (method === 'events/poll') {
    return rpcResult(id, {
      ...events.poll({
        subscription,
        cursor,
        maxAgeMs: params.value.maxAgeMs,
        maxEvents: params.value.maxEvents,
      }),
      nextPollMs: 2_000,
    });
  }
  const heartbeatMs = heartbeatOf(params.value.heartbeatMs);
  const meta = { 'io.modelcontextprotocol/subscriptionId': id };
  const frame = (notification: string, payload: Record<string, unknown>) =>
    `data: ${JSON.stringify({ jsonrpc: '2.0', method: notification, params: { ...payload, _meta: meta } })}\n\n`;
  const items = events.stream({ subscription, cursor, maxAgeMs: params.value.maxAgeMs }).pipe(
    Stream.map((item: StreamItem) =>
      item._tag === 'Active'
        ? frame('notifications/events/active', {
            cursor: item.cursor,
            truncated: item.truncated,
            heartbeatMs,
          })
        : frame('notifications/events/event', { ...item.occurrence }),
    ),
  );
  const heartbeats = Stream.tick(heartbeatMs).pipe(
    Stream.drop(1),
    Stream.map(() => frame('notifications/events/heartbeat', { cursor: events.cursor() })),
  );
  return HttpServerResponse.stream(Stream.merge(items, heartbeats).pipe(Stream.encodeText), {
    contentType: 'text/event-stream',
    headers: { 'cache-control': 'no-cache', 'x-accel-buffering': 'no' },
  });
});

/**
 * The MCP server at `path`: the tools, the guide as a resource, and the Events methods. Requires
 * `LiveTelemetry`, `TelemetryEvents` and an `HttpRouter`.
 */
export const makeMcpLayer = (path: `/${string}`) =>
  Layer.mergeAll(
    McpServer.layerHttp({
      name: '@slayers/effect-debug',
      version: '0.1.0',
      path,
      instructions,
      protocols: [
        McpProtocol.v2026_07_28,
        McpProtocol.v2025_11_25,
        McpProtocol.v2025_06_18,
        McpProtocol.v2025_03_26,
      ],
      extensions: { [EVENTS_EXTENSION]: {} },
      registrations: Layer.mergeAll(
        McpServer.toolkit(DebugToolkit).pipe(Layer.provide(ToolkitHandlers)),
        McpServer.resource({
          uri: 'effect-debug://guide',
          name: 'guide',
          description: 'How to read this program: what each tool and event is for.',
          mimeType: 'text/markdown',
          content: Effect.succeed(instructions),
        }),
      ),
    }).pipe(
      // Its own spans (its notifications, the tools' reads) stay out of the telemetry it serves.
      Layer.provide(Layer.succeed(References.TracerEnabled)(false)),
    ),
    eventsMiddleware(path),
  );
