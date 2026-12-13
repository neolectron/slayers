/**
 * What the MCP tools answer, from snapshots the real capture records: a program runs under
 * `LiveTelemetryLayer`, and the query functions read what it kept.
 */
import { ConfigProvider, Data, Effect, Layer } from 'effect';
import { describe, expect, it } from 'vitest';
import { LiveTelemetry, LiveTelemetryLayer } from '../LiveTelemetry.ts';
import {
  errorDetail,
  errorGroups,
  findErrors,
  overview,
  parseSince,
  renderTrace,
  searchLogs,
  searchTraces,
  tracesOf,
} from './query.ts';

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{}> {}

const TestLayer = LiveTelemetryLayer.pipe(
  Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
);

/** Runs `program`, then reads the snapshot it left. */
const snapshotAfter = <E>(program: Effect.Effect<unknown, E>) =>
  Effect.gen(function* () {
    yield* Effect.exit(program);
    return yield* (yield* LiveTelemetry).snapshot;
  }).pipe(Effect.provide(TestLayer), Effect.runPromise);

const page = { limit: 20, offset: 0 };

// A request that fails (unhandled), one that catches an expected error (handled), one that dies.
const unhandled = new OrderNotFound().pipe(
  Effect.withSpan('Orders.load'),
  Effect.withSpan('GET /orders/1'),
  Effect.exit,
);
const handled = new OrderNotFound().pipe(
  Effect.withSpan('Orders.load'),
  Effect.catchTag('OrderNotFound', () => Effect.logWarning('order missing: 404')),
  Effect.withSpan('GET /orders/2'),
);
const defect = Effect.die(new Error('disk on fire')).pipe(
  Effect.withSpan('Files.write'),
  Effect.withSpan('POST /upload'),
  Effect.exit,
);
const slow = Effect.sleep('150 millis').pipe(Effect.withSpan('Reports.build'));

describe('parseSince', () => {
  it('reads 30s, 15m, 6h, 7d, and nothing else', () => {
    expect([parseSince('30s'), parseSince('15m'), parseSince('6h'), parseSince('7d')]).toEqual([
      30_000, 900_000, 21_600_000, 604_800_000,
    ]);
    expect([parseSince('1w'), parseSince('soon'), parseSince(undefined)]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });
});

describe('searchTraces', () => {
  it('filters by status, span name, error tag, duration and text, and pages', async () => {
    const snapshot = await snapshotAfter(Effect.all([unhandled, handled, defect, slow]));
    const now = Date.now();
    const names = (filter: Parameters<typeof searchTraces>[1]) =>
      [...searchTraces(snapshot, filter, page, now).matchAll(/ · ([A-Z][^·]+?) · \d+ spans/g)]
        .map((match) => match[1])
        .toSorted();

    expect(names({ status: 'failure' })).toEqual(['GET /orders/1', 'POST /upload']);
    expect(names({ error_tag: 'OrderNotFound' })).toEqual(['GET /orders/1', 'GET /orders/2']);
    expect(names({ span_name: 'files' })).toEqual(['POST /upload']);
    expect(names({ min_duration_ms: 100 })).toEqual(['Reports.build']);
    expect(names({ text: 'disk on fire' })).toEqual(['POST /upload']);
    // A caught error says so: it is not what ended the trace.
    expect(searchTraces(snapshot, { span_name: '/orders/2' }, page, now)).toContain(
      'handled error in Orders.load: OrderNotFound',
    );

    const first = searchTraces(snapshot, {}, { limit: 3, offset: 0 }, now);
    expect(first).toContain('4 traces, newest first (showing 1-3)');
    expect(first).toContain('1 more: offset=3.');
    expect(searchTraces(snapshot, { span_name: 'nothing' }, page, now)).toBe('No traces match.');
  });
});

describe('renderTrace', () => {
  it('prints the cause once, where the failure started, and errors_only keeps the failed path', async () => {
    const snapshot = await snapshotAfter(
      Effect.gen(function* () {
        yield* Effect.void.pipe(Effect.withSpan('Auth.check'));
        return yield* Effect.die(new Error('disk on fire')).pipe(Effect.withSpan('Files.write'));
      }).pipe(
        Effect.tapCause((cause) => Effect.logError('upload failed', cause)),
        Effect.withSpan('POST /upload'),
      ),
    );
    const [trace] = tracesOf(snapshot);
    if (trace === undefined) throw new Error('No trace recorded');

    const tree = renderTrace(trace);
    expect(tree).toMatch(/◇ Files\.write {2}✗ ERROR \[defect\]/);
    expect(tree).toContain('◇ Auth.check  ✓');
    expect(tree.split('disk on fire')).toHaveLength(2);
    expect(tree).toContain('ERROR upload failed (cause: the failure of Files.write, above)');
    // The program's own frame is kept, Node's are not.
    expect(tree).toMatch(/at .*query\.test\.ts/);
    expect(tree).not.toMatch(/at .*node:/);

    const failedPath = renderTrace(trace, { errorsOnly: true });
    expect(failedPath).toContain('Files.write');
    expect(failedPath).not.toContain('Auth.check');

    expect(renderTrace(trace, { maxSpans: 1 })).toContain('… 2 more spans');
  });
});

describe('errors', () => {
  it('groups failures by kind, tag and span, counts the handled ones, and details one', async () => {
    const snapshot = await snapshotAfter(
      Effect.all([unhandled, unhandled, handled, defect, Effect.logError('queue stalled')]),
    );
    const now = Date.now();
    const groups = errorGroups(snapshot, undefined, now);
    expect(
      groups
        .map((group) => [group.kind, group.tag, group.where, group.count, group.handled])
        .toSorted(),
    ).toEqual(
      [
        ['defect', undefined, 'Files.write', 1, 0],
        ['error', 'OrderNotFound', 'Orders.load', 3, 1],
        ['log', undefined, 'outside any span', 1, 0],
      ].toSorted(),
    );
    expect(findErrors(snapshot, undefined, 20, now)).toContain('3× (1 handled)');

    const defectGroup = groups.find((group) => group.kind === 'defect');
    const detail = errorDetail(snapshot, defectGroup?.fingerprint ?? '', now);
    expect(detail).toContain('disk on fire');
    expect(detail).toContain('latest trace, failed spans only:');
    expect(errorDetail(snapshot, 'ffffffff', now)).toContain('No error group ffffffff');

    // The same failure in another run of the program gets the same fingerprint.
    const again = await snapshotAfter(defect);
    expect(errorGroups(again, undefined, Date.now())[0]?.fingerprint).toBe(
      defectGroup?.fingerprint,
    );
  });
});

describe('searchLogs', () => {
  it('finds logs inside and outside spans, by level, text and annotation', async () => {
    const snapshot = await snapshotAfter(
      Effect.gen(function* () {
        yield* Effect.logInfo('started');
        yield* Effect.logWarning('cache cold').pipe(
          Effect.annotateLogs({ region: 'eu' }),
          Effect.withSpan('Cache.warm'),
        );
        yield* Effect.logError('cache gone');
      }),
    );
    const now = Date.now();
    expect(searchLogs(snapshot, { min_level: 'WARN' }, page, now)).toMatch(
      /ERROR cache gone · outside any span[\s\S]*WARN cache cold \{region=eu\} · trace=/,
    );
    expect(
      searchLogs(snapshot, { annotation_key: 'region', annotation_value: 'eu' }, page, now),
    ).toContain('1 logs');
    expect(searchLogs(snapshot, { search: 'STARTED' }, page, now)).toContain('INFO started');
    expect(searchLogs(snapshot, { since: '1s' }, page, now + 60_000)).toBe('No logs match.');
  });
});

describe('overview', () => {
  it('summarises operations and errors, and warns when nothing survives a restart', async () => {
    const snapshot = await snapshotAfter(Effect.all([unhandled, slow]));
    const now = Date.now();
    const text = overview(snapshot, { since: undefined, persistent: false, now });
    expect(text).toContain('2 traces retained: 1 failed, 0 running.');
    expect(text).toMatch(/Orders\.load · internal · 1 · 1 ·/);
    expect(text).toContain('Warning: this telemetry is kept in memory only');
    expect(overview(snapshot, { since: undefined, persistent: true, now })).not.toContain(
      'Warning',
    );
  });
});
