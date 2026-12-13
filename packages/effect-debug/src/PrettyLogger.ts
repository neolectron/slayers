import { Cause, Config, Duration, Effect, Formatter, Layer, Match, References } from 'effect';
import { captureInto, type Sink } from './internal/capture.ts';
import type { TelemetryEntry, TelemetryValue } from './TelemetryStore.ts';

const devColors = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  gray: '\x1b[90m',
  brightWhite: '\x1b[97m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
} as const;

const devSymbols = {
  rootSpan: '◆',
  span: '◇',
  success: '✓',
  failure: '✗',
  running: '…',
  event: '↳',
  Trace: '·',
  Debug: '◦',
  Info: '●',
  Warn: '▲',
  Error: '■',
  Fatal: '✖',
  None: '·',
  All: '·',
} as const;

/**
 * Logs errors via Effect's logging system before they propagate.
 * Skips interruption-only causes because those are normal cancellation.
 */
export const withErrorLogging = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  self.pipe(
    Effect.tapCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.void
        : Effect.logError(cause).pipe(Effect.annotateLogs({ 'error.unhandled': true })),
    ),
  );

type LogEntry = Extract<TelemetryEntry, { readonly _tag: 'LogWritten' }>;

interface SpanNode {
  readonly _tag: 'Span';
  readonly name: string;
  readonly kind: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parent: SpanNode | undefined;
  readonly entries: Array<TreeEntry>;
  attributes: Record<string, TelemetryValue>;
  durationMs: number | undefined;
  status: 'success' | 'failure' | undefined;
}

type TreeEntry =
  | SpanNode
  | { readonly _tag: 'Log'; readonly log: LogEntry }
  | {
      readonly _tag: 'Event';
      readonly name: string;
      readonly attributes: Readonly<Record<string, TelemetryValue>>;
    };

interface DevTreeState {
  readonly spanPattern: RegExp;
  readonly logSpanAttributes: boolean;
  readonly useColors: boolean;
  readonly write: PrettySpanWriter;
}

/** One rendered trace, emitted when its root span ends. */
export interface PrettySpanLog {
  readonly traceId: string;
  readonly spanId: string;
  readonly status: 'success' | 'failure';
  /** The tree with ANSI colors, unless `FORCE_COLOR=0`. */
  readonly text: string;
  /** The same tree without colors. */
  readonly plainText: string;
}

/** Where rendered traces go: the console by default, or a file, a test buffer… */
export type PrettySpanWriter = (log: PrettySpanLog) => void;

const writeToConsole: PrettySpanWriter = (log) => {
  // oxlint-disable-next-line no-console
  if (log.status === 'success') console.log(log.text);
  // oxlint-disable-next-line no-console
  else console.error(log.text);
};

const spanStatusStyles = {
  OK: { color: devColors.green, symbol: devSymbols.success },
  ERROR: { color: devColors.red, symbol: devSymbols.failure },
  RUNNING: { color: devColors.yellow, symbol: devSymbols.running },
} as const;

const color = (state: DevTreeState, value: string, ...colors: ReadonlyArray<string>) =>
  state.useColors ? `${colors.join('')}${value}${devColors.reset}` : value;

const matchesSpanPattern = (state: DevTreeState, name: string) => {
  state.spanPattern.lastIndex = 0;
  return state.spanPattern.test(name);
};

const formatDuration = (milliseconds: number | undefined) => {
  if (milliseconds === undefined) return 'running';
  if (milliseconds < 10) return `${milliseconds.toFixed(1)}ms`;
  return `${Math.round(milliseconds)}ms`;
};

const formatAttributes = (
  state: DevTreeState,
  attributes: Readonly<Record<string, TelemetryValue>>,
) => {
  const entries = Object.entries(attributes);
  if (entries.length === 0) return '';
  return ` ${color(state, '{', devColors.dim)} ${entries
    .map(
      ([key, value]) =>
        `${color(state, key, devColors.gray)}${color(state, '=', devColors.dim)}${color(
          state,
          typeof value === 'string' ? value : Formatter.format(value),
          devColors.yellow,
        )}`,
    )
    .join(' ')} ${color(state, '}', devColors.dim)}`;
};

const formatQualifiedSpanName = (state: DevTreeState, name: string) => {
  const separatorIndex = Math.max(name.lastIndexOf('.'), name.lastIndexOf('#'));
  if (separatorIndex <= 0 || separatorIndex === name.length - 1) {
    return color(state, name, devColors.bold, devColors.cyan);
  }

  return `${color(state, name.slice(0, separatorIndex), devColors.cyan)}${color(
    state,
    name[separatorIndex] ?? '.',
    devColors.dim,
  )}${color(state, name.slice(separatorIndex + 1), devColors.bold, devColors.magenta)}`;
};

const formatSpanName = (state: DevTreeState, name: string) => {
  const httpSpan =
    /^(?:(.+?)\s+)?(CONNECT|DELETE|GET|HEAD|OPTIONS|PATCH|POST|PUT|TRACE)(?:(\s+)(.+))?$/.exec(
      name,
    );
  if (httpSpan === null) return formatQualifiedSpanName(state, name);

  const prefix = httpSpan[1];
  const spacing = httpSpan[3];
  const suffix = httpSpan[4];
  return `${prefix === undefined ? '' : `${formatQualifiedSpanName(state, prefix)} `}${color(
    state,
    httpSpan[2] ?? '',
    devColors.bold,
    devColors.green,
  )}${spacing === undefined ? '' : `${spacing}${color(state, suffix ?? '', devColors.brightWhite)}`}`;
};

const formatSpan = (state: DevTreeState, node: SpanNode) => {
  const status = node.status === undefined ? 'RUNNING' : node.status === 'success' ? 'OK' : 'ERROR';
  const { color: statusColor, symbol: statusSymbol } = spanStatusStyles[status];
  const spanSymbol = node.parent === undefined ? devSymbols.rootSpan : devSymbols.span;
  const direction = Match.value(node.kind).pipe(
    Match.when('server', () => ` ${color(state, '←', devColors.brightWhite, devColors.bold)}`),
    Match.when('client', () => ` ${color(state, '→', devColors.brightWhite, devColors.bold)}`),
    Match.orElse(() => ''),
  );
  const kind =
    node.kind === 'internal' || node.kind === 'server' || node.kind === 'client'
      ? ''
      : ` ${color(state, `[${node.kind}]`, devColors.magenta, devColors.dim)}`;
  const attributes = state.logSpanAttributes ? formatAttributes(state, node.attributes) : '';
  const urlPath = node.attributes['url.path'];
  const name =
    (node.kind === 'server' || node.kind === 'client') &&
    typeof urlPath === 'string' &&
    !node.name.includes(urlPath)
      ? `${node.name} ${urlPath}`
      : node.name;

  return `${color(state, spanSymbol, devColors.cyan)}${direction} ${formatSpanName(state, name)}${kind}  ${color(
    state,
    statusSymbol,
    statusColor,
    devColors.bold,
  )}${
    status === 'ERROR' ? ` ${color(state, status, statusColor, devColors.bold)}` : ''
  } ${color(state, formatDuration(node.durationMs), devColors.dim)}${attributes}`;
};

const logLevelColor = (level: string) => {
  switch (level) {
    case 'TRACE':
      return devColors.gray;
    case 'DEBUG':
      return devColors.blue;
    case 'INFO':
      return devColors.green;
    case 'WARN':
      return devColors.yellow;
    case 'ERROR':
    case 'FATAL':
      return devColors.red;
    default:
      return devColors.gray;
  }
};

const logLevelSymbol = (level: string) => {
  switch (level) {
    case 'TRACE':
      return devSymbols.Trace;
    case 'DEBUG':
      return devSymbols.Debug;
    case 'INFO':
      return devSymbols.Info;
    case 'WARN':
      return devSymbols.Warn;
    case 'ERROR':
      return devSymbols.Error;
    case 'FATAL':
      return devSymbols.Fatal;
    case 'NONE':
      return devSymbols.None;
    default:
      return devSymbols.All;
  }
};

const formatLog = (state: DevTreeState, log: LogEntry) => {
  const annotations = formatAttributes(state, log.annotations);
  const cause = log.cause === undefined ? '' : `\n${log.cause}`;

  return `${color(
    state,
    `${logLevelSymbol(log.level)} ${log.level.padEnd(5)}`,
    logLevelColor(log.level),
    devColors.bold,
  )} ${color(state, log.message, devColors.bold)}${annotations}${cause}`;
};

const formatSpanEvent = (state: DevTreeState, entry: Extract<TreeEntry, { _tag: 'Event' }>) =>
  `${color(state, `${devSymbols.event} EVENT`, devColors.magenta)} ${entry.name}${formatAttributes(state, entry.attributes)}`;

const renderTreeEntry = (
  state: DevTreeState,
  entry: TreeEntry,
  prefix: string,
  isLast: boolean,
  lines: Array<string>,
) => {
  const connector = isLast ? '└─ ' : '├─ ';
  const value = Match.value(entry).pipe(
    Match.tag('Span', (span) => formatSpan(state, span)),
    Match.tag('Log', ({ log }) => formatLog(state, log)),
    Match.tag('Event', (event) => formatSpanEvent(state, event)),
    Match.exhaustive,
  );
  const valueLines = value.split('\n');
  lines.push(`${prefix}${connector}${valueLines[0]}`);

  const continuationPrefix = `${prefix}${isLast ? '   ' : '│  '}`;
  for (let index = 1; index < valueLines.length; index++) {
    lines.push(`${continuationPrefix}${valueLines[index]}`);
  }

  if (entry._tag !== 'Span') return;

  for (const [index, child] of entry.entries.entries()) {
    renderTreeEntry(state, child, continuationPrefix, index === entry.entries.length - 1, lines);
  }
};

const renderTree = (state: DevTreeState, root: SpanNode) => {
  const lines = [formatSpan(state, root)];
  for (const [index, entry] of root.entries.entries()) {
    renderTreeEntry(state, entry, '', index === root.entries.length - 1, lines);
  }
  return `\n${lines.join('\n')}`;
};

/** The spans of one trace: each one's own node, or its nearest visible ancestor's. */
interface OpenTrace {
  /** The running spans: each one's own node, or its nearest visible ancestor's. */
  readonly spans: Map<string, { readonly node: SpanNode | undefined; readonly own: boolean }>;
  /** The running visible spans without a visible parent: each one prints as a tree. */
  readonly tops: Set<SpanNode>;
  /** When it started, in milliseconds since the epoch. */
  readonly since: number;
  /** Something was added since it last printed. */
  dirty: boolean;
}

/** Forgets what was printed: only the running spans stay, to hold what comes next. */
const prune = (node: SpanNode) => {
  const running = node.entries.filter(
    (entry): entry is SpanNode => entry._tag === 'Span' && entry.status === undefined,
  );
  node.entries.splice(0, node.entries.length, ...running);
  for (const child of running) prune(child);
};

/**
 * Builds each tree from the captured entries, in the order they happen, and writes it when its
 * root ends. A span that `spanPattern` hides hands its logs, events and child spans to its nearest
 * visible ancestor. `flush` prints the traces open for `flushMs` so far, and forgets what it
 * printed: a trace that runs for long (a worker loop under one span) shows up as it goes, in
 * bounded memory.
 */
const makePrettySink = (state: DevTreeState, flushMs: number) => {
  const traces = new Map<string, OpenTrace>();

  const write = (node: SpanNode) =>
    state.write({
      traceId: node.traceId,
      spanId: node.spanId,
      status: node.status === 'failure' ? 'failure' : 'success',
      text: renderTree(state, node),
      plainText: renderTree({ ...state, useColors: false }, node),
    });

  /** A log outside any visible span (one the capture never saw, or `spanPattern` hides): a line. */
  const writeLog = (log: LogEntry & { readonly traceId: string }) =>
    state.write({
      traceId: log.traceId,
      spanId: log.spanId ?? '',
      status: log.level === 'ERROR' || log.level === 'FATAL' ? 'failure' : 'success',
      text: `\n${formatLog(state, log)}`,
      plainText: `\n${formatLog({ ...state, useColors: false }, log)}`,
    });

  const flush = (now: number) => {
    for (const trace of traces.values()) {
      if (now - trace.since < flushMs) return;
      if (!trace.dirty) continue;
      trace.dirty = false;
      for (const top of trace.tops) {
        write(top);
        prune(top);
      }
    }
  };

  const sink: Sink = (entry) => {
    // A log outside any span: the console logger prints it, with Effect's pretty logger.
    if (entry.traceId === undefined) return;
    const open = traces.get(entry.traceId);
    if (open !== undefined) open.dirty = true;
    switch (entry._tag) {
      case 'SpanStarted': {
        let trace = open;
        if (trace === undefined) {
          trace = { spans: new Map(), tops: new Set(), since: Date.now(), dirty: true };
          traces.set(entry.traceId, trace);
        }
        const parent =
          entry.parentSpanId === undefined ? undefined : trace.spans.get(entry.parentSpanId)?.node;
        const own = matchesSpanPattern(state, entry.name);
        const node: SpanNode | undefined = own
          ? {
              _tag: 'Span',
              name: entry.name,
              kind: entry.kind,
              traceId: entry.traceId,
              spanId: entry.spanId,
              parent,
              entries: [],
              attributes: { ...entry.attributes },
              durationMs: undefined,
              status: undefined,
            }
          : parent;
        if (own && node !== undefined) {
          if (parent === undefined) trace.tops.add(node);
          else parent.entries.push(node);
        }
        trace.spans.set(entry.spanId, { node, own });
        return;
      }
      case 'SpanAttribute': {
        const span = traces.get(entry.traceId)?.spans.get(entry.spanId);
        if (span?.own && span.node !== undefined) span.node.attributes[entry.key] = entry.value;
        return;
      }
      case 'SpanEvent': {
        const span = traces.get(entry.traceId)?.spans.get(entry.spanId);
        span?.node?.entries.push({ _tag: 'Event', name: entry.name, attributes: entry.attributes });
        return;
      }
      case 'LogWritten': {
        const { traceId } = entry;
        if (traceId === undefined) return;
        const span = traces.get(traceId)?.spans.get(entry.spanId ?? '');
        if (span?.node === undefined) writeLog({ ...entry, traceId });
        else span.node.entries.push({ _tag: 'Log', log: entry });
        return;
      }
      case 'SpanEnded': {
        const trace = traces.get(entry.traceId);
        const span = trace?.spans.get(entry.spanId);
        if (trace === undefined || span === undefined) return;
        // A log written in it later (by a fiber that outlives it) prints on its own line.
        trace.spans.delete(entry.spanId);
        if (trace.spans.size === 0) traces.delete(entry.traceId);
        const node = span.node;
        if (!span.own || node === undefined) return;
        node.attributes = { ...entry.attributes };
        node.durationMs = entry.durationMs;
        node.status = entry.status;
        if (node.parent === undefined) {
          trace.tops.delete(node);
          write(node);
        }
        return;
      }
      case 'TraceDiscarded':
        traces.delete(entry.traceId);
        return;
    }
  };

  return { sink, flush };
};

/**
 * Renders each trace as one ordered tree of its spans, events and logs when its root span ends,
 * and hands it to `write`. Replaces Effect's default console logger; a log outside any span is
 * printed by Effect's pretty logger. The spans come from the same capture as the live telemetry
 * dashboard's, so both show the same traces. Configured by `EFFECT_DEBUG_TERMINAL_ATTRIBUTES`,
 * `EFFECT_DEBUG_TERMINAL_PATTERN`, `EFFECT_DEBUG_TERMINAL_FLUSH` (default five seconds: a trace
 * still running after that prints what it has so far, then again as it goes) and `FORCE_COLOR`;
 * the dashboard's own requests are left out unless `EFFECT_DEBUG_DASHBOARD_TRACES`.
 */
export const makePrettyLoggerLayer = (write: PrettySpanWriter = writeToConsole) =>
  captureInto(
    Effect.gen(function* () {
      const logSpanAttributes = yield* Config.Boolean('EFFECT_DEBUG_TERMINAL_ATTRIBUTES').pipe(
        Config.withDefault(false),
      );
      const forceColor = yield* Config.String('FORCE_COLOR').pipe(Config.withDefault(''));
      const spanPatternSource = yield* Config.String('EFFECT_DEBUG_TERMINAL_PATTERN').pipe(
        Config.withDefault('.'),
      );
      const spanPattern = yield* Effect.try(() => new RegExp(spanPatternSource)).pipe(
        Effect.orElseSucceed(() => /./),
      );
      const flushMs = Duration.toMillis(
        yield* Config.Duration('EFFECT_DEBUG_TERMINAL_FLUSH').pipe(
          Config.withDefault(Duration.seconds(5)),
        ),
      );
      const { sink, flush } = makePrettySink(
        { spanPattern, logSpanAttributes, useColors: forceColor !== '0', write },
        flushMs,
      );
      yield* Effect.sleep(Math.max(10, flushMs / 2)).pipe(
        Effect.andThen(Effect.sync(() => flush(Date.now()))),
        Effect.forever,
        Effect.forkScoped,
      );
      return sink;
    }),
    { replacesConsole: true },
  );

/** `makePrettyLoggerLayer()`, writing to the console: failed traces to stderr, others to stdout. */
export const PrettyLoggerLayer = makePrettyLoggerLayer();

/** The minimum log level from `LOG_LEVEL`, `Info` (Effect's own default) when unset. */
export const LogLevelLayer = Layer.unwrap(
  Effect.map(Config.LogLevel('LOG_LEVEL').pipe(Config.withDefault('Info')), (level) =>
    Layer.succeed(References.MinimumLogLevel)(level),
  ),
);
