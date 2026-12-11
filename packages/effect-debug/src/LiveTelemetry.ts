import { Config, Context, Duration, Effect, Exit, Layer, Logger, Option, Tracer } from 'effect';
import { addDashboardRoutes } from './dashboard/server.ts';
import { dashboardAttribute } from './internal/dashboard.ts';
import {
  LiveTelemetry,
  type LiveTelemetryEvent,
  type LiveTelemetryLog,
  type LiveTelemetrySnapshot,
  type LiveTelemetryTrace,
} from './internal/liveTelemetryService.ts';
import { delegateKey, optionsForDelegate } from './internal/delegatingSpan.ts';

export { LiveTelemetry };

export type {
  LiveTelemetryCall,
  LiveTelemetryEvent,
  LiveTelemetryLog,
  LiveTelemetryOperation,
  LiveTelemetrySnapshot,
  LiveTelemetrySpan,
  LiveTelemetryTrace,
} from './internal/liveTelemetryService.ts';

interface MutableLiveTelemetrySpan {
  phase: 'start' | 'end';
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  attributes: Record<string, string | number | boolean>;
  readonly startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status?: 'success' | 'failure';
  readonly logs: Array<LiveTelemetryLog>;
  readonly events: Array<LiveTelemetryEvent>;
}

interface MutableLiveTelemetryTrace {
  readonly traceId: string;
  readonly spans: Map<string, MutableLiveTelemetrySpan>;
  rootSpanId: string;
  startedAt: number;
  updatedAt: number;
  retainedEntries: number;
}

export interface LiveTelemetryRetention {
  readonly historyLimit: number;
  readonly completedTraceTtlMs: number;
  readonly activeTraceLimit: number;
  readonly activeTraceTtlMs: number;
  readonly traceEntryLimit: number;
  readonly attributeLimit: number;
  readonly valueLengthLimit: number;
  readonly operationLimit: number;
}

const formatTelemetryValue = (value: unknown, limit: number): string => {
  let formatted: string;
  if (typeof value === 'string') formatted = value;
  else if (value instanceof Error) formatted = `${value.name}: ${value.message}`;
  else {
    try {
      formatted = JSON.stringify(value) ?? String(value);
    } catch {
      formatted = String(value);
    }
  }
  return formatted.length <= limit ? formatted : `${formatted.slice(0, limit)}…`;
};

const retainAttributes = (
  attributes: Iterable<readonly [string, unknown]>,
  retention: LiveTelemetryRetention,
) => {
  const retained: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [name, value] of attributes) {
    if (count >= retention.attributeLimit) break;
    retained[name] =
      typeof value === 'number' || typeof value === 'boolean'
        ? value
        : formatTelemetryValue(value, retention.valueLengthLimit);
    count += 1;
  }
  return retained;
};

const serializeLiveTrace = (trace: MutableLiveTelemetryTrace, now: number): LiveTelemetryTrace => {
  const spans = [...trace.spans.values()].toSorted(
    (left, right) => left.startedAt - right.startedAt,
  );
  const root = trace.spans.get(trace.rootSpanId) ?? spans[0];
  const endedAt = root?.endedAt ?? now;
  const urlPath = root?.attributes['url.path'];
  return {
    traceId: trace.traceId,
    rootSpanId: root?.spanId ?? '',
    name:
      root &&
      (root.kind === 'server' || root.kind === 'client') &&
      typeof urlPath === 'string' &&
      !root.name.includes(urlPath)
        ? `${root.name} ${urlPath}`
        : (root?.name ?? 'Unknown trace'),
    status:
      root?.status ?? (spans.some((span) => span.status === 'failure') ? 'failure' : 'running'),
    startedAt: root?.startedAt ?? trace.startedAt,
    endedAt,
    durationMs: root?.durationMs ?? Math.max(0, endedAt - trace.startedAt),
    spans,
  };
};

/** Polling the dashboard must not fill the dashboard. */
const isDashboardTrace = (trace: LiveTelemetryTrace) => {
  const root = trace.spans.find((span) => span.spanId === trace.rootSpanId);
  return root?.attributes[dashboardAttribute] === true;
};

/** `GET` alone says nothing: a server span is named after the route it matched, when it did. */
const operationName = (span: MutableLiveTelemetrySpan) => {
  const route = span.attributes['http.route'];
  return span.kind === 'server' && typeof route === 'string' && !span.name.includes(route)
    ? `${span.name} ${route}`
    : span.name;
};

const makeLiveTelemetryStore = (retention: LiveTelemetryRetention) => {
  const activeTraces = new Map<string, MutableLiveTelemetryTrace>();
  const completedTraces: Array<{
    readonly retainedAt: number;
    readonly trace: LiveTelemetryTrace;
  }> = [];
  const operations = new Map<
    string,
    {
      name: string;
      kind: string;
      calls: number;
      failures: number;
      totalDurationMs: number;
      lastSeenAt: number;
    }
  >();
  const calls = new Map<string, { from: string; to: string; calls: number }>();

  const recordOperation = (
    trace: MutableLiveTelemetryTrace,
    span: MutableLiveTelemetrySpan,
    now: number,
  ) => {
    if (trace.spans.get(trace.rootSpanId)?.attributes[dashboardAttribute] === true) return;
    const name = operationName(span);
    let operation = operations.get(name);
    if (operation === undefined) {
      if (operations.size >= retention.operationLimit) return;
      operation = {
        name,
        kind: span.kind,
        calls: 0,
        failures: 0,
        totalDurationMs: 0,
        lastSeenAt: now,
      };
      operations.set(name, operation);
    }
    operation.calls += 1;
    if (span.status === 'failure') operation.failures += 1;
    operation.totalDurationMs += span.durationMs ?? 0;
    operation.lastSeenAt = now;

    const parent = span.parentSpanId === undefined ? undefined : trace.spans.get(span.parentSpanId);
    if (parent === undefined) return;
    const from = operationName(parent);
    const key = JSON.stringify([from, name]);
    const call = calls.get(key);
    if (call !== undefined) call.calls += 1;
    else if (calls.size < retention.operationLimit * 4) {
      calls.set(key, { from, to: name, calls: 1 });
    }
  };

  const prune = (now: number) => {
    for (const [traceId, trace] of activeTraces) {
      if (now - trace.updatedAt > retention.activeTraceTtlMs) activeTraces.delete(traceId);
    }
    while (activeTraces.size > retention.activeTraceLimit) {
      const oldest = [...activeTraces.values()].toSorted(
        (left, right) => left.updatedAt - right.updatedAt,
      )[0];
      if (!oldest) break;
      activeTraces.delete(oldest.traceId);
    }
    while (
      completedTraces.length > 0 &&
      now - (completedTraces.at(-1)?.retainedAt ?? now) > retention.completedTraceTtlMs
    ) {
      completedTraces.pop();
    }
    completedTraces.splice(retention.historyLimit);
  };

  return {
    startSpan(input: Omit<MutableLiveTelemetrySpan, 'logs' | 'events'>) {
      const now = Date.now();
      prune(now);
      let trace = activeTraces.get(input.traceId);
      if (!trace) {
        if (retention.activeTraceLimit === 0) return;
        trace = {
          traceId: input.traceId,
          spans: new Map(),
          rootSpanId: input.spanId,
          startedAt: input.startedAt,
          updatedAt: now,
          retainedEntries: 0,
        };
        activeTraces.set(input.traceId, trace);
      }
      if (trace.retainedEntries >= retention.traceEntryLimit) return;
      if (input.parentSpanId === undefined || !trace.spans.has(input.parentSpanId)) {
        trace.rootSpanId = input.spanId;
      }
      trace.spans.set(input.spanId, { ...input, logs: [], events: [] });
      trace.startedAt = Math.min(trace.startedAt, input.startedAt);
      trace.updatedAt = now;
      trace.retainedEntries += 1;
    },
    attribute(traceId: string, spanId: string, name: string, value: unknown) {
      const trace = activeTraces.get(traceId);
      const span = trace?.spans.get(spanId);
      if (
        !trace ||
        !span ||
        (!(name in span.attributes) &&
          Object.keys(span.attributes).length >= retention.attributeLimit)
      )
        return;
      span.attributes[name] =
        typeof value === 'number' || typeof value === 'boolean'
          ? value
          : formatTelemetryValue(value, retention.valueLengthLimit);
      trace.updatedAt = Date.now();
    },
    event(
      traceId: string,
      spanId: string,
      name: string,
      attributes: Readonly<Record<string, unknown>>,
    ) {
      const trace = activeTraces.get(traceId);
      const span = trace?.spans.get(spanId);
      if (!trace || !span || trace.retainedEntries >= retention.traceEntryLimit) return;
      span.events.push({
        id: `${spanId}:event:${span.events.length}`,
        timestamp: Date.now(),
        name,
        attributes: retainAttributes(Object.entries(attributes), retention),
      });
      trace.updatedAt = Date.now();
      trace.retainedEntries += 1;
    },
    log(traceId: string, spanId: string, input: Omit<LiveTelemetryLog, 'id'>) {
      const trace = activeTraces.get(traceId);
      const span = trace?.spans.get(spanId);
      if (!trace || !span || trace.retainedEntries >= retention.traceEntryLimit) return;
      span.logs.push({ ...input, id: `${spanId}:log:${span.logs.length}` });
      trace.updatedAt = Date.now();
      trace.retainedEntries += 1;
    },
    endSpan(
      traceId: string,
      spanId: string,
      input: Pick<MutableLiveTelemetrySpan, 'attributes' | 'endedAt' | 'durationMs' | 'status'>,
    ) {
      const now = Date.now();
      const trace = activeTraces.get(traceId);
      const span = trace?.spans.get(spanId);
      if (!trace || !span) return;
      Object.assign(span, input, { phase: 'end' as const });
      trace.updatedAt = now;
      recordOperation(trace, span, now);
      if (trace.rootSpanId !== spanId) return;

      activeTraces.delete(traceId);
      const completed = serializeLiveTrace(trace, now);
      if (retention.historyLimit > 0 && !isDashboardTrace(completed)) {
        completedTraces.unshift({ retainedAt: now, trace: completed });
      }
      prune(now);
    },
    snapshot(): LiveTelemetrySnapshot {
      const now = Date.now();
      prune(now);
      return {
        generatedAt: new Date(now).toISOString(),
        activeTraces: [...activeTraces.values()]
          .map((trace) => serializeLiveTrace(trace, now))
          .filter((trace) => !isDashboardTrace(trace)),
        completedTraces: completedTraces.map(({ trace }) => trace),
        operations: Array.from(operations.values(), (operation) => Object.assign({}, operation)),
        calls: Array.from(calls.values(), (call) => Object.assign({}, call)),
      };
    },
  };
};

type LiveTelemetryStore = ReturnType<typeof makeLiveTelemetryStore>;

class LiveTelemetrySpanImpl extends Tracer.NativeSpan {
  readonly delegate: Tracer.Span;
  get [delegateKey]() {
    return this.delegate;
  }
  readonly store: LiveTelemetryStore;
  readonly retention: LiveTelemetryRetention;
  readonly startedAt: number;

  constructor(
    options: Parameters<Tracer.Tracer['span']>[0],
    delegate: Tracer.Span,
    store: LiveTelemetryStore,
    retention: LiveTelemetryRetention,
    startedAt: number,
  ) {
    super(options);
    this.delegate = delegate;
    this.store = store;
    this.retention = retention;
    this.startedAt = startedAt;
    this._traceId = delegate.traceId;
    this._spanId = delegate.spanId;
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    this.delegate.end(endTime, exit);
    const durationMs = Number(endTime - this.startTime) / 1_000_000;
    this.store.endSpan(this.traceId, this.spanId, {
      attributes: retainAttributes(this.delegate.attributes, this.retention),
      endedAt: this.startedAt + durationMs,
      durationMs,
      status: Exit.isSuccess(exit) ? 'success' : 'failure',
    });
  }

  override attribute(key: string, value: unknown) {
    super.attribute(key, value);
    this.delegate.attribute(key, value);
    this.store.attribute(this.traceId, this.spanId, key, value);
  }

  override event(name: string, startTime: bigint, attributes: Record<string, unknown> = {}) {
    super.event(name, startTime, attributes);
    this.delegate.event(name, startTime, attributes);
    this.store.event(this.traceId, this.spanId, name, attributes);
  }

  override addLinks(...args: Parameters<Tracer.Span['addLinks']>) {
    super.addLinks(...args);
    this.delegate.addLinks(...args);
  }
}

const makeLiveTelemetryTracer = (
  delegate: Tracer.Tracer,
  store: LiveTelemetryStore,
  retention: LiveTelemetryRetention,
): Tracer.Tracer =>
  Tracer.make({
    span(options) {
      const span = delegate.span(optionsForDelegate(options));
      const startedAt = Date.now();
      const parentSpanId = Option.isSome(options.parent) ? options.parent.value.spanId : undefined;
      store.startSpan({
        phase: 'start',
        name: options.name,
        traceId: span.traceId,
        spanId: span.spanId,
        ...(parentSpanId === undefined ? {} : { parentSpanId }),
        kind: options.kind,
        attributes: retainAttributes(span.attributes, retention),
        startedAt,
      });
      return new LiveTelemetrySpanImpl(options, span, store, retention, startedAt);
    },
    context: delegate.context,
  });

const makeLiveTelemetryLogger = (store: LiveTelemetryStore, retention: LiveTelemetryRetention) =>
  Logger.make((options) => {
    const span = options.fiber.cache.span;
    if (span === undefined) return;
    const structured = Logger.formatStructured.log(options);
    const messages = Array.isArray(structured.message) ? structured.message : [structured.message];
    store.log(span.traceId, span.spanId, {
      timestamp: options.date.getTime(),
      level: structured.level,
      message: formatTelemetryValue(
        messages
          .map((message) => formatTelemetryValue(message, retention.valueLengthLimit))
          .join(' '),
        retention.valueLengthLimit,
      ),
      ...(structured.cause === undefined
        ? {}
        : { cause: formatTelemetryValue(structured.cause, retention.valueLengthLimit) }),
      annotations: Object.fromEntries(
        Object.entries(retainAttributes(Object.entries(structured.annotations), retention)).map(
          ([name, value]) => [name, String(value)],
        ),
      ),
    });
  });

/**
 * Instruments the runtime exclusively for the live interfaces. All retention is
 * bounded by EFFECT_DEBUG_TRACE_LIMIT, EFFECT_DEBUG_COMPLETED_TRACE_TTL,
 * EFFECT_DEBUG_ACTIVE_TRACE_LIMIT, EFFECT_DEBUG_ACTIVE_TRACE_TTL,
 * EFFECT_DEBUG_TRACE_ENTRY_LIMIT, EFFECT_DEBUG_ATTRIBUTE_LIMIT,
 * EFFECT_DEBUG_VALUE_LENGTH_LIMIT and EFFECT_DEBUG_OPERATION_LIMIT.
 */
export const LiveTelemetryLayer = Layer.unwrap(
  Effect.gen(function* () {
    const nodeEnv = yield* Config.String('NODE_ENV').pipe(Config.withDefault('development'));
    const enabled = yield* Config.Boolean('EFFECT_LIVE_TELEMETRY').pipe(Config.withDefault(true));
    if (nodeEnv !== 'development' || !enabled) {
      return Layer.succeed(LiveTelemetry)({
        snapshot: () => ({
          generatedAt: new Date().toISOString(),
          activeTraces: [],
          completedTraces: [],
          operations: [],
          calls: [],
        }),
      });
    }

    const retention: LiveTelemetryRetention = {
      historyLimit: Math.max(
        0,
        yield* Config.Number('EFFECT_DEBUG_TRACE_LIMIT').pipe(Config.withDefault(200)),
      ),
      completedTraceTtlMs: Duration.toMillis(
        yield* Config.Duration('EFFECT_DEBUG_COMPLETED_TRACE_TTL').pipe(
          Config.withDefault(Duration.minutes(30)),
        ),
      ),
      activeTraceLimit: Math.max(
        0,
        yield* Config.Number('EFFECT_DEBUG_ACTIVE_TRACE_LIMIT').pipe(Config.withDefault(1_000)),
      ),
      activeTraceTtlMs: Duration.toMillis(
        yield* Config.Duration('EFFECT_DEBUG_ACTIVE_TRACE_TTL').pipe(
          Config.withDefault(Duration.minutes(5)),
        ),
      ),
      traceEntryLimit: Math.max(
        1,
        yield* Config.Number('EFFECT_DEBUG_TRACE_ENTRY_LIMIT').pipe(Config.withDefault(5_000)),
      ),
      attributeLimit: Math.max(
        0,
        yield* Config.Number('EFFECT_DEBUG_ATTRIBUTE_LIMIT').pipe(Config.withDefault(64)),
      ),
      valueLengthLimit: Math.max(
        1,
        yield* Config.Number('EFFECT_DEBUG_VALUE_LENGTH_LIMIT').pipe(Config.withDefault(4_000)),
      ),
      operationLimit: Math.max(
        0,
        yield* Config.Number('EFFECT_DEBUG_OPERATION_LIMIT').pipe(Config.withDefault(1_000)),
      ),
    };

    return Layer.effectContext(
      Effect.gen(function* () {
        const delegate = yield* Effect.tracer;
        const currentLoggers = yield* Logger.CurrentLoggers;
        const store = makeLiveTelemetryStore(retention);
        const loggers = new Set(currentLoggers);
        loggers.add(makeLiveTelemetryLogger(store, retention));
        return Context.empty().pipe(
          Context.add(LiveTelemetry, store),
          Context.add(Tracer.Tracer, makeLiveTelemetryTracer(delegate, store, retention)),
          Context.add(Logger.CurrentLoggers, loggers),
        );
      }),
    );
  }),
);

export interface LiveTelemetryHttpOptions {
  /** Where the dashboard is served; its JSON snapshot is at `${path}/api/snapshot.json`. */
  readonly path?: `/${string}`;
}

/**
 * Adds the live telemetry dashboard (`path`, default `/_debug/telemetry`) to the `HttpRouter`, in
 * development only: the page, its modules (the dashboard's own and `effect`'s, from the installed
 * copy), its read-only JSON snapshot (`${path}/api/snapshot.json`) and the static service graph
 * (`${path}/api/service-graph.json`, from the file `EFFECT_DEBUG_SERVICE_GRAPH`, or `null`).
 * Requires `LiveTelemetry`, `FileSystem` and `Path`.
 */
export const makeLiveTelemetryHttpLayer = ({
  path = '/_debug/telemetry',
}: LiveTelemetryHttpOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const nodeEnv = yield* Config.String('NODE_ENV').pipe(Config.withDefault('development'));
      const enabled = yield* Config.Boolean('EFFECT_LIVE_TELEMETRY').pipe(Config.withDefault(true));
      return nodeEnv === 'development' && enabled
        ? Layer.effectDiscard(addDashboardRoutes({ path }))
        : Layer.empty;
    }),
  );

/** `makeLiveTelemetryHttpLayer()`: the dashboard at `/_debug/telemetry`. */
export const LiveTelemetryHttpLayer = makeLiveTelemetryHttpLayer();
