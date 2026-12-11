import { describe, expect, it } from 'vitest';
import {
  type ArchitectureGraph,
  type TelemetrySpan,
  type TelemetryTrace,
  buildArchitectureNodes,
  buildLaneNodes,
  buildNodeIdByProgramId,
  buildNodeStats,
  buildProgramBySpanName,
  buildReplayEdges,
  buildReplayTimelineMarkers,
  buildRuntimeGraph,
  buildTraceNodeIdBySpanId,
  buildTraceNodeRowsByGroup,
  buildTraceSpansById,
  computeEdgeGeometry,
  computeVisibleLaneOrder,
  edgeGeometryBetween,
  edgePlayback,
  filterNodes,
  fitScale,
  formatDuration,
  getReplayFrameAt,
  graphLayoutKeyOf,
  hydrateHiddenNodes,
  hydrateLaneOrder,
  laneDragLayout,
  mergeTraces,
  replayVisualDurationMs,
  runtimeGroupOf,
  spanBarGeometry,
  spanDepth,
  timelineOf,
} from './telemetry.ts';

const span = (
  spanId: string,
  name: string,
  startedAt: number,
  durationMs: number,
  parentSpanId?: string,
  extra: Partial<TelemetrySpan> = {},
): TelemetrySpan => ({
  phase: 'end',
  name,
  traceId: 't',
  spanId,
  ...(parentSpanId === undefined ? {} : { parentSpanId }),
  kind: 'internal',
  attributes: {},
  durationMs,
  status: 'success',
  startedAt,
  endedAt: startedAt + durationMs,
  logs: [],
  ...extra,
});

/** `GET /orders/:id` → Orders.get → (Policy.order:list ∥ OrderRepository.find) → kysely.execute */
const orderTrace: TelemetryTrace = {
  traceId: 't',
  rootSpanId: 'http',
  name: 'GET /orders/1',
  status: 'success',
  startedAt: 0,
  endedAt: 100,
  durationMs: 100,
  spans: [
    span('http', 'GET', 0, 100, undefined, {
      kind: 'server',
      attributes: { 'http.route': '/orders/:id' },
    }),
    span('get', 'Orders.get', 10, 80, 'http'),
    span('policy', 'Policy.order:list', 20, 10, 'get'),
    span('find', 'OrderRepository.find', 20, 30, 'get'),
    span('sql', 'kysely.execute', 25, 20, 'find', { kind: 'client' }),
    span('policy2', 'Policy.order:read', 60, 5, 'get', { status: 'failure' }),
  ],
};

const staticGraph: ArchitectureGraph = {
  services: [
    {
      id: 'OrderRepository',
      name: 'OrderRepository',
      kind: 'repository',
      domain: 'orders',
      methods: [{ id: 'OrderRepository.find', name: 'find', spanName: 'OrderRepository.find' }],
    },
  ],
  useCases: [
    { id: 'usecase:Orders.get', name: 'getOrder', spanName: 'Orders.get', domain: 'orders' },
  ],
  programs: [
    {
      id: 'usecase:Orders.get',
      name: 'getOrder',
      spanName: 'Orders.get',
      domain: 'orders',
      group: 'usecase',
      owner: null,
    },
    {
      id: 'OrderRepository.find',
      name: 'find',
      spanName: 'OrderRepository.find',
      domain: 'orders',
      group: 'repository',
      owner: 'OrderRepository',
    },
  ],
};

const derive = (graph: ArchitectureGraph, trace: TelemetryTrace) => {
  const nodes = buildArchitectureNodes(graph);
  const programBySpanName = buildProgramBySpanName(graph);
  const nodeOf = buildTraceNodeIdBySpanId(
    trace,
    graph,
    programBySpanName,
    buildNodeIdByProgramId(nodes, programBySpanName),
  );
  const laneNodes = buildLaneNodes(nodes, trace, nodeOf);
  return { nodes, nodeOf, laneNodes, spansById: buildTraceSpansById(trace) };
};

describe('formatting', () => {
  it('formats durations like the original page', () => {
    expect([0.25, 3.14, 42.7, 1234, 61500].map(formatDuration)).toEqual([
      '250µs',
      '3.1ms',
      '43ms',
      '1.23s',
      '1m 2s',
    ]);
  });

  it('stretches a replay to 6–30 s of wall time, divided by the speed', () => {
    expect(replayVisualDurationMs(50, 1, false)).toBe(6000);
    expect(replayVisualDurationMs(12_000, 2, false)).toBe(6000);
    expect(replayVisualDurationMs(120_000, 1, false)).toBe(30_000);
    expect(replayVisualDurationMs(120_000, 1, true)).toBe(1);
  });
});

describe('the replay frame', () => {
  it('runs only the deepest active spans', () => {
    const frame = getReplayFrameAt(timelineOf(orderTrace), 30);
    expect(frame.spanPlaybackById.get('policy')).toEqual({ phase: 'complete', progress: 1 });
    expect(frame.spanPlaybackById.get('policy2')).toEqual({ phase: 'pending', progress: 0 });
    expect([...frame.runningSpanIds]).toEqual(['sql']);
  });

  it('completes a span without duration at its start', () => {
    const frame = getReplayFrameAt([{ spanId: 'x', startMs: 5, durationMs: 0 }], 5);
    expect(frame.spanPlaybackById.get('x')?.phase).toBe('complete');
  });
});

describe('the static graph', () => {
  it('maps spans to use case and service nodes, and the rest to fallback nodes', () => {
    const { nodeOf, laneNodes } = derive(staticGraph, orderTrace);
    expect(Object.fromEntries(nodeOf)).toEqual({
      http: 'telemetry:server:GET /orders/:id',
      get: 'usecase:Orders.get',
      policy: 'telemetry:internal:Policy.order:list',
      find: 'OrderRepository',
      sql: 'telemetry:client:kysely.execute',
      policy2: 'telemetry:internal:Policy.order:read',
    });
    const groups = Object.fromEntries(laneNodes.map((node) => [node.id, node.group]));
    expect(groups).toMatchObject({
      'telemetry:server:GET /orders/:id': 'http',
      'telemetry:internal:Policy.order:list': 'authorization',
      'telemetry:client:kysely.execute': 'infrastructure',
    });
  });

  it('gives a program with a qualified span name one synthetic method', () => {
    const nodes = buildArchitectureNodes({
      services: [],
      useCases: [],
      programs: [
        {
          id: 'program:Sack.carry',
          name: 'carry',
          spanName: 'Sack.carry',
          domain: 'demo',
          group: 'other',
          owner: null,
        },
      ],
    });
    expect(nodes).toEqual([
      {
        id: 'program:Sack.carry',
        name: 'Sack',
        domain: 'demo',
        group: 'other',
        spanNames: ['Sack.carry'],
        methods: [{ id: 'program:Sack.carry', name: 'carry', spanName: 'Sack.carry' }],
      },
    ]);
  });
});

describe('the runtime graph', () => {
  const operations = [
    { name: 'GET /orders/:id', kind: 'server' },
    { name: 'Orders.get', kind: 'internal' },
    { name: 'Policy.order:list', kind: 'internal' },
    { name: 'Policy.order:read', kind: 'internal' },
    { name: 'OrderRepository.find', kind: 'internal' },
    { name: 'kysely.execute', kind: 'client' },
  ].map((operation) => ({
    ...operation,
    calls: 2,
    failures: 1,
    totalDurationMs: 10,
    lastSeenAt: 0,
  }));

  it('guesses the lane of a span from its name and kind', () => {
    expect(
      [
        ['GET /x', 'server'],
        ['http.client GET', 'internal'],
        ['Policy.order:read', 'internal'],
        ['kysely.execute', 'client'],
        ['Stripe.charge', 'client'],
        ['Orders.get', 'internal'],
        ['OrderRepository.find', 'internal'],
        ['MailAdapter.send', 'internal'],
        ['loadEverything', 'internal'],
      ].map(([name, kind]) => runtimeGroupOf(name!, kind!)),
    ).toEqual([
      'http',
      'http',
      'authorization',
      'infrastructure',
      'adapter',
      'service',
      'repository',
      'adapter',
      'other',
    ]);
  });

  it('groups `Owner.method` operations into one node per owner, in its lane', () => {
    const graph = buildRuntimeGraph(operations);
    const { nodeOf, laneNodes } = derive(graph, orderTrace);
    const node = (id: string) => laneNodes.find((candidate) => candidate.id === id);
    expect(nodeOf.get('policy')).toBe('runtime:Policy');
    expect(nodeOf.get('policy2')).toBe('runtime:Policy');
    expect(node('runtime:Policy')).toMatchObject({
      name: 'Policy',
      group: 'authorization',
      methods: [{ name: 'order:list' }, { name: 'order:read' }],
    });
    expect(node('runtime:Orders')).toMatchObject({ group: 'service' });
    expect(node('runtime:OrderRepository')).toMatchObject({ group: 'repository' });
    expect(node('runtime:kysely')).toMatchObject({ group: 'infrastructure' });
    // The server span named `GET` maps to its route's operation, not to a node of every `GET`.
    expect(nodeOf.get('http')).toBe('program:GET /orders/:id');
    expect(node('program:GET /orders/:id')).toMatchObject({ group: 'http' });
    expect(buildNodeStats(laneNodes, operations).get('runtime:Policy')).toEqual({
      calls: 4,
      failures: 2,
      totalDurationMs: 20,
    });
  });
});

describe('edges, lanes and rows', () => {
  const { laneNodes, nodeOf, spansById } = derive(buildRuntimeGraph([]), orderTrace);

  it('draws one edge per call between different nodes, travelling after the previous sibling', () => {
    const edges = buildReplayEdges(orderTrace, nodeOf, spansById);
    expect(
      edges.map((edge) => [edge.id.split(':')[0], edge.playbackStartMs, edge.playbackEndMs]),
    ).toEqual([
      ['get', 0, 10],
      ['policy', 10, 20],
      ['find', 10, 20],
      ['sql', 20, 25],
      // Policy.order:list ended at 30 and OrderRepository.find at 50, before it started at 60.
      ['policy2', 50, 60],
    ]);
  });

  it('orders the lanes by call depth, then puts parallel nodes on one row', () => {
    const filtered = filterNodes(orderTrace, laneNodes, new Set(), new Set(nodeOf.values()), '');
    const lanes = computeVisibleLaneOrder(
      orderTrace,
      filtered,
      false,
      ['usecase', 'service', 'repository', 'adapter', 'authorization', 'http', 'other'],
      nodeOf,
      spansById,
    );
    expect(lanes).toEqual(['http', 'service', 'repository', 'authorization', 'infrastructure']);
    const rows = buildTraceNodeRowsByGroup(orderTrace, filtered, nodeOf, spansById, lanes);
    expect(graphLayoutKeyOf(lanes, rows)).toBe(
      [
        'http:telemetry:server:GET /orders/:id',
        'service:telemetry:internal:Orders.get',
        'repository:telemetry:internal:OrderRepository.find',
        // One after the other: two rows.
        'authorization:telemetry:internal:Policy.order:list;telemetry:internal:Policy.order:read',
        'infrastructure:telemetry:client:kysely.execute',
      ].join('|'),
    );

    const parallel: TelemetryTrace = {
      ...orderTrace,
      spans: [
        span('root', 'Root.run', 0, 100),
        span('b', 'B.load', 10, 30, 'root'),
        span('a', 'A.load', 10, 20, 'root'),
        span('c', 'C.load', 50, 10, 'root'),
      ],
    };
    const derived = derive(buildRuntimeGraph([]), parallel);
    const parallelNodes = filterNodes(
      parallel,
      derived.laneNodes,
      new Set(),
      new Set(derived.nodeOf.values()),
      '',
    );
    const parallelRows = buildTraceNodeRowsByGroup(
      parallel,
      parallelNodes,
      derived.nodeOf,
      derived.spansById,
      ['service'],
    );
    expect(parallelRows.get('service')?.map((row) => row.map((node) => node.name))).toEqual([
      ['Root.run'],
      ['A.load', 'B.load'],
      ['C.load'],
    ]);
  });

  it('follows a custom lane order, with groups it does not know last', () => {
    const filtered = filterNodes(orderTrace, laneNodes, new Set(), new Set(nodeOf.values()), '');
    expect(
      computeVisibleLaneOrder(
        orderTrace,
        filtered,
        true,
        ['infrastructure', 'http', 'authorization'],
        nodeOf,
        spansById,
      ),
    ).toEqual(['infrastructure', 'http', 'authorization', 'service', 'repository']);
  });

  it('filters out hidden nodes and keeps the ones matching the query', () => {
    const traceNodeIds = new Set(nodeOf.values());
    const hidden = new Set(['telemetry:client:kysely.execute']);
    expect(filterNodes(orderTrace, laneNodes, hidden, traceNodeIds, '').length).toBe(5);
    expect(
      filterNodes(orderTrace, laneNodes, new Set(), traceNodeIds, ' ORDER:').map((n) => n.id),
    ).toEqual(['telemetry:internal:Policy.order:list', 'telemetry:internal:Policy.order:read']);
    expect(filterNodes(null, laneNodes, new Set(), traceNodeIds, '')).toEqual([]);
  });

  it('indents spans by depth, capped at 8', () => {
    expect(spanDepth(orderTrace.spans[4]!, spansById)).toBe(3);
    expect(spanBarGeometry(orderTrace.spans[1]!, orderTrace)).toEqual({
      leftPercent: 10,
      widthPercent: 80,
    });
  });
});

describe('timeline markers', () => {
  it('places one marker per span end and per log, in time order', () => {
    const trace: TelemetryTrace = {
      ...orderTrace,
      spans: [
        span('a', 'A', 0, 100),
        span('b', 'B', 10, 20, 'a', {
          status: 'failure',
          logs: [{ id: 'b:log:0', timestamp: 15, level: 'WARN', message: 'hm', annotations: {} }],
        }),
      ],
    };
    expect(
      buildReplayTimelineMarkers(trace).map((marker) => [
        marker.id,
        marker.timeMs,
        marker.offsetPercent,
      ]),
    ).toEqual([
      ['log:b:b:log:0', 15, 15],
      ['span:b', 30, 30],
      ['span:a', 100, 99.5],
    ]);
  });
});

describe('edge geometry', () => {
  const rect = (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
  });

  it('flows right between side-by-side nodes, shifted 12 px up', () => {
    const geometry = computeEdgeGeometry(
      rect(0, 0, 100, 50),
      rect(200, 0, 100, 50),
      rect(0, 0, 0, 0),
      1,
      1,
    );
    expect(geometry).toMatchObject({ direction: 'right', x1: 100, y1: 13, x2: 200, y2: 13 });
    expect(geometry.path).toBe('M 100 13 C 150 13, 150 13, 200 13');
  });

  it('gives from unscaled boxes what the original gives from scaled client rects', () => {
    const scale = 0.5;
    const surface = { left: 30, top: 40 };
    const from = { left: 10, top: 300, width: 224, height: 90 };
    const to = { left: 20, top: 10, width: 224, height: 90 };
    const client = (box: typeof from) =>
      rect(
        surface.left + box.left * scale,
        surface.top + box.top * scale,
        box.width * scale,
        box.height * scale,
      );
    expect(edgeGeometryBetween(from, to, scale)).toEqual(
      computeEdgeGeometry(client(from), client(to), surface, scale, scale),
    );
    expect(edgeGeometryBetween(from, to, scale).direction).toBe('up');
  });

  it('moves the dot along the curve while the edge is active', () => {
    const edge = {
      id: 'e',
      from: 'a',
      to: 'b',
      sourceSpanId: 's',
      playbackStartMs: 10,
      playbackEndMs: 20,
      ...computeEdgeGeometry(rect(0, 0, 100, 50), rect(200, 0, 100, 50), rect(0, 0, 0, 0), 1, 1),
    };
    expect(edgePlayback(edge, 5)).toMatchObject({ edgePlaybackPhase: 'pending', isActive: false });
    expect(edgePlayback(edge, 15)).toMatchObject({ edgePlaybackPhase: 'active', x: 150, y: 13 });
    expect(edgePlayback(edge, 20)).toMatchObject({ edgePlaybackPhase: 'complete' });
  });

  it('fits the surface in the viewport, never above 1', () => {
    expect(fitScale(548, 348, 1000, 300)).toBe(0.5);
    expect(fitScale(2000, 2000, 100, 100)).toBe(1);
    expect(fitScale(50, 50, 100_000, 100)).toBe(0.05);
  });
});

describe('stored preferences', () => {
  it('puts the stored lanes first, then the missing defaults', () => {
    expect(hydrateLaneOrder('["http","nope","usecase"]')).toEqual({
      laneOrder: [
        'http',
        'usecase',
        'service',
        'repository',
        'adapter',
        'authorization',
        'context',
        'infrastructure',
        'other',
      ],
      isCustom: true,
    });
    expect(hydrateLaneOrder(null).isCustom).toBe(false);
    expect(hydrateLaneOrder('{').isCustom).toBe(false);
  });

  it('reads hidden nodes, ignoring garbage', () => {
    expect([...hydrateHiddenNodes('["a", 1, "b"]')]).toEqual(['a', 'b']);
    expect(hydrateHiddenNodes('nope').size).toBe(0);
  });
});

describe('polls', () => {
  it('keeps the identity of the traces that did not change', () => {
    const copy = (trace: TelemetryTrace): TelemetryTrace => JSON.parse(JSON.stringify(trace));
    const previous = [orderTrace];
    expect(mergeTraces(previous, [copy(orderTrace)])).toBe(previous);
    const newer = { ...copy(orderTrace), traceId: 'newer' };
    const merged = mergeTraces(previous, [newer, copy(orderTrace)]);
    expect(merged[0]).toBe(newer);
    expect(merged[1]).toBe(orderTrace);
  });
});

describe('lane drag', () => {
  const lanes = {
    http: { left: 0, top: 0, width: 224, height: 100 },
    service: { left: 264, top: 0, width: 224, height: 100 },
    authorization: { left: 528, top: 0, width: 300, height: 100 },
  };
  const order = ['http', 'service', 'authorization'];

  it('lands a pointer-dragged lane on the closest lane and makes room', () => {
    // 300 screen px at half scale = 600 surface px: http's center moves from 112 to 712.
    expect(
      laneDragLayout({ group: 'http', offset: 300, keyboard: false }, order, lanes, 0.5),
    ).toEqual({
      over: 'authorization',
      translate: { http: 600, service: -264, authorization: -264 },
    });
    expect(
      laneDragLayout({ group: 'http', offset: 20, keyboard: false }, order, lanes, 1).over,
    ).toBe('http');
  });

  it('moves a keyboard-dragged lane by whole lanes', () => {
    expect(
      laneDragLayout({ group: 'authorization', offset: -1, keyboard: true }, order, lanes, 1),
    ).toEqual({
      over: 'service',
      translate: { service: 340, authorization: -264 },
    });
    expect(laneDragLayout({ group: 'http', offset: 9, keyboard: true }, order, lanes, 1).over).toBe(
      'authorization',
    );
  });
});
