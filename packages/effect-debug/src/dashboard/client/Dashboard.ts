/**
 * The live telemetry dashboard: one root component. Its Model holds the polled data and the replay
 * machine's state; `update` feeds the machine; Subscriptions run the polls, the replay clock and
 * the loop and shake timers while the Model asks for them; mounts do the DOM work.
 */
import * as Effect from 'effect/Effect';
import * as Queue from 'effect/Queue';
import * as Schedule from 'effect/Schedule';
import * as Stream from 'effect/Stream';
import * as Command from 'effect/ui/Command';
import * as Subscription from 'effect/ui/Subscription';
import * as Html from 'effect/ui/html/Html';
import * as HtmlSubscription from 'effect/ui/html/HtmlSubscription';
import { TelemetryApi } from './api.ts';
import {
  CopyPrompt,
  FocusElement,
  LoadServiceGraph,
  SavePreference,
  ScrollIntoView,
} from './commands.ts';
import {
  type DashboardModel,
  Msg,
  derive,
  fitKeyOf,
  frameOf,
  opaque,
  previewTraceOf,
} from './model.ts';
import {
  type ReplayEffect,
  type ReplayEvent,
  type ReplayState,
  initialReplayState,
  isPlaying,
  isWaitingToLoop,
  transition,
} from './replay.ts';
import { SearchBox } from './SearchBox.ts';
import {
  type Grouping,
  type LayerBuild,
  type RuntimeCall,
  type TelemetryTrace,
  clampGroupingDepth,
  buildErrorPrompt,
  collectArrivals,
  defaultGrouping,
  laneDragLayout,
  mergeTraces,
  removeTraceFilterToken,
  replayLoopDelayMs,
  replayVisualDurationMs,
  storageKeys,
} from './telemetry.ts';
import {
  graphPanel,
  header,
  loading,
  nodeMenu,
  replayPanel,
  splitter,
  traceToolbar,
  tracesPanel,
  unavailable,
} from './views.ts';

export interface DashboardProps {
  readonly hiddenNodeIds: ReadonlySet<string>;
  readonly laneOrder: ReadonlyArray<string>;
  readonly hasCustomLaneOrder: boolean;
  readonly grouping: Grouping;
  readonly revealAll: boolean;
  readonly reduceMotion: boolean;
}

// --- Subscriptions ------------------------------------------------------------------------------

/** Calls `frame` on each animation frame until it calls `end`. */
const animationFrames = <A>(
  frame: (now: number, emit: (value: A) => void, end: () => void) => void,
) =>
  Stream.callback<A>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let id = 0;
        let done = false;
        const end = () => {
          done = true;
          Queue.endUnsafe(queue);
        };
        const loop = (now: number) => {
          frame(now, (value) => Queue.offerUnsafe(queue, value), end);
          if (!done) id = requestAnimationFrame(loop);
        };
        id = requestAnimationFrame(loop);
        return () => cancelAnimationFrame(id);
      }),
      (cancel) => Effect.sync(cancel),
    ),
  );

const publishEveryMs = 1000 / 30;

/** The replay clock: trace time from wall time, published at most 30 times a second. */
const replayClock = (
  replayKey: number,
  startMs: number,
  durationMs: number,
  speed: number,
  reduceMotion: boolean,
) =>
  Subscription.make(
    'replayClock',
    [replayKey, startMs, durationMs, speed, reduceMotion],
    ([, start, duration, playbackSpeed, reduce]) => {
      const visualDurationMs = replayVisualDurationMs(duration, playbackSpeed, reduce);
      let startedAt: number | undefined;
      let lastPublishedAt = Number.NEGATIVE_INFINITY;
      return animationFrames<Msg>((now, emit, end) => {
        startedAt ??= now - (start / Math.max(1, duration)) * visualDurationMs;
        const next = Math.min(duration, ((now - startedAt) / visualDurationMs) * duration);
        if (now - lastPublishedAt >= publishEveryMs || next >= duration) {
          lastPublishedAt = now;
          emit(Msg.TickedPlayback({ playbackMs: next }));
        }
        if (next >= duration) {
          emit(Msg.FinishedPlayback());
          end();
        }
      });
    },
  );

/** The pause before a loop: its progress, then the restart, 500 ms later. */
const loopDelay = (replayKey: number, reduceMotion: boolean) =>
  Subscription.make('loopDelay', [replayKey, reduceMotion], ([key, reduce]) => {
    // Under reduced motion the replay doesn't loop: a replay that ends on its first frame would
    // flash every 500 ms.
    if (reduce) return Stream.make(Msg.TickedLoopDelay({ progress: 1 }));
    let startedAt: number | undefined;
    let lastPublishedAt = Number.NEGATIVE_INFINITY;
    const progress = animationFrames<Msg>((now, emit, end) => {
      startedAt ??= now;
      const value = Math.min(1, (now - startedAt) / replayLoopDelayMs);
      if (now - lastPublishedAt >= publishEveryMs || value >= 1) {
        lastPublishedAt = now;
        emit(Msg.TickedLoopDelay({ progress: value }));
      }
      if (value >= 1) end();
    });
    const restart = Stream.fromEffect(
      Effect.sleep(`${replayLoopDelayMs} millis`).pipe(
        Effect.as(Msg.ElapsedLoopDelay({ replayKey: key })),
      ),
    );
    return Stream.merge(progress, restart);
  });

const shake = (replayKey: number, nodeId: string) =>
  Subscription.make('shake', [replayKey, nodeId], ([key, id]) =>
    Stream.fromEffect(
      Effect.sleep('320 millis').pipe(Effect.as(Msg.FinishedShake({ replayKey: key, nodeId: id }))),
    ),
  );

const pollSnapshot = Subscription.make(
  'pollSnapshot',
  Stream.fromEffectSchedule(
    Effect.gen(function* () {
      const api = yield* TelemetryApi;
      return yield* api.snapshot.pipe(
        Effect.match({
          onSuccess: (snapshot) => Msg.Polled({ snapshot }),
          onFailure: ({ reason }) => Msg.FailedPoll({ reason }),
        }),
      );
    }),
    Schedule.spaced('750 millis'),
  ),
);

/** Reloads the static graph file every few seconds: `slayers-effect-graph --watch` rewrites it. */
const pollServiceGraph = Subscription.make(
  'pollServiceGraph',
  Stream.fromEffectSchedule(Effect.void, Schedule.spaced('3 seconds')).pipe(
    Stream.drop(1),
    Stream.mapEffect(() =>
      Effect.gen(function* () {
        const api = yield* TelemetryApi;
        return yield* api.serviceGraph.pipe(
          Effect.match({
            onSuccess: (serviceGraph) => Msg.LoadedServiceGraph({ serviceGraph }),
            onFailure: ({ reason }) => Msg.FailedServiceGraph({ reason }),
          }),
        );
      }),
    ),
  ),
);

// --- Update -------------------------------------------------------------------------------------

type SaveCommand = ReturnType<typeof SavePreference.make>;

/** The traces J and K step through: those the filter keeps. */
const replayableTraces = (model: DashboardModel) => derive(model).filteredTraces;

/** Where the dashboard's MCP server is: `/mcp` on the debug server serving this page. */
const mcpUrl = () =>
  typeof document === 'undefined' ? '/mcp' : new URL('mcp', document.baseURI).href;

const copiedReset = (spanId: string) =>
  Subscription.make('copiedReset', [spanId], () =>
    Stream.fromEffect(Effect.sleep('1500 millis').pipe(Effect.as(Msg.ClearedCopied()))),
  );

const traceById = (model: DashboardModel, traceId: string) =>
  model.completedTraces.find((trace) => trace.traceId === traceId);

const saveOf = (effect: ReplayEffect): SaveCommand => {
  switch (effect._tag) {
    case 'PersistHiddenNodes':
      return SavePreference.make({
        key: storageKeys.hidden,
        value: effect.nodeIds.length === 0 ? null : JSON.stringify(effect.nodeIds),
      });
    case 'PersistLaneOrder':
      return SavePreference.make({
        key: storageKeys.laneOrder,
        value: effect.laneOrder === null ? null : JSON.stringify(effect.laneOrder),
      });
    case 'PersistGrouping':
      return SavePreference.make({
        key: storageKeys.grouping,
        value: effect.grouping === null ? null : JSON.stringify(effect.grouping),
      });
    case 'PersistRevealAll':
      return SavePreference.make({
        key: storageKeys.revealAll,
        value: effect.revealAll ? 'true' : null,
      });
  }
};

const sameCalls = (previous: ReadonlyArray<RuntimeCall>, next: ReadonlyArray<RuntimeCall>) =>
  previous.length === next.length &&
  previous.every((call, index) => call.from === next[index]?.from && call.to === next[index]?.to);

/** Builds change only while the app starts: compared by id and status. */
const sameLayers = (previous: ReadonlyArray<LayerBuild>, next: ReadonlyArray<LayerBuild>) =>
  previous.length === next.length &&
  previous.every(
    (build, index) => build.id === next[index]?.id && build.status === next[index]?.status,
  );

/**
 * Runs events through the replay machine, then records the spans that arrived (completed) since
 * the last step, as the original page did in an effect after each render.
 */
const stepReplay = (
  model: DashboardModel,
  events: ReadonlyArray<ReplayEvent>,
): { readonly model: DashboardModel; readonly saves: ReadonlyArray<SaveCommand> } => {
  let replay: ReplayState = model.replay;
  const saves: Array<SaveCommand> = [];
  for (const event of events) {
    const next = transition(replay, event);
    replay = next.state;
    for (const effect of next.effects) saves.push(saveOf(effect));
  }
  let next: DashboardModel = replay === model.replay ? model : { ...model, replay };
  const derived = derive(next);
  const arrivals = collectArrivals(
    derived.trace,
    replay.spanPlaybackById,
    replay.arrivedSpanIds,
    derived.nodeOf,
  );
  if (arrivals.length > 0) {
    replay = transition(replay, {
      type: 'SPANS_ARRIVED',
      replayKey: replay.replayKey,
      reduceMotion: next.reduceMotion,
      arrivals,
    }).state;
    next = { ...next, replay };
  }
  // Fit each trace once, unless the user zoomed or panned: then only when they ask.
  const fitKey = fitKeyOf(next);
  const fitToken =
    !replay.isGraphViewportManual &&
    !replay.fittedGraphKeys.has(fitKey) &&
    derived.filteredNodes.length > 0
      ? fitKey
      : '';
  if (fitToken !== next.fitToken) next = { ...next, fitToken };
  return { model: next, saves };
};

const focusTrace = (model: DashboardModel, direction: number) => {
  const traces = replayableTraces(model);
  if (traces.length === 0) return undefined;
  const current = traces.findIndex(
    (trace) => trace.traceId === (model.replay.hoveredTraceId ?? model.replay.selectedTraceId),
  );
  return traces[clamp((current < 0 ? 0 : current) + direction, 0, traces.length - 1)]?.traceId;
};

const samePolled = (previous: ReadonlyArray<TelemetryTrace>, next: ReadonlyArray<TelemetryTrace>) =>
  previous.length === next.length &&
  previous.every(
    (trace, index) =>
      trace.traceId === next[index]?.traceId && trace.spans.length === next[index]?.spans.length,
  );

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

// --- The component ------------------------------------------------------------------------------

export const Dashboard = Html.component({
  name: 'Dashboard',
  props: opaque<DashboardProps>(),
  model: opaque<DashboardModel>(),
  message: Msg,
}).make({
  init: ($) =>
    $.set({
      load: 'loading',
      pollError: null,
      completedTraces: [],
      activeTraces: [],
      operations: [],
      calls: [],
      layers: [],
      serviceGraph: undefined,
      serviceGraphError: null,
      latestObservedTraceId: null,
      replay: initialReplayState($.props),
      reduceMotion: $.props.reduceMotion,
      visible: true,
      measured: { scale: 1, nodes: {}, lanes: {} },
      split: { x: 70, y: 38 },
      laneDrag: null,
      nodeMenu: null,
      hiddenMenuOpen: false,
      groupingMenuOpen: false,
      reveal: '',
      fitToken: '',
      spanQuery: '',
      matchCursor: -1,
      foldedSpanIds: new Set(),
      traceFilter: '',
      copiedSpanId: null,
    }).run(LoadServiceGraph.make()),
  update: ($, msg) => {
    const model = $.model;
    const replayStep = (events: ReadonlyArray<ReplayEvent>, base: DashboardModel = model) => {
      const step = stepReplay(base, events);
      return $.set(step.model).run(...step.saves);
    };
    const trace = previewTraceOf(model);
    const grouping = model.replay.grouping;
    const setGrouping = (next: Grouping) => replayStep([{ type: 'SET_GROUPING', grouping: next }]);

    switch (msg._tag) {
      case 'Polled': {
        const { snapshot } = msg;
        const completedTraces = mergeTraces(model.completedTraces, snapshot.completedTraces);
        const incomingActive = snapshot.activeTraces.toSorted(
          (left, right) => right.startedAt - left.startedAt,
        );
        const activeTraces = samePolled(model.activeTraces, incomingActive)
          ? model.activeTraces
          : incomingActive;
        const operations =
          model.operations.length === snapshot.operations.length &&
          model.operations.every(
            (operation, index) =>
              operation.name === snapshot.operations[index]?.name &&
              operation.calls === snapshot.operations[index]?.calls,
          )
            ? model.operations
            : snapshot.operations;
        const calls = sameCalls(model.calls, snapshot.calls) ? model.calls : snapshot.calls;
        const layers = sameLayers(model.layers, snapshot.layers) ? model.layers : snapshot.layers;
        if (
          model.load === 'ready' &&
          model.pollError === null &&
          completedTraces === model.completedTraces &&
          activeTraces === model.activeTraces &&
          operations === model.operations &&
          calls === model.calls &&
          layers === model.layers
        ) {
          return model; // nothing changed: no render, and the replay runs on untouched
        }
        const base: DashboardModel = {
          ...model,
          load: 'ready',
          pollError: null,
          completedTraces,
          activeTraces,
          operations,
          calls,
          layers,
          latestObservedTraceId: completedTraces[0]?.traceId ?? model.latestObservedTraceId,
        };
        const events: Array<ReplayEvent> = [];
        const newest = completedTraces[0];
        const { replay } = model;
        if (newest !== undefined) {
          if (replay.selectedTraceId === null) {
            events.push({ type: 'INITIAL_TRACE_AVAILABLE', trace: newest });
          } else if (!completedTraces.some((item) => item.traceId === replay.selectedTraceId)) {
            events.push({ type: 'SELECTED_TRACE_GONE', trace: newest });
          }
          if (
            model.latestObservedTraceId !== null &&
            model.latestObservedTraceId !== newest.traceId
          ) {
            events.push({ type: 'TRACE_AUTO_PLAY', trace: newest });
          }
        }
        if (
          replay.hoveredTraceId !== null &&
          !completedTraces.some((item) => item.traceId === replay.hoveredTraceId)
        ) {
          events.push({ type: 'STOP_PREVIEW', traceId: replay.hoveredTraceId });
        }
        return replayStep(events, base);
      }
      case 'FailedPoll':
        return $.evolve(
          model.load === 'ready'
            ? { pollError: msg.reason }
            : { load: 'unavailable', pollError: msg.reason },
        );
      case 'LoadedServiceGraph':
        return model.serviceGraph?.text === msg.serviceGraph.text
          ? model
          : replayStep([], { ...model, serviceGraph: msg.serviceGraph, serviceGraphError: null });
      case 'FailedServiceGraph':
        // Without its graph the dashboard still works, from the runtime operations.
        return $.evolve({
          serviceGraph: model.serviceGraph ?? { text: '', graph: null },
          serviceGraphError: msg.reason,
        });
      case 'ChangedVisibility':
        return $.evolve({ visible: msg.visible });
      case 'ChangedReducedMotion':
        return msg.reduce === model.reduceMotion ? model : $.evolve({ reduceMotion: msg.reduce });

      case 'TickedPlayback':
        return replayStep([{ type: 'PLAYBACK_TICK', playbackMs: msg.playbackMs }]);
      case 'FinishedPlayback':
        return replayStep([{ type: 'PLAYBACK_FINISHED' }]);
      case 'TickedLoopDelay':
        return replayStep([{ type: 'LOOP_DELAY_TICK', progress: msg.progress }]);
      case 'ElapsedLoopDelay':
        return replayStep([{ type: 'LOOP_DELAY_ELAPSED', replayKey: msg.replayKey }]);
      case 'FinishedShake':
        return replayStep([
          { type: 'SHAKE_FINISHED', replayKey: msg.replayKey, nodeId: msg.nodeId },
        ]);

      case 'ClickedTrace': {
        const clicked = traceById(model, msg.traceId);
        return clicked ? replayStep([{ type: 'START_REPLAY', trace: clicked }]) : model;
      }
      case 'EnteredTrace': {
        const entered = traceById(model, msg.traceId);
        if (!entered || model.replay.hoveredTraceId === msg.traceId) return model;
        return replayStep([{ type: 'START_PREVIEW', trace: entered }]);
      }
      case 'LeftTrace':
        return replayStep([{ type: 'STOP_PREVIEW', traceId: msg.traceId }]);
      case 'MovedTraceFocus': {
        const traceId = focusTrace(model, msg.direction);
        return traceId === undefined
          ? model
          : $.run(
              Command.asNoop(
                FocusElement.make({ selector: `[data-trace-id=${JSON.stringify(traceId)}]` }),
              ),
            );
      }

      case 'ClickedAutoReplay':
      case 'PressedAutoReplayKey':
        return trace ? replayStep([{ type: 'TOGGLE_AUTO_REPLAY', trace }]) : model;
      case 'ClickedPlayPause':
      case 'PressedSpace':
        return trace ? replayStep([{ type: 'TOGGLE_PLAYBACK' }]) : model;
      case 'ChangedSpeed':
        return replayStep([
          { type: 'SET_PLAYBACK_SPEED', playbackSpeed: clamp(msg.speed, 0.5, 4) },
        ]);
      case 'ClickedSpanMarker':
        return replayStep([{ type: 'SELECT_SPAN', spanId: msg.spanId }]);
      case 'ClickedLogMarker':
        return replayStep([{ type: 'TOGGLE_SPAN', spanId: msg.spanId }]);

      case 'HoveredSpan':
        return model.replay.hoveredSpanId === msg.spanId
          ? model
          : replayStep([{ type: 'HOVER_SPAN', spanId: msg.spanId }]);
      case 'FocusedSpan':
        return replayStep([{ type: 'SELECT_SPAN', spanId: msg.spanId }]);
      case 'ToggledSpanLogs':
        return replayStep([{ type: 'TOGGLE_SPAN', spanId: msg.spanId }]);
      case 'ChangedSpanQuery':
        return $.evolve({ spanQuery: msg.query, matchCursor: -1 });
      case 'SteppedSpanMatch': {
        const matches = derive(model).spanSearch.matchIds;
        if (matches.length === 0) return model;
        const cursor =
          model.matchCursor < 0
            ? msg.direction > 0
              ? 0
              : matches.length - 1
            : (model.matchCursor + msg.direction + matches.length) % matches.length;
        const spanId = matches[cursor];
        if (spanId === undefined) return model;
        return replayStep([{ type: 'SELECT_SPAN', spanId }], { ...model, matchCursor: cursor }).run(
          Command.asNoop(
            ScrollIntoView.make({ selector: `[data-span-id=${JSON.stringify(spanId)}]` }),
          ),
        );
      }
      case 'PressedFindKey':
        return $.run(Command.asNoop(FocusElement.make({ selector: '[data-span-search]' })));
      case 'ToggledFold':
      case 'FoldedSpan': {
        const folded = new Set(model.foldedSpanIds);
        const fold = msg._tag === 'FoldedSpan' ? msg.fold : !folded.has(msg.spanId);
        // Only a span with children folds.
        if (fold && (derive(model).descendantCounts.get(msg.spanId) ?? 0) === 0) return model;
        if (fold === folded.has(msg.spanId)) return model;
        if (fold) folded.add(msg.spanId);
        else folded.delete(msg.spanId);
        return $.evolve({ foldedSpanIds: folded });
      }
      case 'ChangedTraceFilter':
        return $.evolve({ traceFilter: msg.text });
      case 'RemovedTraceFilterToken':
        return $.evolve({ traceFilter: removeTraceFilterToken(model.traceFilter, msg.index) });
      case 'ClickedCopyPrompt': {
        const span = trace?.spans.find((candidate) => candidate.spanId === msg.spanId);
        if (!trace || !span) return model;
        return $.run(
          CopyPrompt.make({ spanId: span.spanId, text: buildErrorPrompt(trace, span, mcpUrl()) }),
        );
      }
      case 'CopiedPrompt':
        return $.evolve({ copiedSpanId: msg.spanId });
      case 'ClearedCopied':
        return $.evolve({ copiedSpanId: null });
      case 'ClickedErrorOrigin':
        // Selected, its cause open, its row in view and focused.
        return replayStep(
          model.replay.openedSpanId === msg.spanId
            ? [{ type: 'SELECT_SPAN', spanId: msg.spanId }]
            : [{ type: 'TOGGLE_SPAN', spanId: msg.spanId }],
        ).run(
          Command.asNoop(
            FocusElement.make({ selector: `[data-span-id=${JSON.stringify(msg.spanId)}]` }),
          ),
        );
      case 'MovedSpanFocus': {
        // Through the rows shown: a folded span's children are skipped.
        const spans = derive(model).visibleSpans;
        if (spans.length === 0) return model;
        const current = spans.findIndex(
          (span) => span.spanId === (model.replay.hoveredSpanId ?? model.replay.selectedSpanId),
        );
        const next = spans[clamp((current < 0 ? 0 : current) + msg.direction, 0, spans.length - 1)];
        if (next === undefined) return model;
        return replayStep([{ type: 'SELECT_SPAN', spanId: next.spanId }]).run(
          Command.asNoop(
            FocusElement.make({ selector: `[data-span-id=${JSON.stringify(next.spanId)}]` }),
          ),
        );
      }
      case 'OpenedSelectedSpanLogs': {
        const selected = trace?.spans.find((span) => span.spanId === model.replay.selectedSpanId);
        return selected && (selected.logs?.length ?? 0) > 0
          ? replayStep([{ type: 'TOGGLE_SPAN', spanId: selected.spanId }])
          : model;
      }
      case 'PressedEscape':
        if (model.replay.shortcutsOpen)
          return replayStep([{ type: 'SET_SHORTCUTS_OPEN', open: false }]);
        if (model.replay.openedSpanId !== null) return replayStep([{ type: 'CLOSE_SPAN' }]);
        return model;
      case 'ToggledNode': {
        const restoring = model.replay.hiddenNodeIds.has(msg.nodeId);
        return replayStep([{ type: 'TOGGLE_NODE_VISIBILITY', nodeId: msg.nodeId }], {
          ...model,
          nodeMenu: null,
          reveal: restoring ? `${msg.nodeId}#${Date.now()}` : model.reveal,
        });
      }

      case 'HoveredNode':
        return model.replay.hoveredNodeId === msg.nodeId
          ? model
          : replayStep([{ type: 'HOVER_NODE', nodeId: msg.nodeId }]);
      case 'ChangedScale':
        return replayStep([{ type: 'SET_GRAPH_SCALE', graphScale: clamp(msg.scale, 0.05, 1.5) }]);
      case 'ClickedFit':
        return replayStep([{ type: 'REQUEST_GRAPH_FIT', graphKey: fitKeyOf(model) }]);
      case 'Fitted':
        return replayStep([
          { type: 'FIT_GRAPH', graphKey: fitKeyOf(model), graphScale: msg.scale },
        ]);
      case 'PannedGraph':
        return model.replay.isGraphViewportManual
          ? model
          : replayStep([{ type: 'MARK_GRAPH_VIEWPORT_MANUAL' }]);
      case 'MeasuredGraph':
        return $.evolve({ measured: msg.measured });
      case 'OpenedNodeMenu':
        return $.evolve({
          nodeMenu: { nodeId: msg.nodeId, name: msg.name, x: msg.x, y: msg.y },
        });
      case 'ClosedNodeMenu':
        return $.evolve({ nodeMenu: null });
      case 'ToggledHiddenMenu':
        return $.evolve({ hiddenMenuOpen: msg.open });
      case 'ClickedShowAll':
        return replayStep([{ type: 'SHOW_ALL_NODES' }], { ...model, hiddenMenuOpen: false });
      case 'ClickedResetLanes':
        return replayStep([{ type: 'RESET_LANE_ORDER' }], { ...model, hiddenMenuOpen: false });
      case 'ClickedRevealAll':
        return replayStep([{ type: 'TOGGLE_REVEAL_ALL' }]);
      case 'ToggledGroupingMenu':
        return $.evolve({ groupingMenuOpen: msg.open });
      case 'ChangedGroupingDepth':
        return setGrouping({ ...grouping, depth: clampGroupingDepth(msg.depth) });
      case 'ClickedAddGroupRule':
        return setGrouping({ ...grouping, rules: [...grouping.rules, { lane: '', pattern: '' }] });
      case 'ChangedGroupRule':
        return setGrouping({
          ...grouping,
          rules: grouping.rules.map((rule, index) =>
            index === msg.index
              ? { lane: msg.lane ?? rule.lane, pattern: msg.pattern ?? rule.pattern }
              : rule,
          ),
        });
      case 'ClickedRemoveGroupRule':
        return setGrouping({
          ...grouping,
          rules: grouping.rules.filter((_, index) => index !== msg.index),
        });
      case 'ClickedResetGrouping':
        return setGrouping(defaultGrouping);
      case 'GrabbedLane':
        return $.evolve({ laneDrag: { group: msg.group, startX: msg.x, offset: 0 } });
      case 'MovedLane':
        return model.laneDrag === null || model.laneDrag.startX === null
          ? model
          : $.evolve({ laneDrag: { ...model.laneDrag, offset: msg.x - model.laneDrag.startX } });
      case 'SteppedLane':
        return model.laneDrag === null
          ? model
          : $.evolve({ laneDrag: { ...model.laneDrag, offset: model.laneDrag.offset + msg.by } });
      case 'CancelledLaneDrag':
        return model.laneDrag === null ? model : $.evolve({ laneDrag: null });
      case 'DroppedLane': {
        const dragged = model.laneDrag;
        // A pointer release only ends a pointer drag, not one started from the keyboard.
        if (dragged === null || (msg.x !== null && dragged.startX === null)) return model;
        // Where the pointer was let go, not the last move seen: a busy page coalesces or loses
        // moves, and the lane must land where it was dropped.
        const drag =
          msg.x === null || dragged.startX === null
            ? dragged
            : { ...dragged, offset: msg.x - dragged.startX };
        const derived = derive(model);
        const { over } = laneDragLayout(
          { group: drag.group, offset: drag.offset, keyboard: drag.startX === null },
          derived.visibleLaneOrder,
          model.measured.lanes,
          model.measured.scale,
        );
        return replayStep(
          [
            {
              type: 'REORDER_LANES',
              activeId: drag.group,
              overId: over,
              visibleLaneOrder: derived.visibleLaneOrder,
            },
          ],
          { ...model, laneDrag: null },
        );
      }

      case 'ToggledShortcuts':
        return replayStep([{ type: 'SET_SHORTCUTS_OPEN', open: msg.open }]);
      case 'PressedShortcutsKey':
        return replayStep([{ type: 'SET_SHORTCUTS_OPEN', open: !model.replay.shortcutsOpen }]);
      case 'PressedSearchKey':
        return $.run(Command.asNoop(FocusElement.make({ selector: '[data-search-input]' })));
      case 'ChangedQuery':
        return replayStep([{ type: 'SET_QUERY', query: msg.query }]);
      case 'ResizedPanels':
        return $.evolve({
          split: {
            x: msg.x === null ? model.split.x : clamp(msg.x, 50, 80),
            y: msg.y === null ? model.split.y : clamp(msg.y, 28, 60),
          },
        });
    }
  },
  subscriptions: ({ model }) => {
    const { replay } = model;
    const trace = previewTraceOf(model);
    const hasTrace = trace !== null;
    return [
      model.visible && pollSnapshot,
      model.visible &&
        model.serviceGraph !== undefined &&
        model.serviceGraph.graph !== null &&
        pollServiceGraph,
      HtmlSubscription.onVisibility((visible) => Msg.ChangedVisibility({ visible })),
      HtmlSubscription.onMediaQuery('(prefers-reduced-motion: reduce)', (reduce) =>
        Msg.ChangedReducedMotion({ reduce }),
      ),
      HtmlSubscription.keySequences(
        [
          { key: '/', mod: true, message: Msg.PressedShortcutsKey(), whileTyping: true },
          { key: '/', message: Msg.PressedSearchKey() },
          ...(model.completedTraces.length > 0
            ? [
                { key: 'j', shift: false, message: Msg.MovedTraceFocus({ direction: 1 }) },
                { key: 'k', shift: false, message: Msg.MovedTraceFocus({ direction: -1 }) },
              ]
            : []),
          ...(hasTrace
            ? [
                { key: 'J', shift: true, message: Msg.MovedSpanFocus({ direction: 1 }) },
                { key: 'K', shift: true, message: Msg.MovedSpanFocus({ direction: -1 }) },
                { key: ' ', message: Msg.PressedSpace() },
                { key: 'r', shift: false, message: Msg.PressedAutoReplayKey() },
                { key: 'o', shift: false, message: Msg.OpenedSelectedSpanLogs() },
                { key: 'f', shift: false, message: Msg.PressedFindKey() },
              ]
            : []),
          ...(replay.openedSpanId !== null
            ? [{ key: 'Escape', message: Msg.PressedEscape() }]
            : []),
        ],
        { preventDefault: true },
      ),
      isPlaying(replay.mode) &&
        trace !== null &&
        replayClock(
          replay.replayKey,
          replay.clockStartMs,
          trace.durationMs,
          replay.playbackSpeed,
          model.reduceMotion,
        ),
      isWaitingToLoop(replay.mode) && loopDelay(replay.replayKey, model.reduceMotion),
      ...[...replay.shakingNodeIds].map((nodeId) => shake(replay.replayKey, nodeId)),
      model.copiedSpanId !== null && copiedReset(model.copiedSpanId),
    ];
  },
  view: (h, model) => {
    if (model.load === 'loading') {
      return h.div.class('app').children(header(h, model, derive(model)), loading(h));
    }
    const derived = derive(model);
    if (model.load === 'unavailable') {
      return h.div
        .class('app')
        .children(header(h, model, derived), unavailable(h, model.pollError));
    }
    const frame = frameOf(model, derived);
    const search = SearchBox(h, {
      props: { query: model.replay.query, options: derived.searchOptions },
      onEmit: { Changed: ({ query }) => Msg.ChangedQuery({ query }) },
    });
    return h.div
      .class('app')
      .attr('data-ready', '')
      .children(
        header(h, model, derived),
        traceToolbar(h, model, derived, search),
        h.main
          .class('workspace')
          .style({ '--split-x': `${model.split.x}%`, '--split-y': `${model.split.y}%` })
          .children(
            h.div
              .class('workspace-left')
              .children(
                replayPanel(h, model, derived, frame),
                splitter(h, 'y', model),
                graphPanel(h, model, derived, frame),
              ),
            splitter(h, 'x', model),
            tracesPanel(h, model, derived),
          ),
        nodeMenu(h, model),
      );
  },
});
