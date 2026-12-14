import { Effect, Layer } from 'effect';
import { CaptureLayer, captureInto } from './internal/capture.ts';
import { LiveTelemetry } from './internal/liveTelemetryService.ts';
import { followTailSampling } from './internal/tailSampling.ts';
import * as TelemetryEvents from './mcp/events.ts';
import { builds } from './ServiceMap.ts';
import { memory, TelemetryStore } from './TelemetryStore.ts';

export { LiveTelemetry };

export type {
  LiveTelemetryCall,
  LiveTelemetryEvent,
  LiveTelemetryLog,
  LiveTelemetryLogRecord,
  LiveTelemetryOperation,
  LiveTelemetrySnapshot,
  StoredSnapshot,
  LiveTelemetrySpan,
  LiveTelemetryTrace,
} from './internal/liveTelemetryService.ts';

/**
 * Records every span, log and span event of the runtime into the `TelemetryStore` you provide, and
 * reads it back (`LiveTelemetry`) for the dashboard and the MCP server, with the layers
 * `ServiceMap.observe` saw built. The spans come from the same capture as the terminal trees of
 * `PrettyLogger`, shortened to `EFFECT_DEBUG_VALUE_LENGTH_LIMIT` characters and
 * `EFFECT_DEBUG_ATTRIBUTE_LIMIT` attributes per span before the store sees them. The MCP events are
 * read from the capture as it happens, whatever the store.
 *
 * Under `@slayers/tail-sampling`, a trace it drops is forgotten when its root span ends: the store
 * keeps the traces your exporter keeps.
 */
export const makeLiveTelemetryLayer = <E, R>(store: Layer.Layer<TelemetryStore, E, R>) =>
  Layer.mergeAll(
    captureInto(
      Effect.map(Effect.service(TelemetryStore), (telemetryStore) =>
        followTailSampling(telemetryStore.record),
      ),
    ),
    Layer.effect(
      LiveTelemetry,
      Effect.gen(function* () {
        const telemetryStore = yield* TelemetryStore;
        // Read where the layer is built: inside `ServiceMap.observe`, or not.
        const readBuilds = yield* Effect.context<never>().pipe(
          Effect.map((context) => Effect.provideContext(builds, context)),
        );
        return {
          persistent: telemetryStore.persistent,
          snapshot: Effect.all({ stored: telemetryStore.snapshot, layers: readBuilds }).pipe(
            Effect.map(({ stored, layers }) => Object.assign({}, stored, { layers })),
          ),
        };
      }),
    ),
    TelemetryEvents.layer.pipe(Layer.provide(CaptureLayer)),
  ).pipe(Layer.provide(store));

/** `makeLiveTelemetryLayer(TelemetryStore.memory)`: everything kept in memory. */
export const LiveTelemetryLayer = makeLiveTelemetryLayer(memory);
