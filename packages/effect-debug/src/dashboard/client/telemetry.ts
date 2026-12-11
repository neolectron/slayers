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
  readonly programId?: string;
  readonly group?: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly logs?: ReadonlyArray<TelemetryLog>;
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

export interface TelemetrySnapshot {
  readonly activeTraces: ReadonlyArray<TelemetryTrace>;
  readonly completedTraces: ReadonlyArray<TelemetryTrace>;
  readonly operations: ReadonlyArray<RuntimeOperation>;
  readonly calls: ReadonlyArray<RuntimeCall>;
}

/** The part of `@slayers/effect-debug-graph`'s JSON the dashboard reads. */
export interface ArchitectureMethod {
  readonly id: string;
  readonly name: string;
  readonly spanName: string;
}

export interface ArchitectureService {
  readonly id: string;
  readonly name: string;
  readonly kind: string;
  readonly domain: string;
  readonly methods: ReadonlyArray<ArchitectureMethod>;
}

export interface ArchitectureUseCase {
  readonly id: string;
  readonly name: string;
  readonly spanName: string;
  readonly domain: string;
}

export interface ArchitectureProgram {
  readonly id: string;
  readonly name: string;
  readonly spanName: string;
  readonly domain: string;
  readonly group: string;
  readonly owner: string | null;
}

export interface ArchitectureGraph {
  readonly services: ReadonlyArray<ArchitectureService>;
  readonly useCases: ReadonlyArray<ArchitectureUseCase>;
  readonly programs: ReadonlyArray<ArchitectureProgram>;
}

export interface LaneNode {
  readonly id: string;
  readonly name: string;
  readonly domain: string;
  readonly group: string;
  readonly spanNames: ReadonlyArray<string>;
  readonly methods: ReadonlyArray<ArchitectureMethod>;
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

export const groupLabels: Readonly<Record<string, string>> = {
  usecase: 'Use cases',
  service: 'Services',
  repository: 'Repositories',
  adapter: 'Adapters',
  context: 'Context',
  authorization: 'Authorization',
  http: 'HTTP',
  infrastructure: 'Infrastructure',
  other: 'Other Effect programs',
};

export const groupOrder = [
  'usecase',
  'service',
  'repository',
  'adapter',
  'authorization',
  'http',
  'context',
  'infrastructure',
  'other',
] as const;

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

const serviceKindOf = (name: string) => {
  if (name.endsWith('Repository') || name.endsWith('Repo')) return 'repository';
  if (name.endsWith('Adapter') || name.endsWith('Client') || name.endsWith('Gateway')) {
    return 'adapter';
  }
  if (name.endsWith('UseCases') || name.endsWith('UseCase')) return 'usecase';
  return 'service';
};

/** `Orders.get` → `['Orders', 'get']`: the owner before the last dot, the method after it. */
export const splitQualifiedName = (name: string): readonly [string, string] | undefined => {
  const separator = name.lastIndexOf('.');
  if (separator <= 0 || separator === name.length - 1 || /\s/.test(name)) return undefined;
  return [name.slice(0, separator), name.slice(separator + 1)];
};

/**
 * The lane of a span no static graph knows, from its name and kind: server spans are HTTP,
 * `Policy.*` authorization, SQL and client spans infrastructure and adapters, and
 * `Service.method` a service (or a repository, adapter… after the class name's suffix).
 */
export const runtimeGroupOf = (name: string, kind: string): string => {
  if (kind === 'server' || name.startsWith('http.')) return 'http';
  if (name.startsWith('Policy.')) return 'authorization';
  if (/^(kysely|sql|db|pg|redis|mongo)\./i.test(name)) return 'infrastructure';
  if (kind === 'client' || kind === 'producer') return 'adapter';
  const qualified = splitQualifiedName(name);
  if (qualified && /^[A-Z]/.test(qualified[0])) return serviceKindOf(qualified[0]);
  return 'other';
};

/**
 * The service graph the server saw at runtime, shaped like the static one: every
 * `Owner.method` span becomes a method of an `Owner` node (`Orders`, `Policy`, `kysely`…) in the
 * lane `runtimeGroupOf` gives, and any other span (a server span) a program of its own.
 */
export const buildRuntimeGraph = (
  operations: ReadonlyArray<RuntimeOperation>,
): ArchitectureGraph => {
  const services = new Map<string, { kind: string; methods: Array<ArchitectureMethod> }>();
  const programs: Array<ArchitectureProgram> = [];
  for (const operation of operations.toSorted((left, right) =>
    left.name.localeCompare(right.name),
  )) {
    const group = runtimeGroupOf(operation.name, operation.kind);
    const qualified = group === 'http' ? undefined : splitQualifiedName(operation.name);
    if (qualified) {
      const [owner, method] = qualified;
      const service = services.get(owner) ?? { kind: group, methods: [] };
      service.methods.push({ id: operation.name, name: method, spanName: operation.name });
      services.set(owner, service);
      programs.push({
        id: operation.name,
        name: method,
        spanName: operation.name,
        domain: operation.kind,
        group: service.kind,
        owner,
      });
    } else {
      programs.push({
        id: `program:${operation.name}`,
        name: operation.name,
        spanName: operation.name,
        domain: operation.kind,
        group,
        owner: null,
      });
    }
  }
  return {
    services: [...services].map(([name, service]) => ({
      id: `runtime:${name}`,
      name,
      kind: service.kind,
      domain: 'runtime',
      methods: service.methods,
    })),
    useCases: [],
    programs,
  };
};

/** Totals per node id, summed over the operations each node owns. */
export const buildNodeStats = (
  nodes: ReadonlyArray<LaneNode>,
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
      group: groupLabels[program.group] ?? program.group,
      domain: program.domain,
    })) ?? []),
];

export const buildProgramBySpanName = (graph: ArchitectureGraph | undefined) =>
  new Map(graph?.programs.map((program) => [program.spanName, program]) ?? []);

export const buildArchitectureNodes = (
  graph: ArchitectureGraph | undefined,
): ReadonlyArray<LaneNode> => {
  if (!graph) return [];
  const representedPrograms = new Set<string>();
  const nodes: Array<LaneNode> = graph.useCases.map((useCase) => {
    representedPrograms.add(useCase.spanName);
    return {
      id: useCase.id,
      name: useCase.name,
      domain: useCase.domain,
      group: 'usecase',
      spanNames: [useCase.spanName],
      methods: [],
    };
  });
  for (const service of graph.services) {
    for (const method of service.methods) representedPrograms.add(method.spanName);
    nodes.push({
      id: service.id,
      name: service.name,
      domain: service.domain,
      group: service.kind,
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
      group: program.group,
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
  architectureNodes: ReadonlyArray<LaneNode>,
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
  graph: ArchitectureGraph | undefined,
  programBySpanName: ReadonlyMap<string, ArchitectureProgram>,
  nodeIdByProgramId: ReadonlyMap<string, string>,
) => {
  const result = new Map<string, string>();
  for (const span of trace?.spans ?? []) {
    const operationName = operationNameOf(span);
    const program = span.programId
      ? graph?.programs.find((item) => item.id === span.programId)
      : (programBySpanName.get(span.name) ?? programBySpanName.get(operationName));
    const nodeId = program ? nodeIdByProgramId.get(program.id) : undefined;
    result.set(span.spanId, nodeId ?? `telemetry:${span.kind}:${operationName}`);
  }
  return result;
};

/** The lane of a fallback node: the span's own `group`, else the runtime heuristic. */
export const fallbackGroupOf = (span: TelemetrySpan) =>
  span.group && (groupOrder as ReadonlyArray<string>).includes(span.group)
    ? span.group
    : runtimeGroupOf(span.name, span.kind);

export const buildLaneNodes = (
  architectureNodes: ReadonlyArray<LaneNode>,
  trace: TelemetryTrace | null,
  traceNodeIdBySpanId: ReadonlyMap<string, string>,
): ReadonlyArray<LaneNode> => {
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
      group: fallbackGroupOf(span),
      spanNames: [span.name],
      methods: [],
    });
  }
  return nodes;
};

export const buildSearchOptions = (
  architectureSearchOptions: ReadonlyArray<ArchitectureSearchOption>,
  laneNodes: ReadonlyArray<LaneNode>,
): ReadonlyArray<ArchitectureSearchOption> => [
  ...architectureSearchOptions,
  ...laneNodes
    .filter((node) => node.id.startsWith('telemetry:'))
    .map((node) => ({
      id: node.id,
      label: node.name,
      searchValue: `${node.name} ${node.domain}`,
      group: groupLabels[node.group] ?? node.group,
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

export const filterNodes = (
  architectureTrace: TelemetryTrace | null,
  laneNodes: ReadonlyArray<LaneNode>,
  hiddenNodeIds: ReadonlySet<string>,
  traceNodeIds: ReadonlySet<string>,
  query: string,
) => {
  if (!architectureTrace) return [];
  const normalizedQuery = query.trim().toLowerCase();
  return laneNodes.filter((node) => {
    if (hiddenNodeIds.has(node.id)) return false;
    if (!traceNodeIds.has(node.id)) return false;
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
    // Groups unknown to the stored order (a custom group of the static graph) go last.
    return [
      ...laneOrder.filter((group) => visibleGroups.has(group)),
      ...[...visibleGroups].filter((group) => !laneOrder.includes(group)),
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
      laneOrder.indexOf(left) - laneOrder.indexOf(right)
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
  if (!architectureTrace) return rowsByGroup;

  const spansByNodeId = new Map<string, Array<TelemetrySpan>>();
  for (const span of architectureTrace.spans) {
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

export const visibleMethodsOf = (node: LaneNode, architectureTrace: TelemetryTrace | null) =>
  node.methods.filter((method) =>
    architectureTrace?.spans.some((span) => span.name === method.spanName),
  );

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
} as const;

export const hydrateLaneOrder = (storedLaneOrderValue: string | null) => {
  try {
    const storedLaneOrder: unknown = JSON.parse(storedLaneOrderValue ?? '[]');
    const validStoredGroups = Array.isArray(storedLaneOrder)
      ? storedLaneOrder.filter(
          (value): value is string =>
            typeof value === 'string' && groupOrder.some((group) => group === value),
        )
      : [];
    return {
      laneOrder: [...new Set([...validStoredGroups, ...groupOrder])],
      isCustom: storedLaneOrderValue !== null && validStoredGroups.length > 0,
    };
  } catch {
    return { laneOrder: [...groupOrder], isCustom: false };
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
