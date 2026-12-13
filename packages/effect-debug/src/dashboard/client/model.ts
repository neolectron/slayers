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
  type Box,
  type DrawnEdge,
  type GraphEdge,
  type LaneNode,
  type RuntimeOperation,
  type TelemetrySnapshot,
  type TelemetryTrace,
  buildArchitectureNodes,
  buildArchitectureSearchOptions,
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
  buildRuntimeGraph,
  buildSearchOptions,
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
  /** Changes to `<nodeId>#<n>` to scroll a restored node into view. */
  readonly reveal: string;
  /** Changes to ask the graph to fit; empty while nothing should fit. */
  readonly fitToken: string;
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

/** Rebuilt only when a new operation appears, not each time a count changes. */
let runtimeGraph: { readonly key: string; readonly graph: ArchitectureGraph } | undefined;
const runtimeGraphOf = (operations: ReadonlyArray<RuntimeOperation>) => {
  const key = operations.map((operation) => `${operation.kind} ${operation.name}`).join('\n');
  if (runtimeGraph?.key !== key) runtimeGraph = { key, graph: buildRuntimeGraph(operations) };
  return runtimeGraph.graph;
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
  const nodeOf = buildTraceNodeIdBySpanId(
    trace,
    stage.graph,
    stage.programBySpanName,
    stage.nodeIdByProgramId,
  );
  const spansById = buildTraceSpansById(trace);
  const laneNodes = buildLaneNodes(stage.architectureNodes, trace, nodeOf);
  return {
    nodeOf,
    spansById,
    laneNodes,
    traceNodeIds: buildTraceNodeIds(nodeOf),
    edges: buildReplayEdges(trace, nodeOf, spansById),
    markers: buildReplayTimelineMarkers(trace),
    searchOptions: buildSearchOptions(stage.architectureSearchOptions, laneNodes),
  };
});

const filterStage = memo(
  (
    trace: TelemetryTrace | null,
    stage: ReturnType<typeof traceStage>,
    hiddenNodeIds: ReadonlySet<string>,
    query: string,
    laneOrder: ReadonlyArray<string>,
    hasCustomLaneOrder: boolean,
  ) => {
    const filteredNodes = filterNodes(
      trace,
      stage.laneNodes,
      hiddenNodeIds,
      stage.traceNodeIds,
      query,
    );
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

export const derive = (model: DashboardModel) => {
  const staticGraph = model.serviceGraph?.graph ?? null;
  const graph = staticGraph ?? runtimeGraphOf(model.operations);
  const trace = previewTraceOf(model);
  const graphData = graphStage(graph);
  const traceData = traceStage(trace, graphData);
  const { replay } = model;
  const filtered = filterStage(
    trace,
    traceData,
    replay.hiddenNodeIds,
    replay.query,
    replay.laneOrder,
    replay.hasCustomLaneOrder,
  );
  return {
    graphSource: staticGraph === null ? ('runtime' as const) : ('static' as const),
    trace,
    ...traceData,
    ...filtered,
    nodeStats: nodeStatsOf(traceData.laneNodes, model.operations),
    capturedLogCount: capturedLogs(model.completedTraces),
    drawnEdges: drawEdges(traceData.edges, model.measured),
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
  derived.laneNodes.find((node: LaneNode) => node.id === nodeId)?.name ?? nodeId;
