import { Config, Context, Effect, Exit, Layer, Logger, Option, Tracer } from 'effect';
import { addDashboardRoutes } from './dashboard/server.ts';
import { dashboardAttribute } from './internal/dashboard.ts';
import { delegateKey, optionsForDelegate } from './internal/delegatingSpan.ts';
import { LiveTelemetry } from './internal/liveTelemetryService.ts';
import { memory, TelemetryStore, type TelemetryEntry } from './TelemetryStore.ts';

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

/** What the tracer keeps of each value, before the store sees it. */
interface CaptureLimits {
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
  limits: CaptureLimits,
) => {
  const retained: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [name, value] of attributes) {
    if (count >= limits.attributeLimit) break;
    retained[name] =
      typeof value === 'number' || typeof value === 'boolean'
        ? value
        : formatTelemetryValue(value, limits.valueLengthLimit);
    count += 1;
  }
  return retained;
};

/**
 * Turns spans, logs and events into entries for the store. A trace the dashboard marks as its own
 * is discarded at once: its later entries are never recorded.
 */
class Recorder {
  readonly store: TelemetryStore['Service'];
  readonly limits: CaptureLimits;
  readonly discarded = new Set<string>();

  constructor(store: TelemetryStore['Service'], limits: CaptureLimits) {
    this.store = store;
    this.limits = limits;
  }

  record(entry: TelemetryEntry) {
    if (!this.discarded.has(entry.traceId)) this.store.record(entry);
  }

  discard(traceId: string) {
    if (this.discarded.has(traceId)) return;
    this.store.record({ _tag: 'TraceDiscarded', at: Date.now(), traceId });
    this.discarded.add(traceId);
    // Keep the most recent ones: a set, in insertion order.
    if (this.discarded.size > 10_000) {
      const [oldest] = this.discarded;
      if (oldest !== undefined) this.discarded.delete(oldest);
    }
  }
}

class LiveTelemetrySpanImpl extends Tracer.NativeSpan {
  readonly delegate: Tracer.Span;
  get [delegateKey]() {
    return this.delegate;
  }
  readonly recorder: Recorder;

  constructor(
    options: Parameters<Tracer.Tracer['span']>[0],
    delegate: Tracer.Span,
    recorder: Recorder,
  ) {
    super(options);
    this.delegate = delegate;
    this.recorder = recorder;
    this._traceId = delegate.traceId;
    this._spanId = delegate.spanId;
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    this.delegate.end(endTime, exit);
    this.recorder.record({
      _tag: 'SpanEnded',
      at: Date.now(),
      traceId: this.traceId,
      spanId: this.spanId,
      attributes: retainAttributes(this.delegate.attributes, this.recorder.limits),
      durationMs: Number(endTime - this.startTime) / 1_000_000,
      status: Exit.isSuccess(exit) ? 'success' : 'failure',
    });
  }

  override attribute(key: string, value: unknown) {
    super.attribute(key, value);
    this.delegate.attribute(key, value);
    if (key === dashboardAttribute && value === true) {
      this.recorder.discard(this.traceId);
      return;
    }
    this.recorder.record({
      _tag: 'SpanAttribute',
      at: Date.now(),
      traceId: this.traceId,
      spanId: this.spanId,
      key,
      value:
        typeof value === 'number' || typeof value === 'boolean'
          ? value
          : formatTelemetryValue(value, this.recorder.limits.valueLengthLimit),
    });
  }

  override event(name: string, startTime: bigint, attributes: Record<string, unknown> = {}) {
    super.event(name, startTime, attributes);
    this.delegate.event(name, startTime, attributes);
    this.recorder.record({
      _tag: 'SpanEvent',
      at: Date.now(),
      traceId: this.traceId,
      spanId: this.spanId,
      name,
      attributes: retainAttributes(Object.entries(attributes), this.recorder.limits),
    });
  }

  override addLinks(...args: Parameters<Tracer.Span['addLinks']>) {
    super.addLinks(...args);
    this.delegate.addLinks(...args);
  }
}

const makeLiveTelemetryTracer = (delegate: Tracer.Tracer, recorder: Recorder): Tracer.Tracer =>
  Tracer.make({
    span(options) {
      const span = delegate.span(optionsForDelegate(options));
      const parentSpanId = Option.isSome(options.parent) ? options.parent.value.spanId : undefined;
      recorder.record({
        _tag: 'SpanStarted',
        at: Date.now(),
        traceId: span.traceId,
        spanId: span.spanId,
        ...(parentSpanId === undefined ? {} : { parentSpanId }),
        name: options.name,
        kind: options.kind,
        attributes: retainAttributes(span.attributes, recorder.limits),
      });
      return new LiveTelemetrySpanImpl(options, span, recorder);
    },
    context: delegate.context,
  });

const makeLiveTelemetryLogger = (recorder: Recorder) =>
  Logger.make((options) => {
    const span = options.fiber.cache.span;
    if (span === undefined) return;
    const { valueLengthLimit } = recorder.limits;
    const structured = Logger.formatStructured.log(options);
    const messages = Array.isArray(structured.message) ? structured.message : [structured.message];
    recorder.record({
      _tag: 'LogWritten',
      at: options.date.getTime(),
      traceId: span.traceId,
      spanId: span.spanId,
      level: structured.level,
      message: formatTelemetryValue(
        messages.map((message) => formatTelemetryValue(message, valueLengthLimit)).join(' '),
        valueLengthLimit,
      ),
      ...(structured.cause === undefined
        ? {}
        : { cause: formatTelemetryValue(structured.cause, valueLengthLimit) }),
      annotations: Object.fromEntries(
        Object.entries(
          retainAttributes(Object.entries(structured.annotations), recorder.limits),
        ).map(([name, value]) => [name, String(value)]),
      ),
    });
  });

/**
 * Records every span, log and span event of the runtime into the `TelemetryStore` you provide, and
 * reads it back for the dashboard (`LiveTelemetry`). Values are shortened to
 * `EFFECT_DEBUG_VALUE_LENGTH_LIMIT` characters and `EFFECT_DEBUG_ATTRIBUTE_LIMIT` attributes per
 * span before the store sees them.
 */
export const makeLiveTelemetryLayer = <E, R>(store: Layer.Layer<TelemetryStore, E, R>) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const limits: CaptureLimits = {
        attributeLimit: Math.max(
          0,
          yield* Config.Number('EFFECT_DEBUG_ATTRIBUTE_LIMIT').pipe(Config.withDefault(64)),
        ),
        valueLengthLimit: Math.max(
          1,
          yield* Config.Number('EFFECT_DEBUG_VALUE_LENGTH_LIMIT').pipe(Config.withDefault(4_000)),
        ),
      };
      const telemetryStore = yield* TelemetryStore;
      const delegate = yield* Effect.tracer;
      const currentLoggers = yield* Logger.CurrentLoggers;
      const recorder = new Recorder(telemetryStore, limits);
      const loggers = new Set(currentLoggers);
      loggers.add(makeLiveTelemetryLogger(recorder));
      return Context.empty().pipe(
        Context.add(LiveTelemetry, { snapshot: telemetryStore.snapshot }),
        Context.add(Tracer.Tracer, makeLiveTelemetryTracer(delegate, recorder)),
        Context.add(Logger.CurrentLoggers, loggers),
      );
    }),
  ).pipe(Layer.provide(store));

/** `makeLiveTelemetryLayer(TelemetryStore.memory)`: everything kept in memory. */
export const LiveTelemetryLayer = makeLiveTelemetryLayer(memory);

export interface LiveTelemetryHttpOptions {
  /** Where the dashboard is served; its JSON snapshot is at `${path}/api/snapshot.json`. */
  readonly path?: `/${string}`;
}

/**
 * Adds the live telemetry dashboard (`path`, default `/_debug/telemetry`) to the `HttpRouter`: the
 * page, its modules (the dashboard's own and `effect`'s, from the installed
 * copy), its read-only JSON snapshot (`${path}/api/snapshot.json`) and the static service graph
 * (`${path}/api/service-graph.json`, from the file `EFFECT_DEBUG_SERVICE_GRAPH`, or `null`).
 * Requires `LiveTelemetry`, `FileSystem` and `Path`.
 */
export const makeLiveTelemetryHttpLayer = ({
  path = '/_debug/telemetry',
}: LiveTelemetryHttpOptions = {}) => Layer.effectDiscard(addDashboardRoutes({ path }));

/** `makeLiveTelemetryHttpLayer()`: the dashboard at `/_debug/telemetry`. */
export const LiveTelemetryHttpLayer = makeLiveTelemetryHttpLayer();
