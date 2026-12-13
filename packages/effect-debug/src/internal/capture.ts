/**
 * The one tracer and logger behind the terminal trees and the dashboard. It turns every span, span
 * event and log of the runtime into a `TelemetryEntry` and hands it to each subscribed sink: the
 * pretty logger renders the entries, the live telemetry layer stores them. Installed once per
 * runtime, whichever of the two layers is built first; the other one subscribes to it.
 */
import {
  Cause,
  Config,
  Context,
  Effect,
  Exit,
  Formatter,
  Layer,
  Logger,
  Option,
  Predicate,
  Tracer,
} from 'effect';
import type * as Scope from 'effect/Scope';
import type { TelemetryEntry, TelemetryValue } from '../TelemetryStore.ts';
import { dashboardAttribute } from './dashboard.ts';
import type { SpanFailure } from './liveTelemetryService.ts';
import { decisionAttribute } from './tailSampling.ts';

export type Sink = (entry: TelemetryEntry) => void;

export class Capture extends Context.Service<
  Capture,
  {
    /**
     * Receives every entry from now on, until the scope closes. A sink that `replacesConsole`
     * (the pretty logger) prints the logs itself: meanwhile, Effect's default console logger only
     * prints the logs outside any span, with Effect's pretty logger.
     */
    readonly subscribe: (
      sink: Sink,
      options?: { readonly replacesConsole?: boolean },
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()('@slayers/effect-debug/Capture') {}

/** What the capture keeps of each value, before any sink sees it. */
interface CaptureSettings {
  readonly attributeLimit: number;
  readonly valueLengthLimit: number;
  readonly dashboardTraces: boolean;
}

const formatValue = (value: unknown, limit: number): string => {
  const formatted =
    typeof value === 'string'
      ? value
      : value instanceof Error
        ? `${value.name}: ${value.message}`
        : Formatter.format(value);
  return formatted.length <= limit ? formatted : `${formatted.slice(0, limit)}…`;
};

/** A stack frame inside Node itself (`node:internal/…`, `node:diagnostics_channel`…): it says nothing about the program. */
const nodeInternalFrame = /^\s*at (?:.*\()?node:[\w/.-]+:\d+:\d+\)?$/;

/** A cause as text, without Node's internal stack frames, shortened to `limit`. */
const formatCause = (cause: string, limit: number) =>
  formatValue(
    cause
      .split('\n')
      .filter((line) => !nodeInternalFrame.test(line))
      .join('\n'),
    limit,
  );

const valueOf = (value: unknown, settings: CaptureSettings): TelemetryValue =>
  typeof value === 'number' || typeof value === 'boolean'
    ? value
    : formatValue(value, settings.valueLengthLimit);

const retainAttributes = (
  attributes: Iterable<readonly [string, unknown]>,
  settings: CaptureSettings,
) => {
  const retained: Record<string, TelemetryValue> = {};
  let count = 0;
  for (const [name, value] of attributes) {
    if (count >= settings.attributeLimit) break;
    retained[name] = valueOf(value, settings);
    count += 1;
  }
  return retained;
};

/**
 * Hands entries to the sinks. A trace the dashboard marks as its own is discarded at once (unless
 * `EFFECT_DEBUG_DASHBOARD_TRACES`): the sinks get a `TraceDiscarded`, and never its later entries.
 */
class Hub {
  readonly sinks = new Set<Sink>();
  readonly settings: CaptureSettings;
  readonly discarded = new Set<string>();
  /** Subscribed sinks that print the logs themselves. */
  consoleReplacements = 0;

  constructor(settings: CaptureSettings) {
    this.settings = settings;
  }

  emit(entry: TelemetryEntry) {
    if (entry.traceId !== undefined && this.discarded.has(entry.traceId)) return;
    for (const sink of this.sinks) sink(entry);
  }

  discard(traceId: string) {
    if (this.settings.dashboardTraces || this.discarded.has(traceId)) return;
    this.emit({ _tag: 'TraceDiscarded', at: Date.now(), traceId });
    this.discarded.add(traceId);
    // Keep the most recent ones: a set, in insertion order.
    if (this.discarded.size > 10_000) {
      const [oldest] = this.discarded;
      if (oldest !== undefined) this.discarded.delete(oldest);
    }
  }
}

const failureOf = (cause: Cause.Cause<unknown>, settings: CaptureSettings): SpanFailure => {
  const pretty = formatCause(Cause.pretty(cause), settings.valueLengthLimit);
  if (Cause.hasDies(cause)) return { kind: 'defect', cause: pretty };
  const error = Cause.findErrorOption(cause);
  if (Option.isNone(error)) return { kind: 'interruption' };
  const tag = Predicate.hasProperty(error.value, '_tag') ? error.value._tag : undefined;
  return typeof tag === 'string'
    ? { kind: 'error', tag, cause: pretty }
    : { kind: 'error', cause: pretty };
};

/** Effect's `Logger.tracerLogger` mirrors each log as a span event: the log is captured already. */
const isMirroredLog = (attributes: Record<string, unknown>) =>
  'effect.logLevel' in attributes && 'effect.fiberId' in attributes;

class CapturedSpan extends Tracer.NativeSpan {
  readonly delegate: Tracer.Span;
  readonly hub: Hub;

  constructor(options: Parameters<Tracer.Tracer['span']>[0], delegate: Tracer.Span, hub: Hub) {
    super(options);
    this.delegate = delegate;
    this.hub = hub;
    this._traceId = delegate.traceId;
    this._spanId = delegate.spanId;
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    this.delegate.end(endTime, exit);
    const attributes = retainAttributes(this.delegate.attributes, this.hub.settings);
    // Past the attribute limit too: the store follows it.
    const decision = this.delegate.attributes.get(decisionAttribute);
    if (typeof decision === 'string') attributes[decisionAttribute] = decision;
    this.hub.emit({
      _tag: 'SpanEnded',
      at: Date.now(),
      traceId: this.traceId,
      spanId: this.spanId,
      attributes,
      durationMs: Number(endTime - this.startTime) / 1_000_000,
      ...(Exit.isSuccess(exit)
        ? { status: 'success' }
        : { status: 'failure', failure: failureOf(exit.cause, this.hub.settings) }),
    });
  }

  override attribute(key: string, value: unknown) {
    super.attribute(key, value);
    this.delegate.attribute(key, value);
    if (key === dashboardAttribute && value === true) this.hub.discard(this.traceId);
    this.hub.emit({
      _tag: 'SpanAttribute',
      at: Date.now(),
      traceId: this.traceId,
      spanId: this.spanId,
      key,
      value: valueOf(value, this.hub.settings),
    });
  }

  override event(name: string, startTime: bigint, attributes: Record<string, unknown> = {}) {
    super.event(name, startTime, attributes);
    this.delegate.event(name, startTime, attributes);
    if (isMirroredLog(attributes)) return;
    this.hub.emit({
      _tag: 'SpanEvent',
      at: Date.now(),
      traceId: this.traceId,
      spanId: this.spanId,
      name,
      attributes: retainAttributes(Object.entries(attributes), this.hub.settings),
    });
  }

  override addLinks(...args: Parameters<Tracer.Span['addLinks']>) {
    super.addLinks(...args);
    this.delegate.addLinks(...args);
  }
}

const makeTracer = (delegate: Tracer.Tracer, hub: Hub): Tracer.Tracer =>
  Tracer.make({
    span(options) {
      const span = delegate.span({
        ...options,
        // The decorated tracer gets its own span as the parent, not our wrapper.
        parent: Option.map(options.parent, (parent) =>
          parent instanceof CapturedSpan ? parent.delegate : parent,
        ),
      });
      const parentSpanId = Option.isSome(options.parent) ? options.parent.value.spanId : undefined;
      hub.emit({
        _tag: 'SpanStarted',
        at: Date.now(),
        traceId: span.traceId,
        spanId: span.spanId,
        ...(parentSpanId === undefined ? {} : { parentSpanId }),
        name: options.name,
        kind: options.kind,
        attributes: retainAttributes(span.attributes, hub.settings),
      });
      return new CapturedSpan(options, span, hub);
    },
    context: delegate.context,
  });

/** Every log, inside a span or not: a log outside any span has no trace. */
const makeLogger = (hub: Hub) =>
  Logger.make((options) => {
    const span = options.fiber.cache.span;
    const { settings } = hub;
    const structured = Logger.formatStructured.log(options);
    const messages = Array.isArray(structured.message) ? structured.message : [structured.message];
    const annotations: Record<string, string> = {};
    for (const [name, value] of Object.entries(
      retainAttributes(Object.entries(structured.annotations), settings),
    )) {
      annotations[name] = String(value);
    }
    for (const [name, value] of Object.entries(structured.spans)) {
      annotations[name] = `${value}ms`;
    }
    hub.emit({
      _tag: 'LogWritten',
      at: options.date.getTime(),
      ...(span === undefined ? {} : { traceId: span.traceId, spanId: span.spanId }),
      level: structured.level,
      message: formatValue(
        messages.map((message) => formatValue(message, settings.valueLengthLimit)).join(' '),
        settings.valueLengthLimit,
      ),
      ...(structured.cause === undefined
        ? {}
        : {
            cause: formatCause(
              typeof structured.cause === 'string'
                ? structured.cause
                : formatValue(structured.cause, Number.POSITIVE_INFINITY),
              settings.valueLengthLimit,
            ),
          }),
      annotations,
    });
  });

const spanlessLogger = Logger.consolePretty();

/**
 * Stands in for Effect's default console logger: prints like it, unless a sink prints the logs
 * itself. Then only the logs outside any span are printed, by Effect's pretty logger.
 */
const makeConsoleLogger = (hub: Hub) =>
  Logger.make((options) => {
    if (hub.consoleReplacements === 0) Logger.defaultLogger.log(options);
    else if (options.fiber.cache.span === undefined) spanlessLogger.log(options);
  });

/**
 * The capture: its tracer decorates the current one, its logger joins the current ones, and a
 * console logger takes the place of Effect's default one. Built once per layer build (layers are
 * memoized), and not at all where a capture is already provided. Values are shortened to
 * `EFFECT_DEBUG_VALUE_LENGTH_LIMIT` characters and `EFFECT_DEBUG_ATTRIBUTE_LIMIT` attributes per
 * span before any sink sees them.
 */
export const CaptureLayer = Layer.effectContext(
  Effect.gen(function* () {
    const existing = yield* Effect.serviceOption(Capture);
    if (Option.isSome(existing)) return Context.make(Capture, existing.value);
    const hub = new Hub({
      attributeLimit: Math.max(
        0,
        yield* Config.Number('EFFECT_DEBUG_ATTRIBUTE_LIMIT').pipe(Config.withDefault(64)),
      ),
      valueLengthLimit: Math.max(
        1,
        yield* Config.Number('EFFECT_DEBUG_VALUE_LENGTH_LIMIT').pipe(Config.withDefault(4_000)),
      ),
      // The dashboard polls every 750ms: its requests stay out of the telemetry unless asked for.
      dashboardTraces: yield* Config.Boolean('EFFECT_DEBUG_DASHBOARD_TRACES').pipe(
        Config.withDefault(false),
      ),
    });
    const capture: Capture['Service'] = {
      subscribe: (sink, options) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            hub.sinks.add(sink);
            if (options?.replacesConsole) hub.consoleReplacements += 1;
          }),
          () =>
            Effect.sync(() => {
              hub.sinks.delete(sink);
              if (options?.replacesConsole) hub.consoleReplacements -= 1;
            }),
        ),
    };
    const loggers = new Set(yield* Logger.CurrentLoggers);
    if (loggers.delete(Logger.defaultLogger)) loggers.add(makeConsoleLogger(hub));
    loggers.add(makeLogger(hub));
    return Context.make(Capture, capture).pipe(
      Context.add(Tracer.Tracer, makeTracer(yield* Effect.tracer, hub)),
      Context.add(Logger.CurrentLoggers, loggers),
    );
  }),
);

/** The capture, with `sink` subscribed to it for as long as the layer lives. */
export const captureInto = <E, R>(
  sink: Effect.Effect<Sink, E, R>,
  options?: { readonly replacesConsole?: boolean },
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const capture = yield* Capture;
      yield* capture.subscribe(yield* sink, options);
    }),
  ).pipe(Layer.provideMerge(CaptureLayer));
