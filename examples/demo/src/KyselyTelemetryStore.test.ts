import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { LiveTelemetry } from '@slayers/effect-debug';
import { Effect } from 'effect';
import { afterAll, describe, expect, it } from 'vitest';
import * as KyselyTelemetryStore from './KyselyTelemetryStore.ts';

const dataDir = mkdtempSync(path.join(tmpdir(), 'slayers-telemetry-'));
afterAll(() => rmSync(dataDir, { recursive: true, force: true }));

/** One run of an app: its own runtime, opening and closing the database. */
const run = <A, E>(program: Effect.Effect<A, E, LiveTelemetry.LiveTelemetry>) =>
  program.pipe(
    Effect.provide(
      LiveTelemetry.makeLiveTelemetryLayer(
        KyselyTelemetryStore.layer({ dataDir, keep: '1 day', traces: 50 }),
      ),
    ),
    Effect.runPromise,
  );

describe('KyselyTelemetryStore', () => {
  it('keeps the traces in the database: a later run of the app still shows them', async () => {
    await run(
      Effect.gen(function* () {
        yield* Effect.logInfo('loading order').pipe(
          Effect.andThen(Effect.void.pipe(Effect.withSpan('Orders.load'))),
          Effect.withSpan('Orders.get'),
        );
        // A log outside any span: an error printed in the console.
        yield* Effect.logError('worker lost its connection');
        // The dashboard polling itself: discarded, never written.
        yield* Effect.annotateCurrentSpan('effect_debug.dashboard', true).pipe(
          Effect.withSpan('GET /_debug/telemetry'),
        );
      }),
    );

    // A new runtime, as after a restart: nothing in memory, only the database.
    const snapshot = await run(Effect.flatMap(LiveTelemetry.LiveTelemetry, (t) => t.snapshot));

    expect(snapshot.completedTraces.map((trace) => trace.name)).toEqual(['Orders.get']);
    const [trace] = snapshot.completedTraces;
    expect(trace?.spans.map((span) => span.name)).toEqual(['Orders.get', 'Orders.load']);
    expect(trace?.spans[0]?.logs.map((log) => log.message)).toEqual(['loading order']);
    expect(snapshot.calls).toEqual([{ from: 'Orders.get', to: 'Orders.load', calls: 1 }]);
    expect(snapshot.logs.map((log) => [log.message, log.traceId === undefined])).toEqual([
      ['loading order', false],
      ['worker lost its connection', true],
    ]);
    // The MCP server does not warn about restarts: this store keeps everything.
    expect(await run(Effect.map(LiveTelemetry.LiveTelemetry, (t) => t.persistent))).toBe(true);
  });
});
