// @effect-diagnostics unstableApiUsage:off -- effect/http and the Node server are unstable in Effect 4.
/**
 * The HTTP server of the debug tools, apart from the app's own: the dashboard and the MCP server
 * add their routes to its router, so they share one port that cannot collide with the app's routes.
 * Both use this same layer value, so a build that holds both starts one server.
 */
import { createServer } from 'node:http';
import { NodeHttpServer } from '@effect/platform-node';
import { Config, Console, Context, Effect, Layer, References, Schema } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';

export class DebugServer extends Context.Service<
  DebugServer,
  {
    /** Where the server listens: `http://127.0.0.1:4242`. */
    readonly url: string;
    readonly router: (typeof HttpRouter.HttpRouter)['Service'];
  }
>()('@slayers/effect-debug/DebugServer') {}

export const defaultPort = 4242;

/**
 * Listens on `EFFECT_DEBUG_PORT` (4242) at `EFFECT_DEBUG_HOST` (127.0.0.1). A port already in use
 * falls back to a free one, logged: a debug tool never stops the app from starting.
 */
export const debugServerLayer: Layer.Layer<DebugServer> = Layer.effect(
  DebugServer,
  Effect.gen(function* () {
    // 0 asks for any free port.
    const port = yield* Config.schema(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 65535 })),
      'EFFECT_DEBUG_PORT',
    ).pipe(Config.withDefault(defaultPort));
    const host = yield* Config.String('EFFECT_DEBUG_HOST').pipe(Config.withDefault('127.0.0.1'));
    const router = yield* HttpRouter.make;
    const listen = (on: number) => NodeHttpServer.make(() => createServer(), { port: on, host });
    const server = yield* listen(port).pipe(
      Effect.catch((error) =>
        port === 0
          ? Effect.fail(error)
          : Effect.logWarning(
              `Effect debug: port ${port} is taken, listening on a free one (set EFFECT_DEBUG_PORT)`,
            ).pipe(Effect.andThen(listen(0))),
      ),
    );
    // Asked per request: the global middleware (MCP Events) is added after the server starts,
    // and `asHttpEffect` only applies the middleware it finds when called.
    yield* server.serve(Effect.suspend(() => router.asHttpEffect()));
    const url = HttpServer.formatAddress(server.address);
    // Printed, not logged: a log would land in the telemetry it serves.
    yield* Console.log(`Effect debug: ${url}`);
    return { url, router };
  }).pipe(
    Effect.orDie,
    Effect.provideService(HttpRouter.RouterConfig, {}),
    // Not traced: the fibers it forks (its requests, the MCP server's) inherit this, so neither the
    // terminal nor the dashboard shows the debug tools' own work.
    Effect.provideService(References.TracerEnabled, false),
  ),
);
