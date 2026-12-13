/**
 * What the MCP tools and events answer, read from a snapshot of the telemetry store: plain
 * functions from data to the text an agent reads. Text, not JSON: an agent reads a tree or a list
 * of lines faster than nested objects, and each line names the ids the other tools take.
 */
import type {
  LiveTelemetryLogRecord,
  LiveTelemetrySnapshot,
  LiveTelemetrySpan,
  LiveTelemetryTrace,
} from '../internal/liveTelemetryService.ts';

export const logLevels = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'] as const;
export type LogLevel = (typeof logLevels)[number];

const levelRank = (level: string) => {
  const rank = logLevels.indexOf(level.toUpperCase() as LogLevel);
  return rank === -1 ? 0 : rank;
};

export const atLeast = (level: string, minimum: LogLevel) => levelRank(level) >= levelRank(minimum);

/** `30s`, `15m`, `6h`, `7d`: how far back, in milliseconds. */
export const parseSince = (since: string | undefined): number | undefined => {
  if (since === undefined) return undefined;
  const match = /^(\d+)(s|m|h|d)$/.exec(since.trim());
  if (match === null) return undefined;
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[
    match[2] as 's' | 'm' | 'h' | 'd'
  ];
  return Number(match[1]) * unit;
};

const iso = (milliseconds: number) => new Date(milliseconds).toISOString();

const formatDuration = (milliseconds: number | undefined) =>
  milliseconds === undefined
    ? 'running'
    : milliseconds < 10
      ? `${milliseconds.toFixed(1)}ms`
      : `${Math.round(milliseconds)}ms`;

const clip = (text: string, limit: number) =>
  text.length <= limit ? text : `${text.slice(0, limit)}…`;

const firstLine = (text: string) => text.split('\n', 1)[0] ?? '';

const indent = (text: string, prefix: string) =>
  text
    .split('\n')
    .map((line) => `${prefix}${line}`)
    .join('\n');

/** FNV-1a: a short, stable id for an error group, the same across restarts. */
const fingerprintOf = (key: string) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
};

/**
 * Whether the trace ended, and how: `running` while its root span has not ended, even when a span
 * in it failed already (the snapshot calls that one `failure`).
 */
export const traceStatus = (trace: LiveTelemetryTrace) =>
  trace.spans.find((span) => span.spanId === trace.rootSpanId)?.status ?? 'running';

/** Every trace the snapshot holds, newest first: the running ones and the completed ones. */
export const tracesOf = (snapshot: LiveTelemetrySnapshot) =>
  [...snapshot.activeTraces, ...snapshot.completedTraces].toSorted(
    (left, right) => right.startedAt - left.startedAt,
  );

const childrenOf = (trace: LiveTelemetryTrace) => {
  const ids = new Set(trace.spans.map((span) => span.spanId));
  const children = new Map<string | undefined, Array<LiveTelemetrySpan>>();
  for (const span of trace.spans) {
    // A span whose parent is not in the trace (a remote parent) is a root here.
    const parent =
      span.parentSpanId !== undefined && ids.has(span.parentSpanId) ? span.parentSpanId : undefined;
    const siblings = children.get(parent) ?? [];
    siblings.push(span);
    children.set(parent, siblings);
  }
  return children;
};

/**
 * The spans a failure started in: failed spans none of whose children failed. Their ancestors fail
 * with the same cause; these say where. Interruptions are left out.
 */
export const originFailures = (trace: LiveTelemetryTrace) => {
  const children = childrenOf(trace);
  return trace.spans.filter(
    (span) =>
      span.status === 'failure' &&
      span.failure?.kind !== 'interruption' &&
      !(children.get(span.spanId) ?? []).some((child) => child.status === 'failure'),
  );
};

/**
 * How a trace failed. `unhandled`: its root span failed (an error nothing caught: a 500).
 * `defect`: a die or a throw, anywhere in it. `handled`: only expected errors that were caught,
 * in a trace that ended well (a 404 for a missing order). A trace still running is neither
 * unhandled nor handled yet.
 */
export const failureOf = (trace: LiveTelemetryTrace) => {
  const origins = originFailures(trace);
  const status = traceStatus(trace);
  const root = trace.spans.find((span) => span.spanId === trace.rootSpanId);
  return {
    origins,
    unhandled: status === 'failure' && root?.failure?.kind !== 'interruption',
    defect: origins.some((span) => span.failure?.kind === 'defect'),
    handled: status === 'success' && origins.length > 0,
    interrupted: status === 'failure' && root?.failure?.kind === 'interruption',
  };
};

/** The name of a span as the dashboard shows it: a server span with its route. */
const spanLabel = (span: LiveTelemetrySpan) => {
  const route = span.attributes['http.route'] ?? span.attributes['url.path'];
  return (span.kind === 'server' || span.kind === 'client') &&
    typeof route === 'string' &&
    !span.name.includes(route)
    ? `${span.name} ${route}`
    : span.name;
};

// --- One trace, as a tree ------------------------------------------------------------------------

export interface RenderOptions {
  /** Only the failed spans and their ancestors, with their warnings and errors. */
  readonly errorsOnly?: boolean | undefined;
  readonly maxSpans?: number | undefined;
  /** Characters at most; past it, the tree ends with a note. */
  readonly maxLength?: number | undefined;
}

const renderAttributes = (attributes: Readonly<Record<string, string | number | boolean>>) => {
  const entries = Object.entries(attributes);
  return entries.length === 0
    ? ''
    : ` {${entries.map(([key, value]) => `${key}=${clip(String(value), 200)}`).join(' ')}}`;
};

const renderFailure = (span: LiveTelemetrySpan) => {
  const failure = span.failure;
  if (failure === undefined) return '';
  return ` [${failure.kind}${failure.tag === undefined ? '' : ` ${failure.tag}`}]`;
};

/** A trace as a tree: its spans with their outcome, logs and events in the order they happened. */
export const renderTrace = (trace: LiveTelemetryTrace, options: RenderOptions = {}) => {
  const children = childrenOf(trace);
  const origins = new Set(originFailures(trace).map((span) => span.spanId));
  // A log of a failure printed above (HttpLogger's 500) points to it instead of repeating it.
  const printedCauses = new Map<string, string>();
  for (const span of originFailures(trace)) {
    if (span.failure?.cause !== undefined) printedCauses.set(span.failure.cause, span.name);
  }
  // The failed spans and their ancestors: what `errorsOnly` keeps.
  const byId = new Map(trace.spans.map((span) => [span.spanId, span]));
  const failedBelow = new Set<string>();
  for (const span of trace.spans) {
    let current: LiveTelemetrySpan | undefined = span.status === 'failure' ? span : undefined;
    while (current !== undefined && !failedBelow.has(current.spanId)) {
      failedBelow.add(current.spanId);
      current = current.parentSpanId === undefined ? undefined : byId.get(current.parentSpanId);
    }
  }

  const maxSpans = options.maxSpans ?? 200;
  const lines = [
    `Trace ${trace.traceId} · ${trace.name} · ${traceStatus(trace)} · ${formatDuration(
      traceStatus(trace) === 'running' ? undefined : trace.durationMs,
    )} · started ${iso(trace.startedAt)} · ${trace.spans.length} spans`,
  ];
  let rendered = 0;
  let skipped = 0;

  const visit = (span: LiveTelemetrySpan, prefix: string, connector: string, isRoot: boolean) => {
    if (options.errorsOnly === true && !failedBelow.has(span.spanId)) return;
    if (rendered >= maxSpans) {
      skipped += 1;
      return;
    }
    rendered += 1;
    const status =
      span.status === undefined ? '… running' : span.status === 'success' ? '✓' : '✗ ERROR';
    lines.push(
      `${prefix}${connector}${isRoot ? '◆' : '◇'} ${spanLabel(span)}${
        span.kind === 'internal' ? '' : ` (${span.kind})`
      }  ${status}${renderFailure(span)} ${formatDuration(span.durationMs)} span=${span.spanId}${renderAttributes(span.attributes)}`,
    );
    const inner = `${prefix}${isRoot ? '' : connector === '└─ ' ? '   ' : '│  '}`;
    if (origins.has(span.spanId) && span.failure?.cause !== undefined) {
      lines.push(indent(span.failure.cause, `${inner}│    `));
    }
    type Item =
      | { readonly at: number; readonly span: LiveTelemetrySpan }
      | { readonly at: number; readonly line: string };
    const items: Array<Item> = [
      ...(children.get(span.spanId) ?? []).map((child) => ({ at: child.startedAt, span: child })),
      ...span.logs
        .filter((log) => options.errorsOnly !== true || atLeast(log.level, 'WARN'))
        .map((log) => ({
          at: log.timestamp,
          line: `${log.level.toUpperCase()} ${log.message}${renderAttributes(log.annotations)}${
            log.cause === undefined
              ? ''
              : printedCauses.has(log.cause)
                ? ` (cause: the failure of ${printedCauses.get(log.cause)}, above)`
                : `\n${log.cause}`
          }`,
        })),
      ...(options.errorsOnly === true ? [] : span.events).map((event) => ({
        at: event.timestamp,
        line: `↳ event ${event.name}${renderAttributes(event.attributes)}`,
      })),
    ].toSorted((left, right) => left.at - right.at);
    const visible = items.filter(
      (item) =>
        !('span' in item) || options.errorsOnly !== true || failedBelow.has(item.span.spanId),
    );
    for (const [index, item] of visible.entries()) {
      const last = index === visible.length - 1;
      if ('span' in item) {
        visit(item.span, inner, last ? '└─ ' : '├─ ', false);
      } else {
        const [head = '', ...rest] = item.line.split('\n');
        lines.push(`${inner}${last ? '└─ ' : '├─ '}${head}`);
        for (const line of rest) lines.push(`${inner}${last ? '   ' : '│  '}${line}`);
      }
    }
  };

  for (const root of children.get(undefined) ?? []) visit(root, '', '', true);
  if (skipped > 0) lines.push(`… ${skipped} more spans: raise max_spans to see them.`);
  const text = lines.join('\n');
  const maxLength = options.maxLength;
  return maxLength === undefined || text.length <= maxLength
    ? text
    : `${text.slice(0, maxLength)}\n… cut at ${maxLength} characters: read the rest with inspect_trace.`;
};

// --- Searching traces ----------------------------------------------------------------------------

export interface TraceFilter {
  readonly since?: string | undefined;
  readonly status?: 'running' | 'success' | 'failure' | undefined;
  readonly span_name?: string | undefined;
  readonly error_tag?: string | undefined;
  readonly min_duration_ms?: number | undefined;
  readonly max_duration_ms?: number | undefined;
  readonly attribute_key?: string | undefined;
  readonly attribute_value?: string | undefined;
  readonly text?: string | undefined;
}

const includes = (haystack: string, needle: string) =>
  haystack.toLowerCase().includes(needle.toLowerCase());

export const matchesTrace = (trace: LiveTelemetryTrace, filter: TraceFilter, now: number) => {
  const window = parseSince(filter.since);
  if (window !== undefined && trace.startedAt < now - window) return false;
  if (filter.status !== undefined && trace.status !== filter.status) return false;
  if (
    filter.span_name !== undefined &&
    !includes(trace.name, filter.span_name) &&
    !trace.spans.some((span) => includes(span.name, filter.span_name ?? ''))
  )
    return false;
  if (
    filter.error_tag !== undefined &&
    !trace.spans.some((span) => span.failure?.tag === filter.error_tag)
  )
    return false;
  if (
    filter.min_duration_ms !== undefined &&
    (trace.status === 'running' || trace.durationMs < filter.min_duration_ms)
  )
    return false;
  if (filter.max_duration_ms !== undefined && trace.durationMs > filter.max_duration_ms)
    return false;
  if (filter.attribute_key !== undefined) {
    const key = filter.attribute_key;
    const found = trace.spans.some(
      (span) =>
        key in span.attributes &&
        (filter.attribute_value === undefined ||
          String(span.attributes[key]) === filter.attribute_value),
    );
    if (!found) return false;
  }
  if (filter.text !== undefined) {
    const text = filter.text;
    const found =
      includes(trace.traceId, text) ||
      includes(trace.name, text) ||
      trace.spans.some(
        (span) =>
          includes(span.name, text) ||
          Object.values(span.attributes).some((value) => includes(String(value), text)) ||
          (span.failure?.cause !== undefined && includes(span.failure.cause, text)) ||
          span.logs.some(
            (log) =>
              includes(log.message, text) || (log.cause !== undefined && includes(log.cause, text)),
          ),
      );
    if (!found) return false;
  }
  return true;
};

/** One line per trace: what it was, how it ended, and the failure that ended it. */
export const traceLine = (trace: LiveTelemetryTrace) => {
  const { origins: failures, handled } = failureOf(trace);
  const failure = failures[0];
  const error =
    failure === undefined
      ? ''
      : ` · ${handled ? 'handled error' : 'failed'} in ${failure.name}: ${failure.failure?.tag ?? failure.failure?.kind ?? 'error'}${
          failure.failure?.tag === undefined && failure.failure?.cause !== undefined
            ? ` (${clip(firstLine(failure.failure.cause), 120)})`
            : ''
        }${failures.length > 1 ? ` (+${failures.length - 1} more)` : ''}`;
  return `${trace.traceId} · ${iso(trace.startedAt)} · ${traceStatus(trace)} · ${formatDuration(
    traceStatus(trace) === 'running' ? undefined : trace.durationMs,
  )} · ${trace.name} · ${trace.spans.length} spans${error}`;
};

export interface Page {
  readonly limit: number;
  readonly offset: number;
}

const paged = <A>(
  items: ReadonlyArray<A>,
  page: Page,
  render: (item: A) => string,
  noun: string,
) => {
  const slice = items.slice(page.offset, page.offset + page.limit);
  if (items.length === 0) return `No ${noun} match.`;
  const more =
    page.offset + slice.length < items.length
      ? `\n${items.length - page.offset - slice.length} more: offset=${page.offset + slice.length}.`
      : '';
  return `${items.length} ${noun}, newest first (showing ${page.offset + 1}-${page.offset + slice.length}):\n${slice
    .map(render)
    .join('\n')}${more}`;
};

export const searchTraces = (
  snapshot: LiveTelemetrySnapshot,
  filter: TraceFilter,
  page: Page,
  now: number,
) =>
  paged(
    tracesOf(snapshot).filter((trace) => matchesTrace(trace, filter, now)),
    page,
    traceLine,
    'traces',
  );

export const findTrace = (snapshot: LiveTelemetrySnapshot, traceId: string) =>
  tracesOf(snapshot).find((trace) => trace.traceId === traceId.toLowerCase().trim());

export const inspectSpan = (snapshot: LiveTelemetrySnapshot, traceId: string, spanId: string) => {
  const trace = findTrace(snapshot, traceId);
  if (trace === undefined) return `No trace ${traceId}: it was never recorded, or is gone.`;
  const span = trace.spans.find((candidate) => candidate.spanId === spanId.trim());
  if (span === undefined) return `Trace ${traceId} has no span ${spanId}.`;
  const lines = [
    `Span ${span.spanId} · ${spanLabel(span)} (${span.kind}) in trace ${trace.traceId} · ${trace.name}`,
    `parent: ${span.parentSpanId ?? 'none (root)'}`,
    `started: ${iso(span.startedAt)} · duration: ${formatDuration(span.durationMs)} · status: ${span.status ?? 'running'}`,
  ];
  if (span.failure !== undefined) {
    lines.push(
      `failure: ${span.failure.kind}${span.failure.tag === undefined ? '' : ` ${span.failure.tag}`}`,
    );
    if (span.failure.cause !== undefined) lines.push(indent(span.failure.cause, '  '));
  }
  const attributes = Object.entries(span.attributes);
  lines.push(`attributes (${attributes.length}):`);
  for (const [key, value] of attributes) lines.push(`  ${key} = ${String(value)}`);
  lines.push(`logs (${span.logs.length}):`);
  for (const log of span.logs) {
    lines.push(
      `  ${iso(log.timestamp)} ${log.level.toUpperCase()} ${log.message}${renderAttributes(log.annotations)}`,
    );
    if (log.cause !== undefined) lines.push(indent(log.cause, '    '));
  }
  lines.push(`events (${span.events.length}):`);
  for (const event of span.events)
    lines.push(`  ${iso(event.timestamp)} ${event.name}${renderAttributes(event.attributes)}`);
  return lines.join('\n');
};

// --- Logs ----------------------------------------------------------------------------------------

export interface LogFilter {
  readonly since?: string | undefined;
  readonly min_level?: LogLevel | undefined;
  readonly search?: string | undefined;
  readonly trace_id?: string | undefined;
  readonly span_id?: string | undefined;
  readonly annotation_key?: string | undefined;
  readonly annotation_value?: string | undefined;
}

export const matchesLog = (log: LiveTelemetryLogRecord, filter: LogFilter, now: number) => {
  const window = parseSince(filter.since);
  if (window !== undefined && log.timestamp < now - window) return false;
  if (filter.min_level !== undefined && !atLeast(log.level, filter.min_level)) return false;
  if (
    filter.search !== undefined &&
    !includes(log.message, filter.search) &&
    !(log.cause !== undefined && includes(log.cause, filter.search))
  )
    return false;
  if (filter.trace_id !== undefined && log.traceId !== filter.trace_id.toLowerCase().trim())
    return false;
  if (filter.span_id !== undefined && log.spanId !== filter.span_id.trim()) return false;
  if (filter.annotation_key !== undefined) {
    const value = log.annotations[filter.annotation_key];
    if (value === undefined) return false;
    if (filter.annotation_value !== undefined && value !== filter.annotation_value) return false;
  }
  return true;
};

export const logLine = (log: LiveTelemetryLogRecord) =>
  `${iso(log.timestamp)} ${log.level.toUpperCase()} ${log.message}${renderAttributes(log.annotations)}${
    log.traceId === undefined ? ' · outside any span' : ` · trace=${log.traceId} span=${log.spanId}`
  }${log.cause === undefined ? '' : `\n${indent(log.cause, '    ')}`}`;

export const searchLogs = (
  snapshot: LiveTelemetrySnapshot,
  filter: LogFilter,
  page: Page,
  now: number,
) =>
  paged(
    snapshot.logs.filter((log) => matchesLog(log, filter, now)).toReversed(),
    page,
    logLine,
    'logs',
  );

// --- Errors, grouped -----------------------------------------------------------------------------

export interface ErrorGroup {
  readonly fingerprint: string;
  /** `error` (expected, in the error channel), `defect` (a die or a throw), or `log` (an error log). */
  readonly kind: 'error' | 'defect' | 'log';
  readonly tag: string | undefined;
  /** Where it happened: the span it started in, or `log` for an error log outside a failed trace. */
  readonly where: string;
  readonly message: string;
  readonly cause: string | undefined;
  count: number;
  /** Of `count`, those caught in a trace that ended well. */
  handled: number;
  firstSeen: number;
  lastSeen: number;
  readonly traceIds: Array<string>;
  readonly roots: Set<string>;
}

/** The group a failure belongs to: one per kind, error tag (or first line of the cause) and span. */
export const failureKey = (span: LiveTelemetrySpan) =>
  `${span.failure?.kind ?? 'error'}|${span.failure?.tag ?? firstLine(span.failure?.cause ?? '')}|${span.name}`;

export const failureFingerprint = (span: LiveTelemetrySpan) => fingerprintOf(failureKey(span));

export const logFingerprint = (log: LiveTelemetryLogRecord) =>
  fingerprintOf(`log|${log.level.toUpperCase()}|${clip(log.message, 200)}`);

/**
 * The errors in the window, grouped: failed spans by kind, tag and the span they started in, and
 * error logs (`ERROR`, `FATAL`) written outside a failed trace (a caught error that was logged, a
 * log outside any span) by message.
 */
export const errorGroups = (
  snapshot: LiveTelemetrySnapshot,
  since: string | undefined,
  now: number,
) => {
  const window = parseSince(since);
  const from = window === undefined ? Number.NEGATIVE_INFINITY : now - window;
  const groups = new Map<string, ErrorGroup>();
  const add = (
    fingerprint: string,
    make: () => Omit<
      ErrorGroup,
      'count' | 'handled' | 'firstSeen' | 'lastSeen' | 'traceIds' | 'roots'
    >,
    at: number,
    trace: LiveTelemetryTrace | undefined,
    handled = false,
  ) => {
    let group = groups.get(fingerprint);
    if (group === undefined) {
      group = {
        ...make(),
        count: 0,
        handled: 0,
        firstSeen: at,
        lastSeen: at,
        traceIds: [],
        roots: new Set(),
      };
      groups.set(fingerprint, group);
    }
    group.count += 1;
    if (handled) group.handled += 1;
    group.firstSeen = Math.min(group.firstSeen, at);
    group.lastSeen = Math.max(group.lastSeen, at);
    if (trace !== undefined) {
      if (!group.traceIds.includes(trace.traceId)) group.traceIds.push(trace.traceId);
      group.roots.add(trace.name);
    }
  };

  const failedTraces = new Set<string>();
  for (const trace of tracesOf(snapshot)) {
    if (trace.startedAt < from) continue;
    const { origins, handled } = failureOf(trace);
    for (const span of origins) {
      failedTraces.add(trace.traceId);
      add(
        failureFingerprint(span),
        () => ({
          fingerprint: failureFingerprint(span),
          kind: span.failure?.kind === 'defect' ? 'defect' : 'error',
          tag: span.failure?.tag,
          where: span.name,
          message: firstLine(span.failure?.cause ?? span.failure?.tag ?? 'failed'),
          cause: span.failure?.cause,
        }),
        span.endedAt ?? span.startedAt,
        trace,
        handled,
      );
    }
  }
  const traces = new Map(tracesOf(snapshot).map((trace) => [trace.traceId, trace]));
  for (const log of snapshot.logs.toReversed()) {
    if (log.timestamp < from || !atLeast(log.level, 'ERROR')) continue;
    if (log.traceId !== undefined && failedTraces.has(log.traceId)) continue;
    add(
      logFingerprint(log),
      () => ({
        fingerprint: logFingerprint(log),
        kind: 'log',
        tag: undefined,
        where: log.traceId === undefined ? 'outside any span' : 'log',
        message: `${log.level.toUpperCase()} ${firstLine(log.message)}`,
        cause: log.cause,
      }),
      log.timestamp,
      log.traceId === undefined ? undefined : traces.get(log.traceId),
    );
  }
  return [...groups.values()].toSorted(
    (left, right) => right.lastSeen - left.lastSeen || right.count - left.count,
  );
};

const groupLine = (group: ErrorGroup) =>
  `${group.fingerprint} · ${group.kind}${group.tag === undefined ? '' : ` ${group.tag}`} in ${group.where} · ${group.count}×${
    group.handled === 0
      ? ''
      : group.handled === group.count
        ? ' (handled)'
        : ` (${group.handled} handled)`
  } · last ${iso(group.lastSeen)} · first ${iso(group.firstSeen)}\n    ${clip(group.message, 200)}${
    group.roots.size === 0 ? '' : `\n    during: ${[...group.roots].slice(0, 3).join(', ')}`
  }${group.traceIds.length === 0 ? '' : `\n    traces: ${group.traceIds.slice(0, 3).join(', ')}`}`;

export const findErrors = (
  snapshot: LiveTelemetrySnapshot,
  since: string | undefined,
  limit: number,
  now: number,
) => {
  const groups = errorGroups(snapshot, since, now);
  if (groups.length === 0) return 'No errors: no failed span, no error log.';
  return `${groups.length} error groups, most recent first (error_detail takes a fingerprint):\n${groups
    .slice(0, limit)
    .map(groupLine)
    .join('\n')}`;
};

export const errorDetail = (snapshot: LiveTelemetrySnapshot, fingerprint: string, now: number) => {
  const group = errorGroups(snapshot, undefined, now).find(
    (candidate) => candidate.fingerprint === fingerprint.trim(),
  );
  if (group === undefined) return `No error group ${fingerprint}: find_errors lists them.`;
  const latest =
    group.traceIds[0] === undefined ? undefined : findTrace(snapshot, group.traceIds[0]);
  return [
    groupLine(group),
    '',
    'cause:',
    indent(group.cause ?? group.message, '  '),
    ...(latest === undefined
      ? []
      : ['', 'latest trace, failed spans only:', renderTrace(latest, { errorsOnly: true })]),
  ].join('\n');
};

// --- Overview ------------------------------------------------------------------------------------

const percentile = (sorted: ReadonlyArray<number>, fraction: number) =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;

export const persistenceWarning =
  'Warning: this telemetry is kept in memory only. A restart of the program (a --watch reload) forgets every trace and log recorded before it. To keep them, provide a persistent store: makeDebugLayer(TelemetryStore.batched({ write, snapshot })).';

export const overview = (
  snapshot: LiveTelemetrySnapshot,
  options: {
    readonly since: string | undefined;
    readonly persistent: boolean;
    readonly now: number;
  },
) => {
  const traces = tracesOf(snapshot).filter((trace) =>
    matchesTrace(trace, { since: options.since }, options.now),
  );
  const failed = traces.filter((trace) => trace.status === 'failure');
  const running = traces.filter((trace) => trace.status === 'running');
  const operations = new Map<
    string,
    { calls: number; failures: number; durations: Array<number>; kind: string }
  >();
  for (const trace of traces) {
    for (const span of trace.spans) {
      if (span.durationMs === undefined) continue;
      const name = spanLabel(span);
      const operation = operations.get(name) ?? {
        calls: 0,
        failures: 0,
        durations: [],
        kind: span.kind,
      };
      operation.calls += 1;
      if (span.status === 'failure') operation.failures += 1;
      operation.durations.push(span.durationMs);
      operations.set(name, operation);
    }
  }
  const groups = errorGroups(snapshot, options.since, options.now);
  const lines = [
    `${traces.length} traces ${options.since === undefined ? 'retained' : `in the last ${options.since}`}: ${failed.length} failed, ${running.length} running. ${snapshot.logs.length} recent logs.`,
  ];
  if (!options.persistent) lines.push(persistenceWarning);
  lines.push(
    '',
    'Operations (span name · kind · calls · failures · p50 · p95), most called first:',
  );
  const sortedOperations = [...operations.entries()].toSorted(
    ([, left], [, right]) => right.calls - left.calls,
  );
  for (const [name, operation] of sortedOperations.slice(0, 30)) {
    const durations = operation.durations.toSorted((left, right) => left - right);
    lines.push(
      `  ${name} · ${operation.kind} · ${operation.calls} · ${operation.failures} · ${formatDuration(
        percentile(durations, 0.5),
      )} · ${formatDuration(percentile(durations, 0.95))}`,
    );
  }
  if (sortedOperations.length > 30) lines.push(`  … ${sortedOperations.length - 30} more`);
  lines.push(
    '',
    groups.length === 0 ? 'No errors.' : `Error groups (${groups.length}), most recent first:`,
  );
  for (const group of groups.slice(0, 5)) lines.push(`  ${groupLine(group)}`);
  if (failed.length > 0) {
    lines.push('', 'Latest failed traces:');
    for (const trace of failed.slice(0, 5)) lines.push(`  ${traceLine(trace)}`);
  }
  return lines.join('\n');
};
