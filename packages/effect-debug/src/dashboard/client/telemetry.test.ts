import { describe, expect, it } from 'vitest';
import {
  type ArchitectureGraph,
  type LayerBuild,
  type StaticGraph,
  type Grouping,
  type RuntimeOperation,
  type TelemetrySpan,
  type TelemetryTrace,
  assignLanes,
  buildDescendantCounts,
  buildEdgeTraffic,
  buildErrorPrompt,
  buildSpanSearch,
  parseTraceFilter,
  removeTraceFilterToken,
  tokenizeTraceFilter,
  trafficLapMs,
  visibleSpansOf,
  buildAnatomy,
  buildSelfTimes,
  durationToneOf,
  errorOriginOf,
  failureLabelOf,
  hueOf,
  buildArchitectureNodes,
  buildDiscoveredNodeIds,
  buildDormantEdges,
  buildGraph,
  buildLaneNodes,
  buildNodeIdByProgramId,
  buildNodeStats,
  buildProgramBySpanName,
  buildReplayEdges,
  buildReplayTimelineMarkers,
  buildServerSpanNames,
  buildTraceNodeIdBySpanId,
  buildTraceNodeRowsByGroup,
  buildTraceSpansById,
  defaultGrouping,
  computeEdgeGeometry,
  computeVisibleLaneOrder,
  edgeGeometryBetween,
  edgePlayback,
  filterNodes,
  fitScale,
  formatDuration,
  getReplayFrameAt,
  globMatches,
  graphLayoutKeyOf,
  hydrateGrouping,
  hydrateHiddenNodes,
  hydrateLaneOrder,
  laneDragLayout,
  mergeTraces,
  ownerPathOf,
  replayVisualDurationMs,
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

/** What `slayers-effect-graph` writes for the app of `orderTrace`. */
const staticGraph: StaticGraph = {
  services: [
    {
      key: 'app/OrderRepository',
      name: 'OrderRepository',
      requires: ['app/Database'],
      methods: [
        {
          id: 'app/OrderRepository#find',
          name: 'find',
          spanName: 'OrderRepository.find',
          calls: [],
        },
        // No span: no node of it, but its service still has one.
        { id: 'app/OrderRepository#count', name: 'count', spanName: null, calls: [] },
      ],
    },
  ],
  programs: [
    {
      id: 'src/orders.ts#getOrder',
      name: 'getOrder',
      spanName: 'Orders.get',
      file: 'src/orders.ts',
      calls: ['app/OrderRepository#find'],
    },
  ],
};

/** The graph from the spans alone. */
const runtimeGraph = (operations: ReadonlyArray<RuntimeOperation>) =>
  buildGraph(null, operations, []);

const build = (
  id: number,
  provides: ReadonlyArray<string>,
  requires: ReadonlyArray<string> = [],
  parent: number | null = null,
): LayerBuild => ({
  id,
  parent,
  provides,
  requires,
  context: [],
  startedAt: 0,
  durationMs: 1,
  status: 'success',
});

const operationsOf = (
  entries: ReadonlyArray<readonly [string, string]>,
): ReadonlyArray<RuntimeOperation> =>
  entries.map(([name, kind]) => ({
    name,
    kind,
    calls: 2,
    failures: 1,
    totalDurationMs: 10,
    lastSeenAt: 0,
  }));

/** What the server saw running `orderTrace`. */
const orderOperations = operationsOf([
  ['GET /orders/:id', 'server'],
  ['Orders.get', 'internal'],
  ['Policy.order:list', 'internal'],
  ['Policy.order:read', 'internal'],
  ['OrderRepository.find', 'internal'],
  ['kysely.execute', 'client'],
]);

const derive = (
  graph: ArchitectureGraph,
  trace: TelemetryTrace,
  grouping: Grouping = { depth: 1, rules: [] },
  operations: ReadonlyArray<RuntimeOperation> = [],
) => {
  const nodes = buildArchitectureNodes(graph);
  const programBySpanName = buildProgramBySpanName(graph);
  const nodeOf = buildTraceNodeIdBySpanId(
    trace,
    programBySpanName,
    buildNodeIdByProgramId(nodes, programBySpanName),
  );
  const graphNodes = buildLaneNodes(nodes, trace, nodeOf);
  const laneNodes = assignLanes(graphNodes, grouping, buildServerSpanNames(operations, trace));
  return { nodes, nodeOf, graphNodes, laneNodes, spansById: buildTraceSpansById(trace) };
};

const lanesById = (laneNodes: ReadonlyArray<{ id: string; group: string }>) =>
  Object.fromEntries(laneNodes.map((node) => [node.id, node.group]));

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
  it('maps spans to its programs and services by span name, and the rest to fallback nodes', () => {
    const { nodeOf, laneNodes } = derive(buildGraph(staticGraph, [], []), orderTrace);
    expect(Object.fromEntries(nodeOf)).toEqual({
      http: 'telemetry:server:GET /orders/:id',
      get: 'src/orders.ts#getOrder',
      policy: 'telemetry:internal:Policy.order:list',
      find: 'service:app/OrderRepository',
      sql: 'telemetry:client:kysely.execute',
      policy2: 'telemetry:internal:Policy.order:read',
    });
    // The lanes come from the span names, not from the class names of the static graph.
    expect(lanesById(laneNodes)).toEqual({
      'service:app/OrderRepository': 'OrderRepository',
      'src/orders.ts#getOrder': 'Orders',
      'telemetry:server:GET /orders/:id': 'Handlers',
      'telemetry:internal:Policy.order:list': 'Policy',
      'telemetry:internal:Policy.order:read': 'Policy',
      'telemetry:client:kysely.execute': 'kysely',
    });
  });

  it('keeps its dependencies and calls as edges between nodes', () => {
    const graph = buildGraph(staticGraph, [], []);
    expect(graph.edges).toEqual([
      { from: 'service:app/OrderRepository', to: 'service:app/Database' },
      { from: 'src/orders.ts#getOrder', to: 'service:app/OrderRepository' },
    ]);
    expect(
      graph.services.map((service) => [service.id, service.methods.map((m) => m.name)]),
    ).toEqual([['service:app/OrderRepository', ['find']]]);
  });

  it('gives a program with a qualified span name one synthetic method', () => {
    const nodes = buildArchitectureNodes({
      services: [],
      programs: [
        {
          id: 'program:Sack.carry',
          name: 'carry',
          spanName: 'Sack.carry',
          domain: 'demo',
          owner: null,
        },
      ],
      edges: [],
      builtNodeIds: [],
    });
    expect(nodes).toEqual([
      {
        id: 'program:Sack.carry',
        name: 'Sack',
        domain: 'demo',
        spanNames: ['Sack.carry'],
        methods: [{ id: 'program:Sack.carry', name: 'carry', spanName: 'Sack.carry' }],
      },
    ]);
  });

  it('is completed with the operations it does not know', () => {
    const graph = buildGraph(staticGraph, orderOperations, []);
    const { nodeOf } = derive(graph, orderTrace, undefined, orderOperations);
    expect(Object.fromEntries(nodeOf)).toEqual({
      http: 'program:GET /orders/:id',
      get: 'src/orders.ts#getOrder',
      policy: 'runtime:Policy',
      find: 'service:app/OrderRepository',
      sql: 'runtime:kysely',
      policy2: 'runtime:Policy',
    });
    expect(graph.services.map((service) => service.id)).toEqual([
      'runtime:kysely',
      'runtime:Policy',
      'service:app/OrderRepository',
    ]);
  });
});

describe('the runtime graph', () => {
  it('groups `Owner.method` operations into one node per owner, in its dot path lane', () => {
    const graph = runtimeGraph(orderOperations);
    const { nodeOf, laneNodes } = derive(graph, orderTrace, undefined, orderOperations);
    const node = (id: string) => laneNodes.find((candidate) => candidate.id === id);
    expect(nodeOf.get('policy')).toBe('runtime:Policy');
    expect(nodeOf.get('policy2')).toBe('runtime:Policy');
    expect(node('runtime:Policy')).toMatchObject({
      name: 'Policy',
      group: 'Policy',
      methods: [{ name: 'order:list' }, { name: 'order:read' }],
    });
    // The server span named `GET` maps to its route's operation, not to a node of every `GET`.
    expect(nodeOf.get('http')).toBe('program:GET /orders/:id');
    expect(lanesById(laneNodes)).toEqual({
      'program:GET /orders/:id': 'Handlers',
      'runtime:kysely': 'kysely',
      'runtime:OrderRepository': 'OrderRepository',
      'runtime:Orders': 'Orders',
      'runtime:Policy': 'Policy',
    });
    expect(buildNodeStats(laneNodes, orderOperations).get('runtime:Policy')).toEqual({
      calls: 4,
      failures: 2,
      totalDurationMs: 20,
    });
  });

  it('never splits a server span, even one with a dot', () => {
    const graph = runtimeGraph(operationsOf([['GET /v1.2/orders', 'server']]));
    expect(graph.services).toEqual([]);
    expect(graph.programs.map((program) => program.id)).toEqual(['program:GET /v1.2/orders']);
  });
});

describe('the layers built', () => {
  const layers = [
    build(1, ['app/Database', 'app/OrderRepository']),
    build(2, ['app/Database'], [], 1),
    build(3, ['app/OrderRepository'], ['app/Database'], 1),
  ];

  it('give a node to each service, before any span, joined by what each build read', () => {
    const graph = buildGraph(null, [], layers);
    expect(graph.services.map(({ id, name, domain }) => [id, name, domain])).toEqual([
      ['service:app/Database', 'Database', 'app/Database'],
      ['service:app/OrderRepository', 'OrderRepository', 'app/OrderRepository'],
    ]);
    expect(graph.builtNodeIds.toSorted()).toEqual([
      'service:app/Database',
      'service:app/OrderRepository',
    ]);
    expect(graph.edges).toEqual([
      { from: 'service:app/OrderRepository', to: 'service:app/Database' },
    ]);
    // Without a span yet, a service is the path of its name.
    expect(
      lanesById(assignLanes(buildArchitectureNodes(graph), defaultGrouping, new Set())),
    ).toEqual({
      'service:app/Database': 'Database',
      'service:app/OrderRepository': 'OrderRepository',
    });
  });

  it('take the spans of the service they name: `OrderRepository.find` is a method of app/OrderRepository', () => {
    const graph = buildGraph(null, orderOperations, layers);
    const { nodeOf } = derive(graph, orderTrace, undefined, orderOperations);
    expect(nodeOf.get('find')).toBe('service:app/OrderRepository');
    expect(
      graph.services.find((service) => service.id === 'service:app/OrderRepository'),
    ).toMatchObject({
      methods: [{ name: 'find', spanName: 'OrderRepository.find' }],
    });
  });

  it('know a service no build provides, from the context of the builds that get it', () => {
    const graph = buildGraph(null, [], [{ ...build(1, []), context: ['app/Clock'] }]);
    expect(graph.builtNodeIds).toEqual(['service:app/Clock']);
  });

  it('match the static graph by key: one node per service', () => {
    const graph = buildGraph(staticGraph, [], layers);
    expect(graph.services.map((service) => [service.id, service.name])).toEqual([
      ['service:app/Database', 'Database'],
      ['service:app/OrderRepository', 'OrderRepository'],
    ]);
  });
});

describe('grouping', () => {
  const operations = operationsOf([
    ['GET /orders', 'server'],
    ['app.orders.repo.find', 'internal'],
    ['app.orders.repo.save', 'internal'],
    ['app.orders.get', 'internal'],
    ['app.billing.charge', 'internal'],
    ['checkout', 'internal'],
    ['kysely.execute', 'client'],
  ]);
  const graph = runtimeGraph(operations);
  const nodes = buildArchitectureNodes(graph);
  const servers = buildServerSpanNames(operations, null);
  const lanes = (grouping: Grouping) => lanesById(assignLanes(nodes, grouping, servers));

  it('splits a span name by dot: the owner path, without the method', () => {
    expect(ownerPathOf('app.orders.repo.find')).toEqual(['app', 'orders', 'repo']);
    expect(ownerPathOf('Orders.get')).toEqual(['Orders']);
    expect(ownerPathOf('checkout')).toEqual([]);
  });

  it('puts each node in the first segments of its dot path, as deep as asked', () => {
    expect(lanes({ depth: 1, rules: [] })).toEqual({
      'program:GET /orders': 'Handlers',
      'runtime:app.billing': 'app',
      'runtime:app.orders': 'app',
      'runtime:app.orders.repo': 'app',
      'program:checkout': 'Top level',
      'runtime:kysely': 'kysely',
    });
    expect(lanes({ depth: 2, rules: [] })).toMatchObject({
      'runtime:app.billing': 'app.billing',
      'runtime:app.orders': 'app.orders',
      'runtime:app.orders.repo': 'app.orders',
    });
    expect(lanes({ depth: 3, rules: [] })).toMatchObject({
      'runtime:app.orders': 'app.orders',
      'runtime:app.orders.repo': 'app.orders.repo',
    });
  });

  it('lets a rule gather nodes from anywhere, the first matching rule winning', () => {
    expect(
      lanes({
        depth: 2,
        rules: [
          { lane: 'Persistence', pattern: '*.repo.*' },
          { lane: 'Persistence', pattern: 'kysely.*' },
          { lane: 'Everything app', pattern: 'app.*' },
          { lane: 'Ignored', pattern: '   ' },
          { lane: '', pattern: 'CHECKOUT' },
        ],
      }),
    ).toEqual({
      'program:GET /orders': 'Handlers',
      'runtime:app.billing': 'Everything app',
      'runtime:app.orders': 'Everything app',
      'runtime:app.orders.repo': 'Persistence',
      // A rule without a name is named after its pattern; patterns ignore case.
      'program:checkout': 'CHECKOUT',
      'runtime:kysely': 'Persistence',
    });
  });

  it('matches globs on the whole name, case-insensitively, escaping the rest', () => {
    expect(globMatches('*Repository.*', 'OrderRepository.find')).toBe(true);
    expect(globMatches('*Repository.*', 'OrderRepository')).toBe(false);
    expect(globMatches('policy.*', 'Policy.order:read')).toBe(true);
    expect(globMatches('a.b', 'axb')).toBe(false);
    expect(globMatches('(x)', '(x)')).toBe(true);
  });

  it('knows a handler from the kind of its span, not from its name', () => {
    const trace: TelemetryTrace = {
      ...orderTrace,
      spans: [
        span('h', 'POST', 0, 10, undefined, {
          kind: 'server',
          attributes: { 'http.route': '/pay' },
        }),
      ],
    };
    expect([...buildServerSpanNames([], trace)]).toEqual(['POST', 'POST /pay']);
  });
});

describe('discovery', () => {
  it('reveals every node owning a span seen, and every service seen built', () => {
    const graph = buildGraph(staticGraph, orderOperations.slice(0, 3), []);
    const nodes = buildArchitectureNodes(graph);
    // The static OrderRepository never ran: it stays hidden until a span of it arrives…
    expect([...buildDiscoveredNodeIds(nodes, orderOperations.slice(0, 3), [])].toSorted()).toEqual([
      'program:GET /orders/:id',
      'runtime:Policy',
      'src/orders.ts#getOrder',
    ]);
    expect(
      buildDiscoveredNodeIds(nodes, orderOperations, []).has('service:app/OrderRepository'),
    ).toBe(true);
    // …or until its layer is built.
    expect(
      buildDiscoveredNodeIds(nodes, [], ['service:app/OrderRepository']).has(
        'service:app/OrderRepository',
      ),
    ).toBe(true);
  });

  it('joins the discovered nodes with the calls seen, but those the trace already draws', () => {
    const nodes = buildArchitectureNodes(runtimeGraph(orderOperations));
    const calls = [
      { from: 'GET /orders/:id', to: 'Orders.get', calls: 3 },
      { from: 'Orders.get', to: 'Policy.order:list', calls: 3 },
      { from: 'Orders.get', to: 'Policy.order:read', calls: 1 },
      { from: 'Policy.order:list', to: 'Policy.order:read', calls: 1 },
      { from: 'Orders.get', to: 'unknown.op', calls: 1 },
    ];
    const traceEdge = {
      id: 'x',
      from: 'program:GET /orders/:id',
      to: 'runtime:Orders',
      sourceSpanId: 'http',
      playbackStartMs: 0,
      playbackEndMs: 10,
    };
    expect(
      buildDormantEdges(nodes, calls, [traceEdge]).map((edge) => [
        edge.from,
        edge.to,
        edge.dormant,
      ]),
    ).toEqual([['runtime:Orders', 'runtime:Policy', true]]);
    // And the edges the graph knows (a dependency, a static call), once each.
    expect(
      buildDormantEdges(
        nodes,
        calls,
        [traceEdge],
        [
          { from: 'runtime:Orders', to: 'runtime:Policy' },
          { from: 'runtime:OrderRepository', to: 'runtime:kysely' },
        ],
      ).map((edge) => [edge.from, edge.to]),
    ).toEqual([
      ['runtime:Orders', 'runtime:Policy'],
      ['runtime:OrderRepository', 'runtime:kysely'],
    ]);
  });
});

describe('edges, lanes and rows', () => {
  const { laneNodes, nodeOf, spansById } = derive(runtimeGraph([]), orderTrace);
  const traceNodeIds = new Set(nodeOf.values());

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
    const filtered = filterNodes(laneNodes, new Set(), traceNodeIds, '');
    const lanes = computeVisibleLaneOrder(orderTrace, filtered, false, [], nodeOf, spansById);
    // Policy and OrderRepository both start at depth 2 and 20 ms: by name.
    expect(lanes).toEqual(['Handlers', 'Orders', 'OrderRepository', 'Policy', 'kysely']);
    const rows = buildTraceNodeRowsByGroup(orderTrace, filtered, nodeOf, spansById, lanes);
    expect(graphLayoutKeyOf(lanes, rows)).toBe(
      [
        'Handlers:telemetry:server:GET /orders/:id',
        'Orders:telemetry:internal:Orders.get',
        'OrderRepository:telemetry:internal:OrderRepository.find',
        // One after the other: two rows.
        'Policy:telemetry:internal:Policy.order:list;telemetry:internal:Policy.order:read',
        'kysely:telemetry:client:kysely.execute',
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
    const derived = derive(runtimeGraph([]), parallel, {
      depth: 1,
      rules: [{ lane: 'All', pattern: '*' }],
    });
    const parallelNodes = filterNodes(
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
      ['All'],
    );
    expect(parallelRows.get('All')?.map((row) => row.map((node) => node.name))).toEqual([
      ['Root.run'],
      ['A.load', 'B.load'],
      ['C.load'],
    ]);
  });

  it('follows a custom lane order, with lanes it does not know last, by name', () => {
    const filtered = filterNodes(laneNodes, new Set(), traceNodeIds, '');
    expect(
      computeVisibleLaneOrder(
        orderTrace,
        filtered,
        true,
        ['kysely', 'Handlers', 'Policy', 'Gone'],
        nodeOf,
        spansById,
      ),
    ).toEqual(['kysely', 'Handlers', 'Policy', 'OrderRepository', 'Orders']);
  });

  it('filters out hidden nodes and keeps the shown ones matching the query', () => {
    const hidden = new Set(['telemetry:client:kysely.execute']);
    expect(filterNodes(laneNodes, hidden, traceNodeIds, '').length).toBe(5);
    expect(filterNodes(laneNodes, new Set(), traceNodeIds, ' ORDER:').map((n) => n.id)).toEqual([
      'telemetry:internal:Policy.order:list',
      'telemetry:internal:Policy.order:read',
    ]);
    expect(filterNodes(laneNodes, new Set(), new Set(), '')).toEqual([]);
  });

  it('lays the revealed nodes out after the trace ones, one per row', () => {
    const revealed = assignLanes(
      [
        ...laneNodes,
        {
          id: 'runtime:Orders',
          name: 'Orders',
          domain: 'runtime',
          spanNames: ['Orders.list'],
          methods: [],
        },
      ],
      { depth: 1, rules: [] },
      new Set(),
    );
    const shown = new Set([...traceNodeIds, 'runtime:Orders']);
    const filtered = filterNodes(revealed, new Set(), shown, '');
    const rows = buildTraceNodeRowsByGroup(orderTrace, filtered, nodeOf, spansById, ['Orders']);
    expect(rows.get('Orders')?.map((row) => row.map((node) => node.id))).toEqual([
      ['telemetry:internal:Orders.get'],
      ['runtime:Orders'],
    ]);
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
  it('reads the stored lane order, whatever the lanes are named', () => {
    expect(hydrateLaneOrder('["Handlers", 3, "app.orders", "Handlers"]')).toEqual({
      laneOrder: ['Handlers', 'app.orders'],
      isCustom: true,
    });
    expect(hydrateLaneOrder(null)).toEqual({ laneOrder: [], isCustom: false });
    expect(hydrateLaneOrder('{').isCustom).toBe(false);
  });

  it('reads the grouping, keeping the valid rules and a depth from 1 to 4', () => {
    expect(
      hydrateGrouping(
        JSON.stringify({
          depth: 9,
          rules: [{ lane: 'DB', pattern: 'kysely.*' }, { lane: 1 }, 'nope'],
        }),
      ),
    ).toEqual({ depth: 4, rules: [{ lane: 'DB', pattern: 'kysely.*' }] });
    expect(hydrateGrouping(null)).toEqual({ depth: 1, rules: [] });
    expect(hydrateGrouping('{')).toEqual({ depth: 1, rules: [] });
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

describe('the trace anatomy', () => {
  it('gives each span its own time: its duration less what its children cover', () => {
    const self = buildSelfTimes(orderTrace);
    // GET 0–100 covers Orders.get 10–90: 20 of its own.
    expect(self.get('http')).toBe(20);
    // Orders.get 10–90 covers 20–50 (two overlapping children) and 60–65: 80 - 35.
    expect(self.get('get')).toBe(45);
    expect(self.get('find')).toBe(10);
    expect(self.get('sql')).toBe(20);
    expect(buildSelfTimes(null).size).toBe(0);
  });

  it("splits the trace's own time by column, largest first", () => {
    const columns: Record<string, string> = {
      http: 'Handlers',
      get: 'Orders',
      policy: 'Policy',
      policy2: 'Policy',
      find: 'OrderRepository',
      sql: 'kysely',
    };
    const anatomy = buildAnatomy(orderTrace, buildSelfTimes(orderTrace), (id) => columns[id]);
    expect(anatomy.map((part) => [part.column, part.ms])).toEqual([
      ['Orders', 45],
      ['Handlers', 20],
      ['kysely', 20],
      ['Policy', 15],
      ['OrderRepository', 10],
    ]);
    expect(anatomy.reduce((sum, part) => sum + part.share, 0)).toBeCloseTo(1);
  });

  it('finds where a trace broke: the earliest failed span with no failed child', () => {
    expect(errorOriginOf(orderTrace)?.spanId).toBe('policy2');
    const nested: TelemetryTrace = {
      ...orderTrace,
      spans: [
        span('root', 'GET', 0, 50, undefined, { status: 'failure' }),
        span('a', 'A.run', 5, 40, 'root', { status: 'failure' }),
        span('b', 'B.run', 10, 5, 'a', {
          status: 'failure',
          failure: { kind: 'error', tag: 'OrderNotFound', cause: 'OrderNotFound: …' },
        }),
        span('stop', 'C.run', 20, 5, 'a', {
          status: 'failure',
          failure: { kind: 'interruption' },
        }),
      ],
    };
    expect(errorOriginOf(nested)?.spanId).toBe('b');
    expect(errorOriginOf({ ...orderTrace, spans: orderTrace.spans.slice(0, 5) })).toBeUndefined();
  });

  it('names failures, tones durations and colors columns stably', () => {
    expect(
      [
        { kind: 'error', tag: 'OrderNotFound' },
        { kind: 'error' },
        { kind: 'defect' },
        { kind: 'interruption' },
        undefined,
      ].map((failure) => failureLabelOf(failure as Parameters<typeof failureLabelOf>[0])),
    ).toEqual(['OrderNotFound', 'Error', 'Defect', 'Interrupted', undefined]);
    expect([10, 250, 999, 1000].map(durationToneOf)).toEqual(['normal', 'warn', 'warn', 'slow']);
    expect(hueOf('Orders')).toBe(hueOf('Orders'));
    expect(hueOf('Orders')).not.toBe(hueOf('Policy'));
    expect(hueOf('Orders')).toBeGreaterThanOrEqual(0);
    expect(hueOf('Orders')).toBeLessThan(360);
  });
});

describe('span search and folding', () => {
  it('finds spans by name, attribute or error, and keeps their paths bright', () => {
    const search = buildSpanSearch(orderTrace, 'KYSELY');
    expect(search.matchIds).toEqual(['sql']);
    expect([...search.keptIds].toSorted()).toEqual(['find', 'get', 'http', 'sql']);
    expect(buildSpanSearch(orderTrace, '/orders/:id').matchIds).toEqual(['http']);
    expect(buildSpanSearch(orderTrace, '  ')).toEqual({
      active: false,
      matchIds: [],
      keptIds: new Set(),
    });
    const failed: TelemetryTrace = {
      ...orderTrace,
      spans: [
        span('a', 'A.run', 0, 5, undefined, { failure: { kind: 'error', tag: 'OrderNotFound' } }),
      ],
    };
    expect(buildSpanSearch(failed, 'notfound').matchIds).toEqual(['a']);
  });

  it('counts descendants and hides those of a folded span, but never a search result', () => {
    expect(Object.fromEntries(buildDescendantCounts(orderTrace))).toMatchObject({
      http: 5,
      get: 4,
      find: 1,
      sql: 0,
    });
    const ids = (spans: ReadonlyArray<TelemetrySpan>) => spans.map((candidate) => candidate.spanId);
    expect(ids(visibleSpansOf(orderTrace, new Set(['get'])))).toEqual(['http', 'get']);
    expect(ids(visibleSpansOf(orderTrace, new Set(['find'])))).toEqual([
      'http',
      'get',
      'policy',
      'find',
      'policy2',
    ]);
    const kept = buildSpanSearch(orderTrace, 'kysely').keptIds;
    expect(ids(visibleSpansOf(orderTrace, new Set(['get']), kept))).toEqual([
      'http',
      'get',
      'find',
      'sql',
    ]);
  });
});

describe('the traces filter', () => {
  const failed: TelemetryTrace = {
    ...orderTrace,
    traceId: 'failed',
    name: 'GET /boom',
    status: 'failure',
    durationMs: 1500,
    spans: [
      span('x', 'GET', 0, 1500, undefined, {
        kind: 'server',
        status: 'failure',
        attributes: { 'http.route': '/boom' },
      }),
      span('y', 'Sack.carry', 10, 5, 'x', {
        status: 'failure',
        failure: { kind: 'error', tag: 'OrderNotFound' },
      }),
    ],
  };
  const traces = [orderTrace, failed];
  const kept = (text: string) => {
    const { clauses } = parseTraceFilter(text);
    return traces
      .filter((trace) => clauses.every((clause) => clause.test(trace)))
      .map((trace) => trace.traceId);
  };

  it('reads durations, statuses, errors, span and trace names, attributes and words', () => {
    expect(kept('duration>=1s')).toEqual(['failed']);
    expect(kept('duration<500ms')).toEqual(['t']);
    expect(kept('dur>99999us')).toEqual(['t', 'failed']);
    expect(kept('status:error')).toEqual(['failed']);
    expect(kept('status!=error')).toEqual(['t']);
    expect(kept('error:ordernotfound')).toEqual(['failed']);
    expect(kept('span~Policy')).toEqual(['t']);
    expect(kept('span!~Policy')).toEqual(['failed']);
    expect(kept('name:"GET /orders/1"')).toEqual(['t']);
    expect(kept('http.route=/boom')).toEqual(['failed']);
    expect(kept('attr.http.route=/orders/:id')).toEqual(['t']);
    expect(kept('kysely')).toEqual(['t']);
    // Every clause holds.
    expect(kept('status:error span~Policy')).toEqual([]);
    expect(kept('')).toEqual(['t', 'failed']);
  });

  it('says what it could not read, and labels what it did', () => {
    const { clauses, warnings } = parseTraceFilter(
      'duration>=fast status:meh span>3 kysely duration>2s',
    );
    expect(warnings.map((warning) => [warning.index, warning.raw])).toEqual([
      [0, 'duration>=fast'],
      [1, 'status:meh'],
      [2, 'span>3'],
    ]);
    expect(clauses.map((clause) => [clause.index, clause.label])).toEqual([
      [3, '“kysely”'],
      [4, 'duration > 2.00s'],
    ]);
  });

  it('keeps quoted values whole, and removes one token for a chip', () => {
    expect(tokenizeTraceFilter('name:"GET /orders" status:ok')).toEqual([
      'name:"GET /orders"',
      'status:ok',
    ]);
    expect(removeTraceFilterToken('name:"GET /orders" status:ok kysely', 1)).toBe(
      'name:"GET /orders" kysely',
    );
  });
});

describe('copy as prompt', () => {
  it('hands the failure to an agent: where, the path, attributes, cause, logs and MCP', () => {
    const trace: TelemetryTrace = {
      ...orderTrace,
      traceId: 'abc',
      name: 'GET /boom',
      durationMs: 2,
      spans: [
        span('x', 'GET /boom', 0, 2),
        span('y', 'Sack.carry', 0, 1, 'x', {
          status: 'failure',
          attributes: { 'order.id': 42 },
          failure: { kind: 'defect', cause: 'Error: the sack has a hole\n    at main.ts:142' },
          logs: [{ id: 'l', timestamp: 0, level: 'ERROR', message: 'boom', annotations: {} }],
        }),
      ],
    };
    const prompt = buildErrorPrompt(trace, trace.spans[1]!, 'http://127.0.0.1:4242/mcp');
    expect(prompt).toBe(
      [
        'Fix this failure in my Effect program.',
        '',
        'Trace: GET /boom (abc), 2.0ms',
        'Failed in: Sack.carry (Defect)',
        'Path: GET /boom → Sack.carry',
        'Attributes:',
        '  order.id = 42',
        '',
        'Cause:',
        'Error: the sack has a hole\n    at main.ts:142',
        '',
        'Logs in this span:',
        '  ERROR boom',
        '',
        'More, from the effect-debug MCP server at http://127.0.0.1:4242/mcp: inspect_trace { "trace_id": "abc" }, find_errors, error_detail.',
      ].join('\n'),
    );
  });
});

describe('edge traffic', () => {
  it('sums the calls between two nodes, and flows faster the busier', () => {
    const nodes = [
      { id: 'a', name: 'A', domain: '', spanNames: ['A.get', 'A.list'], methods: [] },
      { id: 'b', name: 'B', domain: '', spanNames: ['B.find'], methods: [] },
    ];
    const traffic = buildEdgeTraffic(nodes, [
      { from: 'A.get', to: 'B.find', calls: 3 },
      { from: 'A.list', to: 'B.find', calls: 2 },
      { from: 'A.get', to: 'A.list', calls: 9 },
      { from: 'A.get', to: 'Z.nope', calls: 1 },
    ]);
    expect([...traffic]).toEqual([['a\nb', 5]]);
    expect(trafficLapMs(0)).toBe(6000);
    expect(trafficLapMs(5)).toBeLessThan(trafficLapMs(1));
    expect(trafficLapMs(1_000_000)).toBe(800);
  });
});
