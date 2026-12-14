/**
 * The replay state machine of the original page (an XState machine) as one pure function:
 * `transition(state, event)` gives the next state and the effects to run. Timers are not effects:
 * the dashboard derives them from the state (a loop-delay Subscription exists while the mode is
 * `waitingToLoop`, a shake Subscription while a node shakes), so leaving a mode cancels them.
 */
import {
  type Arrival,
  type Grouping,
  type ReplaySpanTiming,
  type SpanPlaybackState,
  type TelemetryTrace,
  arrayMove,
  defaultGrouping,
  getReplayFrameAt,
  timelineOf,
} from './telemetry.ts';

export type Mode =
  | 'replay.paused'
  | 'replay.playing'
  | 'replay.complete'
  | 'replay.waitingToLoop'
  | 'preview.playing'
  | 'preview.paused'
  | 'preview.waitingToLoop';

export interface ReplayState {
  readonly mode: Mode;
  readonly selectedTraceId: string | null;
  readonly hoveredTraceId: string | null;
  readonly hoveredNodeId: string | null;
  readonly hoveredSpanId: string | null;
  readonly selectedSpanId: string | null;
  readonly openedSpanId: string | null;
  readonly playbackMs: number;
  readonly loopDelayProgress: number;
  readonly playbackSpeed: number;
  readonly autoReplay: boolean;
  readonly replayKey: number;
  /** Where the replay clock started from: it changes only when the clock must restart. */
  readonly clockStartMs: number;
  readonly selectedTraceTimeline: ReadonlyArray<ReplaySpanTiming>;
  readonly previewTraceTimeline: ReadonlyArray<ReplaySpanTiming>;
  readonly spanPlaybackById: ReadonlyMap<string, SpanPlaybackState>;
  readonly runningSpanIds: ReadonlySet<string>;
  readonly query: string;
  readonly graphScale: number;
  readonly fittedGraphKeys: ReadonlySet<string>;
  readonly isGraphViewportManual: boolean;
  readonly hiddenNodeIds: ReadonlySet<string>;
  readonly laneOrder: ReadonlyArray<string>;
  readonly hasCustomLaneOrder: boolean;
  readonly grouping: Grouping;
  /** Every node discovered since the server started is on the graph, not only the trace's. */
  readonly revealAll: boolean;
  readonly arrivedSpanIds: ReadonlySet<string>;
  readonly shakingNodeIds: ReadonlySet<string>;
  readonly shortcutsOpen: boolean;
  /** A trace that completed while previewing: it plays once the preview stops. */
  readonly pendingAutoPlay: TelemetryTrace | null;
}

export type ReplayEvent =
  | { readonly type: 'INITIAL_TRACE_AVAILABLE'; readonly trace: TelemetryTrace }
  | { readonly type: 'SELECTED_TRACE_GONE'; readonly trace: TelemetryTrace }
  | { readonly type: 'TRACE_AUTO_PLAY'; readonly trace: TelemetryTrace }
  | { readonly type: 'START_REPLAY'; readonly trace: TelemetryTrace }
  | { readonly type: 'START_PREVIEW'; readonly trace: TelemetryTrace }
  | { readonly type: 'STOP_PREVIEW'; readonly traceId: string }
  | { readonly type: 'TOGGLE_AUTO_REPLAY'; readonly trace: TelemetryTrace }
  | { readonly type: 'TOGGLE_PLAYBACK' }
  | { readonly type: 'PLAYBACK_TICK'; readonly playbackMs: number }
  | { readonly type: 'PLAYBACK_FINISHED' }
  | { readonly type: 'LOOP_DELAY_TICK'; readonly progress: number }
  | { readonly type: 'LOOP_DELAY_ELAPSED'; readonly replayKey: number }
  | { readonly type: 'HOVER_NODE'; readonly nodeId: string | null }
  | { readonly type: 'HOVER_SPAN'; readonly spanId: string | null }
  | { readonly type: 'SELECT_SPAN'; readonly spanId: string }
  | { readonly type: 'TOGGLE_SPAN'; readonly spanId: string }
  | { readonly type: 'CLOSE_SPAN' }
  | { readonly type: 'SET_SHORTCUTS_OPEN'; readonly open: boolean }
  | { readonly type: 'SET_QUERY'; readonly query: string }
  | { readonly type: 'SET_GRAPH_SCALE'; readonly graphScale: number }
  | { readonly type: 'FIT_GRAPH'; readonly graphKey: string; readonly graphScale: number }
  | { readonly type: 'REQUEST_GRAPH_FIT'; readonly graphKey: string }
  | { readonly type: 'MARK_GRAPH_VIEWPORT_MANUAL' }
  | { readonly type: 'SET_PLAYBACK_SPEED'; readonly playbackSpeed: number }
  | {
      readonly type: 'REORDER_LANES';
      readonly activeId: string;
      readonly overId: string;
      readonly visibleLaneOrder: ReadonlyArray<string>;
    }
  | { readonly type: 'RESET_LANE_ORDER' }
  | { readonly type: 'SET_GROUPING'; readonly grouping: Grouping }
  | { readonly type: 'TOGGLE_REVEAL_ALL' }
  | { readonly type: 'TOGGLE_NODE_VISIBILITY'; readonly nodeId: string }
  | { readonly type: 'SHOW_ALL_NODES' }
  | {
      readonly type: 'SPANS_ARRIVED';
      readonly replayKey: number;
      readonly reduceMotion: boolean;
      readonly arrivals: ReadonlyArray<Arrival>;
    }
  | { readonly type: 'SHAKE_FINISHED'; readonly replayKey: number; readonly nodeId: string };

/** What the original wrote to `localStorage` inside its actions. */
export type ReplayEffect =
  | { readonly _tag: 'PersistHiddenNodes'; readonly nodeIds: ReadonlyArray<string> }
  | { readonly _tag: 'PersistLaneOrder'; readonly laneOrder: ReadonlyArray<string> | null }
  | { readonly _tag: 'PersistGrouping'; readonly grouping: Grouping | null }
  | { readonly _tag: 'PersistRevealAll'; readonly revealAll: boolean };

export interface Transition {
  readonly state: ReplayState;
  readonly effects: ReadonlyArray<ReplayEffect>;
}

export const initialReplayState = (preferences?: {
  readonly hiddenNodeIds: ReadonlySet<string>;
  readonly laneOrder: ReadonlyArray<string>;
  readonly hasCustomLaneOrder: boolean;
  readonly grouping: Grouping;
  readonly revealAll: boolean;
}): ReplayState => ({
  mode: 'replay.paused',
  selectedTraceId: null,
  hoveredTraceId: null,
  hoveredNodeId: null,
  hoveredSpanId: null,
  selectedSpanId: null,
  openedSpanId: null,
  playbackMs: 0,
  loopDelayProgress: 0,
  playbackSpeed: 1,
  autoReplay: false,
  replayKey: 0,
  clockStartMs: 0,
  selectedTraceTimeline: [],
  previewTraceTimeline: [],
  spanPlaybackById: new Map(),
  runningSpanIds: new Set(),
  query: '',
  graphScale: 1,
  fittedGraphKeys: new Set(),
  isGraphViewportManual: false,
  hiddenNodeIds: preferences?.hiddenNodeIds ?? new Set(),
  laneOrder: preferences?.laneOrder ?? [],
  hasCustomLaneOrder: preferences?.hasCustomLaneOrder ?? false,
  grouping: preferences?.grouping ?? defaultGrouping,
  revealAll: preferences?.revealAll ?? false,
  arrivedSpanIds: new Set(),
  shakingNodeIds: new Set(),
  shortcutsOpen: false,
  pendingAutoPlay: null,
});

export const isPlaying = (mode: Mode) => mode === 'replay.playing' || mode === 'preview.playing';

export const isWaitingToLoop = (mode: Mode) =>
  mode === 'replay.waitingToLoop' || mode === 'preview.waitingToLoop';

const isPreview = (mode: Mode) => mode.startsWith('preview.');

const activeTimeline = (state: ReplayState) =>
  state.hoveredTraceId === null ? state.selectedTraceTimeline : state.previewTraceTimeline;

// --- Actions (the machine's `assign`s) ----------------------------------------------------------

const playTrace = (state: ReplayState, trace: TelemetryTrace): ReplayState => {
  const selectedTraceTimeline = timelineOf(trace);
  return {
    ...state,
    selectedTraceId: trace.traceId,
    hoveredTraceId: null,
    hoveredSpanId: null,
    selectedSpanId: trace.rootSpanId,
    openedSpanId: null,
    playbackMs: 0,
    loopDelayProgress: 0,
    replayKey: state.replayKey + 1,
    selectedTraceTimeline,
    previewTraceTimeline: [],
    ...getReplayFrameAt(selectedTraceTimeline, 0),
    arrivedSpanIds: new Set(),
    shakingNodeIds: new Set(),
    pendingAutoPlay: null,
  };
};

const previewTrace = (state: ReplayState, trace: TelemetryTrace): ReplayState => {
  const previewTraceTimeline = timelineOf(trace);
  return {
    ...state,
    hoveredTraceId: trace.traceId,
    hoveredSpanId: null,
    selectedSpanId: trace.rootSpanId,
    openedSpanId: null,
    playbackMs: 0,
    loopDelayProgress: 0,
    replayKey: state.replayKey + 1,
    previewTraceTimeline,
    ...getReplayFrameAt(previewTraceTimeline, 0),
    arrivedSpanIds: new Set(),
    shakingNodeIds: new Set(),
  };
};

const stopPreview = (state: ReplayState): ReplayState => ({
  ...state,
  hoveredTraceId: null,
  hoveredSpanId: null,
  selectedSpanId: null,
  openedSpanId: null,
  playbackMs: 0,
  loopDelayProgress: 0,
  replayKey: state.replayKey + 1,
  previewTraceTimeline: [],
  ...getReplayFrameAt(state.selectedTraceTimeline, 0),
  runningSpanIds: new Set(),
  arrivedSpanIds: new Set(),
  shakingNodeIds: new Set(),
});

const resetReplayLoop = (state: ReplayState): ReplayState => ({
  ...state,
  playbackMs: 0,
  loopDelayProgress: 0,
  replayKey: state.replayKey + 1,
  ...getReplayFrameAt(activeTimeline(state), 0),
  arrivedSpanIds: new Set(),
  shakingNodeIds: new Set(),
});

const updatePlayback = (state: ReplayState, playbackMs: number): ReplayState => ({
  ...state,
  playbackMs,
  ...getReplayFrameAt(activeTimeline(state), playbackMs),
});

const pausePlayback = (state: ReplayState): ReplayState => ({
  ...state,
  runningSpanIds: new Set(),
});

const resumePlayback = (state: ReplayState): ReplayState => ({
  ...state,
  ...getReplayFrameAt(activeTimeline(state), state.playbackMs),
});

const finishPlayback = (state: ReplayState): ReplayState => {
  const timeline = activeTimeline(state);
  return {
    ...state,
    playbackMs: Math.max(0, ...timeline.map((span) => span.startMs + span.durationMs)),
    runningSpanIds: new Set(),
    spanPlaybackById: new Map(
      timeline.map((span) => [span.spanId, { phase: 'complete', progress: 1 }] as const),
    ),
  };
};

/** The trace at its end, every span complete and already arrived: no shake on first sight. */
const showComplete = (state: ReplayState, trace: TelemetryTrace): ReplayState => {
  const finished = finishPlayback(playTrace(state, trace));
  return { ...finished, arrivedSpanIds: new Set(finished.spanPlaybackById.keys()) };
};

const toggleNodeVisibility = (state: ReplayState, nodeId: string): Transition => {
  const hiddenNodeIds = new Set(state.hiddenNodeIds);
  const isRestoring = hiddenNodeIds.has(nodeId);
  if (isRestoring) hiddenNodeIds.delete(nodeId);
  else hiddenNodeIds.add(nodeId);
  return {
    state: { ...state, hiddenNodeIds, ...(isRestoring ? { query: '' } : {}) },
    effects: [{ _tag: 'PersistHiddenNodes', nodeIds: [...hiddenNodeIds] }],
  };
};

const reorderLanes = (
  state: ReplayState,
  event: Extract<ReplayEvent, { type: 'REORDER_LANES' }>,
): Transition => {
  if (event.activeId === event.overId) return { state, effects: [] };
  const activeIndex = event.visibleLaneOrder.indexOf(event.activeId);
  const overIndex = event.visibleLaneOrder.indexOf(event.overId);
  if (activeIndex < 0 || overIndex < 0) return { state, effects: [] };
  const reorderedVisibleLanes = arrayMove([...event.visibleLaneOrder], activeIndex, overIndex);
  const laneOrder = [
    ...reorderedVisibleLanes,
    ...state.laneOrder.filter((group) => !reorderedVisibleLanes.includes(group)),
  ];
  return {
    state: { ...state, laneOrder, hasCustomLaneOrder: true },
    effects: [{ _tag: 'PersistLaneOrder', laneOrder }],
  };
};

const recordArrivals = (
  state: ReplayState,
  event: Extract<ReplayEvent, { type: 'SPANS_ARRIVED' }>,
): ReplayState => {
  if (event.replayKey !== state.replayKey) return state;
  const arrivedSpanIds = new Set(state.arrivedSpanIds);
  const shakingNodeIds = new Set(state.shakingNodeIds);
  for (const arrival of event.arrivals) {
    arrivedSpanIds.add(arrival.spanId);
    if (!event.reduceMotion) shakingNodeIds.add(arrival.nodeId);
  }
  return { ...state, arrivedSpanIds, shakingNodeIds };
};

const set = (state: ReplayState, patch: Partial<ReplayState>): Transition => ({
  state: { ...state, ...patch },
  effects: [],
});

const go = (state: ReplayState, mode: Mode): Transition => ({
  state: { ...state, mode },
  effects: [],
});

// --- The machine --------------------------------------------------------------------------------

const transitionWithoutClock = (state: ReplayState, event: ReplayEvent): Transition => {
  const mode = state.mode;
  switch (event.type) {
    // Global events. Changed: the initial trace gets its timeline and shows complete, so its
    // nodes have their outcome and Play restarts it (the original showed every span pending and
    // replayed nothing until a click).
    case 'INITIAL_TRACE_AVAILABLE':
      if (state.selectedTraceId !== null) return { state, effects: [] };
      return go(showComplete(state, event.trace), 'replay.complete');
    // Changed: when the selected trace leaves the history, the newest one replaces it (the
    // original kept the old timeline, so every span of the trace it fell back to looked pending).
    case 'SELECTED_TRACE_GONE':
      if (isPreview(mode)) {
        return set(state, {
          selectedTraceId: event.trace.traceId,
          selectedTraceTimeline: timelineOf(event.trace),
        });
      }
      return go(
        { ...showComplete(state, event.trace), autoReplay: state.autoReplay },
        'replay.complete',
      );
    case 'TOGGLE_AUTO_REPLAY':
      if (mode === 'replay.waitingToLoop')
        return go({ ...state, autoReplay: false }, 'replay.complete');
      if (state.autoReplay) return set(state, { autoReplay: false });
      return go({ ...playTrace(state, event.trace), autoReplay: true }, 'replay.playing');
    case 'PLAYBACK_TICK':
      return { state: updatePlayback(state, event.playbackMs), effects: [] };
    case 'HOVER_NODE':
      return set(state, { hoveredNodeId: event.nodeId });
    case 'HOVER_SPAN':
      return set(state, { hoveredSpanId: event.spanId });
    case 'SELECT_SPAN':
      return set(state, { hoveredSpanId: event.spanId, selectedSpanId: event.spanId });
    case 'TOGGLE_SPAN':
      return set(state, {
        selectedSpanId: event.spanId,
        openedSpanId: state.openedSpanId === event.spanId ? null : event.spanId,
      });
    case 'CLOSE_SPAN':
      return set(state, { openedSpanId: null });
    case 'SET_SHORTCUTS_OPEN':
      return set(state, { shortcutsOpen: event.open });
    case 'SET_QUERY':
      return set(state, { query: event.query });
    case 'SET_GRAPH_SCALE':
      return set(state, { graphScale: event.graphScale, isGraphViewportManual: true });
    case 'FIT_GRAPH':
      return set(state, {
        fittedGraphKeys: new Set([...state.fittedGraphKeys, event.graphKey]),
        graphScale: event.graphScale,
        isGraphViewportManual: false,
      });
    case 'REQUEST_GRAPH_FIT': {
      const fittedGraphKeys = new Set(state.fittedGraphKeys);
      fittedGraphKeys.delete(event.graphKey);
      return set(state, { fittedGraphKeys, isGraphViewportManual: false });
    }
    case 'MARK_GRAPH_VIEWPORT_MANUAL':
      return set(state, { isGraphViewportManual: true });
    case 'SET_PLAYBACK_SPEED':
      return set(state, { playbackSpeed: event.playbackSpeed });
    case 'REORDER_LANES':
      return reorderLanes(state, event);
    case 'RESET_LANE_ORDER':
      return {
        state: { ...state, laneOrder: [], hasCustomLaneOrder: false },
        effects: [{ _tag: 'PersistLaneOrder', laneOrder: null }],
      };
    case 'SET_GROUPING': {
      const isDefault =
        event.grouping.depth === defaultGrouping.depth && event.grouping.rules.length === 0;
      return {
        state: { ...state, grouping: event.grouping },
        effects: [{ _tag: 'PersistGrouping', grouping: isDefault ? null : event.grouping }],
      };
    }
    case 'TOGGLE_REVEAL_ALL':
      return {
        state: { ...state, revealAll: !state.revealAll },
        effects: [{ _tag: 'PersistRevealAll', revealAll: !state.revealAll }],
      };
    case 'TOGGLE_NODE_VISIBILITY':
      return toggleNodeVisibility(state, event.nodeId);
    case 'SHOW_ALL_NODES':
      return {
        state: { ...state, hiddenNodeIds: new Set() },
        effects: [{ _tag: 'PersistHiddenNodes', nodeIds: [] }],
      };
    case 'SPANS_ARRIVED':
      return { state: recordArrivals(state, event), effects: [] };
    case 'SHAKE_FINISHED': {
      if (event.replayKey !== state.replayKey) return { state, effects: [] };
      const shakingNodeIds = new Set(state.shakingNodeIds);
      shakingNodeIds.delete(event.nodeId);
      return set(state, { shakingNodeIds });
    }
    case 'START_REPLAY':
      return go(playTrace(state, event.trace), 'replay.playing');
    case 'START_PREVIEW':
      return go(previewTrace(state, event.trace), 'preview.playing');
    case 'TRACE_AUTO_PLAY':
      // Changed: a trace that completes while previewing plays once the preview stops.
      if (isPreview(mode)) return set(state, { pendingAutoPlay: event.trace });
      return go(playTrace(state, event.trace), 'replay.playing');
    case 'STOP_PREVIEW': {
      if (!isPreview(mode) || state.hoveredTraceId !== event.traceId) {
        return { state, effects: [] };
      }
      const stopped = stopPreview(state);
      return state.pendingAutoPlay === null
        ? go(stopped, 'replay.paused')
        : go(playTrace(stopped, state.pendingAutoPlay), 'replay.playing');
    }
    case 'TOGGLE_PLAYBACK':
      switch (mode) {
        case 'replay.playing':
          return go(pausePlayback(state), 'replay.paused');
        case 'replay.paused':
          return go(resumePlayback(state), 'replay.playing');
        case 'replay.complete':
        case 'replay.waitingToLoop':
          return go(resetReplayLoop(state), 'replay.playing');
        case 'preview.playing':
          return go(pausePlayback(state), 'preview.paused');
        case 'preview.paused':
          return go(resumePlayback(state), 'preview.playing');
        case 'preview.waitingToLoop':
          return go(resetReplayLoop(state), 'preview.playing');
      }
      return { state, effects: [] };
    case 'PLAYBACK_FINISHED':
      if (mode === 'replay.playing') {
        return state.autoReplay
          ? go({ ...finishPlayback(state), loopDelayProgress: 0 }, 'replay.waitingToLoop')
          : go(finishPlayback(state), 'replay.complete');
      }
      if (mode === 'preview.playing') {
        return go({ ...finishPlayback(state), loopDelayProgress: 0 }, 'preview.waitingToLoop');
      }
      return { state, effects: [] };
    case 'LOOP_DELAY_TICK':
      return isWaitingToLoop(mode)
        ? set(state, { loopDelayProgress: Math.min(1, Math.max(0, event.progress)) })
        : { state, effects: [] };
    case 'LOOP_DELAY_ELAPSED':
      // The machine's `after: 500ms`: it only counts in the mode and replay that scheduled it.
      if (!isWaitingToLoop(mode) || event.replayKey !== state.replayKey) {
        return { state, effects: [] };
      }
      return go(
        resetReplayLoop(state),
        mode === 'replay.waitingToLoop' ? 'replay.playing' : 'preview.playing',
      );
  }
};

/**
 * One step of the machine. `clockStartMs` follows: it moves to the current position each time the
 * replay clock has to restart (a new replay, a resume, a new speed), and only then.
 */
export const transition = (state: ReplayState, event: ReplayEvent): Transition => {
  const next = transitionWithoutClock(state, event);
  const restartsClock =
    isPlaying(next.state.mode) &&
    (!isPlaying(state.mode) ||
      next.state.replayKey !== state.replayKey ||
      next.state.playbackSpeed !== state.playbackSpeed);
  return restartsClock
    ? { ...next, state: { ...next.state, clockStartMs: next.state.playbackMs } }
    : next;
};
