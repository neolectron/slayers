/**
 * MCP Events (SEP-3415, `io.modelcontextprotocol/events`): what an agent can subscribe to, so that
 * it wakes up when the program fails instead of being asked to look. Fed by the capture itself, not
 * by the store, so a store that writes in batches (or a database that is down) delays nothing.
 *
 * Occurrences go into one bounded in-memory list, numbered in order: a cursor is that number, with
 * the id of this run of the program, so a client that reconnects gets what it missed, and one that
 * comes back after a restart is told some events may be gone (`truncated`).
 */
import { randomUUID } from 'node:crypto';
import { Context, Effect, Layer, Queue, Schema, Stream } from 'effect';
import { Capture } from '../internal/capture.ts';
import type {
  LiveTelemetryLogRecord,
  LiveTelemetryTrace,
} from '../internal/liveTelemetryService.ts';
import { makeAggregator, type TelemetryEntry } from '../TelemetryStore.ts';
import {
  atLeast,
  failureFingerprint,
  failureOf,
  logFingerprint,
  originFailures,
  renderTrace,
  traceStatus,
} from './query.ts';

/** Occurrences kept per event, for clients that reconnect or poll. */
const occurrenceLimit = 500;
/** The levels `log.written` takes: below them, logs would flood the agent and the list. */
const eventLogLevels = ['WARN', 'ERROR', 'FATAL'] as const;
/** A tree in an event stays readable in an agent's message; `inspect_trace` has the rest. */
const treeLength = 8_000;

const TraceFailedArguments = Schema.Struct({
  span_name: Schema.optional(Schema.String).annotate({
    description: 'Only traces with a span whose name contains this (case-insensitive).',
  }),
  error_tag: Schema.optional(Schema.String).annotate({
    description: "Only failures with this error _tag, such as 'OrderNotFound'.",
  }),
  include_handled: Schema.optional(Schema.Boolean).annotate({
    description:
      'Also expected errors that were caught, in a trace that ended well (a 404 for a missing order). Default false.',
  }),
  include_interruptions: Schema.optional(Schema.Boolean).annotate({
    description: 'Also traces that were only interrupted. Default false.',
  }),
});

const LogWrittenArguments = Schema.Struct({
  min_level: Schema.optional(Schema.Literals(eventLogLevels)).annotate({
    description: 'The lowest level sent. Default ERROR.',
  }),
  search: Schema.optional(Schema.String).annotate({
    description: 'Only logs whose message or cause contains this (case-insensitive).',
  }),
});

const TraceCompletedArguments = Schema.Struct({
  span_name: Schema.optional(Schema.String).annotate({
    description: 'Only traces with a span whose name contains this (case-insensitive).',
  }),
  status: Schema.optional(Schema.Literals(['success', 'failure'])),
  min_duration_ms: Schema.optional(Schema.Finite).annotate({
    description: 'Only traces that took at least this long: slow requests.',
  }),
});

const includes = (haystack: string, needle: string) =>
  haystack.toLowerCase().includes(needle.toLowerCase());

/** What an occurrence is about, to match it against a subscription's arguments. */
type Subject =
  | { readonly _tag: 'Trace'; readonly trace: LiveTelemetryTrace }
  | { readonly _tag: 'Log'; readonly log: LiveTelemetryLogRecord };

const hasSpanNamed = (trace: LiveTelemetryTrace, name: string) =>
  includes(trace.name, name) || trace.spans.some((span) => includes(span.name, name));

/** An event: its arguments decoded, and matched against what happened. */
const define = <S extends Schema.Decoder<unknown>>(definition: {
  readonly description: string;
  readonly arguments: S;
  readonly matches: (args: S['Type'], subject: Subject) => boolean;
}) => ({
  description: definition.description,
  inputSchema: Schema.toJsonSchemaDocument(definition.arguments).schema,
  subscribe: (args: unknown) =>
    Schema.decodeUnknownEffect(definition.arguments)(args).pipe(
      Effect.map((decoded) => (subject: Subject) => definition.matches(decoded, subject)),
    ),
});

const definitions = {
  'trace.failed': define({
    description:
      'The program failed: a trace whose root span failed (an error nothing caught, such as a 500), or a defect (a die or a throw) anywhere. With include_handled, also expected errors that were caught; with include_interruptions, traces that were only interrupted. Sent once the trace ends, with its whole tree and the cause; a trace still running 10 seconds after a defect is sent as it is. The same failure again within 30 seconds is sent once more at the end of that window, with `repeated` counting them.',
    arguments: TraceFailedArguments,
    matches: (args: typeof TraceFailedArguments.Type, subject: Subject) => {
      if (subject._tag !== 'Trace') return false;
      const { trace } = subject;
      const failure = failureOf(trace);
      const wanted =
        failure.unhandled ||
        failure.defect ||
        (failure.interrupted && args.include_interruptions === true) ||
        (failure.origins.length > 0 && args.include_handled === true);
      if (!wanted) return false;
      if (args.span_name !== undefined && !hasSpanNamed(trace, args.span_name)) return false;
      if (
        args.error_tag !== undefined &&
        !trace.spans.some((span) => span.failure?.tag === args.error_tag)
      )
        return false;
      return true;
    },
  }),
  'log.written': define({
    description:
      'A log at or above min_level (default ERROR), inside a span or not: an error printed in the console. The same message again within 30 seconds is sent once more at the end of that window, with `repeated` counting them.',
    arguments: LogWrittenArguments,
    matches: (args: typeof LogWrittenArguments.Type, subject: Subject) =>
      subject._tag === 'Log' &&
      atLeast(subject.log.level, args.min_level ?? 'ERROR') &&
      (args.search === undefined ||
        includes(subject.log.message, args.search) ||
        (subject.log.cause !== undefined && includes(subject.log.cause, args.search))),
  }),
  'trace.completed': define({
    description:
      'A trace ended, failed or not: every request, or with min_duration_ms the slow ones. Sent with its tree.',
    arguments: TraceCompletedArguments,
    matches: (args: typeof TraceCompletedArguments.Type, subject: Subject) =>
      subject._tag === 'Trace' &&
      subject.trace.status !== 'running' &&
      (args.status === undefined || subject.trace.status === args.status) &&
      (args.min_duration_ms === undefined || subject.trace.durationMs >= args.min_duration_ms) &&
      (args.span_name === undefined || hasSpanNamed(subject.trace, args.span_name)),
  }),
};

export type EventName = keyof typeof definitions;

export const eventNames = Object.keys(definitions) as ReadonlyArray<EventName>;

export const isEventName = (name: string): name is EventName => name in definitions;

/** The `events/list` entries. */
export const eventDescriptors = eventNames.map((name) => ({
  name,
  description: definitions[name].description,
  delivery: ['push', 'poll'],
  inputSchema: definitions[name].inputSchema,
}));

/** One occurrence, as SEP-3415 delivers it. */
export interface EventOccurrence {
  readonly eventId: string;
  readonly name: EventName;
  readonly timestamp: string;
  readonly data: Record<string, unknown>;
  readonly cursor: string;
}

export interface Stored {
  readonly seq: number;
  readonly occurrence: EventOccurrence;
  readonly subject: Subject;
}

/** Arguments that do not fit the event's `inputSchema`. */
export class InvalidEventArguments extends Schema.TaggedError<InvalidEventArguments>()(
  'InvalidEventArguments',
  { message: Schema.String },
) {}

export type StreamItem =
  | { readonly _tag: 'Active'; readonly cursor: string; readonly truncated: boolean }
  | { readonly _tag: 'Event'; readonly occurrence: EventOccurrence };

export interface PollResult {
  readonly events: ReadonlyArray<EventOccurrence>;
  readonly cursor: string;
  readonly truncated: boolean;
  readonly hasMore: boolean;
}

/** An event and the arguments it was subscribed with. */
export interface Subscription {
  readonly name: EventName;
  readonly matches: (stored: Stored) => boolean;
}

export class TelemetryEvents extends Context.Service<
  TelemetryEvents,
  {
    /** Checks a subscription's arguments: the subscription is what `poll` and `stream` take. */
    readonly subscribe: (
      name: EventName,
      args: unknown,
    ) => Effect.Effect<Subscription, InvalidEventArguments>;
    readonly poll: (options: {
      readonly subscription: Subscription;
      readonly cursor: string | null;
      readonly maxAgeMs?: number | undefined;
      readonly maxEvents?: number | undefined;
    }) => PollResult;
    /** First an `Active`, then the occurrences missed since `cursor`, then new ones as they come. */
    readonly stream: (options: {
      readonly subscription: Subscription;
      readonly cursor: string | null;
      readonly maxAgeMs?: number | undefined;
    }) => Stream.Stream<StreamItem>;
    /** Where the list is now: what a heartbeat carries. */
    readonly cursor: () => string;
  }
>()('@slayers/effect-debug/TelemetryEvents') {}

const failedTraceData = (trace: LiveTelemetryTrace) => {
  const origins = originFailures(trace);
  return {
    trace_id: trace.traceId,
    name: trace.name,
    status: traceStatus(trace),
    handled: failureOf(trace).handled,
    duration_ms: traceStatus(trace) === 'running' ? null : trace.durationMs,
    started_at: new Date(trace.startedAt).toISOString(),
    failures: origins.map((span) => ({
      fingerprint: failureFingerprint(span),
      span: span.name,
      span_id: span.spanId,
      kind: span.failure?.kind ?? 'error',
      tag: span.failure?.tag ?? null,
      message: (span.failure?.cause ?? span.failure?.tag ?? 'failed').split('\n', 1)[0],
    })),
    tree: renderTrace(trace, { maxLength: treeLength }),
  };
};

const logData = (log: LiveTelemetryLogRecord) => ({
  level: log.level.toUpperCase(),
  message: log.message,
  ...(log.cause === undefined ? {} : { cause: log.cause }),
  annotations: log.annotations,
  ...(log.traceId === undefined
    ? { outside_any_span: true }
    : { trace_id: log.traceId, span_id: log.spanId }),
  fingerprint: logFingerprint(log),
});

/** The fingerprint of a failed trace: its failures, wherever they started. */
const traceFingerprint = (trace: LiveTelemetryTrace) => {
  const origins = originFailures(trace);
  return origins.length === 0
    ? `interrupted|${trace.name}`
    : origins.map(failureFingerprint).toSorted().join('+');
};

/** The events, with their timings: `layer` uses the defaults, a test shorter ones. */
export const makeLayer = ({
  repeatWindowMs,
  partialTraceDelayMs,
  tickMs = 1_000,
}: {
  readonly repeatWindowMs: number;
  readonly partialTraceDelayMs: number;
  readonly tickMs?: number;
}) =>
  Layer.effect(
    TelemetryEvents,
    Effect.gen(function* () {
      const capture = yield* Capture;
      const boot = randomUUID().slice(0, 8);
      const cursorOf = (seq: number) => `${boot}-${seq}`;
      const stored: Record<EventName, Array<Stored>> = {
        'trace.failed': [],
        'log.written': [],
        'trace.completed': [],
      };
      let seq = 0;
      const listeners = new Set<(item: Stored) => void>();

      const publish = (
        name: EventName,
        at: number,
        subject: Subject,
        data: Record<string, unknown>,
      ) => {
        seq += 1;
        const item: Stored = {
          seq,
          subject,
          occurrence: {
            eventId: `${boot}-${seq}`,
            name,
            timestamp: new Date(at).toISOString(),
            data,
            cursor: cursorOf(seq),
          },
        };
        const list = stored[name];
        list.push(item);
        if (list.length > occurrenceLimit) list.splice(0, list.length - occurrenceLimit);
        for (const listener of listeners) listener(item);
      };

      /** Per event and fingerprint: until when repeats are only counted, and the latest repeat. */
      const repeats = new Map<
        string,
        {
          until: number;
          count: number;
          latest?: {
            readonly at: number;
            readonly subject: Subject;
            readonly data: Record<string, unknown>;
          };
        }
      >();
      const publishGrouped = (
        name: EventName,
        fingerprint: string,
        at: number,
        subject: Subject,
        data: Record<string, unknown>,
      ) => {
        const key = `${name}|${fingerprint}`;
        const repeat = repeats.get(key);
        if (repeat !== undefined && at < repeat.until) {
          repeat.count += 1;
          repeat.latest = { at, subject, data };
          return;
        }
        repeats.set(key, { until: at + repeatWindowMs, count: 0 });
        publish(name, at, subject, data);
      };

      const aggregator = makeAggregator({
        historyLimit: 0,
        completedTraceTtlMs: 0,
        activeTraceLimit: 1_000,
        activeTraceTtlMs: 5 * 60_000,
        traceEntryLimit: 5_000,
        attributeLimit: 64,
        operationLimit: 0,
        logLimit: 0,
      });
      /** Traces with a failed span that have not ended yet, and when it failed. */
      const pendingFailures = new Map<string, number>();
      /** Running traces already sent as they were: not sent again when they end. */
      const sentPartial = new Set<string>();
      let logCount = 0;

      const onTrace = (trace: LiveTelemetryTrace, at: number) => {
        pendingFailures.delete(trace.traceId);
        const partial = sentPartial.delete(trace.traceId);
        const subject: Subject = { _tag: 'Trace', trace };
        if (trace.spans.some((span) => span.status === 'failure') && !partial) {
          publishGrouped(
            'trace.failed',
            traceFingerprint(trace),
            at,
            subject,
            failedTraceData(trace),
          );
        }
        publish('trace.completed', at, subject, {
          trace_id: trace.traceId,
          name: trace.name,
          status: trace.status,
          duration_ms: trace.durationMs,
          started_at: new Date(trace.startedAt).toISOString(),
          spans: trace.spans.length,
          tree: renderTrace(trace, { maxLength: treeLength / 2 }),
        });
      };

      const sink = (entry: TelemetryEntry) => {
        const completed = aggregator.apply(entry);
        if (completed !== undefined) return onTrace(completed, entry.at);
        // A defect in a trace that goes on (a worker loop): sent as it is after a while.
        if (entry._tag === 'SpanEnded' && entry.failure?.kind === 'defect') {
          if (!pendingFailures.has(entry.traceId)) pendingFailures.set(entry.traceId, entry.at);
        } else if (entry._tag === 'TraceDiscarded') {
          pendingFailures.delete(entry.traceId);
        } else if (entry._tag === 'LogWritten') {
          const log: LiveTelemetryLogRecord = {
            id: `log:${logCount++}`,
            timestamp: entry.at,
            level: entry.level,
            message: entry.message,
            ...(entry.cause === undefined ? {} : { cause: entry.cause }),
            annotations: entry.annotations,
            ...(entry.traceId === undefined ? {} : { traceId: entry.traceId }),
            ...(entry.spanId === undefined ? {} : { spanId: entry.spanId }),
          };
          if (atLeast(log.level, eventLogLevels[0])) {
            publishGrouped(
              'log.written',
              logFingerprint(log),
              entry.at,
              { _tag: 'Log', log },
              logData(log),
            );
          }
        }
      };
      yield* capture.subscribe(sink);

      /** Every tick: the repeats whose window ended (sent with their count), and the failed traces still running. */
      const tick = (now: number) => {
        for (const [key, repeat] of repeats) {
          if (now < repeat.until) continue;
          if (repeat.latest === undefined) {
            repeats.delete(key);
            continue;
          }
          const name = key.slice(0, key.indexOf('|')) as EventName;
          publish(name, repeat.latest.at, repeat.latest.subject, {
            ...repeat.latest.data,
            repeated: repeat.count,
            note: `This happened ${repeat.count} more times in the last ${repeatWindowMs / 1000} seconds; this is the latest.`,
          });
          repeats.set(key, { until: now + repeatWindowMs, count: 0 });
        }
        if (pendingFailures.size === 0) return;
        const running = new Map(
          aggregator.snapshot(now).activeTraces.map((trace) => [trace.traceId, trace]),
        );
        for (const [traceId, failedAt] of pendingFailures) {
          if (now - failedAt < partialTraceDelayMs) continue;
          pendingFailures.delete(traceId);
          const trace = running.get(traceId);
          if (trace === undefined) continue;
          sentPartial.add(traceId);
          publishGrouped(
            'trace.failed',
            traceFingerprint(trace),
            now,
            { _tag: 'Trace', trace },
            {
              ...failedTraceData(trace),
              note: `The trace is still running ${Math.round((now - failedAt) / 1000)} seconds after this failure: this is it so far.`,
            },
          );
        }
      };
      yield* Effect.sleep(tickMs).pipe(
        Effect.andThen(Effect.sync(() => tick(Date.now()))),
        Effect.forever,
        Effect.forkScoped,
      );

      /** Where to start for a client at `cursor`: the occurrences after it, and whether some are gone. */
      const replay = (name: EventName, cursor: string | null, maxAgeMs: number | undefined) => {
        const list = stored[name];
        if (cursor === null) return { from: seq, truncated: false };
        const match = /^([0-9a-f]{8})-(\d+)$/.exec(cursor);
        // Another run of the program (a restart), or a cursor this server never gave: what happened
        // in between is gone.
        if (match === null || match[1] !== boot) return { from: seq, truncated: true };
        let from = Math.min(Number(match[2]), seq);
        const oldest = list[0]?.seq ?? seq + 1;
        let truncated = from < oldest - 1;
        if (truncated) from = oldest - 1;
        if (maxAgeMs !== undefined) {
          const floor = Date.now() - maxAgeMs;
          const fresh = list.find((item) => Date.parse(item.occurrence.timestamp) >= floor);
          const freshFrom = (fresh?.seq ?? seq + 1) - 1;
          if (freshFrom > from) {
            truncated = true;
            from = freshFrom;
          }
        }
        return { from, truncated };
      };

      return TelemetryEvents.of({
        subscribe: (name, args) =>
          definitions[name].subscribe(args ?? {}).pipe(
            Effect.mapError((error) => new InvalidEventArguments({ message: error.message })),
            Effect.map((matches) => ({ name, matches: (item: Stored) => matches(item.subject) })),
          ),
        poll: ({ subscription, cursor, maxAgeMs, maxEvents }) => {
          const { from, truncated } = replay(subscription.name, cursor, maxAgeMs);
          const limit = Math.max(1, maxEvents ?? 50);
          const events: Array<EventOccurrence> = [];
          let position = from;
          let hasMore = false;
          for (const item of stored[subscription.name]) {
            if (item.seq <= from) continue;
            if (!subscription.matches(item)) {
              position = item.seq;
              continue;
            }
            if (events.length === limit) {
              hasMore = true;
              break;
            }
            events.push(item.occurrence);
            position = item.seq;
          }
          if (!hasMore) position = Math.max(position, seq);
          return { events, cursor: cursorOf(position), truncated, hasMore };
        },
        stream: ({ subscription, cursor, maxAgeMs }) =>
          Stream.callback<StreamItem>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => {
                // Replay and listen in one step: nothing can be recorded in between.
                const { from, truncated } = replay(subscription.name, cursor, maxAgeMs);
                Queue.offerUnsafe(queue, { _tag: 'Active', cursor: cursorOf(from), truncated });
                for (const item of stored[subscription.name]) {
                  if (item.seq > from && subscription.matches(item))
                    Queue.offerUnsafe(queue, { _tag: 'Event', occurrence: item.occurrence });
                }
                const listener = (item: Stored) => {
                  if (item.occurrence.name === subscription.name && subscription.matches(item))
                    Queue.offerUnsafe(queue, { _tag: 'Event', occurrence: item.occurrence });
                };
                listeners.add(listener);
                return listener;
              }),
              (listener) => Effect.sync(() => listeners.delete(listener)),
            ),
          ),
        cursor: () => cursorOf(seq),
      });
    }),
  );

export const layer = makeLayer({ repeatWindowMs: 30_000, partialTraceDelayMs: 10_000 });
