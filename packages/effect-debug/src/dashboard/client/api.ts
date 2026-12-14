/** The dashboard's two endpoints, decoded with Schema: what the browser trusts is what it checked. */
import * as Context from 'effect/Context';
import * as Data from 'effect/Data';
import * as Effect from 'effect/Effect';
import * as Layer from 'effect/Layer';
import * as Schema from 'effect/Schema';
import type { StaticGraph, TelemetrySnapshot } from './telemetry.ts';

const Status = Schema.Literals(['success', 'failure']);

const Log = Schema.Struct({
  id: Schema.String,
  timestamp: Schema.Finite,
  level: Schema.String,
  message: Schema.String,
  cause: Schema.optionalKey(Schema.String),
  annotations: Schema.Record(Schema.String, Schema.String),
});

const Span = Schema.Struct({
  phase: Schema.Literals(['start', 'end']),
  name: Schema.String,
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optionalKey(Schema.String),
  kind: Schema.String,
  attributes: Schema.Record(
    Schema.String,
    Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]),
  ),
  durationMs: Schema.optionalKey(Schema.Finite),
  status: Schema.optionalKey(Status),
  failure: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(['error', 'defect', 'interruption']),
      tag: Schema.optionalKey(Schema.String),
      cause: Schema.optionalKey(Schema.String),
    }),
  ),
  startedAt: Schema.Finite,
  endedAt: Schema.optionalKey(Schema.Finite),
  logs: Schema.optionalKey(Schema.Array(Log)),
});

const Trace = Schema.Struct({
  traceId: Schema.String,
  rootSpanId: Schema.String,
  name: Schema.String,
  status: Schema.Literals(['running', 'success', 'failure']),
  startedAt: Schema.Finite,
  endedAt: Schema.Finite,
  durationMs: Schema.Finite,
  spans: Schema.Array(Span),
});

const Snapshot = Schema.Struct({
  activeTraces: Schema.Array(Trace),
  completedTraces: Schema.Array(Trace),
  operations: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      kind: Schema.String,
      calls: Schema.Finite,
      failures: Schema.Finite,
      totalDurationMs: Schema.Finite,
      lastSeenAt: Schema.Finite,
    }),
  ),
  calls: Schema.Array(
    Schema.Struct({ from: Schema.String, to: Schema.String, calls: Schema.Finite }),
  ),
  layers: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      parent: Schema.NullOr(Schema.Finite),
      provides: Schema.Array(Schema.String),
      requires: Schema.Array(Schema.String),
      context: Schema.Array(Schema.String),
      startedAt: Schema.Finite,
      durationMs: Schema.NullOr(Schema.Finite),
      status: Schema.Literals(['running', 'success', 'failure']),
    }),
  ),
});

/** Version 2 of the `slayers-effect-graph` file: the fields the dashboard reads. */
const Graph = Schema.Struct({
  version: Schema.Literal(2),
  services: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      name: Schema.String,
      requires: Schema.Array(Schema.String),
      methods: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          spanName: Schema.NullOr(Schema.String),
          calls: Schema.Array(Schema.String),
        }),
      ),
    }),
  ),
  programs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      spanName: Schema.NullOr(Schema.String),
      file: Schema.String,
      calls: Schema.Array(Schema.String),
    }),
  ),
});

const decodeSnapshot = Schema.decodeUnknownEffect(Snapshot);
const decodeGraph = Schema.decodeUnknownEffect(Schema.NullOr(Graph));

export class ApiError extends Data.TaggedError('ApiError')<{ readonly reason: string }> {}

const parse = (text: string) =>
  Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: () => new ApiError({ reason: 'The server answered something other than JSON' }),
  });
const invalid = (what: string) => () => new ApiError({ reason: `Unexpected ${what}` });

/** The static graph as the server sent it: its text tells a changed file from an unchanged one. */
export interface ServiceGraph {
  readonly text: string;
  readonly graph: StaticGraph | null;
}

export class TelemetryApi extends Context.Service<
  TelemetryApi,
  {
    readonly snapshot: Effect.Effect<TelemetrySnapshot, ApiError>;
    readonly serviceGraph: Effect.Effect<ServiceGraph, ApiError>;
  }
>()('@slayers/effect-debug/dashboard/TelemetryApi') {
  /** `base` is the dashboard's own URL, with a trailing slash. */
  static readonly layer = (base: string) => {
    const getText = (path: string) =>
      Effect.tryPromise({
        try: async (signal) => {
          const response = await fetch(new URL(path, base), { cache: 'no-store', signal });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return await response.text();
        },
        catch: (error) =>
          new ApiError({ reason: error instanceof Error ? error.message : String(error) }),
      });
    return Layer.succeed(TelemetryApi)({
      snapshot: getText('api/snapshot.json').pipe(
        Effect.flatMap(parse),
        Effect.flatMap((json) =>
          decodeSnapshot(json).pipe(Effect.mapError(invalid('telemetry snapshot'))),
        ),
      ),
      serviceGraph: getText('api/service-graph.json').pipe(
        Effect.flatMap((text) =>
          parse(text).pipe(
            Effect.flatMap((json) =>
              decodeGraph(json).pipe(Effect.mapError(invalid('service graph file'))),
            ),
            Effect.map((graph) => ({ text, graph })),
          ),
        ),
      ),
    });
  };
}
