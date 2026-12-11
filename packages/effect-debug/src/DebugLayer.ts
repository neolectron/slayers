import { Layer } from 'effect';
import { LiveTelemetryLayer } from './LiveTelemetry.ts';
import { PrettyLoggerLayer } from './PrettyLogger.ts';

/**
 * The span trees in the terminal and the dashboard's data, together. Both replace the tracer, so
 * side by side in `Layer.mergeAll` only one of them would see the spans: this stacks them.
 */
export const DebugLayer = LiveTelemetryLayer.pipe(Layer.provideMerge(PrettyLoggerLayer));
