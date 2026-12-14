import { Layer } from 'effect';
import * as Dashboard from './Dashboard.ts';
import * as Mcp from './Mcp.ts';
import { PrettyLoggerLayer } from './PrettyLogger.ts';
import { memory, type TelemetryStore } from './TelemetryStore.ts';

/**
 * Every debug tool: the span trees in the terminal, the dashboard recording into `store`, and the
 * MCP server, both on the debug server. They read the same captured spans and logs. Each is a layer
 * of its own: `PrettyLogger.PrettyLoggerLayer`, `Dashboard.make(store)`, `Mcp.layer`.
 */
export const makeDebugLayer = <E, R>(store: Layer.Layer<TelemetryStore, E, R>) =>
  Mcp.layer.pipe(Layer.provideMerge(Dashboard.make(store)), Layer.provideMerge(PrettyLoggerLayer));

/** `makeDebugLayer(TelemetryStore.memory)`: the dashboard's data kept in memory. */
export const DebugLayer = makeDebugLayer(memory);
