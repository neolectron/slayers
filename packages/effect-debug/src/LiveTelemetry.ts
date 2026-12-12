import { Effect, Layer } from 'effect';
import { addDashboardRoutes } from './dashboard/server.ts';
import { captureInto } from './internal/capture.ts';
import { LiveTelemetry } from './internal/liveTelemetryService.ts';
import { followTailSampling } from './internal/tailSampling.ts';
import { memory, TelemetryStore } from './TelemetryStore.ts';

export { LiveTelemetry };

export type {
  LiveTelemetryCall,
  LiveTelemetryEvent,
  LiveTelemetryLog,
  LiveTelemetryOperation,
  LiveTelemetrySnapshot,
  LiveTelemetrySpan,
  LiveTelemetryTrace,
} from './internal/liveTelemetryService.ts';

/**
 * Records every span, log and span event of the runtime into the `TelemetryStore` you provide, and
 * reads it back for the dashboard (`LiveTelemetry`). The spans come from the same capture as the
 * terminal trees of `PrettyLogger`, shortened to `EFFECT_DEBUG_VALUE_LENGTH_LIMIT` characters and
 * `EFFECT_DEBUG_ATTRIBUTE_LIMIT` attributes per span before the store sees them.
 *
 * Under `@slayers/tail-sampling`, a trace it drops is forgotten when its root span ends: the store
 * keeps the traces your exporter keeps.
 */
export const makeLiveTelemetryLayer = <E, R>(store: Layer.Layer<TelemetryStore, E, R>) =>
  Layer.merge(
    captureInto(
      Effect.map(Effect.service(TelemetryStore), (telemetryStore) =>
        followTailSampling(telemetryStore.record),
      ),
    ),
    Layer.effect(
      LiveTelemetry,
      Effect.map(Effect.service(TelemetryStore), (telemetryStore) => ({
        snapshot: telemetryStore.snapshot,
      })),
    ),
  ).pipe(Layer.provide(store));

/** `makeLiveTelemetryLayer(TelemetryStore.memory)`: everything kept in memory. */
export const LiveTelemetryLayer = makeLiveTelemetryLayer(memory);

export interface LiveTelemetryHttpOptions {
  /** Where the dashboard is served; its JSON snapshot is at `${path}/api/snapshot.json`. */
  readonly path?: `/${string}`;
}

/**
 * Adds the live telemetry dashboard (`path`, default `/_debug/telemetry`) to the `HttpRouter`: the
 * page, its modules (the dashboard's own and `effect`'s, from the installed
 * copy), its read-only JSON snapshot (`${path}/api/snapshot.json`) and the static service graph
 * (`${path}/api/service-graph.json`, from the file `EFFECT_DEBUG_SERVICE_GRAPH`, or `null`).
 * Requires `LiveTelemetry`, `FileSystem` and `Path`.
 */
export const makeLiveTelemetryHttpLayer = ({
  path = '/_debug/telemetry',
}: LiveTelemetryHttpOptions = {}) => Layer.effectDiscard(addDashboardRoutes({ path }));

/** `makeLiveTelemetryHttpLayer()`: the dashboard at `/_debug/telemetry`. */
export const LiveTelemetryHttpLayer = makeLiveTelemetryHttpLayer();
