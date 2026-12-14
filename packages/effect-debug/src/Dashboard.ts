/**
 * The live telemetry dashboard in one layer: it records the runtime's spans and logs, and serves
 * the page and its data on the debug server, a port of its own (`EFFECT_DEBUG_PORT`, 4242), apart
 * from the app's routes.
 */
import { NodeServices } from '@effect/platform-node';
import { Layer } from 'effect';
import { addDashboardRoutes } from './dashboard/server.ts';
import { DebugServer, debugServerLayer } from './internal/debugServer.ts';
import { makeLiveTelemetryLayer } from './LiveTelemetry.ts';
import { memory, type TelemetryStore } from './TelemetryStore.ts';

export { LiveTelemetry } from './LiveTelemetry.ts';
export type { LiveTelemetrySnapshot } from './LiveTelemetry.ts';

/** The debug server the dashboard is served on: its `url`. */
export { DebugServer as Server };

/**
 * Records into `store`, and serves the dashboard at the root of the debug server: the page, its
 * modules (its own and `effect`'s, from the installed copy), its JSON snapshot (`/api/snapshot.json`)
 * and the static service graph (`/api/service-graph.json`, from the file `EFFECT_DEBUG_SERVICE_GRAPH`
 * written by `slayers-effect-graph`, or `null`).
 */
export const make = <E, R>(store: Layer.Layer<TelemetryStore, E, R>) =>
  Layer.effectDiscard(addDashboardRoutes).pipe(
    Layer.provideMerge(debugServerLayer),
    Layer.provide(NodeServices.layer),
    Layer.provideMerge(makeLiveTelemetryLayer(store)),
  );

/** `make(TelemetryStore.memory)`: the dashboard's data kept in memory. */
export const layer = make(memory);
