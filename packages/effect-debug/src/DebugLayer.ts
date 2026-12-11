import { Layer } from 'effect';
import { makeLiveTelemetryLayer } from './LiveTelemetry.ts';
import { PrettyLoggerLayer } from './PrettyLogger.ts';
import { memory, type TelemetryStore } from './TelemetryStore.ts';

/**
 * The span trees in the terminal and the dashboard's data, recorded into `store`. Both replace the
 * tracer, so side by side in `Layer.mergeAll` only one of them would see the spans: this stacks
 * them.
 */
export const makeDebugLayer = <E, R>(store: Layer.Layer<TelemetryStore, E, R>) =>
  makeLiveTelemetryLayer(store).pipe(Layer.provideMerge(PrettyLoggerLayer));

/** `makeDebugLayer(TelemetryStore.memory)`: the dashboard's data kept in memory. */
export const DebugLayer = makeDebugLayer(memory);
