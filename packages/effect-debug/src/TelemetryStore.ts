/**
 * Where the live telemetry goes. `LiveTelemetryLayer` turns every span, log and span event into a
 * `TelemetryEntry` and hands it to the `TelemetryStore`; the dashboard reads the store's
 * `snapshot`. The default store keeps them in memory; provide another to keep them elsewhere.
 */
import { Config, Context, Duration, Effect, Layer } from 'effect';
import {
  type LiveTelemetryEvent,
  type LiveTelemetryLog,
  type LiveTelemetryLogRecord,
  type LiveTelemetrySnapshot,
  type LiveTelemetryTrace,
  type SpanFailure,
  TelemetryStoreError,
} from './internal/liveTelemetryService.ts';

export { TelemetryStoreError };
export type { SpanFailure };

/** An attribute value, already shortened to `EFFECT_DEBUG_VALUE_LENGTH_LIMIT`. */
export type TelemetryValue = string | number | boolean;

/**
 * One thing that happened in the runtime, as plain JSON: store it as is. `at` is when it happened,
 * in milliseconds since the epoch.
 */
export type TelemetryEntry =
  | {
      readonly _tag: 'SpanStarted';
      readonly at: number;
      readonly traceId: string;
      readonly spanId: string;
      readonly parentSpanId?: string;
      readonly name: string;
      readonly kind: string;
      readonly attributes: Readonly<Record<string, TelemetryValue>>;
    }
  | {
      readonly _tag: 'SpanAttribute';
      readonly at: number;
      readonly traceId: string;
      readonly spanId: string;
      readonly key: string;
      readonly value: TelemetryValue;
    }
  | {
      readonly _tag: 'SpanEvent';
      readonly at: number;
      readonly traceId: string;
      readonly spanId: string;
      readonly name: string;
      readonly attributes: Readonly<Record<string, TelemetryValue>>;
    }
  | {
      /** A log: with no `traceId` and `spanId` when written outside any span. */
      readonly _tag: 'LogWritten';
      readonly at: number;
      readonly traceId?: string;
      readonly spanId?: string;
      readonly level: string;
      readonly message: string;
      readonly cause?: string;
      readonly annotations: Readonly<Record<string, string>>;
    }
  | {
      readonly _tag: 'SpanEnded';
      readonly at: number;
      readonly traceId: string;
      readonly spanId: string;
      readonly attributes: Readonly<Record<string, TelemetryValue>>;
      readonly durationMs: number;
      readonly status: 'success' | 'failure';
      /** Why, when `status` is `failure`. */
      readonly failure?: SpanFailure;
    }
  | {
      /**
       * The dashboard's own requests, or a trace the tail sampling dropped: forget everything
       * recorded for this trace.
       */
      readonly _tag: 'TraceDiscarded';
      readonly at: number;
      readonly traceId: string;
    };

/** Receives every entry, and answers the dashboard. */
export class TelemetryStore extends Context.Service<
  TelemetryStore,
  {
    /**
     * Called by the tracer and the logger on every span, log and event, inside your requests: it
     * must return at once and never fail. Queue the entry; write it later (see `batched`).
     */
    readonly record: (entry: TelemetryEntry) => void;
    /** What the dashboard and the MCP server read. */
    readonly snapshot: Effect.Effect<LiveTelemetrySnapshot, TelemetryStoreError>;
    /**
     * Whether what it keeps survives a restart of the program. The MCP server warns the agent when
     * it does not: everything recorded before a restart (a `--watch` reload) is gone.
     */
    readonly persistent: boolean;
  }
>()('@slayers/effect-debug/TelemetryStore') {}

// --- Turning entries into traces ----------------------------------------------------------------

/** How much an aggregation of entries keeps. */
export interface Retention {
  /** Completed traces kept. */
  readonly historyLimit: number;
  readonly completedTraceTtlMs: number;
  /** Running traces tracked. */
  readonly activeTraceLimit: number;
  /** A running trace with nothing new for this long is dropped. */
  readonly activeTraceTtlMs: number;
  /** Spans, logs and events kept per trace. */
  readonly traceEntryLimit: number;
  /** Attributes kept per span. */
  readonly attributeLimit: number;
  /** Distinct span names counted in the runtime service graph. */
  readonly operationLimit: number;
  /** Most recent logs kept in the runtime-wide log list, inside spans or not. */
  readonly logLimit: number;
}

interface MutableSpan {
  phase: 'start' | 'end';
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  attributes: Record<string, TelemetryValue>;
  readonly startedAt: number;
  endedAt?: number;
  durationMs?: number;
  status?: 'success' | 'failure';
  failure?: SpanFailure;
  readonly logs: Array<LiveTelemetryLog>;
  readonly events: Array<LiveTelemetryEvent>;
}

interface MutableTrace {
  readonly traceId: string;
  readonly spans: Map<string, MutableSpan>;
  rootSpanId: string;
  startedAt: number;
  updatedAt: number;
  retainedEntries: number;
}

const serializeTrace = (trace: MutableTrace, now: number): LiveTelemetryTrace => {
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

/** `GET` alone says nothing: a server span is named after the route it matched, when it did. */
const operationName = (span: MutableSpan) => {
  const route = span.attributes['http.route'];
  return span.kind === 'server' && typeof route === 'string' && !span.name.includes(route)
    ? `${span.name} ${route}`
    : span.name;
};

/**
 * Folds entries into running traces, completed traces and the runtime service graph. The memory
 * store is one; `snapshotOf` uses one to rebuild a snapshot from entries read back from storage.
 */
export const makeAggregator = (retention: Retention) => {
  const activeTraces = new Map<string, MutableTrace>();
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
  const logs: Array<LiveTelemetryLogRecord> = [];
  let logCount = 0;

  const recordLog = (entry: Extract<TelemetryEntry, { readonly _tag: 'LogWritten' }>) => {
    if (retention.logLimit === 0) return;
    logs.push({
      id: `log:${logCount++}`,
      timestamp: entry.at,
      level: entry.level,
      message: entry.message,
      ...(entry.cause === undefined ? {} : { cause: entry.cause }),
      annotations: entry.annotations,
      ...(entry.traceId === undefined ? {} : { traceId: entry.traceId }),
      ...(entry.spanId === undefined ? {} : { spanId: entry.spanId }),
    });
    if (logs.length > retention.logLimit) logs.splice(0, logs.length - retention.logLimit);
  };

  const recordOperation = (trace: MutableTrace, span: MutableSpan, now: number) => {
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
    else if (calls.size < retention.operationLimit * 4)
      calls.set(key, { from, to: name, calls: 1 });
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

  const spanOf = (entry: { readonly traceId?: string; readonly spanId?: string }) => {
    if (entry.traceId === undefined || entry.spanId === undefined) return undefined;
    const trace = activeTraces.get(entry.traceId);
    const span = trace?.spans.get(entry.spanId);
    return trace === undefined || span === undefined ? undefined : { trace, span };
  };

  /** Folds one entry in; returns the trace it completed, if it ended a root span. */
  const apply = (entry: TelemetryEntry): LiveTelemetryTrace | undefined => {
    switch (entry._tag) {
      case 'SpanStarted': {
        prune(entry.at);
        let trace = activeTraces.get(entry.traceId);
        if (!trace) {
          if (retention.activeTraceLimit === 0) return;
          trace = {
            traceId: entry.traceId,
            spans: new Map(),
            rootSpanId: entry.spanId,
            startedAt: entry.at,
            updatedAt: entry.at,
            retainedEntries: 0,
          };
          activeTraces.set(entry.traceId, trace);
        }
        if (trace.retainedEntries >= retention.traceEntryLimit) return;
        if (entry.parentSpanId === undefined || !trace.spans.has(entry.parentSpanId)) {
          trace.rootSpanId = entry.spanId;
        }
        trace.spans.set(entry.spanId, {
          phase: 'start',
          name: entry.name,
          traceId: entry.traceId,
          spanId: entry.spanId,
          ...(entry.parentSpanId === undefined ? {} : { parentSpanId: entry.parentSpanId }),
          kind: entry.kind,
          attributes: { ...entry.attributes },
          startedAt: entry.at,
          logs: [],
          events: [],
        });
        trace.startedAt = Math.min(trace.startedAt, entry.at);
        trace.updatedAt = entry.at;
        trace.retainedEntries += 1;
        return;
      }
      case 'SpanAttribute': {
        const found = spanOf(entry);
        if (
          found === undefined ||
          (!(entry.key in found.span.attributes) &&
            Object.keys(found.span.attributes).length >= retention.attributeLimit)
        ) {
          return;
        }
        found.span.attributes[entry.key] = entry.value;
        found.trace.updatedAt = entry.at;
        return;
      }
      case 'SpanEvent': {
        const found = spanOf(entry);
        if (found === undefined || found.trace.retainedEntries >= retention.traceEntryLimit) return;
        found.span.events.push({
          id: `${entry.spanId}:event:${found.span.events.length}`,
          timestamp: entry.at,
          name: entry.name,
          attributes: entry.attributes,
        });
        found.trace.updatedAt = entry.at;
        found.trace.retainedEntries += 1;
        return;
      }
      case 'LogWritten': {
        recordLog(entry);
        const found = spanOf(entry);
        if (found === undefined || found.trace.retainedEntries >= retention.traceEntryLimit) return;
        found.span.logs.push({
          id: `${entry.spanId}:log:${found.span.logs.length}`,
          timestamp: entry.at,
          level: entry.level,
          message: entry.message,
          ...(entry.cause === undefined ? {} : { cause: entry.cause }),
          annotations: entry.annotations,
        });
        found.trace.updatedAt = entry.at;
        found.trace.retainedEntries += 1;
        return;
      }
      case 'SpanEnded': {
        const found = spanOf(entry);
        if (found === undefined) return;
        const { trace, span } = found;
        span.phase = 'end';
        span.attributes = { ...entry.attributes };
        span.durationMs = entry.durationMs;
        span.endedAt = span.startedAt + entry.durationMs;
        span.status = entry.status;
        if (entry.failure !== undefined) span.failure = entry.failure;
        trace.updatedAt = entry.at;
        recordOperation(trace, span, entry.at);
        if (trace.rootSpanId !== entry.spanId) return;
        activeTraces.delete(entry.traceId);
        const completed = serializeTrace(trace, entry.at);
        if (retention.historyLimit > 0) {
          completedTraces.unshift({ retainedAt: entry.at, trace: completed });
        }
        prune(entry.at);
        return completed;
      }
      case 'TraceDiscarded': {
        activeTraces.delete(entry.traceId);
        const index = completedTraces.findIndex(({ trace }) => trace.traceId === entry.traceId);
        if (index >= 0) completedTraces.splice(index, 1);
        for (let logIndex = logs.length - 1; logIndex >= 0; logIndex--) {
          if (logs[logIndex]?.traceId === entry.traceId) logs.splice(logIndex, 1);
        }
        return;
      }
    }
  };

  const snapshot = (now: number): LiveTelemetrySnapshot => {
    prune(now);
    return {
      generatedAt: new Date(now).toISOString(),
      activeTraces: [...activeTraces.values()].map((trace) => serializeTrace(trace, now)),
      completedTraces: completedTraces.map(({ trace }) => trace),
      operations: Array.from(operations.values(), (operation) => ({ ...operation })),
      calls: Array.from(calls.values(), (call) => ({ ...call })),
      logs: [...logs],
    };
  };

  return { apply, snapshot };
};

const unbounded: Retention = {
  historyLimit: 200,
  completedTraceTtlMs: Number.POSITIVE_INFINITY,
  activeTraceLimit: 1_000,
  activeTraceTtlMs: Duration.toMillis(Duration.minutes(5)),
  traceEntryLimit: 5_000,
  attributeLimit: 64,
  operationLimit: 1_000,
  logLimit: 1_000,
};

/**
 * The snapshot of `entries`, in the order they were recorded: for a store that reads its entries
 * back from storage. The runtime service graph counts only these entries. Completed traces are kept
 * whatever their age (the store chose which entries to read); the other limits default to the
 * memory store's.
 */
export const snapshotOf = (
  entries: Iterable<TelemetryEntry>,
  retention: Partial<Retention> = {},
  now: number = Date.now(),
): LiveTelemetrySnapshot => {
  const aggregator = makeAggregator({ ...unbounded, ...retention });
  for (const entry of entries) aggregator.apply(entry);
  return aggregator.snapshot(now);
};

// --- Stores -------------------------------------------------------------------------------------

const number = (name: string, fallback: number, minimum: number) =>
  Config.Number(name).pipe(
    Config.withDefault(fallback),
    Config.map((value) => Math.max(minimum, value)),
  );
const duration = (name: string, fallback: Duration.Duration) =>
  Config.Duration(name).pipe(Config.withDefault(fallback), Config.map(Duration.toMillis));

/**
 * Keeps the entries in memory, bounded by `EFFECT_DEBUG_TRACE_LIMIT`,
 * `EFFECT_DEBUG_COMPLETED_TRACE_TTL`, `EFFECT_DEBUG_ACTIVE_TRACE_LIMIT`,
 * `EFFECT_DEBUG_ACTIVE_TRACE_TTL`, `EFFECT_DEBUG_TRACE_ENTRY_LIMIT`,
 * `EFFECT_DEBUG_ATTRIBUTE_LIMIT`, `EFFECT_DEBUG_OPERATION_LIMIT` and `EFFECT_DEBUG_LOG_LIMIT`. The
 * default store. Not `persistent`: a restart forgets everything.
 */
export const memory = Layer.effect(
  TelemetryStore,
  Effect.gen(function* () {
    const aggregator = makeAggregator({
      historyLimit: yield* number('EFFECT_DEBUG_TRACE_LIMIT', 200, 0),
      completedTraceTtlMs: yield* duration(
        'EFFECT_DEBUG_COMPLETED_TRACE_TTL',
        Duration.minutes(30),
      ),
      activeTraceLimit: yield* number('EFFECT_DEBUG_ACTIVE_TRACE_LIMIT', 1_000, 0),
      activeTraceTtlMs: yield* duration('EFFECT_DEBUG_ACTIVE_TRACE_TTL', Duration.minutes(5)),
      traceEntryLimit: yield* number('EFFECT_DEBUG_TRACE_ENTRY_LIMIT', 5_000, 1),
      attributeLimit: yield* number('EFFECT_DEBUG_ATTRIBUTE_LIMIT', 64, 0),
      operationLimit: yield* number('EFFECT_DEBUG_OPERATION_LIMIT', 1_000, 0),
      logLimit: yield* number('EFFECT_DEBUG_LOG_LIMIT', 1_000, 0),
    });
    return {
      record: (entry) => {
        aggregator.apply(entry);
      },
      snapshot: Effect.sync(() => aggregator.snapshot(Date.now())),
      persistent: false,
    };
  }),
);

export interface BatchedOptions<WriteError, ReadError, R> {
  /** Saves entries, in the order they were recorded. */
  readonly write: (entries: ReadonlyArray<TelemetryEntry>) => Effect.Effect<void, WriteError, R>;
  /** Reads what the dashboard shows, typically `snapshotOf` the entries you read back. */
  readonly snapshot: Effect.Effect<LiveTelemetrySnapshot, ReadError, R>;
  /** Whether `write` keeps the entries across restarts (a database, a file). Default `true`. */
  readonly persistent?: boolean;
  /** Entries waiting to be written at most; past it, new ones are dropped. Default 10 000. */
  readonly capacity?: number;
  /** How often waiting entries are written. Default one second. */
  readonly interval?: Duration.Input;
}

/**
 * A store that writes somewhere slow (a database, a file, a remote service) without slowing your
 * requests: `record` only queues the entry, and a background fiber writes the queue every
 * `interval`, and once more when the layer closes. A full queue drops new entries; a failed write
 * is logged and its entries are lost. A discarded trace (the dashboard's own, or one the tail
 * sampling dropped) is removed from the queue; it is written only if part of it was written already.
 */
export const batched = <WriteError, ReadError, R>(
  options: BatchedOptions<WriteError, ReadError, R>,
) =>
  Layer.effect(
    TelemetryStore,
    Effect.gen(function* () {
      const context = yield* Effect.context<R>();
      const capacity = options.capacity ?? 10_000;
      let queue: Array<TelemetryEntry> = [];
      let dropped = 0;
      // Traces with entries written already: discarding one of them must be written too.
      const writtenTraces = new Set<string>();

      const flush = Effect.suspend(() => {
        const batch = queue;
        const lost = dropped;
        queue = [];
        dropped = 0;
        const warnLost =
          lost === 0
            ? Effect.void
            : Effect.logWarning(`Telemetry store queue full: dropped ${lost} entries`);
        if (batch.length === 0) return warnLost;
        for (const { traceId } of batch) {
          if (traceId === undefined) continue;
          writtenTraces.delete(traceId);
          writtenTraces.add(traceId);
        }
        // Keep the most recent ones: a set, in insertion order.
        for (const traceId of writtenTraces) {
          if (writtenTraces.size <= 10_000) break;
          writtenTraces.delete(traceId);
        }
        return options.write(batch).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning(`Telemetry store write failed: lost ${batch.length} entries`, cause),
          ),
          Effect.andThen(warnLost),
        );
      }).pipe(
        Effect.provideContext(context),
        // The writes (a database client's spans…) must not show up in the telemetry they save.
        Effect.withTracerEnabled(false),
      );

      yield* Effect.sleep(options.interval ?? Duration.seconds(1)).pipe(
        Effect.andThen(flush),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* Effect.addFinalizer(() => flush);

      return {
        record: (entry: TelemetryEntry) => {
          if (entry._tag === 'TraceDiscarded') {
            queue = queue.filter(
              (queued) => queued._tag === 'TraceDiscarded' || queued.traceId !== entry.traceId,
            );
            // Nothing of it was written: it is gone already.
            if (!writtenTraces.has(entry.traceId)) return;
          }
          if (queue.length >= capacity) dropped += 1;
          else queue.push(entry);
        },
        snapshot: options.snapshot.pipe(
          Effect.mapError((cause) => new TelemetryStoreError({ cause })),
          Effect.provideContext(context),
        ),
        persistent: options.persistent ?? true,
      };
    }),
  );
