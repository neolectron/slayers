/** The dashboard's view, as fragments of `h`. They read the Model and what `derive` computed. */
import * as Mount from 'effect/ui/Mount';
import type * as View from 'effect/ui/View';
import type * as Html from 'effect/ui/html/Html';
import { type IconName, icon } from './icons.ts';
import { type DashboardModel, type Derived, type Frame, Msg, fitKeyOf, nodeName } from './model.ts';
import { FollowSpan, GraphSurface, GraphViewport, Splitter } from './mounts.ts';
import { isWaitingToLoop } from './replay.ts';
import {
  type LaneNode,
  type ReplayTimelineMarker,
  type TelemetrySpan,
  type TelemetryTrace,
  durationToneOf,
  edgePlayback,
  errorOriginOf,
  failureLabelOf,
  formatClock,
  formatDuration,
  handlersLane,
  hueOf,
  laneDragLayout,
  logCountOf,
  markerReached,
  maxGroupingDepth,
  topLevelLane,
  spanBarGeometry,
  spanCompletionStatus,
  spanDepth,
  trafficLapMs,
  visibleMethodsOf,
} from './telemetry.ts';

type H = Html.H<Msg>;

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
const modKey = isMac ? '⌘' : 'Ctrl';

const kbd = (h: H, text: string) => h.kbd.class('kbd').children(text);

const badge = (
  h: H,
  variant: 'default' | 'secondary' | 'outline' | 'destructive',
  ...children: ReadonlyArray<View.Input<Msg, never>>
) => h.span.class('badge', variant).children(...children);

const iconButton = (
  h: H,
  options: {
    readonly name: IconName;
    readonly label: string;
    readonly variant?: 'outline' | 'ghost' | 'secondary';
    readonly size?: 'icon-sm' | 'icon-xs';
    readonly message: Msg;
    readonly pressed?: boolean;
    readonly keyshortcuts?: string;
  },
) =>
  h.button
    .class('btn', options.variant ?? 'outline', options.size ?? 'icon-sm')
    .attrs({
      type: 'button',
      title: options.label,
      'aria-label': options.label,
      'aria-pressed':
        options.pressed === undefined ? undefined : options.pressed ? 'true' : 'false',
      'aria-keyshortcuts': options.keyshortcuts,
    })
    .on('click', options.message)
    .children(icon(h, options.name, { size: options.size === 'icon-xs' ? 12 : 16 }));

const statusIcon = (
  h: H,
  status: 'running' | 'success' | 'failure' | null,
  name: string,
  size: number,
) => {
  switch (status) {
    case 'running':
      return icon(h, 'loaderCircle', {
        size,
        className: 'spin text-running',
        label: `${name} running`,
      });
    case 'success':
      return icon(h, 'circleCheck', {
        size,
        className: 'text-success',
        label: `${name} succeeded`,
      });
    case 'failure':
      return icon(h, 'circleX', { size, className: 'text-failure', label: `${name} failed` });
    case null:
      return h.span.class('status-dot').attr('aria-hidden', 'true');
  }
};

const traceMeta = (trace: TelemetryTrace) => {
  const logs = logCountOf(trace);
  return [
    formatDuration(trace.durationMs),
    `${trace.spans.length} span${trace.spans.length === 1 ? '' : 's'}`,
    ...(logs > 0 ? [`${logs} log${logs === 1 ? '' : 's'}`] : []),
    formatClock(trace.startedAt),
  ];
};

/** A column's color, the same in its lane, its nodes, the waterfall and the anatomy bar. */
const columnStyle = (column: string | undefined) => ({
  '--column-hue': column === undefined ? undefined : String(hueOf(column)),
});

const separated = (h: H, parts: ReadonlyArray<string>) =>
  parts.flatMap((part, index) =>
    index === 0
      ? [h.span.children(part)]
      : [h.span.attr('aria-hidden', 'true').children('·'), h.span.children(part)],
  );

const empty = (h: H, name: IconName, title: string, description: string) =>
  h.div
    .class('empty')
    .children(
      h.div.class('empty-media').children(icon(h, name, { size: 24 })),
      h.div.class('empty-title').children(title),
      h.p.class('empty-description').children(description),
    );

// --- Header -------------------------------------------------------------------------------------

const shortcutRows: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ['Search services or methods', ['/']],
  ['Previous / next root span', ['K', 'J']],
  ['Previous / next trace span', ['⇧ K', '⇧ J']],
  ['Play / pause replay', ['Space']],
  ['Toggle auto-replay', ['R']],
  ['Open selected span logs', ['O']],
  ['Find a span (Enter: next match)', ['F']],
  ['Fold / unfold a span', ['←', '→']],
  ['Close shortcuts or span logs', ['Esc']],
];

export const header = (h: H, model: DashboardModel, derived: Derived) =>
  h.header.class('app-header').children(
    h.div
      .class('brand')
      .children(
        h.div.class('brand-mark').children(icon(h, 'activity', { size: 18 })),
        h.div
          .class('brand-text')
          .children(
            h.h1.class('brand-title').children('Effect telemetry'),
            h.p
              .class('brand-subtitle')
              .children(
                model.load === 'loading'
                  ? 'Loading the service graph and span history'
                  : 'Live root-span replay across Effect services',
              ),
          ),
      ),
    h.div.class('header-actions').children(
      model.pollError !== null &&
        h.span
          .class('badge', 'destructive')
          .attrs({ role: 'status', title: model.pollError, 'data-poll-error': '' })
          .children(icon(h, 'circleX', { size: 12 }), 'Reconnecting… showing the last data'),
      h.button
        .class('btn', 'outline', 'sm')
        .attrs({
          type: 'button',
          id: 'shortcuts-button',
          popovertarget: 'shortcuts',
          'aria-label': 'Keyboard shortcuts',
          'aria-keyshortcuts': 'Control+/ Meta+/',
        })
        .children(icon(h, 'keyboard', { size: 14 }), 'Shortcuts', kbd(h, `${modKey} /`)),
      h.div
        .class('popover', 'shortcuts')
        .attrs({ id: 'shortcuts', role: 'dialog', 'aria-label': 'Keyboard navigation' })
        .popover('auto', model.replay.shortcutsOpen)
        .on('toggle', ({ open }) =>
          open === model.replay.shortcutsOpen ? undefined : Msg.ToggledShortcuts({ open }),
        )
        .children(
          h.div.children(
            h.div.class('popover-title').children('Keyboard navigation'),
            h.p
              .class('muted', 'small')
              .children('Navigate telemetry without leaving the architecture view.'),
          ),
          h.div.class('separator'),
          h.div.class('shortcut-grid').children(
            shortcutRows.map(([label, keys]) =>
              h.div
                .key(label)
                .class('shortcut-row')
                .children(
                  h.span.children(label),
                  h.span.class('keys').children(keys.map((key) => kbd(h, key))),
                ),
            ),
          ),
        ),
      badge(
        h,
        'outline',
        icon(h, 'activity', { size: 12, className: model.visible ? 'text-success' : 'muted' }),
        model.visible ? 'Live' : 'Paused',
      ),
      badge(
        h,
        'secondary',
        derived.graphSource === 'static' ? 'Static service graph' : 'Runtime service graph',
      ),
    ),
  );

/** Each column's share of the trace's own time, one segment each, largest first. */
const anatomyBar = (h: H, derived: Derived) =>
  derived.anatomy.length > 0 &&
  h.div
    .class('anatomy')
    .attrs({ role: 'img', 'aria-label': 'Where the time went, by column', 'data-anatomy': '' })
    .children(
      derived.anatomy.map((part) =>
        h.span
          .key(part.column)
          .class('anatomy-part')
          .style({ ...columnStyle(part.column), flexGrow: String(Math.max(part.share, 0.01)) })
          .attrs({
            title: `${part.column}: ${formatDuration(part.ms)} (${Math.round(part.share * 100)}%)`,
            'data-anatomy-column': part.column,
          }),
      ),
    );

/** Copies a fix prompt for a failed span: where, the path, the cause, the logs, and MCP. */
const copyPromptButton = (h: H, model: DashboardModel, spanId: string) => {
  const copied = model.copiedSpanId === spanId;
  return h.button
    .class('btn', 'outline', 'sm', 'copy-prompt', copied && 'copied')
    .attrs({
      type: 'button',
      title: 'Copy a prompt that hands this failure to your coding agent',
      'data-copy-prompt': spanId,
    })
    .on('click', Msg.ClickedCopyPrompt({ spanId }))
    .children(icon(h, copied ? 'check' : 'copy', { size: 14 }), copied ? 'Copied' : 'Copy prompt');
};

/** Where the trace broke: one click selects that span and opens its cause. */
const errorCallout = (h: H, model: DashboardModel, derived: Derived) => {
  const origin = derived.errorOrigin;
  if (origin === undefined) return null;
  const label = failureLabelOf(origin.failure) ?? 'Failed';
  return [
    h.button
      .class('error-callout')
      .attrs({
        type: 'button',
        title: 'Show where it failed',
        'data-error-origin': origin.spanId,
      })
      .on('click', Msg.ClickedErrorOrigin({ spanId: origin.spanId }))
      .children(
        icon(h, 'circleX', { size: 14 }),
        h.span.children('Failed in '),
        h.span.class('mono', 'truncate').children(origin.name),
        h.span.class('badge', 'destructive', 'mono').children(label),
      ),
    copyPromptButton(h, model, origin.spanId),
  ];
};

export const traceToolbar = (
  h: H,
  model: DashboardModel,
  derived: Derived,
  search: View.Input<Msg, never>,
) => {
  const trace = derived.trace;
  return h.section.class('trace-toolbar').children(
    h.div.class('trace-toolbar-main').children(
      h.div.class('trace-toolbar-text').children(
        h.div
          .class('trace-title')
          .attr('data-trace-title', '')
          .children(trace?.name ?? 'Waiting for the first root span'),
        h.div
          .class('trace-description')
          .children(
            trace
              ? separated(h, [
                  ...traceMeta(trace),
                  `${derived.anatomy.length} column${derived.anatomy.length === 1 ? '' : 's'}`,
                ])
              : 'New traces auto-play when they complete.',
          ),
        anatomyBar(h, derived),
      ),
      errorCallout(h, model, derived),
      trace &&
        (trace.status === 'failure'
          ? badge(h, 'destructive', 'Error')
          : badge(h, 'secondary', 'OK')),
    ),
    h.div.class('separator-vertical'),
    h.div.class('trace-toolbar-search').children(search),
  );
};

// --- Replay bar and span waterfall --------------------------------------------------------------

const logLevelClass = (level: string) => {
  const upper = level.toUpperCase();
  if (upper === 'ERROR' || upper === 'FATAL') return 'level-error';
  if (upper === 'WARN' || upper === 'WARNING') return 'level-warn';
  if (upper === 'INFO') return 'level-info';
  return 'level-debug';
};

const marker = (h: H, model: DashboardModel, item: ReplayTimelineMarker) => {
  const reached = markerReached(item, model.replay.spanPlaybackById, model.replay.playbackMs);
  const isSpan = item.kind === 'span';
  return h.button
    .key(item.id)
    .class(
      'marker',
      isSpan ? 'marker-span' : 'marker-log',
      reached && 'reached',
      reached && (isSpan ? `status-${item.status}` : logLevelClass(item.log.level)),
    )
    .style({ left: `${item.offsetPercent}%` })
    .attrs({
      type: 'button',
      'aria-label': isSpan
        ? `${item.spanName} ${item.status} at ${formatDuration(item.timeMs)}`
        : `${item.log.level} log in ${item.spanName}: ${item.log.message}`,
      'data-timeline-marker-kind': item.kind,
      'data-timeline-marker-reached': String(reached),
      'data-timeline-marker-span-id': item.spanId,
      'data-timeline-marker-status': isSpan ? item.status : item.log.level,
    })
    .on(
      'click',
      isSpan
        ? Msg.ClickedSpanMarker({ spanId: item.spanId })
        : Msg.ClickedLogMarker({ spanId: item.spanId }),
    )
    .on('pointerenter', Msg.HoveredSpan({ spanId: item.spanId }))
    .on('pointerleave', Msg.HoveredSpan({ spanId: null }))
    .children(
      h.span.class('marker-bar'),
      h.span
        .class('tip')
        .attr('aria-hidden', 'true')
        .children(
          isSpan
            ? `${item.spanName} · ${item.status} · ${formatDuration(item.timeMs)}`
            : [
                h.strong.children(`${item.log.level} · ${item.spanName}`),
                h.span.class('tip-message').children(item.log.message),
              ],
        ),
    );
};

const replayBar = (
  h: H,
  model: DashboardModel,
  derived: Derived,
  trace: TelemetryTrace,
  frame: Frame,
) => {
  const { replay } = model;
  const waiting = isWaitingToLoop(replay.mode);
  const progress = Math.min(100, (replay.playbackMs / Math.max(1, trace.durationMs)) * 100);
  return h.div.class('replay-bar').children(
    h.div.class('transport').children(
      iconButton(h, {
        name: 'rotateCcw',
        label: replay.autoReplay ? 'Disable auto-replay' : 'Enable auto-replay',
        variant: replay.autoReplay ? 'secondary' : 'outline',
        message: Msg.ClickedAutoReplay(),
        pressed: replay.autoReplay,
        keyshortcuts: 'R',
      }),
      iconButton(h, {
        name: frame.playing ? 'pause' : 'play',
        label: frame.playing ? 'Pause replay' : 'Play replay',
        message: Msg.ClickedPlayPause(),
        keyshortcuts: 'Space',
      }),
    ),
    h.div
      .class('scrubber')
      .attr('data-replay-mode', replay.mode)
      .children(
        h.div
          .class('progress', 'replay-progress')
          .attrs({
            role: 'progressbar',
            'aria-label': 'Trace replay progress',
            'aria-valuemin': '0',
            'aria-valuemax': '100',
            'aria-valuenow': progress.toFixed(0),
            'data-playback-ms': replay.playbackMs.toFixed(2),
          })
          .children(h.div.class('progress-fill').style({ width: `${progress}%` })),
        h.div
          .class('progress', 'loop-progress', waiting && 'waiting')
          .attrs({
            role: 'progressbar',
            'aria-label': 'Time until replay restarts',
            'aria-hidden': waiting ? undefined : 'true',
            'data-loop-delay-state': waiting ? 'waiting' : 'idle',
            'data-loop-delay-progress': replay.loopDelayProgress.toFixed(4),
          })
          .children(
            h.div.class('progress-fill').style({ width: `${replay.loopDelayProgress * 100}%` }),
          ),
        derived.markers.map((item) => marker(h, model, item)),
      ),
    h.label.class('speed').children(
      h.span.class('speed-label').children(`Speed ${replay.playbackSpeed}×`),
      h.input
        .class('slider')
        .attrs({ type: 'range', min: '0.5', max: '4', step: '0.5', 'aria-label': 'Replay speed' })
        .value(String(replay.playbackSpeed))
        .on('input', ({ value }) => Msg.ChangedSpeed({ speed: Number(value) })),
    ),
  );
};

/** What a row opens: the cause it failed with, then its logs. */
const spanLogs = (h: H, model: DashboardModel, span: TelemetrySpan) =>
  h.div
    .key(`${span.spanId}:logs`)
    .class('span-logs')
    .attr('data-span-logs', span.spanId)
    .children(
      span.failure?.cause !== undefined &&
        h.div
          .class('span-failure')
          .attr('data-span-failure', span.spanId)
          .children(
            h.div
              .class('span-logs-header')
              .children(
                h.span.class('span-logs-title').children('Cause'),
                h.span
                  .class('badge', 'destructive', 'mono')
                  .children(failureLabelOf(span.failure) ?? 'Failed'),
                copyPromptButton(h, model, span.spanId),
              ),
            h.pre.class('log-cause').children(span.failure.cause),
          ),
      (span.logs?.length ?? 0) > 0 && [
        h.div
          .class('span-logs-header')
          .children(
            h.span.class('span-logs-title').children('Span logs'),
            badge(h, 'secondary', String(span.logs?.length ?? 0)),
          ),
        h.div.class('span-logs-list').children(
          (span.logs ?? []).map((log) =>
            h.div
              .key(log.id)
              .class('log-row')
              .children(
                h.span.class('mono', 'muted', 'tabular').children(formatClock(log.timestamp)),
                h.span
                  .class(
                    'badge',
                    'mono',
                    'log-level',
                    logLevelClass(log.level) === 'level-error' ? 'destructive' : 'outline',
                  )
                  .children(log.level),
                h.div
                  .class('log-details')
                  .children(
                    h.span.class('mono', 'log-message').children(log.message),
                    Object.keys(log.annotations).length > 0 &&
                      h.div
                        .class('log-annotations')
                        .children(
                          Object.entries(log.annotations).map(([name, value]) =>
                            h.span
                              .key(name)
                              .class('badge', 'secondary', 'mono', 'annotation')
                              .children(`${name}=${value}`),
                          ),
                        ),
                    log.cause !== undefined && h.pre.class('log-cause').children(log.cause),
                  ),
              ),
          ),
        ),
      ],
    );

const spanRow = (
  h: H,
  model: DashboardModel,
  derived: Derived,
  frame: Frame,
  trace: TelemetryTrace,
  span: TelemetrySpan,
) => {
  const { replay } = model;
  const nodeId = derived.nodeOf.get(span.spanId) ?? '';
  const hidden = replay.hiddenNodeIds.has(nodeId);
  const playback = replay.spanPlaybackById.get(span.spanId);
  const completion = spanCompletionStatus(span, playback);
  const running = replay.runningSpanIds.has(span.spanId);
  const logs = span.logs?.length ?? 0;
  // A row opens on its logs, or on the cause it failed with.
  const details = logs > 0 || span.failure?.cause !== undefined;
  const open = replay.openedSpanId === span.spanId && details;
  const origin = derived.errorOrigin?.spanId === span.spanId;
  const failure = failureLabelOf(span.failure);
  const duration = span.durationMs ?? 0;
  const selfTime = derived.selfTimes.get(span.spanId) ?? duration;
  const descendants = derived.descendantCounts.get(span.spanId) ?? 0;
  const folded = model.foldedSpanIds.has(span.spanId);
  const search = derived.spanSearch;
  const matched = search.matchIds.includes(span.spanId);
  const faded = search.active && !search.keptIds.has(span.spanId);
  const currentMatch = matched && search.matchIds[model.matchCursor] === span.spanId;
  const geometry = spanBarGeometry(span, trace);
  const depth = spanDepth(span, derived.spansById);
  const status = running ? 'running' : (completion ?? 'pending');
  return [
    h.div
      .key(span.spanId)
      .class(
        'span-row',
        origin && 'origin',
        faded && 'faded',
        matched && 'match',
        currentMatch && 'current-match',
      )
      .attrs({ 'data-span-row': span.spanId, 'data-span-match': matched ? '' : undefined })
      .style(columnStyle(derived.columnOfSpan(span.spanId)))
      .children(
        h.button
          .class('btn', 'ghost', 'eye')
          .attrs({
            type: 'button',
            title: hidden ? 'Restore in the architecture view' : 'Hide from the architecture view',
            'aria-label': hidden
              ? `Show ${span.name} in the architecture`
              : `Hide ${span.name} from the architecture`,
            'data-eye-for': span.spanId,
          })
          .on('click', Msg.ToggledNode({ nodeId }))
          .children(icon(h, hidden ? 'eye' : 'eyeOff', { size: 14 })),
        descendants > 0
          ? h.button
              .class('btn', 'ghost', 'fold')
              .attrs({
                type: 'button',
                title: folded ? `Unfold its ${descendants} spans` : 'Fold its spans',
                'aria-label': folded ? `Unfold ${span.name}` : `Fold ${span.name}`,
                'aria-expanded': folded ? 'false' : 'true',
                'data-fold-for': span.spanId,
              })
              .on('click', Msg.ToggledFold({ spanId: span.spanId }))
              .children(icon(h, 'chevronDown', { size: 14, className: folded ? 'folded' : '' }))
          : h.span.class('fold').attr('aria-hidden', 'true'),
        h.button
          .class(
            'span-button',
            completion !== null && `completion-${completion}`,
            replay.selectedSpanId === span.spanId && 'selected',
            frame.hoveredLinkedSpanIds.has(span.spanId) && 'linked',
            running && 'running',
          )
          .attrs({
            type: 'button',
            'aria-disabled': details ? undefined : 'true',
            'aria-expanded': details ? (open ? 'true' : 'false') : undefined,
            'aria-keyshortcuts': 'ArrowUp ArrowDown ArrowLeft ArrowRight Enter',
            'data-span-id': span.spanId,
            'data-span-replay-status': status,
          })
          .on('click', details ? Msg.ToggledSpanLogs({ spanId: span.spanId }) : () => undefined)
          .on('pointerenter', Msg.HoveredSpan({ spanId: span.spanId }))
          .on('pointerleave', Msg.HoveredSpan({ spanId: null }))
          .on('focus', Msg.FocusedSpan({ spanId: span.spanId }))
          .on('blur', Msg.HoveredSpan({ spanId: null }))
          .on(
            'keydown',
            ({ key }) => {
              if (key === 'ArrowDown') return Msg.MovedSpanFocus({ direction: 1 });
              if (key === 'ArrowUp') return Msg.MovedSpanFocus({ direction: -1 });
              if (key === 'ArrowLeft') return Msg.FoldedSpan({ spanId: span.spanId, fold: true });
              if (key === 'ArrowRight') return Msg.FoldedSpan({ spanId: span.spanId, fold: false });
              if ((key === 'Enter' || key === ' ') && details) {
                return Msg.ToggledSpanLogs({ spanId: span.spanId });
              }
              return undefined;
            },
            { preventDefault: true },
          )
          .children(
            h.span
              .class('cell-name')
              .style({ paddingLeft: `${depth * 12}px` })
              .children(
                statusIcon(h, running ? 'running' : completion, span.name, 14),
                h.span.class('mono', 'truncate').children(span.name),
                folded &&
                  h.span
                    .class('fold-count', 'muted', 'tabular')
                    .attr('data-fold-count', String(descendants))
                    .children(`(+${descendants})`),
                origin &&
                  h.span
                    .class('badge', 'destructive', 'origin-chip')
                    .attrs({ title: 'Where the trace broke', 'data-origin-chip': '' })
                    .children('origin'),
                failure !== undefined &&
                  h.span.class('badge', 'outline', 'mono', 'failure-tag').children(failure),
              ),
            h.span.class('cell-bar').children(
              h.span
                .class('bar', `bar-${status}`)
                .style({ left: `${geometry.leftPercent}%`, width: `${geometry.widthPercent}%` })
                .attrs({
                  'data-span-playback-phase': playback?.phase ?? 'pending',
                  'data-span-progress': (playback?.progress ?? 0).toFixed(4),
                  'data-span-progress-id': span.spanId,
                })
                .children(
                  h.span.class('bar-fill').style({ width: `${(playback?.progress ?? 0) * 100}%` }),
                ),
            ),
            h.span
              .class('cell-duration', 'mono', 'tabular', `tone-${durationToneOf(duration)}`)
              .attrs({
                title: `${formatDuration(duration)} in all, ${formatDuration(selfTime)} of its own`,
                'data-self-ms': selfTime.toFixed(3),
              })
              .children(formatDuration(duration)),
            h.span.class('cell-logs').children(
              details && [
                logs > 0 && h.span.class('badge', 'secondary', 'count').children(String(logs)),
                icon(h, 'chevronDown', {
                  size: 14,
                  className: open ? 'chevron open' : 'chevron',
                }),
              ],
            ),
          ),
      ),
    open && spanLogs(h, model, span),
  ];
};

export const replayPanel = (h: H, model: DashboardModel, derived: Derived, frame: Frame) => {
  const trace = derived.trace;
  if (!trace) {
    return h.section
      .class('panel', 'replay-panel')
      .children(
        empty(
          h,
          'timer',
          'No root spans yet',
          'Use the running app and completed Effect traces will appear here.',
        ),
      );
  }
  return h.section.class('panel', 'replay-panel').children(
    replayBar(h, model, derived, trace, frame),
    spanSearchBar(h, model, derived),
    h.div
      .class('span-list')
      .attr('data-followed-running-span', frame.followedRunningSpanId ?? '')
      .onMount(
        FollowSpan({ spanId: frame.followedRunningSpanId ?? '', reduceMotion: model.reduceMotion }),
      )
      .children(
        h.div
          .class('span-list-content')
          .children(
            derived.visibleSpans.flatMap((span) => spanRow(h, model, derived, frame, trace, span)),
          ),
      ),
  );
};

/** Finds spans in the waterfall: the others fade, their paths stay; Enter steps to the next. */
const spanSearchBar = (h: H, model: DashboardModel, derived: Derived) => {
  const { matchIds, active } = derived.spanSearch;
  const position = model.matchCursor + 1;
  return h.div.class('span-search').children(
    icon(h, 'search', { size: 14, className: 'muted' }),
    h.input
      .class('span-search-input')
      .attrs({
        type: 'search',
        placeholder: 'Find a span: name, error or attribute',
        'aria-label': 'Find a span',
        'aria-keyshortcuts': 'F',
        spellcheck: 'false',
        autocomplete: 'off',
        'data-span-search': '',
      })
      .value(model.spanQuery)
      .on('input', ({ value }) => Msg.ChangedSpanQuery({ query: value }))
      .on(
        'keydown',
        ({ key, shift }) => {
          if (key === 'Enter') return Msg.SteppedSpanMatch({ direction: shift ? -1 : 1 });
          if (key === 'Escape') return Msg.ChangedSpanQuery({ query: '' });
          return undefined;
        },
        { preventDefault: true },
      ),
    active &&
      h.span
        .class('span-search-count', 'muted', 'tabular')
        .attr('data-span-search-count', '')
        .children(
          matchIds.length === 0
            ? 'No match'
            : model.matchCursor < 0
              ? `${matchIds.length} match${matchIds.length === 1 ? '' : 'es'}`
              : `${position} / ${matchIds.length}`,
        ),
    active &&
      matchIds.length > 0 && [
        iconButton(h, {
          name: 'chevronDown',
          label: 'Previous match',
          variant: 'ghost',
          size: 'icon-xs',
          message: Msg.SteppedSpanMatch({ direction: -1 }),
        }),
        iconButton(h, {
          name: 'chevronDown',
          label: 'Next match',
          variant: 'ghost',
          size: 'icon-xs',
          message: Msg.SteppedSpanMatch({ direction: 1 }),
        }),
      ],
  );
};

// --- Graph --------------------------------------------------------------------------------------

const nodeCard = (h: H, model: DashboardModel, derived: Derived, frame: Frame, node: LaneNode) => {
  const running = frame.runningNodeIds.has(node.id);
  const completion = frame.completionByNodeId.get(node.id);
  const highlighted = frame.highlightedNodeIds.has(node.id);
  const status = running ? 'running' : (completion ?? null);
  const methods = visibleMethodsOf(node, derived.seenSpanNames);
  const stats = derived.nodeStats.get(node.id);
  // Revealed, not in the trace on screen: drawn faint, under the trace.
  const dormant = !derived.traceNodeIds.has(node.id);
  return h.div
    .key(node.id)
    .class(
      'node',
      status !== null && `node-${status}`,
      highlighted && 'highlighted',
      dormant && 'dormant',
    )
    .style(columnStyle(node.group))
    .attrs({
      'data-node-id': node.id,
      'data-dormant': dormant ? '' : undefined,
      'data-replay-status': status ?? undefined,
      'data-shaking': model.replay.shakingNodeIds.has(node.id) ? '' : undefined,
    })
    .on('pointerenter', Msg.HoveredNode({ nodeId: node.id }))
    .on('pointerleave', Msg.HoveredNode({ nodeId: null }))
    .on(
      'contextmenu',
      ({ x, y }) => Msg.OpenedNodeMenu({ nodeId: node.id, name: node.name, x, y }),
      {
        preventDefault: true,
      },
    )
    .children(
      h.div.class('node-header').children(
        h.div
          .class('node-heading')
          .children(
            h.div.class('node-title', 'truncate').attr('title', node.name).children(node.name),
            h.div.class('node-domain', 'truncate').children(node.domain),
          ),
        h.div.class('node-actions').children(
          status !== null && statusIcon(h, status, node.name, 16),
          h.button
            .class('btn', 'ghost', 'icon-xs')
            .attrs({
              type: 'button',
              title: 'Add to the hidden architecture list',
              'aria-label': `Hide ${node.name} from the architecture`,
            })
            .on('click', Msg.ToggledNode({ nodeId: node.id }))
            .children(icon(h, 'eyeOff', { size: 12 })),
        ),
      ),
      h.div.class('node-body').children(
        node.methods.length === 0
          ? h.span.class('badge', 'outline', 'method').children(node.spanNames[0] ?? node.name)
          : methods.map((method) => {
              const span = derived.trace?.spans.find(
                (candidate) => candidate.name === method.spanName,
              );
              return h.span
                .key(method.id)
                .class(
                  'badge',
                  'method',
                  span && frame.highlightedSpanIds.has(span.spanId) ? 'default' : 'outline',
                )
                .attrs({ 'data-span-name': method.spanName, title: method.spanName })
                .on(
                  'pointerenter',
                  span ? Msg.HoveredSpan({ spanId: span.spanId }) : () => undefined,
                )
                .on('pointerleave', Msg.HoveredSpan({ spanId: null }))
                .children(`${method.name}()`);
            }),
      ),
      stats &&
        h.div
          .class('node-stats', 'tabular')
          .children(
            `${stats.calls} call${stats.calls === 1 ? '' : 's'} · avg ${formatDuration(stats.totalDurationMs / stats.calls)}`,
            stats.failures > 0 &&
              h.span.class('text-failure').children(` · ${stats.failures} failed`),
          ),
    );
};

const edgesLayer = (h: H, model: DashboardModel, derived: Derived) =>
  h.svg
    .class('edges')
    .attrs({ 'aria-hidden': 'true', width: '100%', height: '100%' })
    .children(
      derived.drawnEdges.map((edge) => {
        const playback = edgePlayback(edge, model.replay.playbackMs);
        return h.g
          .key(edge.id)
          .class('edge', playback.isActive && 'active', edge.dormant && 'dormant')
          .attrs({
            'data-edge-from': edge.from,
            'data-edge-to': edge.to,
            'data-edge-direction': edge.direction,
            'data-edge-progress': playback.edgeProgress.toFixed(4),
            'data-edge-progress-id': edge.sourceSpanId,
            'data-edge-playback-phase': playback.edgePlaybackPhase,
          })
          .children(
            h.path.attrs({ d: edge.path, fill: 'none' }),
            // Revealed, the calls seen flow along the edge: busier, faster.
            model.replay.revealAll &&
              !model.reduceMotion &&
              (edge.calls ?? 0) > 0 &&
              h.path
                .class('edge-flow')
                .attrs({
                  d: edge.path,
                  fill: 'none',
                  'data-edge-traffic': String(edge.calls),
                })
                .style({ animationDuration: `${trafficLapMs(edge.calls ?? 0)}ms` }),
            playback.isActive &&
              h.circle
                .class('edge-dot')
                .attrs({ r: '4', cx: String(playback.x), cy: String(playback.y) }),
          );
      }),
    );

const lane = (
  h: H,
  model: DashboardModel,
  derived: Derived,
  frame: Frame,
  group: string,
  translate: number | undefined,
) => {
  const label = group;
  const rows = derived.rowsByGroup.get(group) ?? [];
  const count = rows.reduce((total, row) => total + row.length, 0);
  const drag = model.laneDrag;
  const dragging = drag?.group === group;
  return h.section
    .key(group)
    .class('lane', dragging && 'dragging', drag !== null && !dragging && 'making-room')
    .attrs({ 'data-lane-group': group, 'data-category-column': group })
    .style({
      ...columnStyle(group),
      transform: translate === undefined ? undefined : `translateX(${translate}px)`,
    })
    .children(
      h.div.class('lane-header').children(
        h.div.class('lane-heading').children(
          h.div
            .class(
              'lane-title',
              group !== handlersLane && group !== topLevelLane && 'mono',
              'truncate',
            )
            .attr('title', label)
            .children(label),
          h.div.class('lane-count').children(`${count} node${count === 1 ? '' : 's'}`),
        ),
        h.button
          .class('btn', 'ghost', 'icon-xs', 'lane-handle')
          .attrs({
            type: 'button',
            title: 'Drag to reorder column',
            'aria-label': `Move ${label} column`,
            'aria-pressed': dragging ? 'true' : undefined,
            'data-lane-handle': group,
          })
          .on(
            'pointerdown',
            ({ x, button }) => (button === 0 ? Msg.GrabbedLane({ group, x }) : undefined),
            {
              capturePointer: true,
            },
          )
          // Always sent: a busy page can deliver these before it re-renders after the grab, so
          // `dragging` here may be stale. `update` reads the current drag and ignores the rest.
          .on('pointermove', ({ x }) => Msg.MovedLane({ x }))
          .on('pointerup', ({ x }) => Msg.DroppedLane({ x }))
          .on('pointercancel', () => Msg.CancelledLaneDrag())
          .on(
            'keydown',
            ({ key }) => {
              if (key === ' ' || key === 'Enter') {
                return dragging
                  ? Msg.DroppedLane({ x: null })
                  : Msg.GrabbedLane({ group, x: null });
              }
              if (!dragging) return undefined;
              if (key === 'ArrowLeft') return Msg.SteppedLane({ by: -1 });
              if (key === 'ArrowRight') return Msg.SteppedLane({ by: 1 });
              if (key === 'Escape') return Msg.CancelledLaneDrag();
              return undefined;
            },
            { preventDefault: true },
          )
          .children(icon(h, 'gripVertical', { size: 12 })),
      ),
      h.div.class('lane-body').children(
        rows.map((row) =>
          h.div
            .key(`${group}:${row.map((node) => node.id).join(':')}`)
            .class('lane-row', row.length > 1 && 'parallel')
            .children(
              row.length > 1 &&
                h.span.class('badge', 'secondary', 'parallel-badge').children('Parallel'),
              row.map((node) => nodeCard(h, model, derived, frame, node)),
            ),
        ),
      ),
    );
};

const hiddenMenu = (h: H, model: DashboardModel, derived: Derived) => {
  const hidden = [...model.replay.hiddenNodeIds];
  if (hidden.length === 0 && !model.replay.hasCustomLaneOrder) return null;
  return [
    h.button
      .class('btn', 'outline', 'sm')
      .attrs({
        type: 'button',
        popovertarget: 'hidden-menu',
        'aria-label': 'Hidden nodes and lane order',
      })
      .children(icon(h, 'eyeOff', { size: 14 }), String(hidden.length)),
    h.div
      .class('popover', 'hidden-menu')
      .attrs({ id: 'hidden-menu', role: 'dialog', 'aria-label': 'Hidden nodes' })
      .popover('auto', model.hiddenMenuOpen)
      .on('toggle', ({ open }) =>
        open === model.hiddenMenuOpen ? undefined : Msg.ToggledHiddenMenu({ open }),
      )
      .children(
        h.div
          .class('popover-title')
          .children(hidden.length === 0 ? 'No hidden nodes' : 'Hidden nodes'),
        hidden.map((nodeId) =>
          h.div
            .key(nodeId)
            .class('hidden-row')
            .children(
              h.span
                .class('mono', 'truncate')
                .attr('title', nodeId)
                .children(nodeName(derived, nodeId)),
              h.button
                .class('btn', 'ghost', 'sm')
                .attrs({ type: 'button', 'aria-label': `Show ${nodeName(derived, nodeId)}` })
                .on('click', Msg.ToggledNode({ nodeId }))
                .children(icon(h, 'eye', { size: 14 }), 'Show'),
            ),
        ),
        h.div
          .class('hidden-actions')
          .children(
            hidden.length > 0 &&
              h.button
                .class('btn', 'outline', 'sm')
                .attr('type', 'button')
                .on('click', Msg.ClickedShowAll())
                .children('Show all'),
            model.replay.hasCustomLaneOrder &&
              h.button
                .class('btn', 'outline', 'sm')
                .attr('type', 'button')
                .on('click', Msg.ClickedResetLanes())
                .children('Reset lane order'),
          ),
      ),
  ];
};

const groupingMenu = (h: H, model: DashboardModel) => {
  const { grouping } = model.replay;
  const customized = grouping.depth !== 1 || grouping.rules.length > 0;
  return [
    h.button
      .class('btn', 'outline', 'icon-sm', customized && 'customized')
      .attrs({
        type: 'button',
        popovertarget: 'grouping-menu',
        title: 'Group nodes into columns',
        'aria-label': 'Group nodes into columns',
      })
      .children(icon(h, 'columns3', { size: 16 })),
    h.div
      .class('popover', 'grouping-menu')
      .attrs({ id: 'grouping-menu', role: 'dialog', 'aria-label': 'Columns' })
      .popover('auto', model.groupingMenuOpen)
      .on('toggle', ({ open }) =>
        open === model.groupingMenuOpen ? undefined : Msg.ToggledGroupingMenu({ open }),
      )
      .children(
        h.div.class('popover-title').children('Columns'),
        h.p
          .class('grouping-help')
          .children(
            'Each span name is a dot path: ',
            h.code.children('Orders.repo.find'),
            ' is the method ',
            h.code.children('find'),
            ' of ',
            h.code.children('Orders.repo'),
            '. HTTP handlers get their own column.',
          ),
        h.div
          .class('grouping-depth')
          .attrs({ role: 'radiogroup', 'aria-label': 'Path depth' })
          .children(
            h.span.class('grouping-label').children('Path depth'),
            Array.from({ length: maxGroupingDepth }, (_, index) => index + 1).map((depth) =>
              h.button
                .key(`depth:${depth}`)
                .class('btn', grouping.depth === depth ? 'secondary' : 'ghost', 'sm')
                .attrs({
                  type: 'button',
                  role: 'radio',
                  'aria-checked': grouping.depth === depth ? 'true' : 'false',
                  'aria-label': `Path depth ${depth}`,
                  'data-grouping-depth': String(depth),
                })
                .on('click', Msg.ChangedGroupingDepth({ depth }))
                .children(String(depth)),
            ),
          ),
        h.div.class('grouping-label').children('Custom columns, first match wins'),
        grouping.rules.length === 0 &&
          h.p
            .class('grouping-help')
            .children(
              'Gather spans from anywhere in one column with a pattern, like ',
              h.code.children('*Repository.*'),
              '.',
            ),
        grouping.rules.map((rule, index) =>
          h.div
            .key(`rule:${index}`)
            .class('grouping-rule')
            .attr('data-group-rule', String(index))
            .children(
              h.input
                .class('input', 'mono')
                .attrs({
                  type: 'text',
                  placeholder: 'Column',
                  'aria-label': `Column name of rule ${index + 1}`,
                  spellcheck: 'false',
                  autocomplete: 'off',
                  'data-group-rule-lane': String(index),
                })
                .value(rule.lane)
                .on('input', ({ value }) =>
                  Msg.ChangedGroupRule({ index, lane: value, pattern: null }),
                ),
              h.input
                .class('input', 'mono')
                .attrs({
                  type: 'text',
                  placeholder: '*Repository.*',
                  'aria-label': `Span name pattern of rule ${index + 1}`,
                  spellcheck: 'false',
                  autocomplete: 'off',
                  'data-group-rule-pattern': String(index),
                })
                .value(rule.pattern)
                .on('input', ({ value }) =>
                  Msg.ChangedGroupRule({ index, lane: null, pattern: value }),
                ),
              iconButton(h, {
                name: 'x',
                label: `Remove rule ${index + 1}`,
                variant: 'ghost',
                size: 'icon-xs',
                message: Msg.ClickedRemoveGroupRule({ index }),
              }),
            ),
        ),
        h.div.class('hidden-actions').children(
          h.button
            .class('btn', 'outline', 'sm')
            .attrs({ type: 'button', 'data-add-group-rule': '' })
            .on('click', Msg.ClickedAddGroupRule())
            .children(icon(h, 'plus', { size: 14 }), 'Add column'),
          customized &&
            h.button
              .class('btn', 'ghost', 'sm')
              .attr('type', 'button')
              .on('click', Msg.ClickedResetGrouping())
              .children('Reset'),
        ),
      ),
  ];
};

export const graphPanel = (h: H, model: DashboardModel, derived: Derived, frame: Frame) => {
  const { replay, measured, laneDrag } = model;
  const drag =
    laneDrag === null
      ? undefined
      : laneDragLayout(
          { group: laneDrag.group, offset: laneDrag.offset, keyboard: laneDrag.startX === null },
          derived.visibleLaneOrder,
          measured.lanes,
          measured.scale,
        );
  const fitKey = fitKeyOf(model);
  return h.section.class('panel', 'graph-panel').children(
    h.div.class('zoom-toolbar').children(
      iconButton(h, {
        name: replay.revealAll ? 'eye' : 'eyeOff',
        label: replay.revealAll
          ? 'Show only the nodes of this trace'
          : 'Reveal every node discovered so far',
        pressed: replay.revealAll,
        message: Msg.ClickedRevealAll(),
      }),
      groupingMenu(h, model),
      hiddenMenu(h, model, derived),
      iconButton(h, { name: 'maximize', label: 'Fit graph to view', message: Msg.ClickedFit() }),
      iconButton(h, {
        name: 'zoomOut',
        label: 'Zoom out',
        message: Msg.ChangedScale({ scale: Math.max(0.05, replay.graphScale - 0.1) }),
      }),
      h.input
        .class('slider', 'zoom-slider')
        .attrs({ type: 'range', min: '0.05', max: '1.5', step: '0.05', 'aria-label': 'Graph zoom' })
        .value(String(replay.graphScale))
        .on('input', ({ value }) => Msg.ChangedScale({ scale: Number(value) })),
      iconButton(h, {
        name: 'zoomIn',
        label: 'Zoom in',
        message: Msg.ChangedScale({ scale: Math.min(1.5, replay.graphScale + 0.1) }),
      }),
    ),
    h.div
      .class('graph-viewport')
      .attrs({ 'data-graph-viewport': replay.isGraphViewportManual ? 'manual' : 'auto' })
      .onMount(
        GraphViewport({ fitToken: model.fitToken, revealToken: model.reveal }).pipe(
          Mount.map((event) =>
            event._tag === 'Panned' ? Msg.PannedGraph() : Msg.Fitted({ scale: event.scale }),
          ),
        ),
      )
      .children(
        (derived.trace !== null || replay.revealAll) &&
          derived.filteredNodes.length === 0 &&
          h.p
            .class('graph-hint')
            .children(
              replay.query.trim() !== ''
                ? `No node ${replay.revealAll ? 'discovered so far' : 'of this trace'} matches “${replay.query.trim()}”.`
                : replay.hiddenNodeIds.size === 0
                  ? 'No node discovered yet.'
                  : 'Every node is hidden.',
            ),
        h.div.class('graph-pad').children(
          h.div
            .class('graph-surface')
            .attrs({
              'data-graph-surface': '',
              'data-graph-scale': String(replay.graphScale),
              'data-graph-fit-key': replay.fittedGraphKeys.has(fitKey) ? 'trace' : undefined,
            })
            .style({ zoom: String(replay.graphScale) })
            .onMount(
              GraphSurface({
                layoutKey: derived.layoutKey,
                scale: replay.graphScale,
                dragKey: laneDrag === null ? '' : `${laneDrag.group}:${laneDrag.offset}`,
                reduceMotion: model.reduceMotion,
              }).pipe(Mount.map((measuredGraph) => Msg.MeasuredGraph({ measured: measuredGraph }))),
            )
            .children(
              edgesLayer(h, model, derived),
              h.div
                .class('lanes')
                .children(
                  derived.visibleLaneOrder.map((group) =>
                    lane(h, model, derived, frame, group, drag?.translate[group]),
                  ),
                ),
            ),
        ),
      ),
  );
};

export const nodeMenu = (h: H, model: DashboardModel) => {
  const menu = model.nodeMenu;
  if (menu === null) return null;
  return h.div
    .key(`menu:${menu.nodeId}:${menu.x}:${menu.y}`)
    .class('popover', 'context-menu')
    .attrs({ role: 'menu', 'aria-label': `${menu.name} actions` })
    .style({ left: `${menu.x}px`, top: `${menu.y}px` })
    .popover('auto', true)
    .on('toggle', ({ open }) => (open ? undefined : Msg.ClosedNodeMenu()))
    .children(
      h.button
        .class('menu-item')
        .attrs({ type: 'button', role: 'menuitem' })
        .on('click', Msg.ToggledNode({ nodeId: menu.nodeId }))
        .children(icon(h, 'eyeOff', { size: 16 }), `Hide ${menu.name}`),
    );
};

// --- Traces -------------------------------------------------------------------------------------

/** The trace list: rebuilt only when the traces or the selection change, not on every frame. */
export const traceList = (
  h: H,
  completed: ReadonlyArray<TelemetryTrace>,
  active: ReadonlyArray<TelemetryTrace>,
  previewTraceId: string | null,
  selectedTraceId: string | null,
) =>
  completed.length === 0 && active.length === 0
    ? empty(h, 'activity', 'Waiting for spans', 'Completed root spans appear here automatically.')
    : h.div.class('trace-list-content').children(
        active.map((trace) =>
          h.div
            .key(`active:${trace.traceId}`)
            .class('trace-row', 'trace-running')
            .attrs({ 'aria-disabled': 'true', 'data-running-trace-id': trace.traceId })
            .children(
              h.div
                .class('trace-row-text')
                .children(
                  h.div
                    .class('trace-row-title')
                    .children(
                      statusIcon(h, 'running', trace.name, 14),
                      h.span.class('mono', 'truncate').children(trace.name),
                    ),
                  h.div
                    .class('trace-row-meta')
                    .children(
                      separated(h, [
                        `${trace.spans.length} spans so far`,
                        formatClock(trace.startedAt),
                      ]),
                    ),
                ),
            ),
        ),
        completed.map((trace) =>
          h.button
            .key(trace.traceId)
            .class('trace-row', previewTraceId === trace.traceId && 'current')
            .attrs({
              type: 'button',
              'aria-current': selectedTraceId === trace.traceId ? 'true' : undefined,
              'aria-keyshortcuts': 'ArrowUp ArrowDown Enter',
              'data-trace-id': trace.traceId,
            })
            .on('click', Msg.ClickedTrace({ traceId: trace.traceId }))
            .on('pointerenter', ({ pointerType }) =>
              pointerType === 'touch' ? undefined : Msg.EnteredTrace({ traceId: trace.traceId }),
            )
            .on('pointerleave', Msg.LeftTrace({ traceId: trace.traceId }))
            .on('focus', Msg.EnteredTrace({ traceId: trace.traceId }))
            .on('blur', Msg.LeftTrace({ traceId: trace.traceId }))
            .on(
              'keydown',
              ({ key }) => {
                if (key === 'ArrowDown') return Msg.MovedTraceFocus({ direction: 1 });
                if (key === 'ArrowUp') return Msg.MovedTraceFocus({ direction: -1 });
                if (key === 'Enter' || key === ' ')
                  return Msg.ClickedTrace({ traceId: trace.traceId });
                return undefined;
              },
              { preventDefault: true },
            )
            .children(
              h.div
                .class('trace-row-text')
                .children(
                  h.div
                    .class('trace-row-title')
                    .children(
                      statusIcon(
                        h,
                        trace.status === 'failure' ? 'failure' : 'success',
                        trace.name,
                        14,
                      ),
                      h.span.class('mono', 'truncate', 'trace-name').children(trace.name),
                    ),
                  h.div
                    .class('trace-row-meta')
                    .children(
                      h.span
                        .class('duration-pill', 'mono', `tone-${durationToneOf(trace.durationMs)}`)
                        .children(formatDuration(trace.durationMs)),
                      separated(h, traceMeta(trace).slice(1)),
                      trace.status === 'failure' &&
                        h.span
                          .class('badge', 'outline', 'mono', 'failure-tag')
                          .children(failureLabelOf(errorOriginOf(trace)?.failure) ?? 'Failed'),
                    ),
                ),
              icon(h, 'play', { size: 14, className: 'muted' }),
            ),
        ),
      );

/** The traces filter: `duration>=500ms status:error …`, each clause a chip, each typo a warning. */
const traceFilterBar = (h: H, model: DashboardModel, derived: Derived) => {
  const { clauses, warnings } = derived.traceFilter;
  const chips = [
    ...clauses.map((clause) => ({ index: clause.index, label: clause.label, warning: undefined })),
    ...warnings.map((warning) => ({
      index: warning.index,
      label: warning.raw,
      warning: warning.reason,
    })),
  ].toSorted((left, right) => left.index - right.index);
  return h.div.class('trace-filter').children(
    h.input
      .class('trace-filter-input', 'mono')
      .attrs({
        type: 'search',
        placeholder: 'Filter: duration>=500ms status:error span~Orders',
        'aria-label': 'Filter traces',
        spellcheck: 'false',
        autocomplete: 'off',
        title:
          'Clauses, all of which must hold: duration>=500ms · status:error|ok|running · error:OrderNotFound · span~Orders · name:"GET /" · http.route=/orders/:id · a word',
        'data-trace-filter': '',
      })
      .value(model.traceFilter)
      .on('input', ({ value }) => Msg.ChangedTraceFilter({ text: value })),
    chips.length > 0 &&
      h.div.class('trace-filter-chips').children(
        chips.map((chip) =>
          h.span
            .key(`chip:${chip.index}`)
            .class('filter-chip', chip.warning !== undefined && 'warning')
            .attrs({
              title: chip.warning ?? undefined,
              'data-filter-chip': chip.warning === undefined ? 'clause' : 'warning',
            })
            .children(
              chip.warning !== undefined && icon(h, 'circleX', { size: 12 }),
              h.span.class('mono').children(chip.label),
              h.button
                .class('filter-chip-remove')
                .attrs({ type: 'button', 'aria-label': `Remove ${chip.label}` })
                .on('click', Msg.RemovedTraceFilterToken({ index: chip.index }))
                .children(icon(h, 'x', { size: 10 })),
            ),
        ),
        clauses.length > 0 &&
          h.span
            .class('muted', 'small', 'tabular')
            .attr('data-filter-count', '')
            .children(`${derived.filteredTraces.length} of ${model.completedTraces.length}`),
      ),
  );
};

export const tracesPanel = (h: H, model: DashboardModel, derived: Derived) => {
  const selectedSpan =
    derived.trace?.spans.find((span) => span.spanId === model.replay.selectedSpanId) ?? null;
  return h.aside.class('panel', 'traces-panel').children(
    h.div
      .class('panel-header')
      .children(
        h.h2.class('panel-title').children('Root spans'),
        h.div
          .class('panel-badges')
          .children(
            derived.capturedLogCount > 0 && badge(h, 'outline', `${derived.capturedLogCount} logs`),
            badge(h, 'secondary', String(model.completedTraces.length)),
          ),
      ),
    traceFilterBar(h, model, derived),
    h.div
      .class('trace-list')
      .children(
        h.lazy(
          traceList,
          derived.filteredTraces,
          model.activeTraces,
          derived.trace?.traceId ?? null,
          model.replay.selectedTraceId,
        ),
      ),
    selectedSpan &&
      h.div
        .class('span-details')
        .attr('data-selected-span', selectedSpan.spanId)
        .children(
          h.div
            .class('span-details-row')
            .children(
              h.span.class('mono', 'strong', 'truncate').children(selectedSpan.name),
              badge(
                h,
                selectedSpan.status === 'failure' ? 'destructive' : 'outline',
                selectedSpan.status ?? 'running',
              ),
            ),
          h.div
            .class('span-details-row', 'muted')
            .children(
              h.span.children('Duration'),
              h.span.class('mono').children(formatDuration(selectedSpan.durationMs ?? 0)),
            ),
          h.div
            .class('span-details-row', 'muted')
            .children(h.span.children('Kind'), h.span.children(selectedSpan.kind)),
          Object.keys(selectedSpan.attributes).length > 0 &&
            h.details
              .class('span-attributes')
              .children(
                h.summary.children(`${Object.keys(selectedSpan.attributes).length} attributes`),
                h.dl.children(
                  Object.entries(selectedSpan.attributes).flatMap(([name, value]) => [
                    h.dt.key(`dt:${name}`).class('mono').children(name),
                    h.dd.key(`dd:${name}`).class('mono').children(String(value)),
                  ]),
                ),
              ),
        ),
  );
};

// --- Page states and layout ---------------------------------------------------------------------

export const loading = (h: H) =>
  h.div
    .class('state-loading')
    .attr('aria-busy', 'true')
    .children(h.div.class('skeleton'), h.div.class('skeleton'));

export const unavailable = (h: H, reason: string | null) =>
  h.div
    .class('state-unavailable')
    .children(
      empty(
        h,
        'activity',
        'Telemetry viewer unavailable',
        `The dashboard could not read the span history from this server${reason === null ? '' : ` (${reason})`}. It keeps trying.`,
      ),
    );

export const splitter = (h: H, axis: 'x' | 'y', model: DashboardModel) => {
  const value = axis === 'x' ? model.split.x : model.split.y;
  const [less, more] = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
  const resized = (next: number) =>
    axis === 'x'
      ? Msg.ResizedPanels({ x: next, y: null })
      : Msg.ResizedPanels({ x: null, y: next });
  return h.div
    .class('splitter', `splitter-${axis}`)
    .attrs({
      role: 'separator',
      tabindex: '0',
      'aria-orientation': axis === 'x' ? 'vertical' : 'horizontal',
      'aria-valuenow': value.toFixed(0),
      'aria-valuemin': '0',
      'aria-valuemax': '100',
      'aria-label': axis === 'x' ? 'Resize the trace list' : 'Resize the span list',
    })
    .onMount(Splitter({ axis }).pipe(Mount.map(resized)))
    .on(
      'keydown',
      ({ key }) =>
        key === less ? resized(value - 2) : key === more ? resized(value + 2) : undefined,
      { preventDefault: true },
    );
};
