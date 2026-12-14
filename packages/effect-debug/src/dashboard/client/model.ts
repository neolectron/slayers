/**
 * The dashboard's Model, its messages, and the data it derives from them. The Model holds plain
 * data (Maps and Sets included): it is declared, not encoded, because the page never serializes it.
 */
import * as Schema from 'effect/Schema';
import * as UiSchema from 'effect/ui/UiSchema';
import type { ServiceGraph } from './api.ts';
import { type ReplayState, isPlaying } from './replay.ts';
import {
  type ArchitectureGraph,
  type ArchitectureSearchOption,
  type LayerBuild,
  type StaticGraph,
  type Box,
  type DrawnEdge,
  type GraphEdge,
  type GraphNode,
  type Grouping,
  type RuntimeCall,
  type RuntimeOperation,
  type TelemetrySnapshot,
  type TelemetryTrace,
  assignLanes,
  buildAnatomy,
  buildSelfTimes,
  errorOriginOf,
  buildArchitectureNodes,
  buildArchitectureSearchOptions,
  buildDiscoveredNodeIds,
  buildDormantEdges,
  buildDescendantCounts,
  buildEdgeTraffic,
  buildSpanSearch,
  parseTraceFilter,
  visibleSpansOf,
  buildGraph,
  buildHighlightedNodeIds,
  buildHighlightedSpanIds,
  buildHoveredLinkedSpanIds,
  buildLaneNodes,
  buildNodeCompletionStatusById,
  buildNodeIdByProgramId,
  buildNodeStats,
  buildProgramBySpanName,
  buildReplayEdges,
  buildReplayTimelineMarkers,
  buildRunningNodeIds,
  buildSearchOptions,
  buildServerSpanNames,
  buildTraceNodeIdBySpanId,
  buildTraceNodeIds,
  buildTraceNodeRowsByGroup,
  buildTraceSpansById,
  capturedLogCountOf,
  computeVisibleLaneOrder,
  edgeGeometryBetween,
  filterNodes,
  followedRunningSpanIdOf,
  graphLayoutKeyOf,
} from './telemetry.ts';

/** A Schema for a value the Model holds as is. */
export const opaque = <T>() => Schema.declare<T>((_: unknown): _ is T => true);

/** Node and lane boxes in unscaled graph-surface pixels, and the scale they were drawn at. */
export interface Measured {
  readonly scale: number;
  readonly nodes: Readonly<Record<string, Box>>;
  readonly lanes: Readonly<Record<string, Box>>;
}

export interface LaneDrag {
  readonly group: string;
  /** The pointer's x when it grabbed the lane, or null for a keyboard drag. */
  readonly startX: number | null;
  /** How far the lane moved, in screen pixels (pointer) or lanes (keyboard). */
  readonly offset: number;
}

export interface NodeMenu {
  readonly nodeId: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
}

export interface DashboardModel {
  /** `unavailable` only until the first snapshot arrives: later failures keep the last data. */
  readonly load: 'loading' | 'ready' | 'unavailable';
  readonly pollError: string | null;
  readonly completedTraces: ReadonlyArray<TelemetryTrace>;
  readonly activeTraces: ReadonlyArray<TelemetryTrace>;
  readonly operations: ReadonlyArray<RuntimeOperation>;
  /** Every call seen between two operations since the server started. */
  readonly calls: ReadonlyArray<RuntimeCall>;
  /** The layers built under `ServiceMap.observe`. */
  readonly layers: ReadonlyArray<LayerBuild>;
  /** `undefined` until the server answered; `graph: null` when it has no static graph. */
  readonly serviceGraph: ServiceGraph | undefined;
  readonly serviceGraphError: string | null;
  readonly latestObservedTraceId: string | null;
  readonly replay: ReplayState;
  readonly reduceMotion: boolean;
  readonly visible: boolean;
  readonly measured: Measured;
  readonly split: { readonly x: number; readonly y: number };
  readonly laneDrag: LaneDrag | null;
  readonly nodeMenu: NodeMenu | null;
  readonly hiddenMenuOpen: boolean;
  readonly groupingMenuOpen: boolean;
  /** Changes to `<nodeId>#<n>` to scroll a restored node into view. */
  readonly reveal: string;
  /** Changes to ask the graph to fit; empty while nothing should fit. */
  readonly fitToken: string;
  /** The waterfall's search, and the match Enter last stepped to (-1: none yet). */
  readonly spanQuery: string;
  readonly matchCursor: number;
  /** Waterfall rows whose children are folded away. */
  readonly foldedSpanIds: ReadonlySet<string>;
  /** The traces list's filter, as typed: `duration>=500ms status:error …`. */
  readonly traceFilter: string;
  /** The span whose prompt was just copied, for a moment of "Copied". */
  readonly copiedSpanId: string | null;
}

export const Msg = UiSchema.TaggedEnum({
  // data
  Polled: { snapshot: opaque<TelemetrySnapshot>() },
  FailedPoll: { reason: Schema.String },
  LoadedServiceGraph: { serviceGraph: opaque<ServiceGraph>() },
  FailedServiceGraph: { reason: Schema.String },
  ChangedVisibility: { visible: Schema.Boolean },
  ChangedReducedMotion: { reduce: Schema.Boolean },
  // replay clock
  TickedPlayback: { playbackMs: Schema.Finite },
  FinishedPlayback: {},
  TickedLoopDelay: { progress: Schema.Finite },
  ElapsedLoopDelay: { replayKey: Schema.Finite },
  FinishedShake: { replayKey: Schema.Finite, nodeId: Schema.String },
  // traces
  ClickedTrace: { traceId: Schema.String },
  EnteredTrace: { traceId: Schema.String },
  LeftTrace: { traceId: Schema.String },
  MovedTraceFocus: { direction: Schema.Finite },
  // replay bar
  ClickedAutoReplay: {},
  ClickedPlayPause: {},
  ChangedSpeed: { speed: Schema.Finite },
  ClickedSpanMarker: { spanId: Schema.String },
  ClickedLogMarker: { spanId: Schema.String },
  // spans
  HoveredSpan: { spanId: Schema.NullOr(Schema.String) },
  FocusedSpan: { spanId: Schema.String },
  ToggledSpanLogs: { spanId: Schema.String },
  ClickedErrorOrigin: { spanId: Schema.String },
  ChangedSpanQuery: { query: Schema.String },
  SteppedSpanMatch: { direction: Schema.Finite },
  PressedFindKey: {},
  ToggledFold: { spanId: Schema.String },
  FoldedSpan: { spanId: Schema.String, fold: Schema.Boolean },
  ChangedTraceFilter: { text: Schema.String },
  RemovedTraceFilterToken: { index: Schema.Finite },
  ClickedCopyPrompt: { spanId: Schema.String },
  CopiedPrompt: { spanId: Schema.String },
  ClearedCopied: {},
  MovedSpanFocus: { direction: Schema.Finite },
  OpenedSelectedSpanLogs: {},
  PressedEscape: {},
  ToggledNode: { nodeId: Schema.String },
  // graph
  HoveredNode: { nodeId: Schema.NullOr(Schema.String) },
  ChangedScale: { scale: Schema.Finite },
  ClickedFit: {},
  Fitted: { scale: Schema.Finite },
  PannedGraph: {},
  MeasuredGraph: { measured: opaque<Measured>() },
  OpenedNodeMenu: {
    nodeId: Schema.String,
    name: Schema.String,
    x: Schema.Finite,
    y: Schema.Finite,
  },
  ClosedNodeMenu: {},
  ToggledHiddenMenu: { open: Schema.Boolean },
  ClickedShowAll: {},
  ClickedResetLanes: {},
  ClickedRevealAll: {},
  ToggledGroupingMenu: { open: Schema.Boolean },
  ChangedGroupingDepth: { depth: Schema.Finite },
  ClickedAddGroupRule: {},
  ChangedGroupRule: {
    index: Schema.Finite,
    lane: Schema.NullOr(Schema.String),
    pattern: Schema.NullOr(Schema.String),
  },
  ClickedRemoveGroupRule: { index: Schema.Finite },
  ClickedResetGrouping: {},
  GrabbedLane: { group: Schema.String, x: Schema.NullOr(Schema.Finite) },
  MovedLane: { x: Schema.Finite },
  SteppedLane: { by: Schema.Finite },
  /** `x`: where the pointer was released, or `null` for a keyboard drop. */
  DroppedLane: { x: Schema.NullOr(Schema.Finite) },
  CancelledLaneDrag: {},
  // page
  ToggledShortcuts: { open: Schema.Boolean },
  PressedShortcutsKey: {},
  PressedSearchKey: {},
  PressedSpace: {},
  PressedAutoReplayKey: {},
  ChangedQuery: { query: Schema.String },
  ResizedPanels: { x: Schema.NullOr(Schema.Finite), y: Schema.NullOr(Schema.Finite) },
});

export type Msg = typeof Msg.Type;

// --- Derived data -------------------------------------------------------------------------------

/** Remembers the last result, recomputed only when an argument changes (by identity). */
const memo = <A extends ReadonlyArray<unknown>, R>(f: (...args: A) => R) => {
  let last: A | undefined;
  let value: R;
  return (...args: A): R => {
    if (last !== undefined && last.length === args.length && last.every((a, i) => a === args[i])) {
      return value;
    }
    last = args;
    value = f(...args);
    return value;
  };
};

/**
 * Rebuilt only when the static graph, the set of operations or the layers built change, not when
 * a count does.
 */
let currentGraph:
  | {
      readonly key: string;
      readonly staticGraph: StaticGraph | null;
      readonly layers: ReadonlyArray<LayerBuild>;
      readonly graph: ArchitectureGraph;
    }
  | undefined;
const graphOf = (
  staticGraph: StaticGraph | null,
  operations: ReadonlyArray<RuntimeOperation>,
  layers: ReadonlyArray<LayerBuild>,
) => {
  const key = operations.map((operation) => `${operation.kind} ${operation.name}`).join('\n');
  if (
    currentGraph?.key !== key ||
    currentGraph.staticGraph !== staticGraph ||
    currentGraph.layers !== layers
  ) {
    currentGraph = { key, staticGraph, layers, graph: buildGraph(staticGraph, operations, layers) };
  }
  return currentGraph.graph;
};

const graphStage = memo((graph: ArchitectureGraph) => {
  const architectureNodes = buildArchitectureNodes(graph);
  const programBySpanName = buildProgramBySpanName(graph);
  return {
    graph,
    architectureNodes,
    programBySpanName,
    nodeIdByProgramId: buildNodeIdByProgramId(architectureNodes, programBySpanName),
    architectureSearchOptions: buildArchitectureSearchOptions(graph),
  };
});

const traceStage = memo((trace: TelemetryTrace | null, stage: ReturnType<typeof graphStage>) => {
  const nodeOf = buildTraceNodeIdBySpanId(trace, stage.programBySpanName, stage.nodeIdByProgramId);
  const spansById = buildTraceSpansById(trace);
  const graphNodes = buildLaneNodes(stage.architectureNodes, trace, nodeOf);
  return {
    nodeOf,
    spansById,
    graphNodes,
    traceNodeIds: buildTraceNodeIds(nodeOf),
    edges: buildReplayEdges(trace, nodeOf, spansById),
    markers: buildReplayTimelineMarkers(trace),
    searchOptions: buildSearchOptions(stage.architectureSearchOptions, graphNodes),
  };
});

/** What the eye reveals: the nodes and calls seen since the server started. */
const discoveryStage = memo(
  (
    stage: ReturnType<typeof traceStage>,
    graph: ArchitectureGraph,
    trace: TelemetryTrace | null,
    operations: ReadonlyArray<RuntimeOperation>,
    calls: ReadonlyArray<RuntimeCall>,
    revealAll: boolean,
  ) => {
    const traceSpanNames = new Set(trace?.spans.map((span) => span.name) ?? []);
    if (!revealAll) {
      return {
        shownNodeIds: stage.traceNodeIds,
        seenSpanNames: traceSpanNames,
        edges: stage.edges,
      };
    }
    const discovered = buildDiscoveredNodeIds(stage.graphNodes, operations, graph.builtNodeIds);
    // Revealed, the edges carry their traffic: once per pair of nodes, on its first edge.
    const traffic = buildEdgeTraffic(stage.graphNodes, calls);
    const flowing = new Set<string>();
    const withTraffic = (edge: GraphEdge): GraphEdge => {
      const key = `${edge.from}\n${edge.to}`;
      const count = traffic.get(key);
      if (count === undefined || flowing.has(key)) return edge;
      flowing.add(key);
      return Object.assign({}, edge, { calls: count });
    };
    return {
      shownNodeIds: new Set([...stage.traceNodeIds, ...discovered]),
      seenSpanNames: new Set([...traceSpanNames, ...operations.map((operation) => operation.name)]),
      edges: [
        ...stage.edges,
        ...buildDormantEdges(stage.graphNodes, calls, stage.edges, graph.edges),
      ].map(withTraffic),
    };
  },
);

const laneStage = memo(
  (
    graphNodes: ReadonlyArray<GraphNode>,
    grouping: Grouping,
    operations: ReadonlyArray<RuntimeOperation>,
    trace: TelemetryTrace | null,
  ) => assignLanes(graphNodes, grouping, buildServerSpanNames(operations, trace)),
);

const filterStage = memo(
  (
    trace: TelemetryTrace | null,
    stage: ReturnType<typeof traceStage>,
    laneNodes: ReturnType<typeof laneStage>,
    shownNodeIds: ReadonlySet<string>,
    hiddenNodeIds: ReadonlySet<string>,
    query: string,
    laneOrder: ReadonlyArray<string>,
    hasCustomLaneOrder: boolean,
  ) => {
    const filteredNodes = filterNodes(laneNodes, hiddenNodeIds, shownNodeIds, query);
    const visibleLaneOrder = computeVisibleLaneOrder(
      trace,
      filteredNodes,
      hasCustomLaneOrder,
      laneOrder,
      stage.nodeOf,
      stage.spansById,
    );
    const rowsByGroup = buildTraceNodeRowsByGroup(
      trace,
      filteredNodes,
      stage.nodeOf,
      stage.spansById,
      visibleLaneOrder,
    );
    return {
      filteredNodes,
      visibleLaneOrder,
      rowsByGroup,
      layoutKey: graphLayoutKeyOf(visibleLaneOrder, rowsByGroup),
    };
  },
);

const nodeStatsOf = memo(buildNodeStats);

/** The waterfall's rows: folded, searched. */
const waterfallStage = memo(
  (trace: TelemetryTrace | null, folded: ReadonlySet<string>, query: string) => {
    const spanSearch = buildSpanSearch(trace, query);
    return {
      spanSearch,
      descendantCounts: buildDescendantCounts(trace),
      visibleSpans: visibleSpansOf(trace, folded, spanSearch.keptIds),
    };
  },
);

/** The traces the filter keeps, and what it could not read. */
const traceFilterStage = memo((traces: ReadonlyArray<TelemetryTrace>, text: string) => {
  const parsed = parseTraceFilter(text);
  return {
    traceFilter: parsed,
    filteredTraces:
      parsed.clauses.length === 0
        ? traces
        : traces.filter((trace) => parsed.clauses.every((clause) => clause.test(trace))),
  };
});

/** The trace read through its columns: where each span's time went, and where it broke. */
const anatomyStage = memo(
  (
    trace: TelemetryTrace | null,
    nodeOf: ReadonlyMap<string, string>,
    laneNodes: ReturnType<typeof laneStage>,
  ) => {
    const columnByNodeId = new Map(laneNodes.map((node) => [node.id, node.group]));
    const columnOfSpan = (spanId: string) => {
      const nodeId = nodeOf.get(spanId);
      return nodeId === undefined ? undefined : columnByNodeId.get(nodeId);
    };
    const selfTimes = buildSelfTimes(trace);
    return {
      columnOfSpan,
      selfTimes,
      anatomy: buildAnatomy(trace, selfTimes, columnOfSpan),
      errorOrigin: errorOriginOf(trace),
    };
  },
);

const capturedLogs = memo(capturedLogCountOf);

const drawEdges = memo(
  (edges: ReadonlyArray<GraphEdge>, measured: Measured): ReadonlyArray<DrawnEdge> =>
    edges.flatMap((edge) => {
      const from = measured.nodes[edge.from];
      const to = measured.nodes[edge.to];
      return from && to ? [{ ...edge, ...edgeGeometryBetween(from, to, measured.scale) }] : [];
    }),
);

/** The trace on screen: the previewed one, else the selected one, else the newest. */
export const previewTraceOf = (model: DashboardModel): TelemetryTrace | null => {
  const id = model.replay.hoveredTraceId ?? model.replay.selectedTraceId;
  return (
    model.completedTraces.find((trace) => trace.traceId === id) ?? model.completedTraces[0] ?? null
  );
};

/** The graph fits once per trace and per reveal: revealing changes the whole layout. */
export const fitKeyOf = (model: DashboardModel) =>
  `${previewTraceOf(model)?.traceId ?? 'trace'}${model.replay.revealAll ? ':all' : ''}`;

export const derive = (model: DashboardModel) => {
  const staticGraph = model.serviceGraph?.graph ?? null;
  const graph = graphOf(staticGraph, model.operations, model.layers);
  const trace = previewTraceOf(model);
  const graphData = graphStage(graph);
  const traceData = traceStage(trace, graphData);
  const { replay } = model;
  const discovery = discoveryStage(
    traceData,
    graph,
    trace,
    model.operations,
    model.calls,
    replay.revealAll,
  );
  const laneNodes = laneStage(traceData.graphNodes, replay.grouping, model.operations, trace);
  const filtered = filterStage(
    trace,
    traceData,
    laneNodes,
    discovery.shownNodeIds,
    replay.hiddenNodeIds,
    replay.query,
    replay.laneOrder,
    replay.hasCustomLaneOrder,
  );
  return {
    graphSource: staticGraph === null ? ('runtime' as const) : ('static' as const),
    trace,
    ...traceData,
    laneNodes,
    seenSpanNames: discovery.seenSpanNames,
    ...filtered,
    ...anatomyStage(trace, traceData.nodeOf, laneNodes),
    ...waterfallStage(trace, model.foldedSpanIds, model.spanQuery),
    ...traceFilterStage(model.completedTraces, model.traceFilter),
    nodeStats: nodeStatsOf(traceData.graphNodes, model.operations),
    capturedLogCount: capturedLogs(model.completedTraces),
    drawnEdges: drawEdges(discovery.edges, model.measured),
  };
};

export type Derived = ReturnType<typeof derive>;

/** What depends on the replay clock: recomputed on every frame, so kept cheap. */
export const frameOf = (model: DashboardModel, derived: Derived) => {
  const { replay } = model;
  const hoveredLinkedSpanIds = buildHoveredLinkedSpanIds(
    replay.hoveredSpanId,
    replay.hoveredNodeId,
    derived.nodeOf,
  );
  return {
    hoveredLinkedSpanIds,
    highlightedSpanIds: buildHighlightedSpanIds(replay.runningSpanIds, hoveredLinkedSpanIds),
    highlightedNodeIds: buildHighlightedNodeIds(
      replay.hoveredNodeId,
      hoveredLinkedSpanIds,
      derived.nodeOf,
    ),
    runningNodeIds: buildRunningNodeIds(replay.runningSpanIds, derived.nodeOf),
    completionByNodeId: buildNodeCompletionStatusById(
      derived.trace,
      replay.spanPlaybackById,
      derived.nodeOf,
    ),
    followedRunningSpanId: followedRunningSpanIdOf(derived.trace, replay.runningSpanIds),
    playing: isPlaying(replay.mode),
  };
};

export type Frame = ReturnType<typeof frameOf>;

export const searchOptionsOf = (derived: Derived): ReadonlyArray<ArchitectureSearchOption> =>
  derived.searchOptions;

export const nodeName = (derived: Derived, nodeId: string): string =>
  derived.laneNodes.find((node) => node.id === nodeId)?.name ?? nodeId;
