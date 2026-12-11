import {
  Cause,
  Config,
  Context,
  Data,
  Effect,
  Exit,
  Formatter,
  Layer,
  Logger,
  Match,
  Option,
  References,
  Tracer,
} from 'effect';
import { dashboardAttribute } from './internal/dashboard.ts';
import { delegateKey, findOwnSpan, optionsForDelegate } from './internal/delegatingSpan.ts';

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

type StructuredLog = ReturnType<(typeof Logger.formatStructured)['log']>;
type SpanEventAttributes = NonNullable<Parameters<Tracer.Span['event']>[2]>;

class DevLogEntry extends Data.TaggedClass('Log')<{ readonly log: StructuredLog }> {}

class DevSpanEventEntry extends Data.TaggedClass('Event')<{
  readonly name: string;
  readonly attributes: SpanEventAttributes;
}> {}

class DevSpanNode extends Data.TaggedClass('Span')<{
  readonly name: string;
  readonly kind: Tracer.SpanKind;
  readonly span: Tracer.Span;
  readonly startTime: bigint;
  readonly parent: DevSpanNode | undefined;
  readonly entries: Array<DevTreeEntry>;
}> {
  endTime: bigint | undefined = undefined;
  exit: Exit.Exit<unknown, unknown> | undefined = undefined;
}

type DevTreeEntry = DevLogEntry | DevSpanEventEntry | DevSpanNode;

interface DevTreeState {
  readonly spans: WeakMap<object, DevSpanNode | undefined>;
  readonly spanPattern: RegExp;
  readonly logSpanAttributes: boolean;
  readonly useColors: boolean;
  readonly logDashboardSpans: boolean;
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

const formatDuration = (startTime: bigint, endTime: bigint | undefined) => {
  if (endTime === undefined) return 'running';
  const milliseconds = Number(endTime - startTime) / 1_000_000;
  if (milliseconds < 10) return `${milliseconds.toFixed(1)}ms`;
  return `${Math.round(milliseconds)}ms`;
};

const formatAttributes = (state: DevTreeState, attributes: SpanEventAttributes) => {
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

const formatSpan = (state: DevTreeState, node: DevSpanNode) => {
  const status = node.exit === undefined ? 'RUNNING' : Exit.isSuccess(node.exit) ? 'OK' : 'ERROR';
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
  const attributes = state.logSpanAttributes
    ? formatAttributes(state, Object.fromEntries(node.span.attributes))
    : '';
  const urlPath = node.span.attributes.get('url.path');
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
  } ${color(state, formatDuration(node.startTime, node.endTime), devColors.dim)}${attributes}`;
};

const logLevelColor = (level: StructuredLog['level']) => {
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

const logLevelSymbol = (level: StructuredLog['level']) => {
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

const formatLog = (state: DevTreeState, entry: DevLogEntry) => {
  const messages = Array.isArray(entry.log.message) ? entry.log.message : [entry.log.message];
  const message = messages
    .map((value) => (typeof value === 'string' ? value : Formatter.format(value)))
    .join(' ');
  const annotations = formatAttributes(state, {
    ...entry.log.annotations,
    ...Object.fromEntries(
      Object.entries(entry.log.spans).map(([key, value]) => [key, `${value}ms`]),
    ),
  });
  const cause = entry.log.cause === undefined ? '' : `\n${entry.log.cause}`;

  return `${color(
    state,
    `${logLevelSymbol(entry.log.level)} ${entry.log.level.padEnd(5)}`,
    logLevelColor(entry.log.level),
    devColors.bold,
  )} ${color(state, message, devColors.bold)}${annotations}${cause}`;
};

const formatSpanEvent = (state: DevTreeState, entry: DevSpanEventEntry) =>
  `${color(state, `${devSymbols.event} EVENT`, devColors.magenta)} ${entry.name}${formatAttributes(state, entry.attributes)}`;

const renderTreeEntry = (
  state: DevTreeState,
  entry: DevTreeEntry,
  prefix: string,
  isLast: boolean,
  lines: Array<string>,
) => {
  const connector = isLast ? '└─ ' : '├─ ';
  const value = Match.value(entry).pipe(
    Match.tag('Span', (span) => formatSpan(state, span)),
    Match.tag('Log', (log) => formatLog(state, log)),
    Match.tag('Event', (event) => formatSpanEvent(state, event)),
    Match.exhaustive,
  );
  const valueLines = value.split('\n');
  lines.push(`${prefix}${connector}${valueLines[0]}`);

  const continuationPrefix = `${prefix}${isLast ? '   ' : '│  '}`;
  for (let index = 1; index < valueLines.length; index++) {
    lines.push(`${continuationPrefix}${valueLines[index]}`);
  }

  if (!(entry instanceof DevSpanNode)) return;

  for (const [index, child] of entry.entries.entries()) {
    renderTreeEntry(state, child, continuationPrefix, index === entry.entries.length - 1, lines);
  }
};

const renderTree = (state: DevTreeState, root: DevSpanNode) => {
  const lines = [formatSpan(state, root)];
  for (const [index, entry] of root.entries.entries()) {
    renderTreeEntry(state, entry, '', index === root.entries.length - 1, lines);
  }
  return `\n${lines.join('\n')}`;
};

class DevelopmentSpan extends Tracer.NativeSpan {
  readonly delegate: Tracer.Span;
  get [delegateKey]() {
    return this.delegate;
  }
  readonly visibleNode: DevSpanNode | undefined;
  readonly node: DevSpanNode | undefined;
  readonly state: DevTreeState;

  constructor(
    options: Parameters<Tracer.Tracer['span']>[0],
    delegate: Tracer.Span,
    visibleNode: DevSpanNode | undefined,
    node: DevSpanNode | undefined,
    state: DevTreeState,
  ) {
    super(options);
    this.delegate = delegate;
    this.visibleNode = visibleNode;
    this.node = node;
    this.state = state;
    this._traceId = delegate.traceId;
    this._spanId = delegate.spanId;
  }

  override end(endTime: bigint, exit: Exit.Exit<unknown, unknown>) {
    super.end(endTime, exit);
    this.delegate.end(endTime, exit);
    const node = this.visibleNode;
    if (node === undefined || node.endTime !== undefined) return;

    node.endTime = endTime;
    node.exit = exit;
    if (node.parent !== undefined) return;
    if (!this.state.logDashboardSpans && this.attributes.get(dashboardAttribute) === true) return;

    this.state.write({
      traceId: this.delegate.traceId,
      spanId: this.delegate.spanId,
      status: Exit.isSuccess(exit) ? 'success' : 'failure',
      text: renderTree(this.state, node),
      plainText: renderTree({ ...this.state, useColors: false }, node),
    });
  }

  override attribute(...args: Parameters<Tracer.Span['attribute']>) {
    super.attribute(...args);
    this.delegate.attribute(...args);
  }

  override event(name: string, startTime: bigint, attributes: SpanEventAttributes = {}) {
    super.event(name, startTime, attributes);
    this.delegate.event(name, startTime, attributes);
    this.node?.entries.push(new DevSpanEventEntry({ name, attributes }));
  }

  override addLinks(...args: Parameters<Tracer.Span['addLinks']>) {
    super.addLinks(...args);
    this.delegate.addLinks(...args);
  }
}

const makeDevelopmentTracer = (delegate: Tracer.Tracer, state: DevTreeState): Tracer.Tracer =>
  Tracer.make({
    span(options) {
      const span = delegate.span(optionsForDelegate(options));
      const ownParent = Option.isSome(options.parent)
        ? findOwnSpan(options.parent.value, (candidate) => state.spans.has(candidate))
        : undefined;
      const parent = ownParent === undefined ? undefined : state.spans.get(ownParent);
      const node = matchesSpanPattern(state, options.name)
        ? new DevSpanNode({
            name: options.name,
            kind: options.kind,
            span,
            startTime: options.startTime,
            parent,
            entries: [],
          })
        : parent;

      const isVisibleSpan = node !== undefined && node.span === span;
      if (isVisibleSpan) parent?.entries.push(node);

      const wrappedSpan = new DevelopmentSpan(
        options,
        span,
        isVisibleSpan ? node : undefined,
        node,
        state,
      );

      state.spans.set(wrappedSpan, node);
      return wrappedSpan;
    },
    context: delegate.context,
  });

const fallbackPrettyLogger = Logger.consolePretty();

const makeDevelopmentLogger = (state: DevTreeState) =>
  Logger.make((options) => {
    const span = options.fiber.cache.span;
    const ownSpan =
      span === undefined ? undefined : findOwnSpan(span, (candidate) => state.spans.has(candidate));
    const node = ownSpan === undefined ? undefined : state.spans.get(ownSpan);
    if (node === undefined) {
      fallbackPrettyLogger.log(options);
      return;
    }

    node.entries.push(new DevLogEntry({ log: Logger.formatStructured.log(options) }));
  });

/**
 * Buffers each development trace until its root span ends, then renders its spans,
 * events, and logs as one ordered tree and hands it to `write`. Outside development it
 * provides nothing. Configured by `EFFECT_SPAN_LOGS`, `EFFECT_SPAN_LOG_ATTRIBUTES`,
 * `EFFECT_SPAN_LOG_PATTERN`, `EFFECT_SPAN_LOG_DASHBOARD` and `FORCE_COLOR`.
 */
export const makeDevelopmentLoggerLayer = (write: PrettySpanWriter = writeToConsole) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const nodeEnv = yield* Config.String('NODE_ENV').pipe(Config.withDefault('development'));
      if (nodeEnv !== 'development') return Layer.empty;

      const logEffectSpans = yield* Config.Boolean('EFFECT_SPAN_LOGS').pipe(
        Config.withDefault(true),
      );
      if (!logEffectSpans) return Logger.layer([Logger.consolePretty()]);

      const logSpanAttributes = yield* Config.Boolean('EFFECT_SPAN_LOG_ATTRIBUTES').pipe(
        Config.withDefault(false),
      );
      // The live telemetry dashboard polls every 750ms: its requests stay out of the terminal unless asked for.
      const logDashboardSpans = yield* Config.Boolean('EFFECT_SPAN_LOG_DASHBOARD').pipe(
        Config.withDefault(false),
      );
      const forceColor = yield* Config.String('FORCE_COLOR').pipe(Config.withDefault(''));
      const spanPatternSource = yield* Config.String('EFFECT_SPAN_LOG_PATTERN').pipe(
        Config.withDefault('.'),
      );
      const spanPattern = yield* Effect.try(() => new RegExp(spanPatternSource)).pipe(
        Effect.orElseSucceed(() => /./),
      );

      return Layer.effectContext(
        Effect.gen(function* () {
          const delegate = yield* Effect.tracer;
          const currentLoggers = yield* Logger.CurrentLoggers;
          const state: DevTreeState = {
            spans: new WeakMap(),
            spanPattern,
            logSpanAttributes,
            useColors: forceColor !== '0',
            logDashboardSpans,
            write,
          };
          const loggers = new Set(
            [...currentLoggers].filter(
              (logger) => logger !== Logger.defaultLogger && logger !== Logger.tracerLogger,
            ),
          );
          loggers.add(makeDevelopmentLogger(state));

          return Context.empty().pipe(
            Context.add(Tracer.Tracer, makeDevelopmentTracer(delegate, state)),
            Context.add(Logger.CurrentLoggers, loggers),
          );
        }),
      );
    }),
  );

/** `makeDevelopmentLoggerLayer()`, writing to the console. */
export const DevelopmentLoggerLayer = makeDevelopmentLoggerLayer();

/** Outside development: replaces the default logger with one JSON line per log. */
export const ProductionLoggerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const nodeEnv = yield* Config.String('NODE_ENV').pipe(Config.withDefault('development'));
    if (nodeEnv === 'development') return Layer.empty;

    return Layer.effectContext(
      Effect.gen(function* () {
        const currentLoggers = yield* Logger.CurrentLoggers;
        const loggers = new Set(
          [...currentLoggers].filter(
            (logger) => logger !== Logger.defaultLogger && logger !== Logger.tracerLogger,
          ),
        );
        loggers.add(Logger.consoleJson);
        return Context.make(Logger.CurrentLoggers, loggers);
      }),
    );
  }),
);

/** `LOG_LEVEL`, defaulting to `Debug` in development and `Info` elsewhere. */
export const LogLevelLayer = Layer.unwrap(
  Effect.gen(function* () {
    const nodeEnv = yield* Config.String('NODE_ENV').pipe(Config.withDefault('development'));
    const level = yield* Config.LogLevel('LOG_LEVEL').pipe(
      Config.withDefault(nodeEnv === 'development' ? 'Debug' : 'Info'),
    );
    return Layer.succeed(References.MinimumLogLevel)(level);
  }),
);

/** Pretty span trees in development, JSON lines elsewhere, and the `LOG_LEVEL` minimum. */
export const LoggerLayer = Layer.mergeAll(
  DevelopmentLoggerLayer,
  ProductionLoggerLayer,
  LogLevelLayer,
);
