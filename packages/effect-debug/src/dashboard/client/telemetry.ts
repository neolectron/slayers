/**
 * The dashboard's data and the pure functions that derive what it draws. Most of them are ported
 * verbatim from the original React page: the replay frame, the graph nodes, the edges, the lanes and
 * their rows, the timeline markers and the edge geometry. Nothing here touches the DOM.
 */

export type Status = 'success' | 'failure';

export interface TelemetryLog {
  readonly id: string;
  readonly timestamp: number;
  readonly level: string;
  readonly message: string;
  readonly cause?: string;
  readonly annotations: Readonly<Record<string, string>>;
}

export interface TelemetrySpan {
  readonly phase: 'start' | 'end';
  readonly name: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly kind: string;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly durationMs?: number;
  readonly status?: Status;
  /** Why it failed: an expected error (with its `_tag`), a defect or an interruption. */
  readonly failure?: SpanFailure;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly logs?: ReadonlyArray<TelemetryLog>;
}

export interface SpanFailure {
  readonly kind: 'error' | 'defect' | 'interruption';
  readonly tag?: string;
  /** As `Cause.pretty` prints it, stack included. */
  readonly cause?: string;
}

export interface TelemetryTrace {
  readonly traceId: string;
  readonly rootSpanId: string;
  readonly name: string;
  /** `running` only for the traces still in progress. */
  readonly status: 'running' | Status;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly durationMs: number;
  readonly spans: ReadonlyArray<TelemetrySpan>;
}

/** Every span name seen since the server started, with its totals. */
export interface RuntimeOperation {
  readonly name: string;
  readonly kind: string;
  readonly calls: number;
  readonly failures: number;
  readonly totalDurationMs: number;
  readonly lastSeenAt: number;
}

export interface RuntimeCall {
  readonly from: string;
  readonly to: string;
  readonly calls: number;
}

/** A layer built under `ServiceMap.observe`: the service keys it provides and read. */
export interface LayerBuild {
  readonly id: number;
  readonly parent: number | null;
  readonly provides: ReadonlyArray<string>;
  readonly requires: ReadonlyArray<string>;
  /** Keys its build could read: the services of layers built without the memo map show here. */
  readonly context: ReadonlyArray<string>;
  readonly startedAt: number;
  readonly durationMs: number | null;
  readonly status: 'running' | 'success' | 'failure';
}

export interface TelemetrySnapshot {
  readonly activeTraces: ReadonlyArray<TelemetryTrace>;
  readonly completedTraces: ReadonlyArray<TelemetryTrace>;
  readonly operations: ReadonlyArray<RuntimeOperation>;
  readonly calls: ReadonlyArray<RuntimeCall>;
  readonly layers: ReadonlyArray<LayerBuild>;
}

/** The part of the `slayers-effect-graph` JSON (version 2) the dashboard reads. */
export interface StaticGraph {
  readonly services: ReadonlyArray<{
    readonly key: string;
    readonly name: string;
    readonly requires: ReadonlyArray<string>;
    readonly methods: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly spanName: string | null;
      readonly calls: ReadonlyArray<string>;
    }>;
  }>;
  readonly programs: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly spanName: string | null;
    readonly file: string;
    readonly calls: ReadonlyArray<string>;
  }>;
}

export interface ArchitectureMethod {
  readonly id: string;
  readonly name: string;
  readonly spanName: string;
}

export interface ArchitectureService {
  /** `service:<key>` for a service known by its key, else `runtime:<owner>`. */
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly methods: ReadonlyArray<ArchitectureMethod>;
}

export interface ArchitectureProgram {
  readonly id: string;
  readonly name: string;
  readonly spanName: string;
  readonly domain: string;
  readonly owner: string | null;
}

/** An edge known before any trace draws it: a dependency, or a call. */
export interface ArchitectureEdge {
  readonly from: string;
  readonly to: string;
}

export interface ArchitectureGraph {
  readonly services: ReadonlyArray<ArchitectureService>;
  readonly programs: ReadonlyArray<ArchitectureProgram>;
  /** Between node ids. */
  readonly edges: ReadonlyArray<ArchitectureEdge>;
  /** Node ids of the services seen built: discovered before any span. */
  readonly builtNodeIds: ReadonlyArray<string>;
}

/** A node of the graph, before it has a lane. */
export interface GraphNode {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly spanNames: ReadonlyArray<string>;
  readonly methods: ReadonlyArray<ArchitectureMethod>;
}

/** A node in its lane: `group` is the lane's name, given by the grouping. */
export interface LaneNode extends GraphNode {
  readonly group: string;
}

export interface ArchitectureSearchOption {
  readonly id: string;
  readonly label: string;
  readonly searchValue: string;
  readonly group: string;
  readonly domain: string;
}

export interface GraphEdge {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly sourceSpanId: string;
  readonly playbackStartMs: number;
  readonly playbackEndMs: number;
  /** A call seen in an earlier trace, not in the one on screen. */
  readonly dormant?: true;
  /** Calls seen along it since the server started, when revealed: its traffic. */
  readonly calls?: number;
}

export interface EdgeGeometry {
  readonly path: string;
  readonly direction: 'up' | 'down' | 'left' | 'right';
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly controlX1: number;
  readonly controlY1: number;
  readonly controlX2: number;
  readonly controlY2: number;
}

export interface DrawnEdge extends GraphEdge, EdgeGeometry {}

export interface ReplaySpanTiming {
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly startMs: number;
  readonly durationMs: number;
}

export interface SpanPlaybackState {
  readonly phase: 'pending' | 'active' | 'complete';
  readonly progress: number;
}

export type ReplayTimelineMarker =
  | {
      readonly id: string;
      readonly kind: 'span';
      readonly spanId: string;
      readonly spanName: string;
      readonly timeMs: number;
      readonly offsetPercent: number;
      readonly status: Status;
    }
  | {
      readonly id: string;
      readonly kind: 'log';
      readonly spanId: string;
      readonly spanName: string;
      readonly timeMs: number;
      readonly offsetPercent: number;
      readonly log: TelemetryLog;
    };

/** A box in unscaled graph-surface pixels, like `DOMRect` but plain data. */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

// --- Replay -------------------------------------------------------------------------------------

export const getReplayFrameAt = (
  timeline: ReadonlyArray<ReplaySpanTiming>,
  playbackMs: number,
): {
  readonly spanPlaybackById: ReadonlyMap<string, SpanPlaybackState>;
  readonly runningSpanIds: ReadonlySet<string>;
} => {
  const spanPlaybackById = new Map<string, SpanPlaybackState>(
    timeline.map((span) => {
      if (playbackMs < span.startMs) {
        return [span.spanId, { phase: 'pending', progress: 0 }] as const;
      }
      if (span.durationMs <= 0 || playbackMs >= span.startMs + span.durationMs) {
        return [span.spanId, { phase: 'complete', progress: 1 }] as const;
      }
      return [
        span.spanId,
        {
          phase: 'active',
          progress: Math.min(1, Math.max(0, (playbackMs - span.startMs) / span.durationMs)),
        },
      ] as const;
    }),
  );
  const runningSpanIds = new Set(
    [...spanPlaybackById].flatMap(([spanId, playback]) =>
      playback.phase === 'active' ? [spanId] : [],
    ),
  );
  const timelineById = new Map(timeline.map((span) => [span.spanId, span]));
  for (const spanId of runningSpanIds) {
    let parentSpanId = timelineById.get(spanId)?.parentSpanId;
    while (parentSpanId) {
      runningSpanIds.delete(parentSpanId);
      parentSpanId = timelineById.get(parentSpanId)?.parentSpanId;
    }
  }
  return { runningSpanIds, spanPlaybackById };
};

export const replayLoopDelayMs = 500;

export const timelineOf = (trace: TelemetryTrace): ReadonlyArray<ReplaySpanTiming> =>
  trace.spans.map((span) => ({
    spanId: span.spanId,
    ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
    startMs: Math.max(0, span.startedAt - trace.startedAt),
    durationMs: span.durationMs ?? 0,
  }));

/** The wall-clock length of a full replay: 6 to 30 s at 1×, whatever the trace's own length. */
export const replayVisualDurationMs = (
  traceDurationMs: number,
  playbackSpeed: number,
  reduceMotion: boolean,
) => (reduceMotion ? 1 : Math.min(30_000, Math.max(6_000, traceDurationMs)) / playbackSpeed);

// --- Formatting and constants -------------------------------------------------------------------

/** A stable hue (0–359) for a column name: the same column has the same color everywhere. */
export const hueOf = (name: string) => {
  let hash = 2166136261;
  for (let index = 0; index < name.length; index++) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  // Golden-angle steps spread close hashes apart.
  return Math.round(((hash >>> 0) % 360) * 137.508) % 360;
};

/** How a duration reads: `slow` from 1 s, `warn` from 250 ms. */
export const durationToneOf = (durationMs: number) =>
  durationMs >= 1000 ? 'slow' : durationMs >= 250 ? 'warn' : 'normal';

/** What failed, in a few words: the error's tag, `Defect` or `Interrupted`. */
export const failureLabelOf = (failure: SpanFailure | undefined) =>
  failure === undefined
    ? undefined
    : failure.kind === 'error'
      ? (failure.tag ?? 'Error')
      : failure.kind === 'defect'
        ? 'Defect'
        : 'Interrupted';

const endOf = (span: TelemetrySpan) => span.endedAt ?? span.startedAt + (span.durationMs ?? 0);

/** Each span's own time: its duration, less the time its children cover. */
export const buildSelfTimes = (trace: TelemetryTrace | null): ReadonlyMap<string, number> => {
  const children = new Map<string, Array<TelemetrySpan>>();
  for (const span of trace?.spans ?? []) {
    if (span.parentSpanId === undefined) continue;
    const siblings = children.get(span.parentSpanId) ?? [];
    siblings.push(span);
    children.set(span.parentSpanId, siblings);
  }
  const result = new Map<string, number>();
  for (const span of trace?.spans ?? []) {
    const start = span.startedAt;
    const end = endOf(span);
    let covered = 0;
    let reached = start;
    const intervals = (children.get(span.spanId) ?? [])
      .map((child) => [Math.max(start, child.startedAt), Math.min(end, endOf(child))] as const)
      .filter(([from, to]) => to > from)
      .toSorted((left, right) => left[0] - right[0]);
    for (const [from, to] of intervals) {
      if (to <= reached) continue;
      covered += to - Math.max(from, reached);
      reached = to;
    }
    result.set(span.spanId, Math.max(0, end - start - covered));
  }
  return result;
};

/**
 * Where the trace broke: the failed span none of whose children failed, the earliest such one.
 * The callout jumps there; the waterfall marks it `origin`.
 */
export const errorOriginOf = (trace: TelemetryTrace | null): TelemetrySpan | undefined => {
  const failed = trace?.spans.filter((span) => span.status === 'failure') ?? [];
  const failedParents = new Set(failed.flatMap((span) => span.parentSpanId ?? []));
  return failed
    .filter((span) => !failedParents.has(span.spanId) && span.failure?.kind !== 'interruption')
    .toSorted((left, right) => left.startedAt - right.startedAt)[0];
};

/** Each column's share of the trace's self time, largest first: the trace's anatomy. */
export const buildAnatomy = (
  trace: TelemetryTrace | null,
  selfTimes: ReadonlyMap<string, number>,
  columnOfSpan: (spanId: string) => string | undefined,
): ReadonlyArray<{ readonly column: string; readonly ms: number; readonly share: number }> => {
  const byColumn = new Map<string, number>();
  for (const span of trace?.spans ?? []) {
    const column = columnOfSpan(span.spanId);
    if (column === undefined) continue;
    byColumn.set(column, (byColumn.get(column) ?? 0) + (selfTimes.get(span.spanId) ?? 0));
  }
  const total = [...byColumn.values()].reduce((sum, ms) => sum + ms, 0);
  return [...byColumn]
    .map(([column, ms]) => ({ column, ms, share: total === 0 ? 0 : ms / total }))
    .toSorted((left, right) => right.ms - left.ms || left.column.localeCompare(right.column));
};

export const formatDuration = (durationMs: number) => {
  if (durationMs < 1) return `${Math.round(durationMs * 1000)}µs`;
  if (durationMs < 1000) return `${durationMs.toFixed(durationMs < 10 ? 1 : 0)}ms`;
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(2)}s`;
  return `${Math.floor(durationMs / 60_000)}m ${Math.round((durationMs % 60_000) / 1000)}s`;
};

const clockFormat = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export const formatClock = (timestamp: number) => clockFormat.format(timestamp);

// --- Runtime service graph ----------------------------------------------------------------------

/** A server span is named after its route when it matched one: `GET` alone says nothing. */
export const operationNameOf = (span: Pick<TelemetrySpan, 'name' | 'kind' | 'attributes'>) => {
  const route = span.attributes['http.route'];
  return span.kind === 'server' && typeof route === 'string' && !span.name.includes(route)
    ? `${span.name} ${route}`
    : span.name;
};

/** `Orders.get` → `['Orders', 'get']`: the owner before the last dot, the method after it. */
export const splitQualifiedName = (name: string): readonly [string, string] | undefined => {
  const separator = name.lastIndexOf('.');
  if (separator <= 0 || separator === name.length - 1 || /\s/.test(name)) return undefined;
  return [name.slice(0, separator), name.slice(separator + 1)];
};

/** `app/Orders` → `Orders`: what a key names, for a service the static graph does not know. */
export const serviceNameOfKey = (key: string) => key.slice(key.lastIndexOf('/') + 1) || key;

export const serviceNodeId = (key: string) => `service:${key}`;

/**
 * The service graph, from every source, joined by service key:
 *
 * - the static graph (`slayers-effect-graph`): services, their methods by span name, programs, and
 *   what requires and calls what;
 * - the layers built under `ServiceMap.observe`: a service for each key one provides or could
 *   read, and its dependencies, the keys its build read;
 * - the span names seen at runtime: an unknown `Owner.method` becomes a method of the service named
 *   `Owner` (by class name or by the end of its key), else of a node `Owner` of its own; a span
 *   without a dot, or a server span, a program of its own.
 */
export const buildGraph = (
  staticGraph: StaticGraph | null,
  operations: ReadonlyArray<RuntimeOperation>,
  layers: ReadonlyArray<LayerBuild>,
): ArchitectureGraph => {
  const services = new Map<
    string,
    { id: string; name: string; domain: string; methods: Array<ArchitectureMethod> }
  >();
  const programs: Array<ArchitectureProgram> = [];
  /** Static method and program ids → node ids, for the static calls. */
  const nodeOfStaticId = new Map<string, string>();
  const pending: Array<ArchitectureEdge> = [];
  const serviceFor = (key: string, name = serviceNameOfKey(key)) => {
    const id = serviceNodeId(key);
    let service = services.get(id);
    if (service === undefined) {
      service = { id, name, domain: key, methods: [] };
      services.set(id, service);
    }
    return service;
  };

  for (const known of staticGraph?.services ?? []) {
    const service = serviceFor(known.key, known.name);
    for (const required of known.requires) {
      pending.push({ from: service.id, to: serviceNodeId(required) });
    }
    for (const method of known.methods) {
      nodeOfStaticId.set(method.id, service.id);
      if (method.spanName === null) continue;
      service.methods.push({ id: method.id, name: method.name, spanName: method.spanName });
      programs.push({
        id: method.id,
        name: method.name,
        spanName: method.spanName,
        domain: known.key,
        owner: known.name,
      });
    }
  }
  for (const program of staticGraph?.programs ?? []) {
    if (program.spanName === null) continue;
    nodeOfStaticId.set(program.id, program.id);
    programs.push({
      id: program.id,
      name: program.name,
      spanName: program.spanName,
      domain: program.file,
      owner: null,
    });
  }
  const staticCalls = [
    ...(staticGraph?.services.flatMap((service) => service.methods) ?? []),
    ...(staticGraph?.programs ?? []),
  ];

  const built = new Set<string>();
  for (const build of layers) {
    for (const key of build.context) built.add(serviceFor(key).id);
    for (const key of build.provides) {
      built.add(serviceFor(key).id);
      for (const required of build.requires) {
        if (required !== key)
          pending.push({ from: serviceNodeId(key), to: serviceNodeId(required) });
      }
    }
  }

  const ownerByName = new Map<string, string>();
  for (const service of services.values()) {
    ownerByName.set(service.name, service.id);
    ownerByName.set(serviceNameOfKey(service.domain), service.id);
  }
  const knownSpans = new Set(programs.map((program) => program.spanName));
  for (const operation of operations.toSorted((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    if (knownSpans.has(operation.name)) continue;
    const qualified = operation.kind === 'server' ? undefined : splitQualifiedName(operation.name);
    if (qualified === undefined) {
      programs.push({
        id: `program:${operation.name}`,
        name: operation.name,
        spanName: operation.name,
        domain: operation.kind,
        owner: null,
      });
      continue;
    }
    const [owner, method] = qualified;
    const id = ownerByName.get(owner) ?? `runtime:${owner}`;
    let service = services.get(id);
    if (service === undefined) {
      service = { id, name: owner, domain: 'runtime', methods: [] };
      services.set(id, service);
    }
    service.methods.push({ id: operation.name, name: method, spanName: operation.name });
    programs.push({
      id: operation.name,
      name: method,
      spanName: operation.name,
      domain: operation.kind,
      owner: service.name,
    });
  }

  for (const unit of staticCalls) {
    const from = nodeOfStaticId.get(unit.id);
    for (const call of unit.calls) {
      const to = nodeOfStaticId.get(call);
      if (from !== undefined && to !== undefined) pending.push({ from, to });
    }
  }
  const seen = new Set<string>();
  const edges = pending.filter((edge) => {
    const key = `${edge.from}\n${edge.to}`;
    if (edge.from === edge.to || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return {
    services: [...services.values()].toSorted((left, right) => left.id.localeCompare(right.id)),
    programs,
    edges,
    builtNodeIds: [...built],
  };
};

// --- Grouping: which lane each node goes in -----------------------------------------------------

/** A lane of the user's own: every node with a span name matching `pattern` goes in `lane`. */
export interface GroupRule {
  readonly lane: string;
  /** A case-insensitive glob over the whole span name: `*` matches anything. */
  readonly pattern: string;
}

/**
 * How nodes are grouped into lanes: the first rule matching a node wins; otherwise a node
 * serving HTTP goes in the handlers lane, and any other in the first `depth` segments of its dot
 * path (`Orders.repo.find` at depth 1 → `Orders`, at depth 2 → `Orders.repo`).
 */
export interface Grouping {
  readonly depth: number;
  readonly rules: ReadonlyArray<GroupRule>;
}

export const defaultGrouping: Grouping = { depth: 1, rules: [] };

export const maxGroupingDepth = 4;

export const handlersLane = 'Handlers';

/** The lane of spans whose name has no dot, and serve no HTTP: `checkout`, `main`… */
export const topLevelLane = 'Top level';

/** The dot path of the node owning a span: `Orders.repo.find` → `['Orders', 'repo']`. */
export const ownerPathOf = (spanName: string): ReadonlyArray<string> =>
  spanName
    .split('.')
    .filter((segment) => segment.length > 0)
    .slice(0, -1);

const globCache = new Map<string, RegExp>();

/** Whether `name` matches the glob `pattern`, case-insensitively: `*Repository.*`, `Policy.*`. */
export const globMatches = (pattern: string, name: string) => {
  let regExp = globCache.get(pattern);
  if (regExp === undefined) {
    const source = pattern
      .trim()
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    regExp = new RegExp(`^${source}$`, 'i');
    globCache.set(pattern, regExp);
  }
  return regExp.test(name);
};

/** The span names of the operations served over HTTP: the server spans, by both their names. */
export const buildServerSpanNames = (
  operations: ReadonlyArray<RuntimeOperation>,
  trace: TelemetryTrace | null,
): ReadonlySet<string> =>
  new Set([
    ...operations.flatMap((operation) => (operation.kind === 'server' ? [operation.name] : [])),
    ...(trace?.spans.flatMap((span) =>
      span.kind === 'server' ? [span.name, operationNameOf(span)] : [],
    ) ?? []),
  ]);

export const laneOf = (
  node: GraphNode,
  grouping: Grouping,
  serverSpanNames: ReadonlySet<string>,
): string => {
  const names = [node.name, node.domain, ...node.spanNames];
  const rule = grouping.rules.find(
    (candidate) =>
      candidate.pattern.trim() !== '' && names.some((name) => globMatches(candidate.pattern, name)),
  );
  if (rule) return rule.lane.trim() || rule.pattern.trim();
  if (node.spanNames.some((name) => serverSpanNames.has(name))) return handlersLane;
  // A service with no span yet is the path of its name.
  const [spanName] = node.spanNames;
  const path = spanName === undefined ? [node.name] : ownerPathOf(spanName);
  return path.length === 0 ? topLevelLane : path.slice(0, Math.max(1, grouping.depth)).join('.');
};

export const assignLanes = (
  nodes: ReadonlyArray<GraphNode>,
  grouping: Grouping,
  serverSpanNames: ReadonlySet<string>,
): ReadonlyArray<LaneNode> =>
  nodes.map((node) => ({ ...node, group: laneOf(node, grouping, serverSpanNames) }));

/** What the eye reveals: the services seen built, and the nodes owning a span seen. */
export const buildDiscoveredNodeIds = (
  nodes: ReadonlyArray<GraphNode>,
  operations: ReadonlyArray<RuntimeOperation>,
  builtNodeIds: ReadonlyArray<string>,
): ReadonlySet<string> => {
  const seen = new Set(operations.map((operation) => operation.name));
  return new Set([
    ...builtNodeIds,
    ...nodes.flatMap((node) => (node.spanNames.some((name) => seen.has(name)) ? [node.id] : [])),
  ]);
};

/**
 * Every call seen between two nodes, and every edge the graph knows (a dependency, a static call),
 * but the ones the trace on screen already draws: faint edges joining the discovered nodes.
 */
export const buildDormantEdges = (
  nodes: ReadonlyArray<GraphNode>,
  calls: ReadonlyArray<RuntimeCall>,
  traceEdges: ReadonlyArray<GraphEdge>,
  graphEdges: ReadonlyArray<ArchitectureEdge> = [],
): ReadonlyArray<GraphEdge> => {
  const nodeIdBySpanName = new Map<string, string>();
  for (const node of nodes) {
    for (const name of node.spanNames) {
      if (!nodeIdBySpanName.has(name)) nodeIdBySpanName.set(name, node.id);
    }
  }
  const drawn = new Set(traceEdges.map((edge) => `${edge.from}\n${edge.to}`));
  const edges: Array<GraphEdge> = [];
  const pairs = [
    ...calls.map((call) => ({
      from: nodeIdBySpanName.get(call.from),
      to: nodeIdBySpanName.get(call.to),
    })),
    ...graphEdges,
  ];
  for (const { from, to } of pairs) {
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}\n${to}`;
    if (drawn.has(key)) continue;
    drawn.add(key);
    edges.push({
      id: `dormant:${from}:${to}`,
      from,
      to,
      sourceSpanId: '',
      playbackStartMs: 0,
      playbackEndMs: 0,
      dormant: true,
    });
  }
  return edges;
};

/** Totals per node id, summed over the operations each node owns. */
export const buildNodeStats = (
  nodes: ReadonlyArray<GraphNode>,
  operations: ReadonlyArray<RuntimeOperation>,
) => {
  const byName = new Map(operations.map((operation) => [operation.name, operation]));
  const stats = new Map<string, { calls: number; failures: number; totalDurationMs: number }>();
  for (const node of nodes) {
    let calls = 0;
    let failures = 0;
    let totalDurationMs = 0;
    for (const spanName of node.spanNames) {
      const operation = byName.get(spanName);
      if (!operation) continue;
      calls += operation.calls;
      failures += operation.failures;
      totalDurationMs += operation.totalDurationMs;
    }
    if (calls > 0) stats.set(node.id, { calls, failures, totalDurationMs });
  }
  return stats;
};

/**
 * Keeps the previous object of every completed trace that did not change, so a poll that brings
 * nothing new keeps every identity (and the replay keeps running untouched).
 */
export const mergeTraces = (
  previous: ReadonlyArray<TelemetryTrace>,
  incoming: ReadonlyArray<TelemetryTrace>,
): ReadonlyArray<TelemetryTrace> => {
  const known = new Map(previous.map((trace) => [trace.traceId, trace]));
  const merged = incoming.map((trace) => {
    const old = known.get(trace.traceId);
    return old !== undefined &&
      old.status !== 'running' &&
      old.status === trace.status &&
      old.spans.length === trace.spans.length &&
      old.endedAt === trace.endedAt
      ? old
      : trace;
  });
  return merged.length === previous.length && merged.every((trace, i) => trace === previous[i])
    ? previous
    : merged;
};

// --- Graph → nodes and span → node --------------------------------------------------------------

export const buildArchitectureSearchOptions = (
  graph: ArchitectureGraph | undefined,
): ReadonlyArray<ArchitectureSearchOption> => [
  ...(graph?.services.map((service) => ({
    id: service.id,
    label: service.name,
    searchValue: `${service.name} ${service.domain}`,
    group: 'Service',
    domain: service.domain,
  })) ?? []),
  ...(graph?.services.flatMap((service) =>
    service.methods.map((method) => ({
      id: method.id,
      label: method.spanName,
      searchValue: `${method.name} ${method.spanName} ${service.name} ${service.domain}`,
      group: 'Method',
      domain: service.name,
    })),
  ) ?? []),
  ...(graph?.programs
    .filter((program) => program.owner === null)
    .map((program) => ({
      id: program.id,
      label: program.spanName,
      searchValue: `${program.name} ${program.spanName} ${program.domain}`,
      group: 'Program',
      domain: program.domain,
    })) ?? []),
];

export const buildProgramBySpanName = (graph: ArchitectureGraph | undefined) =>
  new Map(graph?.programs.map((program) => [program.spanName, program]) ?? []);

export const buildArchitectureNodes = (
  graph: ArchitectureGraph | undefined,
): ReadonlyArray<GraphNode> => {
  if (!graph) return [];
  const representedPrograms = new Set<string>();
  const nodes: Array<GraphNode> = [];
  for (const service of graph.services) {
    for (const method of service.methods) representedPrograms.add(method.spanName);
    nodes.push({
      id: service.id,
      name: service.name,
      domain: service.domain,
      spanNames: service.methods.map((method) => method.spanName),
      methods: service.methods,
    });
  }
  for (const program of graph.programs) {
    if (representedPrograms.has(program.spanName)) continue;
    const methodSeparator = program.spanName.lastIndexOf('.');
    const hasQualifiedSpanName = methodSeparator > 0;
    nodes.push({
      id: program.id,
      name: hasQualifiedSpanName ? program.spanName.slice(0, methodSeparator) : program.name,
      domain: program.domain,
      spanNames: [program.spanName],
      methods: hasQualifiedSpanName
        ? [
            {
              id: program.id,
              name: program.spanName.slice(methodSeparator + 1),
              spanName: program.spanName,
            },
          ]
        : [],
    });
  }
  return nodes;
};

export const buildNodeIdByProgramId = (
  architectureNodes: ReadonlyArray<GraphNode>,
  programBySpanName: ReadonlyMap<string, ArchitectureProgram>,
) => {
  const result = new Map<string, string>();
  for (const node of architectureNodes) {
    for (const spanName of node.spanNames) {
      const program = programBySpanName.get(spanName);
      if (program) result.set(program.id, node.id);
    }
  }
  return result;
};

export const buildTraceSpansById = (trace: TelemetryTrace | null) =>
  new Map(trace?.spans.map((span) => [span.spanId, span]) ?? []);

/**
 * Changed from the original: a span is also looked up by its operation name (`GET /orders/:id`),
 * and the fallback node of a server span is per route, not one `GET` node for every route.
 */
export const buildTraceNodeIdBySpanId = (
  trace: TelemetryTrace | null,
  programBySpanName: ReadonlyMap<string, ArchitectureProgram>,
  nodeIdByProgramId: ReadonlyMap<string, string>,
) => {
  const result = new Map<string, string>();
  for (const span of trace?.spans ?? []) {
    const operationName = operationNameOf(span);
    const program = programBySpanName.get(span.name) ?? programBySpanName.get(operationName);
    const nodeId = program ? nodeIdByProgramId.get(program.id) : undefined;
    result.set(span.spanId, nodeId ?? `telemetry:${span.kind}:${operationName}`);
  }
  return result;
};

/** The graph's nodes, plus one fallback node per span of the trace the graph does not know. */
export const buildLaneNodes = (
  architectureNodes: ReadonlyArray<GraphNode>,
  trace: TelemetryTrace | null,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
): ReadonlyArray<GraphNode> => {
  const nodes = [...architectureNodes];
  const knownNodeIds = new Set(nodes.map((node) => node.id));
  for (const span of trace?.spans ?? []) {
    const nodeId = traceNodeIdBySpanId.get(span.spanId);
    if (!nodeId || knownNodeIds.has(nodeId)) continue;
    knownNodeIds.add(nodeId);
    const route = span.attributes['http.route'];
    nodes.push({
      id: nodeId,
      name: operationNameOf(span),
      domain: typeof route === 'string' ? route : span.kind,
      spanNames: [span.name],
      methods: [],
    });
  }
  return nodes;
};

export const buildSearchOptions = (
  architectureSearchOptions: ReadonlyArray<ArchitectureSearchOption>,
  laneNodes: ReadonlyArray<GraphNode>,
): ReadonlyArray<ArchitectureSearchOption> => [
  ...architectureSearchOptions,
  ...laneNodes
    .filter((node) => node.id.startsWith('telemetry:'))
    .map((node) => ({
      id: node.id,
      label: node.name,
      searchValue: `${node.name} ${node.domain}`,
      group: 'Span',
      domain: node.domain,
    })),
];

export const buildTraceNodeIds = (traceNodeIdBySpanId: ReadonlyMap<string, string>) =>
  new Set(traceNodeIdBySpanId.values());

// --- Replay edges -------------------------------------------------------------------------------

export const buildReplayEdges = (
  architectureTrace: TelemetryTrace | null,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
  traceSpansById: ReadonlyMap<string, TelemetrySpan>,
): ReadonlyArray<GraphEdge> => {
  if (!architectureTrace) return [];
  const edges: Array<GraphEdge> = [];
  for (const span of architectureTrace.spans) {
    const to = traceNodeIdBySpanId.get(span.spanId);
    if (!to) continue;
    let parent = span.parentSpanId ? traceSpansById.get(span.parentSpanId) : undefined;
    let mappedParentSpanId: string | undefined;
    let from: string | undefined;
    while (parent && !from) {
      from = traceNodeIdBySpanId.get(parent.spanId);
      if (from) mappedParentSpanId = parent.spanId;
      const parentSpanId = parent.parentSpanId;
      parent = parentSpanId ? traceSpansById.get(parentSpanId) : undefined;
    }
    if (!from || from === to) continue;

    let predecessor:
      | {
          readonly endedAt: number;
        }
      | undefined;
    for (const candidate of architectureTrace.spans) {
      const candidateNodeId = traceNodeIdBySpanId.get(candidate.spanId);
      const candidateEndedAt =
        candidate.endedAt ?? candidate.startedAt + (candidate.durationMs ?? 0);
      if (!candidateNodeId || candidateEndedAt > span.startedAt) {
        continue;
      }

      let candidateParent = candidate.parentSpanId
        ? traceSpansById.get(candidate.parentSpanId)
        : undefined;
      let candidateMappedParentSpanId: string | undefined;
      while (candidateParent && !candidateMappedParentSpanId) {
        if (traceNodeIdBySpanId.has(candidateParent.spanId)) {
          candidateMappedParentSpanId = candidateParent.spanId;
          break;
        }
        candidateParent = candidateParent.parentSpanId
          ? traceSpansById.get(candidateParent.parentSpanId)
          : undefined;
      }
      if (
        candidateMappedParentSpanId === mappedParentSpanId &&
        (!predecessor || candidateEndedAt > predecessor.endedAt)
      ) {
        predecessor = { endedAt: candidateEndedAt };
      }
    }

    const mappedParent = mappedParentSpanId ? traceSpansById.get(mappedParentSpanId) : undefined;
    if (!mappedParent) continue;
    const playbackStartMs = Math.max(
      0,
      (predecessor?.endedAt ?? mappedParent.startedAt) - architectureTrace.startedAt,
    );
    const playbackEndMs = Math.max(playbackStartMs, span.startedAt - architectureTrace.startedAt);

    edges.push({
      id: `${span.spanId}:${from}:${to}`,
      from,
      to,
      sourceSpanId: mappedParent.spanId,
      playbackStartMs,
      playbackEndMs,
    });
  }
  return edges;
};

// --- Highlight and status sets ------------------------------------------------------------------

export const buildHoveredLinkedSpanIds = (
  hoveredSpanId: string | null,
  hoveredNodeId: string | null,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
) => {
  const ids = new Set<string>();
  if (hoveredSpanId) {
    ids.add(hoveredSpanId);
    return ids;
  }
  if (!hoveredNodeId) return ids;
  for (const [spanId, nodeId] of traceNodeIdBySpanId) {
    if (nodeId === hoveredNodeId) ids.add(spanId);
  }
  return ids;
};

export const buildHighlightedSpanIds = (
  runningSpanIds: ReadonlySet<string>,
  hoveredLinkedSpanIds: ReadonlySet<string>,
) => {
  const ids = new Set(runningSpanIds);
  for (const spanId of hoveredLinkedSpanIds) ids.add(spanId);
  return ids;
};

export const buildHighlightedNodeIds = (
  hoveredNodeId: string | null,
  hoveredLinkedSpanIds: ReadonlySet<string>,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
) => {
  const ids = new Set<string>();
  if (hoveredNodeId) ids.add(hoveredNodeId);
  for (const spanId of hoveredLinkedSpanIds) {
    const nodeId = traceNodeIdBySpanId.get(spanId);
    if (nodeId) ids.add(nodeId);
  }
  return ids;
};

export const buildRunningNodeIds = (
  runningSpanIds: ReadonlySet<string>,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
) => {
  const ids = new Set<string>();
  for (const spanId of runningSpanIds) {
    const nodeId = traceNodeIdBySpanId.get(spanId);
    if (nodeId) ids.add(nodeId);
  }
  return ids;
};

export const buildNodeCompletionStatusById = (
  architectureTrace: TelemetryTrace | null,
  spanPlaybackById: ReadonlyMap<string, SpanPlaybackState>,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
) => {
  const statuses = new Map<string, Status>();
  for (const span of architectureTrace?.spans ?? []) {
    if (spanPlaybackById.get(span.spanId)?.phase !== 'complete') continue;
    const nodeId = traceNodeIdBySpanId.get(span.spanId);
    if (!nodeId) continue;
    const status = span.status === 'failure' ? 'failure' : 'success';
    if (status === 'failure' || !statuses.has(nodeId)) statuses.set(nodeId, status);
  }
  return statuses;
};

export interface Arrival {
  readonly spanId: string;
  readonly nodeId: string;
  readonly status: Status;
}

export const collectArrivals = (
  architectureTrace: TelemetryTrace | null,
  spanPlaybackById: ReadonlyMap<string, SpanPlaybackState>,
  arrivedSpanIds: ReadonlySet<string>,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
) => {
  const arrivals: Array<Arrival> = [];
  for (const span of architectureTrace?.spans ?? []) {
    if (
      spanPlaybackById.get(span.spanId)?.phase !== 'complete' ||
      arrivedSpanIds.has(span.spanId)
    ) {
      continue;
    }
    const nodeId = traceNodeIdBySpanId.get(span.spanId);
    if (!nodeId) continue;
    arrivals.push({
      spanId: span.spanId,
      nodeId,
      status: span.status === 'failure' ? 'failure' : 'success',
    });
  }
  return arrivals;
};

export const followedRunningSpanIdOf = (
  previewTrace: TelemetryTrace | null,
  runningSpanIds: ReadonlySet<string>,
) => previewTrace?.spans.findLast((span) => runningSpanIds.has(span.spanId))?.spanId ?? null;

// --- Filtering, lane order, rows, layout key ----------------------------------------------------

/** The nodes on screen: the shown ones (the trace's, or every discovered one), not hidden, matching. */
export const filterNodes = (
  laneNodes: ReadonlyArray<LaneNode>,
  hiddenNodeIds: ReadonlySet<string>,
  shownNodeIds: ReadonlySet<string>,
  query: string,
) => {
  const normalizedQuery = query.trim().toLowerCase();
  return laneNodes.filter((node) => {
    if (hiddenNodeIds.has(node.id)) return false;
    if (!shownNodeIds.has(node.id)) return false;
    return (
      normalizedQuery.length === 0 ||
      node.name.toLowerCase().includes(normalizedQuery) ||
      node.domain.toLowerCase().includes(normalizedQuery) ||
      node.spanNames.some((spanName) => spanName.toLowerCase().includes(normalizedQuery)) ||
      node.methods.some(
        (method) =>
          method.name.toLowerCase().includes(normalizedQuery) ||
          method.spanName.toLowerCase().includes(normalizedQuery),
      )
    );
  });
};

export const computeVisibleLaneOrder = (
  architectureTrace: TelemetryTrace | null,
  filteredNodes: ReadonlyArray<LaneNode>,
  hasCustomLaneOrder: boolean,
  laneOrder: ReadonlyArray<string>,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
  traceSpansById: ReadonlyMap<string, TelemetrySpan>,
) => {
  const visibleGroups = new Set(filteredNodes.map((node) => node.group));
  if (hasCustomLaneOrder) {
    // Lanes unknown to the stored order (a new path, a new rule) go last, by name.
    return [
      ...laneOrder.filter((group) => visibleGroups.has(group)),
      ...[...visibleGroups].filter((group) => !laneOrder.includes(group)).toSorted(),
    ];
  }

  const groupByNodeId = new Map(filteredNodes.map((node) => [node.id, node.group]));
  const groupPosition = new Map<string, { readonly depth: number; readonly startedAt: number }>();
  for (const span of architectureTrace?.spans ?? []) {
    const nodeId = traceNodeIdBySpanId.get(span.spanId);
    const group = nodeId ? groupByNodeId.get(nodeId) : undefined;
    if (!group) continue;
    let depth = 0;
    let parent = span.parentSpanId ? traceSpansById.get(span.parentSpanId) : undefined;
    while (parent) {
      depth += 1;
      parent = parent.parentSpanId ? traceSpansById.get(parent.parentSpanId) : undefined;
    }
    const current = groupPosition.get(group);
    if (
      !current ||
      depth < current.depth ||
      (depth === current.depth && span.startedAt < current.startedAt)
    ) {
      groupPosition.set(group, { depth, startedAt: span.startedAt });
    }
  }
  return [...visibleGroups].toSorted((left, right) => {
    const leftPosition = groupPosition.get(left);
    const rightPosition = groupPosition.get(right);
    return (
      (leftPosition?.depth ?? Number.POSITIVE_INFINITY) -
        (rightPosition?.depth ?? Number.POSITIVE_INFINITY) ||
      (leftPosition?.startedAt ?? Number.POSITIVE_INFINITY) -
        (rightPosition?.startedAt ?? Number.POSITIVE_INFINITY) ||
      left.localeCompare(right)
    );
  });
};

export const buildTraceNodeRowsByGroup = (
  architectureTrace: TelemetryTrace | null,
  filteredNodes: ReadonlyArray<LaneNode>,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
  traceSpansById: ReadonlyMap<string, TelemetrySpan>,
  visibleLaneOrder: ReadonlyArray<string>,
) => {
  const rowsByGroup = new Map<string, ReadonlyArray<ReadonlyArray<LaneNode>>>();

  // Without a trace (the services revealed before any span), every node has a row of its own.
  const spansByNodeId = new Map<string, Array<TelemetrySpan>>();
  for (const span of architectureTrace?.spans ?? []) {
    const nodeId = traceNodeIdBySpanId.get(span.spanId);
    if (!nodeId) continue;
    const spans = spansByNodeId.get(nodeId) ?? [];
    spans.push(span);
    spansByNodeId.set(nodeId, spans);
  }

  for (const group of visibleLaneOrder) {
    const nodes = filteredNodes
      .filter((node) => node.group === group)
      .toSorted((left, right) => {
        const leftStartedAt = Math.min(
          ...(spansByNodeId.get(left.id)?.map((span) => span.startedAt) ?? [
            Number.POSITIVE_INFINITY,
          ]),
        );
        const rightStartedAt = Math.min(
          ...(spansByNodeId.get(right.id)?.map((span) => span.startedAt) ?? [
            Number.POSITIVE_INFINITY,
          ]),
        );
        return leftStartedAt - rightStartedAt || left.name.localeCompare(right.name);
      });
    const rows: Array<Array<LaneNode>> = [];
    for (const node of nodes) {
      const previousRow = rows.at(-1);
      const isParallelWithPreviousRow = previousRow?.every((candidateNode) =>
        (spansByNodeId.get(node.id) ?? []).some((span) =>
          (spansByNodeId.get(candidateNode.id) ?? []).some((candidateSpan) => {
            const spanEndedAt = span.endedAt ?? span.startedAt + (span.durationMs ?? 0);
            const candidateEndedAt =
              candidateSpan.endedAt ?? candidateSpan.startedAt + (candidateSpan.durationMs ?? 0);
            if (span.startedAt >= candidateEndedAt || candidateSpan.startedAt >= spanEndedAt) {
              return false;
            }

            let parentSpanId = span.parentSpanId;
            while (parentSpanId) {
              if (parentSpanId === candidateSpan.spanId) return false;
              parentSpanId = traceSpansById.get(parentSpanId)?.parentSpanId;
            }
            parentSpanId = candidateSpan.parentSpanId;
            while (parentSpanId) {
              if (parentSpanId === span.spanId) return false;
              parentSpanId = traceSpansById.get(parentSpanId)?.parentSpanId;
            }
            return true;
          }),
        ),
      );
      if (previousRow && isParallelWithPreviousRow) previousRow.push(node);
      else rows.push([node]);
    }
    rowsByGroup.set(group, rows);
  }
  return rowsByGroup;
};

export const graphLayoutKeyOf = (
  visibleLaneOrder: ReadonlyArray<string>,
  traceNodeRowsByGroup: ReadonlyMap<string, ReadonlyArray<ReadonlyArray<LaneNode>>>,
) =>
  visibleLaneOrder
    .map((group) => {
      const rows = traceNodeRowsByGroup.get(group) ?? [];
      return `${group}:${rows.map((row) => row.map((node) => node.id).join(',')).join(';')}`;
    })
    .join('|');

/** The methods of a node that ran: in the trace, or since the server started when revealed. */
export const visibleMethodsOf = (node: GraphNode, seenSpanNames: ReadonlySet<string>) =>
  node.methods.filter((method) => seenSpanNames.has(method.spanName));

// --- Timeline markers, depth, counts ------------------------------------------------------------

export const buildReplayTimelineMarkers = (
  previewTrace: TelemetryTrace | null,
): ReadonlyArray<ReplayTimelineMarker> => {
  if (!previewTrace) return [];
  const durationMs = Math.max(1, previewTrace.durationMs);
  return previewTrace.spans
    .flatMap((span): ReadonlyArray<ReplayTimelineMarker> => {
      const completionTimeMs = Math.min(
        durationMs,
        Math.max(
          0,
          (span.endedAt ?? span.startedAt + (span.durationMs ?? 0)) - previewTrace.startedAt,
        ),
      );
      return [
        {
          id: `span:${span.spanId}`,
          kind: 'span',
          spanId: span.spanId,
          spanName: span.name,
          timeMs: completionTimeMs,
          offsetPercent: Math.min(99.5, Math.max(0.5, (completionTimeMs / durationMs) * 100)),
          status: span.status === 'failure' ? 'failure' : 'success',
        },
        ...(span.logs ?? []).map((log) => {
          const timeMs = Math.min(durationMs, Math.max(0, log.timestamp - previewTrace.startedAt));
          return {
            id: `log:${span.spanId}:${log.id}`,
            kind: 'log' as const,
            spanId: span.spanId,
            spanName: span.name,
            timeMs,
            offsetPercent: Math.min(99.5, Math.max(0.5, (timeMs / durationMs) * 100)),
            log,
          };
        }),
      ];
    })
    .toSorted((left, right) => left.timeMs - right.timeMs || left.id.localeCompare(right.id));
};

export const markerReached = (
  marker: ReplayTimelineMarker,
  spanPlaybackById: ReadonlyMap<string, SpanPlaybackState>,
  playbackMs: number,
) =>
  marker.kind === 'span'
    ? spanPlaybackById.get(marker.spanId)?.phase === 'complete'
    : playbackMs >= marker.timeMs;

export const spanDepth = (
  span: TelemetrySpan,
  traceSpansById: ReadonlyMap<string, TelemetrySpan>,
) => {
  let depth = 0;
  let parent = span.parentSpanId ? traceSpansById.get(span.parentSpanId) : undefined;
  while (parent && depth < 8) {
    depth += 1;
    parent = parent.parentSpanId ? traceSpansById.get(parent.parentSpanId) : undefined;
  }
  return depth;
};

export const logCountOf = (trace: TelemetryTrace) =>
  trace.spans.reduce((count, span) => count + (span.logs?.length ?? 0), 0);

export const capturedLogCountOf = (traces: ReadonlyArray<TelemetryTrace>) =>
  traces.reduce(
    (traceCount, trace) =>
      traceCount + trace.spans.reduce((spanCount, span) => spanCount + (span.logs?.length ?? 0), 0),
    0,
  );

export const spanBarGeometry = (span: TelemetrySpan, trace: TelemetryTrace) => {
  const start = Math.max(0, span.startedAt - trace.startedAt);
  const offset = (start / Math.max(1, trace.durationMs)) * 100;
  const width = Math.max(0.8, ((span.durationMs ?? 0) / Math.max(1, trace.durationMs)) * 100);
  return { leftPercent: offset, widthPercent: Math.min(width, 100 - offset) };
};

export const spanCompletionStatus = (
  span: TelemetrySpan,
  playback: SpanPlaybackState | undefined,
): Status | null =>
  playback?.phase === 'complete' ? (span.status === 'failure' ? 'failure' : 'success') : null;

// --- Geometry and viewport math -----------------------------------------------------------------

interface ClientRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** Verbatim: `fromBounds`, `toBounds` and `surfaceBounds` are client rects. */
export const computeEdgeGeometry = (
  fromBounds: ClientRect,
  toBounds: ClientRect,
  surfaceBounds: Pick<ClientRect, 'left' | 'top'>,
  renderedScaleX: number,
  renderedScaleY: number,
): EdgeGeometry => {
  const fromCenterX = fromBounds.left + fromBounds.width / 2;
  const fromCenterY = fromBounds.top + fromBounds.height / 2;
  const toCenterX = toBounds.left + toBounds.width / 2;
  const toCenterY = toBounds.top + toBounds.height / 2;
  const flowsHorizontally = Math.abs(toCenterX - fromCenterX) > Math.abs(toCenterY - fromCenterY);
  const flowsForward = flowsHorizontally ? fromCenterX <= toCenterX : fromCenterY <= toCenterY;
  const direction: EdgeGeometry['direction'] = flowsHorizontally
    ? flowsForward
      ? 'right'
      : 'left'
    : flowsForward
      ? 'down'
      : 'up';
  const x1 = flowsHorizontally
    ? ((flowsForward ? fromBounds.right : fromBounds.left) - surfaceBounds.left) / renderedScaleX
    : (fromCenterX - surfaceBounds.left) / renderedScaleX +
      (flowsForward ? -12 : 12) / renderedScaleX;
  const y1 = flowsHorizontally
    ? (fromCenterY - surfaceBounds.top) / renderedScaleY +
      (flowsForward ? -12 : 12) / renderedScaleY
    : ((flowsForward ? fromBounds.bottom : fromBounds.top) - surfaceBounds.top) / renderedScaleY;
  const x2 = flowsHorizontally
    ? ((flowsForward ? toBounds.left : toBounds.right) - surfaceBounds.left) / renderedScaleX
    : (toCenterX - surfaceBounds.left) / renderedScaleX +
      (flowsForward ? -12 : 12) / renderedScaleX;
  const y2 = flowsHorizontally
    ? (toCenterY - surfaceBounds.top) / renderedScaleY + (flowsForward ? -12 : 12) / renderedScaleY
    : ((flowsForward ? toBounds.top : toBounds.bottom) - surfaceBounds.top) / renderedScaleY;
  const controlX1 = flowsHorizontally ? x1 + (x2 - x1) / 2 : x1;
  const controlY1 = flowsHorizontally ? y1 : y1 + (y2 - y1) / 2;
  const controlX2 = flowsHorizontally ? x1 + (x2 - x1) / 2 : x2;
  const controlY2 = flowsHorizontally ? y2 : y1 + (y2 - y1) / 2;
  return {
    direction,
    x1,
    y1,
    x2,
    y2,
    controlX1,
    controlY1,
    controlX2,
    controlY2,
    path: `M ${x1} ${y1} C ${controlX1} ${controlY1}, ${controlX2} ${controlY2}, ${x2} ${y2}`,
  };
};

/**
 * The geometry of an edge between two boxes measured in unscaled surface pixels, drawn at
 * `scale`: the same result `computeEdgeGeometry` gives from the client rects.
 */
export const edgeGeometryBetween = (from: Box, to: Box, scale: number) => {
  const client = (box: Box): ClientRect => ({
    left: box.left * scale,
    top: box.top * scale,
    right: (box.left + box.width) * scale,
    bottom: (box.top + box.height) * scale,
    width: box.width * scale,
    height: box.height * scale,
  });
  return computeEdgeGeometry(client(from), client(to), { left: 0, top: 0 }, scale, scale);
};

export const edgePlayback = (edge: DrawnEdge, playbackMs: number) => {
  const edgeDurationMs = Math.max(Number.EPSILON, edge.playbackEndMs - edge.playbackStartMs);
  const edgeProgress = Math.min(
    1,
    Math.max(0, (playbackMs - edge.playbackStartMs) / edgeDurationMs),
  );
  const edgePlaybackPhase =
    playbackMs < edge.playbackStartMs
      ? 'pending'
      : playbackMs < edge.playbackEndMs
        ? 'active'
        : 'complete';
  const inverse = 1 - edgeProgress;
  const x =
    inverse ** 3 * edge.x1 +
    3 * inverse ** 2 * edgeProgress * edge.controlX1 +
    3 * inverse * edgeProgress ** 2 * edge.controlX2 +
    edgeProgress ** 3 * edge.x2;
  const y =
    inverse ** 3 * edge.y1 +
    3 * inverse ** 2 * edgeProgress * edge.controlY1 +
    3 * inverse * edgeProgress ** 2 * edge.controlY2 +
    edgeProgress ** 3 * edge.y2;
  return { edgeProgress, edgePlaybackPhase, isActive: edgePlaybackPhase === 'active', x, y };
};

export const fitScale = (
  viewportClientWidth: number,
  viewportClientHeight: number,
  surfaceOffsetWidth: number,
  surfaceOffsetHeight: number,
) => {
  const fittedScale = Math.min(
    1,
    Math.max(
      0.05,
      Math.min(
        (viewportClientWidth - 48) / surfaceOffsetWidth,
        (viewportClientHeight - 48) / surfaceOffsetHeight,
      ),
    ),
  );
  return Math.round(fittedScale * 1000) / 1000;
};

export const centerScrollTop = (
  viewportScrollTop: number,
  button: Pick<ClientRect, 'top' | 'height'>,
  viewport: Pick<ClientRect, 'top' | 'height'>,
) =>
  Math.max(
    0,
    viewportScrollTop + button.top - viewport.top - viewport.height / 2 + button.height / 2,
  );

// --- Stored preferences -------------------------------------------------------------------------

export const storageKeys = {
  hidden: 'slayers-effect-debug:hidden',
  laneOrder: 'slayers-effect-debug:lane-order',
  grouping: 'slayers-effect-debug:grouping',
  revealAll: 'slayers-effect-debug:reveal-all',
} as const;

export const hydrateLaneOrder = (storedLaneOrderValue: string | null) => {
  try {
    const storedLaneOrder: unknown = JSON.parse(storedLaneOrderValue ?? '[]');
    const laneOrder = Array.isArray(storedLaneOrder)
      ? [...new Set(storedLaneOrder.filter((value): value is string => typeof value === 'string'))]
      : [];
    return { laneOrder, isCustom: laneOrder.length > 0 };
  } catch {
    return { laneOrder: [], isCustom: false };
  }
};

export const clampGroupingDepth = (depth: number) =>
  Math.min(maxGroupingDepth, Math.max(1, Math.round(depth)));

export const hydrateGrouping = (stored: string | null): Grouping => {
  try {
    const parsed: unknown = JSON.parse(stored ?? 'null');
    if (typeof parsed !== 'object' || parsed === null) return defaultGrouping;
    const { depth, rules } = parsed as { depth?: unknown; rules?: unknown };
    return {
      depth: typeof depth === 'number' ? clampGroupingDepth(depth) : defaultGrouping.depth,
      rules: Array.isArray(rules)
        ? rules.flatMap((rule: unknown) => {
            if (typeof rule !== 'object' || rule === null) return [];
            const { lane, pattern } = rule as { lane?: unknown; pattern?: unknown };
            return typeof lane === 'string' && typeof pattern === 'string'
              ? [{ lane, pattern }]
              : [];
          })
        : [],
    };
  } catch {
    return defaultGrouping;
  }
};

export const hydrateHiddenNodes = (stored: string | null): ReadonlySet<string> => {
  try {
    const parsed: unknown = JSON.parse(stored ?? '[]');
    return new Set(
      Array.isArray(parsed)
        ? parsed.filter((value): value is string => typeof value === 'string')
        : [],
    );
  } catch {
    return new Set();
  }
};

/** dnd-kit's `arrayMove`. */
export const arrayMove = <T>(array: Array<T>, from: number, to: number): Array<T> => {
  const newArray = array.slice();
  const [moved] = newArray.splice(from, 1);
  if (moved !== undefined) newArray.splice(to < 0 ? newArray.length + to : to, 0, moved);
  return newArray;
};

// --- Lane drag ----------------------------------------------------------------------------------

export const laneGap = 40;

/**
 * Where a dragged lane would land and how far each lane moves meanwhile, in unscaled surface
 * pixels. A pointer drag moves the lane by `offset` screen pixels and lands it on the lane whose
 * center is closest; a keyboard drag moves it by `offset` lanes. The lanes it passes make room.
 */
export const laneDragLayout = (
  drag: { readonly group: string; readonly offset: number; readonly keyboard: boolean },
  visibleLaneOrder: ReadonlyArray<string>,
  lanes: Readonly<Record<string, Box>>,
  scale: number,
): { readonly over: string; readonly translate: Readonly<Record<string, number>> } => {
  const active = visibleLaneOrder.indexOf(drag.group);
  const box = lanes[drag.group];
  if (active < 0 || box === undefined) return { over: drag.group, translate: {} };
  const centerOf = (lane: Box) => lane.left + lane.width / 2;
  let over = active;
  if (drag.keyboard) {
    over = Math.min(visibleLaneOrder.length - 1, Math.max(0, active + drag.offset));
  } else {
    const center = centerOf(box) + drag.offset / scale;
    let best = Number.POSITIVE_INFINITY;
    visibleLaneOrder.forEach((group, index) => {
      const lane = lanes[group];
      const distance =
        lane === undefined ? Number.POSITIVE_INFINITY : Math.abs(centerOf(lane) - center);
      if (distance < best) {
        best = distance;
        over = index;
      }
    });
  }
  const translate: Record<string, number> = {};
  const room = box.width + laneGap;
  visibleLaneOrder.forEach((group, index) => {
    if (over > active && index > active && index <= over) translate[group] = -room;
    if (over < active && index >= over && index < active) translate[group] = room;
  });
  const overGroup = visibleLaneOrder[over] ?? drag.group;
  const overBox = lanes[overGroup] ?? box;
  translate[drag.group] = !drag.keyboard
    ? drag.offset / scale
    : over > active
      ? overBox.left + overBox.width - (box.left + box.width)
      : overBox.left - box.left;
  return { over: overGroup, translate };
};

// --- Span search and folding --------------------------------------------------------------------

/** Whether a span matches a search: its name, error tag or an attribute, case-insensitively. */
export const spanMatches = (span: TelemetrySpan, query: string) => {
  const needle = query.trim().toLowerCase();
  if (needle === '') return false;
  return (
    span.name.toLowerCase().includes(needle) ||
    (failureLabelOf(span.failure)?.toLowerCase().includes(needle) ?? false) ||
    Object.entries(span.attributes).some(
      ([key, value]) =>
        key.toLowerCase().includes(needle) || String(value).toLowerCase().includes(needle),
    )
  );
};

/**
 * The spans a search finds, in trace order, and the ones it keeps bright: the matches and their
 * ancestors, so a match is never shown out of its path. Empty query: nothing searched.
 */
export const buildSpanSearch = (trace: TelemetryTrace | null, query: string) => {
  const matches =
    query.trim() === '' ? [] : (trace?.spans ?? []).filter((span) => spanMatches(span, query));
  const byId = new Map(trace?.spans.map((span) => [span.spanId, span]) ?? []);
  const kept = new Set<string>();
  for (const match of matches) {
    let current: TelemetrySpan | undefined = match;
    while (current !== undefined && !kept.has(current.spanId)) {
      kept.add(current.spanId);
      current = current.parentSpanId === undefined ? undefined : byId.get(current.parentSpanId);
    }
  }
  return {
    active: query.trim() !== '',
    matchIds: matches.map((span) => span.spanId),
    keptIds: kept as ReadonlySet<string>,
  };
};

/** How many spans sit under each span, for the `(+N)` of a folded row. */
export const buildDescendantCounts = (
  trace: TelemetryTrace | null,
): ReadonlyMap<string, number> => {
  const children = new Map<string, Array<string>>();
  for (const span of trace?.spans ?? []) {
    if (span.parentSpanId === undefined) continue;
    const list = children.get(span.parentSpanId) ?? [];
    list.push(span.spanId);
    children.set(span.parentSpanId, list);
  }
  const counts = new Map<string, number>();
  const count = (spanId: string): number => {
    const known = counts.get(spanId);
    if (known !== undefined) return known;
    const total = (children.get(spanId) ?? []).reduce((sum, child) => sum + 1 + count(child), 0);
    counts.set(spanId, total);
    return total;
  };
  for (const span of trace?.spans ?? []) count(span.spanId);
  return counts;
};

/**
 * The rows the waterfall shows: every span but those under a folded one. A span the search finds
 * is shown even under a fold, with its path, so a search never hides its own results.
 */
export const visibleSpansOf = (
  trace: TelemetryTrace | null,
  folded: ReadonlySet<string>,
  keptIds: ReadonlySet<string> = new Set(),
): ReadonlyArray<TelemetrySpan> => {
  const byId = new Map(trace?.spans.map((span) => [span.spanId, span]) ?? []);
  const hidden = (span: TelemetrySpan) => {
    if (keptIds.has(span.spanId)) return false;
    let parentId = span.parentSpanId;
    while (parentId !== undefined) {
      if (folded.has(parentId)) return true;
      parentId = byId.get(parentId)?.parentSpanId;
    }
    return false;
  };
  return (trace?.spans ?? []).filter((span) => !hidden(span));
};

// --- Trace filter syntax ------------------------------------------------------------------------

export interface TraceFilterClause {
  /** The token as typed, and its place among the tokens: removing the chip removes it. */
  readonly raw: string;
  readonly index: number;
  readonly label: string;
  readonly test: (trace: TelemetryTrace) => boolean;
}

export interface TraceFilterWarning {
  readonly raw: string;
  readonly index: number;
  readonly reason: string;
}

/** Splits a filter into tokens on spaces, a `"quoted value"` kept whole. */
export const tokenizeTraceFilter = (text: string): ReadonlyArray<string> =>
  [...text.matchAll(/(?:[^\s"]+|"[^"]*")+/g)].map((match) => match[0]);

const unquote = (value: string) => value.replaceAll('"', '');

const durationOf = (value: string): number | undefined => {
  const match = /^(\d+(?:\.\d+)?)(ms|s|us|µs|m)?$/.exec(value.trim().toLowerCase());
  if (match?.[1] === undefined) return undefined;
  const amount = Number(match[1]);
  switch (match[2]) {
    case 's':
      return amount * 1000;
    case 'm':
      return amount * 60_000;
    case 'us':
    case 'µs':
      return amount / 1000;
    default:
      return amount;
  }
};

const compare = (op: string, left: number, right: number) => {
  switch (op) {
    case '>':
      return left > right;
    case '>=':
      return left >= right;
    case '<':
      return left < right;
    case '<=':
      return left <= right;
    case '!=':
      return left !== right;
    default:
      return left === right;
  }
};

/** A text comparison: `~` contains, `!=` and `!~` negate, else equal; case-insensitive. */
const textTest = (op: string, value: string) => {
  const needle = value.toLowerCase();
  return (candidate: string) => {
    const hay = candidate.toLowerCase();
    if (op === '~') return hay.includes(needle);
    if (op === '!~') return !hay.includes(needle);
    if (op === '!=') return hay !== needle;
    return hay === needle;
  };
};

const statusValues: Readonly<Record<string, TelemetryTrace['status']>> = {
  ok: 'success',
  success: 'success',
  error: 'failure',
  failure: 'failure',
  failed: 'failure',
  running: 'running',
};

/**
 * Parses the traces filter. Clauses are `key op value` with `op` among `>= <= > < = != : ~ !~`:
 * `duration>=500ms`, `status:error`, `error:OrderNotFound`, `span~orders`, `name:"GET /"`,
 * `attr.http.route=/orders/:id` (or any other key: an attribute of any span). A word alone matches
 * the trace or span names. Every clause must hold. A clause it can't read is a warning, not ignored.
 */
export const parseTraceFilter = (
  text: string,
): {
  readonly clauses: ReadonlyArray<TraceFilterClause>;
  readonly warnings: ReadonlyArray<TraceFilterWarning>;
} => {
  const clauses: Array<TraceFilterClause> = [];
  const warnings: Array<TraceFilterWarning> = [];
  tokenizeTraceFilter(text).forEach((raw, index) => {
    const match = /^([A-Za-z_@][\w.@/-]*?)(>=|<=|!=|!~|>|<|=|:|~)(.*)$/.exec(raw);
    const warn = (reason: string) => warnings.push({ raw, index, reason });
    const add = (label: string, test: (trace: TelemetryTrace) => boolean) =>
      clauses.push({ raw, index, label, test });
    if (match === null) {
      const word = unquote(raw).toLowerCase();
      add(
        `“${unquote(raw)}”`,
        (trace) =>
          trace.name.toLowerCase().includes(word) ||
          trace.spans.some((span) => span.name.toLowerCase().includes(word)),
      );
      return;
    }
    const [, rawKey = '', rawOp = '', rawValue = ''] = match;
    const key = rawKey.toLowerCase();
    const op = rawOp === ':' ? '=' : rawOp;
    const value = unquote(rawValue);
    if (value === '') return warn('a value is missing');
    if (key === 'duration' || key === 'dur') {
      const ms = durationOf(value);
      if (ms === undefined) return warn('a duration reads like 500ms, 2s or 150us');
      if (op === '~' || op === '!~') return warn('compare durations with > >= < <= = !=');
      return add(`duration ${op} ${formatDuration(ms)}`, (trace) =>
        compare(op, trace.durationMs, ms),
      );
    }
    if (key === 'status') {
      const status = statusValues[value.toLowerCase()];
      if (status === undefined) return warn('status is ok, error or running');
      if (op !== '=' && op !== '!=') return warn('status takes = or !=');
      return add(
        `status ${op === '=' ? 'is' : 'is not'} ${status === 'failure' ? 'error' : status === 'success' ? 'ok' : status}`,
        (trace) => (op === '=' ? trace.status === status : trace.status !== status),
      );
    }
    if (['>', '>=', '<', '<='].includes(op)) return warn(`${rawKey} is compared with = != : ~ !~`);
    const test = textTest(op, value);
    const negated = op === '!=' || op === '!~';
    const some =
      (values: (trace: TelemetryTrace) => ReadonlyArray<string>) => (trace: TelemetryTrace) =>
        negated ? values(trace).every(test) : values(trace).some(test);
    if (key === 'error' || key === 'tag') {
      return add(
        `error ${op} ${value}`,
        some((trace) => trace.spans.flatMap((span) => failureLabelOf(span.failure) ?? [])),
      );
    }
    if (key === 'span') {
      return add(
        `span ${op} ${value}`,
        some((trace) => trace.spans.map((span) => span.name)),
      );
    }
    if (key === 'name') return add(`name ${op} ${value}`, (trace) => test(trace.name));
    const attribute = rawKey.startsWith('attr.') ? rawKey.slice('attr.'.length) : rawKey;
    return add(
      `${attribute} ${op} ${value}`,
      some((trace) =>
        trace.spans.flatMap((span) =>
          attribute in span.attributes ? [String(span.attributes[attribute])] : [],
        ),
      ),
    );
  });
  return { clauses, warnings };
};

/** The filter without its `index`-th token: what a chip's × leaves. */
export const removeTraceFilterToken = (text: string, index: number) =>
  tokenizeTraceFilter(text)
    .filter((_, position) => position !== index)
    .join(' ');

// --- Copy as prompt -----------------------------------------------------------------------------

/**
 * A prompt that hands a failure to a coding agent: where it broke, the path to it, the cause and
 * the logs, and how to read more over MCP.
 */
export const buildErrorPrompt = (trace: TelemetryTrace, span: TelemetrySpan, mcpUrl: string) => {
  const byId = new Map(trace.spans.map((candidate) => [candidate.spanId, candidate]));
  const path: Array<string> = [];
  let current: TelemetrySpan | undefined = span;
  while (current !== undefined) {
    path.unshift(current.name);
    current = current.parentSpanId === undefined ? undefined : byId.get(current.parentSpanId);
  }
  const logs = span.logs ?? [];
  return [
    'Fix this failure in my Effect program.',
    '',
    `Trace: ${trace.name} (${trace.traceId}), ${formatDuration(trace.durationMs)}`,
    `Failed in: ${span.name} (${failureLabelOf(span.failure) ?? 'failed'})`,
    `Path: ${path.join(' → ')}`,
    ...(Object.keys(span.attributes).length > 0
      ? [
          'Attributes:',
          ...Object.entries(span.attributes).map(([key, value]) => `  ${key} = ${String(value)}`),
        ]
      : []),
    ...(span.failure?.cause === undefined ? [] : ['', 'Cause:', span.failure.cause]),
    ...(logs.length > 0
      ? ['', 'Logs in this span:', ...logs.map((log) => `  ${log.level} ${log.message}`)]
      : []),
    '',
    `More, from the effect-debug MCP server at ${mcpUrl}: inspect_trace { "trace_id": "${trace.traceId}" }, find_errors, error_detail.`,
  ].join('\n');
};

// --- Edge traffic -------------------------------------------------------------------------------

/** How many calls went along each edge between two nodes, from the runtime calls. */
export const buildEdgeTraffic = (
  nodes: ReadonlyArray<GraphNode>,
  calls: ReadonlyArray<RuntimeCall>,
): ReadonlyMap<string, number> => {
  const nodeIdBySpanName = new Map<string, string>();
  for (const node of nodes) {
    for (const name of node.spanNames) {
      if (!nodeIdBySpanName.has(name)) nodeIdBySpanName.set(name, node.id);
    }
  }
  const traffic = new Map<string, number>();
  for (const call of calls) {
    const from = nodeIdBySpanName.get(call.from);
    const to = nodeIdBySpanName.get(call.to);
    if (from === undefined || to === undefined || from === to) continue;
    const key = `${from}\n${to}`;
    traffic.set(key, (traffic.get(key) ?? 0) + call.calls);
  }
  return traffic;
};

/** One lap of the traffic along an edge: busier edges flow faster, from 6 s down to 0.8 s. */
export const trafficLapMs = (calls: number) =>
  Math.round(Math.max(800, 6000 / Math.log2(calls + 2)));
