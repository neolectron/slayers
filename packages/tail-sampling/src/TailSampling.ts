/**
 * Tail sampling for Effect. `TailSampling.layer` decorates the tracer and the loggers installed
 * before it (an `Otlp` exporter, `Logger.consoleJson`…) so they keep whole traces, chosen on what
 * happened in them:
 *
 * - kept at once, by chance: `EFFECT_SAMPLE_RATE` of the traces, chosen from the trace id, so every
 *   service sampling at the same rate makes the same choice;
 * - kept as soon as one of these happens: a span marked with `TailSampling.keep` runs, a span fails
 *   (a defect, or an error unless `EFFECT_SAMPLE_ERRORS=false`), a span answers a 5xx, an `Error`
 *   or `Fatal` log is written, or the trace runs for `EFFECT_SAMPLE_SLOW`;
 * - dropped when its root span ends with none of those.
 *
 * A kept trace streams: what was held is handed over at once, the rest as it happens. Only the
 * traces not chosen by chance are held, and at most `EFFECT_SAMPLE_SLOW` long.
 */
import {
  Cause,
  Config,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Tracer,
} from 'effect';
import type * as Fiber from 'effect/Fiber';

/** Set on each root span: `keep` or `drop`, what was decided for its trace. */
export const decisionAttribute = 'tail_sampling.decision';

/** Set on each root span: why its trace was kept or dropped. */
export const reasonAttribute = 'tail_sampling.reason';

const markAttribute = 'tail_sampling.mark';

/**
 * Why a trace was kept (`chance` to `shutdown`), or dropped (`healthy`): its root span says it
 * in `tail_sampling.reason`.
 */
export type Reason =
  | 'chance'
  | 'marked'
  | 'defect'
  | 'error'
  | 'server-error'
  | 'error-log'
  | 'slow'
  | 'overflow'
  | 'shutdown'
  | 'healthy';

/**
 * Keeps the trace that runs this effect, whatever happens in it. Pipe it onto the effect that
 * matters, where it is written: `pay.pipe(TailSampling.keep)`.
 */
export const keep = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.andThen(Effect.annotateCurrentSpan(markAttribute, 'keep'), self);

/**
 * Never keeps the trace that runs this effect by chance: `healthCheck.pipe(TailSampling.drop)`. A
 * failure, a 5xx, an error log or a slow run still keeps it. Spans that ended before it ran, in a
 * trace kept by chance, are exported already.
 */
export const drop = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.andThen(Effect.annotateCurrentSpan(markAttribute, 'drop'), self);

// --- The decisions ------------------------------------------------------------------------------

interface Settings {
  readonly rate: number;
  readonly slowMs: number;
  readonly errors: boolean;
  readonly maxHeld: number;
  readonly maxTraces: number;
}

const readSettings = Effect.gen(function* () {
  const rate = yield* Config.Number('EFFECT_SAMPLE_RATE').pipe(Config.withDefault(1));
  const slow = yield* Config.Duration('EFFECT_SAMPLE_SLOW').pipe(
    Config.withDefault(Duration.seconds(1)),
  );
  return {
    rate: Math.min(1, Math.max(0, rate)),
    slowMs: Duration.toMillis(slow),
    errors: yield* Config.Boolean('EFFECT_SAMPLE_ERRORS').pipe(Config.withDefault(true)),
    maxHeld: Math.max(
      1,
      yield* Config.Number('EFFECT_SAMPLE_MAX_HELD').pipe(Config.withDefault(512)),
    ),
    maxTraces: Math.max(
      1,
      yield* Config.Number('EFFECT_SAMPLE_MAX_TRACES').pipe(Config.withDefault(10_000)),
    ),
  } satisfies Settings;
});

/**
 * Like OpenTelemetry's trace id ratio sampler (and Effect's `OtlpTracer`): a trace is chosen when
 * the last 56 bits of its id reach `(1 - rate) * 2^56`, so every process decides alike.
 */
const chosen = (traceId: string, rate: number) => {
  if (rate >= 1) return true;
  if (rate <= 0) return false;
  const randomness = Number(`0x${traceId.slice(-14, -1)}`);
  return Number.isNaN(randomness) || randomness >= (1 - rate) * 2 ** 52;
};

interface Trace {
  readonly traceId: string;
  readonly rootSpanId: string;
  /** When it started, in milliseconds since the epoch. */
  readonly since: number;
  /** `live`: kept, everything passes; `pending`: held; `dropped`: everything is thrown away. */
  state: 'live' | 'pending' | 'dropped';
  reason: Reason | undefined;
  /** Span ends and logs waiting for the decision, in the order they happened. */
  held: Array<() => void>;
}

class Sampler {
  readonly settings: Settings;
  /** Traces whose root is still running, oldest first. */
  readonly open = new Map<string, Trace>();
  /** Traces whose root ended: their late spans and logs follow the decision. */
  readonly ended = new Map<string, Trace>();

  constructor(settings: Settings) {
    this.settings = settings;
  }

  find(traceId: string) {
    return this.open.get(traceId) ?? this.ended.get(traceId);
  }

  traceOf(traceId: string, spanId: string) {
    const known = this.find(traceId);
    if (known !== undefined) return known;
    const isChosen = chosen(traceId, this.settings.rate);
    const trace: Trace = {
      traceId,
      rootSpanId: spanId,
      since: Date.now(),
      state: isChosen ? 'live' : 'pending',
      reason: isChosen ? 'chance' : undefined,
      held: [],
    };
    this.open.set(traceId, trace);
    if (this.open.size > this.settings.maxTraces) {
      const [oldest] = this.open.values();
      if (oldest !== undefined) {
        this.keep(oldest, 'overflow');
        this.open.delete(oldest.traceId);
      }
    }
    return trace;
  }

  /** Kept: what was held goes out now, the rest as it happens. */
  keep(trace: Trace, reason: Reason) {
    if (trace.state === 'live') {
      // `chance` says least: a reason found later says why it mattered.
      if (trace.reason === 'chance' && reason !== 'chance') trace.reason = reason;
      return;
    }
    if (trace.state === 'dropped') return;
    trace.state = 'live';
    trace.reason = reason;
    const held = trace.held;
    trace.held = [];
    for (const run of held) run();
  }

  /** A `drop` mark: a trace kept by chance only is held again. */
  unchoose(trace: Trace) {
    if (trace.state !== 'live' || trace.reason !== 'chance') return;
    trace.state = 'pending';
    trace.reason = undefined;
  }

  /** Runs `run` now, later, or never, depending on the trace's decision. */
  hold(trace: Trace, run: () => void) {
    if (trace.state === 'live') return run();
    if (trace.state === 'dropped') return;
    trace.held.push(run);
    if (trace.held.length > this.settings.maxHeld) this.keep(trace, 'overflow');
  }

  /** The root ended: decided for good. */
  close(trace: Trace, durationMs: number) {
    if (trace.state === 'pending') {
      if (durationMs >= this.settings.slowMs) this.keep(trace, 'slow');
      else {
        trace.state = 'dropped';
        trace.reason = 'healthy';
        trace.held = [];
      }
    }
    this.open.delete(trace.traceId);
    this.ended.set(trace.traceId, trace);
    if (this.ended.size > this.settings.maxTraces) {
      const [oldest] = this.ended.keys();
      if (oldest !== undefined) this.ended.delete(oldest);
    }
  }

  /** Keeps the traces held for `EFFECT_SAMPLE_SLOW`: none is held longer. */
  sweep(now: number) {
    for (const trace of this.open.values()) {
      if (now - trace.since < this.settings.slowMs) return;
      this.keep(trace, 'slow');
    }
  }
}

const failureOf = (exit: Exit.Exit<unknown, unknown>, errors: boolean): Reason | undefined => {
  if (Exit.isSuccess(exit)) return undefined;
  if (Cause.hasDies(exit.cause)) return 'defect';
  if (errors && Cause.hasFails(exit.cause)) return 'error';
  return undefined;
};

// --- The tracer ---------------------------------------------------------------------------------

/** Wraps the span of the decorated tracer: that span ends, and is exported, once its trace is kept. */
class SampledSpan extends Tracer.NativeSpan {
  readonly delegate: Tracer.Span;
  readonly trace: Trace;
  readonly sampler: Sampler;

  constructor(
    options: Parameters<Tracer.Tracer['span']>[0],
    delegate: Tracer.Span,
    trace: Trace,
    sampler: Sampler,
  ) {
    super(options);
    this.delegate = delegate;
    this.trace = trace;
    this.sampler = sampler;
    this._traceId = delegate.traceId;
    this._spanId = delegate.spanId;
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    const { sampler, trace } = this;
    const failure = failureOf(exit, sampler.settings.errors);
    if (failure !== undefined) sampler.keep(trace, failure);
    if (trace.rootSpanId === this.spanId && sampler.open.get(trace.traceId) === trace) {
      sampler.close(trace, Number(endTime - this.startTime) / 1_000_000);
      // Before `super.end`: an ended span takes no attribute.
      this.attribute(decisionAttribute, trace.state === 'live' ? 'keep' : 'drop');
      this.attribute(reasonAttribute, trace.reason ?? 'healthy');
    }
    super.end(endTime, exit);
    sampler.hold(trace, () => this.delegate.end(endTime, exit));
  }

  override attribute(key: string, value: unknown) {
    super.attribute(key, value);
    this.delegate.attribute(key, value);
    if (key === markAttribute) {
      if (value === 'keep') this.sampler.keep(this.trace, 'marked');
      else if (value === 'drop') this.sampler.unchoose(this.trace);
    } else if (key === 'http.response.status_code' && Number(value) >= 500) {
      this.sampler.keep(this.trace, 'server-error');
    }
  }

  override event(name: string, startTime: bigint, attributes?: Record<string, unknown>) {
    super.event(name, startTime, attributes);
    this.delegate.event(name, startTime, attributes);
  }

  override addLinks(...args: Parameters<Tracer.Span['addLinks']>) {
    super.addLinks(...args);
    this.delegate.addLinks(...args);
  }
}

const makeTracer = (delegate: Tracer.Tracer, sampler: Sampler): Tracer.Tracer =>
  Tracer.make({
    span(options) {
      const span = delegate.span({
        ...options,
        // The decorated tracer gets its own span as the parent, not our wrapper.
        parent: Option.map(options.parent, (parent) =>
          parent instanceof SampledSpan ? parent.delegate : parent,
        ),
      });
      return new SampledSpan(options, span, sampler.traceOf(span.traceId, span.spanId), sampler);
    },
    context: delegate.context,
  });

// --- The loggers --------------------------------------------------------------------------------

/**
 * The fiber as it is now: a logger replayed later reads the annotations, log spans and current
 * span of the moment the log was written, not the fiber's later ones.
 */
const frozen = (fiber: Fiber.Fiber<unknown, unknown>): Fiber.Fiber<unknown, unknown> =>
  Object.create(fiber, {
    context: { value: fiber.context },
    cache: { value: fiber.cache },
  });

/** One logger in front of `loggers`: a log inside a held trace waits with it. */
const makeGate = (loggers: ReadonlyArray<Logger.Logger<unknown, unknown>>, sampler: Sampler) =>
  Logger.make((options) => {
    const span = options.fiber.cache.span;
    const trace = span === undefined ? undefined : sampler.find(span.traceId);
    if (trace !== undefined && (options.logLevel === 'Error' || options.logLevel === 'Fatal')) {
      sampler.keep(trace, 'error-log');
    }
    if (trace === undefined) {
      for (const logger of loggers) logger.log(options);
      return;
    }
    const held = trace.state === 'live' ? options : { ...options, fiber: frozen(options.fiber) };
    sampler.hold(trace, () => {
      for (const logger of loggers) logger.log(held);
    });
  });

// --- The layer ----------------------------------------------------------------------------------

/**
 * Samples the tracer and the loggers installed before it: provide it over your exporter, so it
 * decorates it, and under the layers that should see every trace (`@slayers/effect-debug`'s
 * terminal trees and dashboard, which follow the decision on their own).
 *
 * ```ts
 * const Observability = TailSampling.layer.pipe(Layer.provideMerge(Otlp.layerJson({ baseUrl })));
 * ```
 *
 * Effect's console logger and its span-event logger are left alone. Configured by
 * `EFFECT_SAMPLE_RATE` (default 1: every trace by chance), `EFFECT_SAMPLE_SLOW` (default one
 * second), `EFFECT_SAMPLE_ERRORS` (default true), `EFFECT_SAMPLE_MAX_HELD` (spans and logs held
 * per trace, default 512, past which the trace is kept) and `EFFECT_SAMPLE_MAX_TRACES` (traces
 * followed at once, default 10 000, past which the oldest is kept).
 */
export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const sampler = new Sampler(yield* readSettings);
    const delegate = yield* Effect.tracer;
    const current = yield* Logger.CurrentLoggers;
    const sampled = [...current].filter(
      (logger) => logger !== Logger.defaultLogger && logger !== Logger.tracerLogger,
    );
    const loggers = new Set([...current].filter((logger) => !sampled.includes(logger)));
    if (sampled.length > 0) loggers.add(makeGate(sampled, sampler));

    const interval = Math.min(1_000, Math.max(10, sampler.settings.slowMs / 4));
    yield* Effect.sleep(interval).pipe(
      Effect.andThen(Effect.sync(() => sampler.sweep(Date.now()))),
      Effect.forever,
      Effect.forkScoped,
    );
    // At shutdown, a held trace is kept: it may be the one that explains the shutdown.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const trace of sampler.open.values()) sampler.keep(trace, 'shutdown');
      }),
    );

    return Context.make(Tracer.Tracer, makeTracer(delegate, sampler)).pipe(
      Context.add(Logger.CurrentLoggers, loggers),
    );
  }),
);
