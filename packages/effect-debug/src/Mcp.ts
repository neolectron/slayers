/**
 * The dashboard's data for agents: an MCP server at `/mcp` on the debug server (Streamable HTTP),
 * with tools that search the traces, logs, errors and metrics, and MCP Events that wake an agent
 * when the program fails (see `mcp/server.ts`). Its data comes from `LiveTelemetry` and
 * `TelemetryEvents`, which `Dashboard.layer` provides.
 */
// @effect-diagnostics unstableApiUsage:off -- effect/ai and effect/http are unstable in Effect 4.
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/http';
import { DebugServer, debugServerLayer } from './internal/debugServer.ts';
import type { LiveTelemetry } from './internal/liveTelemetryService.ts';
import type { TelemetryEvents } from './mcp/events.ts';
import { makeMcpLayer } from './mcp/server.ts';

export { DebugToolkit, instructions } from './mcp/server.ts';

/** The debug server's router, for `McpServer.layerHttp` and the events middleware. */
const debugRouter = Layer.effect(
  HttpRouter.HttpRouter,
  Effect.map(DebugServer, (server) => server.router),
);

/** The MCP server at `/mcp` on the debug server. Requires what `Dashboard.layer` provides. */
export const layer: Layer.Layer<never, never, LiveTelemetry | TelemetryEvents> = makeMcpLayer(
  '/mcp',
).pipe(
  Layer.provide(debugRouter),
  Layer.provide(debugServerLayer),
  Layer.orDie,
  // Its own services (McpServer, request markers) stay inside, in the same build: a nested
  // `Layer.build` would fork the memo map, and could start a second debug server.
  (mcp) => Layer.provide(Layer.empty, mcp),
);
