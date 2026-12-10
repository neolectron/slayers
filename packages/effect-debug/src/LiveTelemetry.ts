import { Config, Context, Duration, Effect, Exit, Layer, Logger, Option, Tracer } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/http';
import { dashboardAttribute } from './internal/dashboard.ts';
import { delegateKey, optionsForDelegate } from './internal/delegatingSpan.ts';

export interface LiveTelemetryLog {
  readonly id: string;
  readonly timestamp: number;
  readonly level: string;
  readonly message: string;
  readonly cause?: string;
  readonly annotations: Readonly<Record<string, string>>;
}

export interface LiveTelemetryEvent {
  readonly id: string;
  readonly timestamp: number;
  readonly name: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface LiveTelemetrySpan {
  readonly phase: 'start' | 'end';
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly durationMs?: number;
  readonly status?: 'success' | 'failure';
  readonly logs: ReadonlyArray<LiveTelemetryLog>;
  readonly events: ReadonlyArray<LiveTelemetryEvent>;
}

export interface LiveTelemetryTrace {
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly name: string;
  readonly status: 'running' | 'success' | 'failure';
  readonly startedAt: number;
  readonly endedAt: number;
  readonly durationMs: number;
  readonly spans: ReadonlyArray<LiveTelemetrySpan>;
}

export interface LiveTelemetrySnapshot {
  readonly generatedAt: string;
  readonly activeTraces: ReadonlyArray<LiveTelemetryTrace>;
  readonly completedTraces: ReadonlyArray<LiveTelemetryTrace>;
}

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

const makeLiveTelemetryStore = (retention: LiveTelemetryRetention) => {
  const activeTraces = new Map<string, MutableLiveTelemetryTrace>();
  const completedTraces: Array<{
    readonly retainedAt: number;
    readonly trace: LiveTelemetryTrace;
  }> = [];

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
      };
    },
  };
};

/** Reads what the live telemetry layer retained: running traces and recently completed ones. */
export class LiveTelemetry extends Context.Service<
  LiveTelemetry,
  { readonly snapshot: () => LiveTelemetrySnapshot }
>()('@slayers/effect-debug/LiveTelemetry') {}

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
 * EFFECT_DEBUG_TRACE_ENTRY_LIMIT, EFFECT_DEBUG_ATTRIBUTE_LIMIT, and
 * EFFECT_DEBUG_VALUE_LENGTH_LIMIT.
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

const liveTelemetryDocument = (snapshotPath: string) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Effect live telemetry</title>
    <style>
      :root { color-scheme: dark; font-family: Inter, ui-sans-serif, system-ui, sans-serif; background: #080b12; color: #e7e9ee; }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; background: radial-gradient(circle at top, #16213a 0, #080b12 42rem); }
      main { width: min(1100px, calc(100% - 2rem)); margin: 0 auto; padding: 2rem 0 5rem; }
      header { display: flex; align-items: end; justify-content: space-between; gap: 1rem; margin-bottom: 1.5rem; }
      h1 { margin: 0; font-size: clamp(1.6rem, 4vw, 2.5rem); letter-spacing: -0.04em; }
      .subtitle, .meta, .empty { color: #9298a8; }
      .subtitle { margin: .35rem 0 0; }
      .badge { display: inline-flex; gap: .45rem; align-items: center; border: 1px solid #293148; border-radius: 999px; padding: .45rem .7rem; background: #101522; font: 600 .75rem ui-monospace, monospace; }
      .pulse { width: .5rem; height: .5rem; border-radius: 50%; background: #62d99f; box-shadow: 0 0 0 .25rem #62d99f20; }
      #error { display: none; margin-bottom: 1rem; padding: .8rem 1rem; border: 1px solid #7d3340; border-radius: .75rem; background: #321720; color: #ffb6c1; }
      section { display: grid; gap: .75rem; }
      h2 { margin: 1.5rem 0 .15rem; font-size: .75rem; text-transform: uppercase; letter-spacing: .16em; color: #8f9ab8; }
      details { overflow: hidden; border: 1px solid #252c3d; border-radius: .85rem; background: #0e131eeb; box-shadow: 0 12px 30px #0003; }
      details[open] { border-color: #38435f; }
      summary { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: .75rem; cursor: pointer; padding: .85rem 1rem; list-style: none; }
      summary::-webkit-details-marker { display: none; }
      .status { width: .65rem; height: .65rem; border-radius: 50%; background: #e5b552; }
      .success { background: #62d99f; }
      .failure { background: #ff667d; }
      .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 650 .88rem ui-monospace, SFMono-Regular, Consolas, monospace; }
      .meta { font: .73rem ui-monospace, SFMono-Regular, Consolas, monospace; }
      pre { overflow: auto; margin: 0; padding: 1rem; border-top: 1px solid #252c3d; background: #090d15; color: #cbd4e7; font: .76rem/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; tab-size: 2; }
      .empty { padding: 1rem; border: 1px dashed #30384d; border-radius: .85rem; text-align: center; }
      @media (max-width: 620px) { header { align-items: start; flex-direction: column; } summary { grid-template-columns: auto 1fr; } summary .meta { grid-column: 2; } }
    </style>
  </head>
  <body>
    <main>
      <header>
        <div><h1>Effect live telemetry</h1><p class="subtitle">Recent spans, logs, events, and failures from this runtime.</p></div>
        <div class="badge"><span class="pulse"></span><span id="connection">connecting</span></div>
      </header>
      <div id="error"></div>
      <h2>Running</h2><section id="active"></section>
      <h2>Completed</h2><section id="completed"></section>
    </main>
    <script>
      const active = document.querySelector('#active');
      const completed = document.querySelector('#completed');
      const connection = document.querySelector('#connection');
      const error = document.querySelector('#error');
      let firstRender = true;

      const duration = (value) => value === undefined ? 'running' : value < 10 ? value.toFixed(1) + 'ms' : Math.round(value) + 'ms';
      const timestamp = (value) => new Date(value).toLocaleTimeString();
      const statusSymbol = (value) => value === 'success' ? '✓' : value === 'failure' ? '✗' : '…';
      const spanTree = (trace) => {
        if (trace.rendered) return trace.rendered;
        const byParent = new Map();
        for (const span of trace.spans) {
          const key = span.parentSpanId || '';
          byParent.set(key, [...(byParent.get(key) || []), span]);
        }
        const lines = [];
        const visit = (span, depth) => {
          lines.push('  '.repeat(depth) + (depth === 0 ? '◆ ' : '◇ ') + span.name + '  ' + statusSymbol(span.status) + ' ' + duration(span.durationMs));
          for (const log of span.logs) lines.push('  '.repeat(depth + 1) + '● ' + log.level.padEnd(5) + ' ' + log.message + (log.cause ? '\\n' + log.cause : ''));
          for (const event of span.events) lines.push('  '.repeat(depth + 1) + '↳ EVENT ' + event.name + ' ' + JSON.stringify(event.attributes));
          for (const child of byParent.get(span.spanId) || []) visit(child, depth + 1);
        };
        const root = trace.spans.find((span) => span.spanId === trace.rootSpanId);
        if (root) visit(root, 0);
        return lines.join('\\n');
      };
      const card = (trace, open) => {
        const details = document.createElement('details');
        details.open = open;
        const summary = document.createElement('summary');
        const dot = document.createElement('span');
        dot.className = 'status ' + trace.status;
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = trace.name;
        const meta = document.createElement('span');
        meta.className = 'meta';
        meta.textContent = duration(trace.durationMs) + ' · ' + timestamp(trace.startedAt);
        const tree = document.createElement('pre');
        tree.textContent = spanTree(trace);
        summary.append(dot, name, meta);
        details.append(summary, tree);
        return details;
      };
      const renderGroup = (element, traces, open) => {
        const snapshot = JSON.stringify(traces);
        if (element.dataset.snapshot === snapshot) return;
        const openIds = new Set([...element.querySelectorAll('details[open]')].map((item) => item.dataset.traceId));
        element.replaceChildren();
        element.dataset.snapshot = snapshot;
        if (traces.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'empty';
          empty.textContent = 'No traces yet.';
          element.append(empty);
          return;
        }
        for (const [index, trace] of traces.entries()) {
          const item = card(trace, open(index) || openIds.has(trace.traceId));
          item.dataset.traceId = trace.traceId;
          element.append(item);
        }
      };
      const refresh = async () => {
        try {
          const response = await fetch(${JSON.stringify(snapshotPath)}, { cache: 'no-store' });
          if (!response.ok) throw new Error('Telemetry endpoint returned ' + response.status);
          const snapshot = await response.json();
          renderGroup(active, snapshot.activeTraces, () => true);
          renderGroup(completed, snapshot.completedTraces, (index) => firstRender && index === 0);
          firstRender = false;
          connection.textContent = snapshot.activeTraces.length + ' running · updated ' + new Date(snapshot.generatedAt).toLocaleTimeString();
          error.style.display = 'none';
        } catch (cause) {
          connection.textContent = 'disconnected';
          error.textContent = cause instanceof Error ? cause.message : String(cause);
          error.style.display = 'block';
        }
      };
      refresh();
      setInterval(refresh, 750);
    </script>
  </body>
</html>`;

export interface LiveTelemetryHttpOptions {
  /** Where the dashboard is served; its JSON snapshot is served at `${path}.json`. */
  readonly path?: `/${string}`;
}

const makeLiveTelemetryRoutes = (path: `/${string}`) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const telemetry = yield* LiveTelemetry;
      const markDashboard = Effect.annotateCurrentSpan(dashboardAttribute, true);

      yield* router.add(
        'GET',
        path,
        markDashboard.pipe(
          Effect.as(
            HttpServerResponse.html(liveTelemetryDocument(`${path}.json`)).pipe(
              HttpServerResponse.setHeaders({
                'cache-control': 'no-store',
                'content-security-policy':
                  "default-src 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
              }),
            ),
          ),
        ),
      );
      yield* router.add(
        'GET',
        `${path}.json`,
        markDashboard.pipe(
          Effect.andThen(
            Effect.sync(() =>
              HttpServerResponse.jsonUnsafe(telemetry.snapshot(), {
                headers: { 'cache-control': 'no-store' },
              }),
            ),
          ),
        ),
      );
    }),
  );

/**
 * Adds the live telemetry dashboard (`path`, default `/_debug/telemetry`) and its read-only
 * JSON snapshot (`${path}.json`) to the `HttpRouter`, in development only. Requires `LiveTelemetry`.
 */
export const makeLiveTelemetryHttpLayer = ({
  path = '/_debug/telemetry',
}: LiveTelemetryHttpOptions = {}) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const nodeEnv = yield* Config.String('NODE_ENV').pipe(Config.withDefault('development'));
      const enabled = yield* Config.Boolean('EFFECT_LIVE_TELEMETRY').pipe(Config.withDefault(true));
      return nodeEnv === 'development' && enabled ? makeLiveTelemetryRoutes(path) : Layer.empty;
    }),
  );

/** `makeLiveTelemetryHttpLayer()`: the dashboard at `/_debug/telemetry`. */
export const LiveTelemetryHttpLayer = makeLiveTelemetryHttpLayer();
