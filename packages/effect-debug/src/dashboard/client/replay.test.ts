import { describe, expect, it } from 'vitest';
import {
  type Mode,
  type ReplayEvent,
  type ReplayState,
  initialReplayState,
  transition,
} from './replay.ts';
import type { TelemetrySpan, TelemetryTrace } from './telemetry.ts';

const span = (
  spanId: string,
  startedAt: number,
  durationMs: number,
  parentSpanId?: string,
  status: 'success' | 'failure' = 'success',
): TelemetrySpan => ({
  phase: 'end',
  name: spanId,
  traceId: 'trace',
  spanId,
  ...(parentSpanId === undefined ? {} : { parentSpanId }),
  kind: 'internal',
  attributes: {},
  durationMs,
  status,
  startedAt,
  endedAt: startedAt + durationMs,
  logs: [],
});

const trace = (overrides: Partial<TelemetryTrace> = {}): TelemetryTrace => ({
  traceId: 'trace',
  rootSpanId: 'root',
  name: 'GET /orders/1',
  status: 'success',
  startedAt: 1000,
  endedAt: 1100,
  durationMs: 100,
  spans: [
    span('root', 1000, 100),
    span('parallel-a', 1040, 30, 'root'),
    span('parallel-b', 1040, 40, 'root'),
    span('sequential', 1080, 20, 'root'),
  ],
  ...overrides,
});

/** Runs events through the machine like an XState actor would, collecting the effects. */
const actor = (state: ReplayState = initialReplayState()) => {
  let current = state;
  const effects: Array<unknown> = [];
  return {
    send: (event: ReplayEvent) => {
      const next = transition(current, event);
      current = next.state;
      effects.push(...next.effects);
    },
    get state() {
      return current;
    },
    get mode(): Mode {
      return current.mode;
    },
    effects,
  };
};

const phases = (state: ReplayState) =>
  Object.fromEntries([...state.spanPlaybackById].map(([id, playback]) => [id, playback]));

describe('the replay machine (ported from the XState tests)', () => {
  it('records arrivals once per replay and shakes each arriving node unless motion is reduced', () => {
    const machine = actor();
    const arrivals = [
      { spanId: 'a', nodeId: 'Orders', status: 'success' as const },
      { spanId: 'b', nodeId: 'Policy', status: 'failure' as const },
    ];
    machine.send({ type: 'SPANS_ARRIVED', replayKey: 0, reduceMotion: true, arrivals });
    expect([...machine.state.arrivedSpanIds]).toEqual(['a', 'b']);
    expect(machine.state.shakingNodeIds.size).toBe(0);

    machine.send({ type: 'START_REPLAY', trace: trace() });
    machine.send({ type: 'SPANS_ARRIVED', replayKey: 0, reduceMotion: false, arrivals });
    expect(machine.state.arrivedSpanIds.size).toBe(0); // a stale replay key is ignored

    machine.send({ type: 'SPANS_ARRIVED', replayKey: 1, reduceMotion: false, arrivals });
    expect([...machine.state.shakingNodeIds]).toEqual(['Orders', 'Policy']);
    machine.send({ type: 'SHAKE_FINISHED', replayKey: 0, nodeId: 'Orders' });
    expect(machine.state.shakingNodeIds.size).toBe(2);
    machine.send({ type: 'SHAKE_FINISHED', replayKey: 1, nodeId: 'Orders' });
    expect([...machine.state.shakingNodeIds]).toEqual(['Policy']);
  });

  it('toggles an architecture node between hidden and visible', () => {
    const machine = actor();
    machine.send({ type: 'TOGGLE_NODE_VISIBILITY', nodeId: 'CustomerRepository' });
    expect([...machine.state.hiddenNodeIds]).toEqual(['CustomerRepository']);
    expect(machine.effects).toEqual([
      { _tag: 'PersistHiddenNodes', nodeIds: ['CustomerRepository'] },
    ]);

    machine.send({ type: 'SET_QUERY', query: 'another service' });
    machine.send({ type: 'TOGGLE_NODE_VISIBILITY', nodeId: 'CustomerRepository' });
    expect(machine.state.hiddenNodeIds.size).toBe(0);
    expect(machine.state.query).toBe('');
    expect(machine.effects.at(-1)).toEqual({ _tag: 'PersistHiddenNodes', nodeIds: [] });
  });

  it('reorders architecture lanes and persists the preference', () => {
    const machine = actor();
    machine.send({
      type: 'REORDER_LANES',
      activeId: 'repository',
      overId: 'adapter',
      visibleLaneOrder: ['Handlers', 'Orders', 'repository', 'adapter'],
    });
    const { laneOrder } = machine.state;
    expect(laneOrder).toEqual(['Handlers', 'Orders', 'adapter', 'repository']);
    expect(machine.state.hasCustomLaneOrder).toBe(true);
    expect(machine.effects).toEqual([{ _tag: 'PersistLaneOrder', laneOrder }]);

    machine.send({ type: 'RESET_LANE_ORDER' });
    expect(machine.state.hasCustomLaneOrder).toBe(false);
    expect(machine.state.laneOrder).toEqual([]);
    expect(machine.effects.at(-1)).toEqual({ _tag: 'PersistLaneOrder', laneOrder: null });
  });

  it('reveals every discovered node and back, and remembers it', () => {
    const machine = actor();
    expect(machine.state.revealAll).toBe(false);
    machine.send({ type: 'TOGGLE_REVEAL_ALL' });
    expect(machine.state.revealAll).toBe(true);
    expect(machine.effects).toEqual([{ _tag: 'PersistRevealAll', revealAll: true }]);
    machine.send({ type: 'TOGGLE_REVEAL_ALL' });
    expect(machine.state.revealAll).toBe(false);
    expect(machine.effects.at(-1)).toEqual({ _tag: 'PersistRevealAll', revealAll: false });
  });

  it('changes the grouping, and forgets it once back to the default', () => {
    const machine = actor();
    const grouping = { depth: 2, rules: [{ lane: 'DB', pattern: 'kysely.*' }] };
    machine.send({ type: 'SET_GROUPING', grouping });
    expect(machine.state.grouping).toBe(grouping);
    expect(machine.effects).toEqual([{ _tag: 'PersistGrouping', grouping }]);
    machine.send({ type: 'SET_GROUPING', grouping: { depth: 1, rules: [] } });
    expect(machine.effects.at(-1)).toEqual({ _tag: 'PersistGrouping', grouping: null });
  });

  it('toggles auto-replay and cancels the next loop without interrupting playback', () => {
    const machine = actor();
    machine.send({ type: 'TOGGLE_AUTO_REPLAY', trace: trace() });
    expect(machine.state.autoReplay).toBe(true);
    expect(machine.mode).toBe('replay.playing');

    machine.send({ type: 'TOGGLE_AUTO_REPLAY', trace: trace() });
    expect(machine.state.autoReplay).toBe(false);
    expect(machine.mode).toBe('replay.playing');

    machine.send({ type: 'PLAYBACK_FINISHED' });
    expect(machine.mode).toBe('replay.complete');

    machine.send({ type: 'TOGGLE_AUTO_REPLAY', trace: trace() });
    machine.send({ type: 'PLAYBACK_FINISHED' });
    expect(machine.state.autoReplay).toBe(true);
    expect(machine.mode).toBe('replay.waitingToLoop');

    machine.send({ type: 'TOGGLE_AUTO_REPLAY', trace: trace() });
    expect(machine.state.autoReplay).toBe(false);
    expect(machine.mode).toBe('replay.complete');
  });

  it('fits each graph mode once until the user explicitly requests another fit', () => {
    const machine = actor();
    machine.send({ type: 'FIT_GRAPH', graphKey: 'trace-a', graphScale: 0.25 });
    machine.send({ type: 'FIT_GRAPH', graphKey: 'trace-b', graphScale: 0.75 });
    expect([...machine.state.fittedGraphKeys]).toEqual(['trace-a', 'trace-b']);
    expect(machine.state.graphScale).toBe(0.75);

    machine.send({ type: 'REQUEST_GRAPH_FIT', graphKey: 'trace-b' });
    expect([...machine.state.fittedGraphKeys]).toEqual(['trace-a']);
    expect(machine.state.isGraphViewportManual).toBe(false);
  });

  it('activates sequential and parallel spans from the replay clock', () => {
    const machine = actor();
    machine.send({ type: 'START_REPLAY', trace: trace() });
    expect([...machine.state.runningSpanIds]).toEqual(['root']);
    expect(phases(machine.state)).toEqual({
      root: { phase: 'active', progress: 0 },
      'parallel-a': { phase: 'pending', progress: 0 },
      'parallel-b': { phase: 'pending', progress: 0 },
      sequential: { phase: 'pending', progress: 0 },
    });

    machine.send({ type: 'PLAYBACK_TICK', playbackMs: 50 });
    expect(phases(machine.state)).toMatchObject({
      'parallel-a': { phase: 'active', progress: 1 / 3 },
      'parallel-b': { phase: 'active', progress: 0.25 },
      sequential: { phase: 'pending', progress: 0 },
    });
    expect([...machine.state.runningSpanIds]).toEqual(['parallel-a', 'parallel-b']);

    machine.send({ type: 'TOGGLE_PLAYBACK' });
    expect(machine.mode).toBe('replay.paused');
    expect(machine.state.runningSpanIds.size).toBe(0);
    machine.send({ type: 'TOGGLE_PLAYBACK' });
    expect(machine.mode).toBe('replay.playing');
    expect([...machine.state.runningSpanIds]).toEqual(['parallel-a', 'parallel-b']);

    machine.send({ type: 'PLAYBACK_TICK', playbackMs: 90 });
    expect(phases(machine.state)).toMatchObject({
      'parallel-a': { phase: 'complete', progress: 1 },
      'parallel-b': { phase: 'complete', progress: 1 },
      sequential: { phase: 'active', progress: 0.5 },
    });
    expect([...machine.state.runningSpanIds]).toEqual(['sequential']);

    machine.send({ type: 'HOVER_SPAN', spanId: 'parallel-a' });
    machine.send({ type: 'PLAYBACK_FINISHED' });
    expect(machine.state.runningSpanIds.size).toBe(0);
    machine.send({ type: 'TOGGLE_PLAYBACK' });
    expect(phases(machine.state)['parallel-a']).toEqual({ phase: 'pending', progress: 0 });
    expect(machine.state.hoveredSpanId).toBe('parallel-a');
    expect([...machine.state.runningSpanIds]).toEqual(['root']);

    machine.send({ type: 'START_PREVIEW', trace: trace() });
    machine.send({ type: 'PLAYBACK_FINISHED' });
    expect(machine.mode).toBe('preview.waitingToLoop');
    expect(machine.state.loopDelayProgress).toBe(0);
    expect(machine.state.runningSpanIds.size).toBe(0);

    machine.send({ type: 'LOOP_DELAY_TICK', progress: 0.5 });
    expect(machine.state.loopDelayProgress).toBe(0.5);

    machine.send({ type: 'TOGGLE_PLAYBACK' });
    expect(machine.mode).toBe('preview.playing');
    expect(machine.state.loopDelayProgress).toBe(0);
    expect([...machine.state.runningSpanIds]).toEqual(['root']);
  });
});

describe('the replay machine (changes from the original)', () => {
  it('shows the initial trace complete, so Play restarts it from the beginning', () => {
    const machine = actor();
    machine.send({ type: 'INITIAL_TRACE_AVAILABLE', trace: trace() });
    expect(machine.mode).toBe('replay.complete');
    expect(machine.state.selectedTraceId).toBe('trace');
    expect(new Set([...machine.state.spanPlaybackById.values()].map((p) => p.phase))).toEqual(
      new Set(['complete']),
    );
    expect(machine.state.arrivedSpanIds.size).toBe(4); // no shake for what was already there

    machine.send({ type: 'INITIAL_TRACE_AVAILABLE', trace: trace({ traceId: 'other' }) });
    expect(machine.state.selectedTraceId).toBe('trace');

    machine.send({ type: 'TOGGLE_PLAYBACK' });
    expect(machine.mode).toBe('replay.playing');
    expect([...machine.state.runningSpanIds]).toEqual(['root']);
  });

  it('plays a trace that completed during a preview once the preview stops', () => {
    const machine = actor();
    machine.send({ type: 'START_PREVIEW', trace: trace() });
    machine.send({ type: 'TRACE_AUTO_PLAY', trace: trace({ traceId: 'newer' }) });
    expect(machine.mode).toBe('preview.playing');
    machine.send({ type: 'STOP_PREVIEW', traceId: 'someone-else' });
    expect(machine.mode).toBe('preview.playing');
    machine.send({ type: 'STOP_PREVIEW', traceId: 'trace' });
    expect(machine.mode).toBe('replay.playing');
    expect(machine.state.selectedTraceId).toBe('newer');
    expect(machine.state.pendingAutoPlay).toBeNull();
  });

  it('stops a preview back to the committed trace, paused at the start', () => {
    const machine = actor();
    machine.send({ type: 'START_REPLAY', trace: trace() });
    machine.send({ type: 'START_PREVIEW', trace: trace({ traceId: 'other' }) });
    expect(machine.state.hoveredTraceId).toBe('other');
    machine.send({ type: 'STOP_PREVIEW', traceId: 'other' });
    expect(machine.mode).toBe('replay.paused');
    expect(machine.state.hoveredTraceId).toBeNull();
    expect(machine.state.playbackMs).toBe(0);
    expect(machine.state.runningSpanIds.size).toBe(0);
  });

  it('restarts the loop only from the replay that scheduled it', () => {
    const machine = actor();
    machine.send({ type: 'TOGGLE_AUTO_REPLAY', trace: trace() });
    machine.send({ type: 'PLAYBACK_FINISHED' });
    expect(machine.mode).toBe('replay.waitingToLoop');
    const key = machine.state.replayKey;
    machine.send({ type: 'LOOP_DELAY_ELAPSED', replayKey: key - 1 });
    expect(machine.mode).toBe('replay.waitingToLoop');
    machine.send({ type: 'LOOP_DELAY_ELAPSED', replayKey: key });
    expect(machine.mode).toBe('replay.playing');
    expect(machine.state.replayKey).toBe(key + 1);
    // Already playing: a late timer does nothing (XState cancels `after` on exit).
    machine.send({ type: 'LOOP_DELAY_ELAPSED', replayKey: key + 1 });
    expect(machine.mode).toBe('replay.playing');
  });

  it('moves the clock start only when the replay clock restarts', () => {
    const machine = actor();
    machine.send({ type: 'START_REPLAY', trace: trace() });
    machine.send({ type: 'PLAYBACK_TICK', playbackMs: 40 });
    expect(machine.state.clockStartMs).toBe(0);
    machine.send({ type: 'SET_PLAYBACK_SPEED', playbackSpeed: 2 });
    expect(machine.state.clockStartMs).toBe(40);
    machine.send({ type: 'PLAYBACK_TICK', playbackMs: 60 });
    machine.send({ type: 'TOGGLE_PLAYBACK' });
    machine.send({ type: 'TOGGLE_PLAYBACK' });
    expect(machine.state.clockStartMs).toBe(60);
  });

  it('replaces a selected trace that left the history with the newest one', () => {
    const machine = actor();
    machine.send({ type: 'START_REPLAY', trace: trace() });
    machine.send({ type: 'SELECTED_TRACE_GONE', trace: trace({ traceId: 'newest' }) });
    expect(machine.state.selectedTraceId).toBe('newest');
    expect(machine.mode).toBe('replay.complete');
  });
});
