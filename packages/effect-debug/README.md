# @slayers/effect-debug

See what your Effect program did, from the terminal or the browser. Three layers, all driven by
`Config`, all silent outside `NODE_ENV=development` unless noted.

```ts
import { HttpLogger, LiveTelemetry, PrettyLogger } from '@slayers/effect-debug';
```

## `PrettyLogger`: one tree per trace

![Pretty span trees in the terminal](../../docs/pretty-logger.png)

Each trace is buffered until its root span ends, then printed once as a tree: spans with their
duration and outcome, the logs and span events in the order they happened, and the cause of a
failure under the span it failed in. A failed trace goes to stderr.

```ts
Effect.runFork(program.pipe(Effect.provide(PrettyLogger.LoggerLayer)));
```

| Export                              | What it does                                                                     |
| ----------------------------------- | -------------------------------------------------------------------------------- |
| `LoggerLayer`                       | Span trees in development, one JSON line per log elsewhere, and the `LOG_LEVEL`. |
| `DevelopmentLoggerLayer`            | Only the span trees.                                                             |
| `makeDevelopmentLoggerLayer(write)` | The span trees, handed to `write` (a file, a test buffer…) instead of console.   |
| `ProductionLoggerLayer`             | Only the JSON lines, outside development.                                        |
| `LogLevelLayer`                     | `LOG_LEVEL`, defaulting to `Debug` in development and `Info` elsewhere.          |
| `withErrorLogging`                  | Logs a failure's cause before it propagates; ignores interruptions.              |

| Config                       | Default | Effect                                        |
| ---------------------------- | ------- | --------------------------------------------- |
| `EFFECT_SPAN_LOGS`           | `true`  | `false` falls back to Effect's pretty logger. |
| `EFFECT_SPAN_LOG_PATTERN`    | `.`     | Only spans whose name matches appear.         |
| `EFFECT_SPAN_LOG_ATTRIBUTES` | `false` | `true` prints span attributes next to spans.  |
| `EFFECT_SPAN_LOG_DASHBOARD`  | `false` | `true` also prints the dashboard's own polls. |
| `FORCE_COLOR`                |         | `0` disables colors.                          |

## `LiveTelemetry`: a dashboard in the browser

![The live telemetry dashboard](../../docs/live-telemetry.png)

`LiveTelemetryLayer` keeps the running traces and the recently completed ones in memory, bounded
by count, age, entries per trace and value length. `LiveTelemetryHttpLayer` serves a
self-contained page at `/_debug/telemetry` (no build step, no CDN) and its JSON at
`/_debug/telemetry.json`. Its own polling is kept out of the dashboard, and out of the terminal unless
`EFFECT_SPAN_LOG_DASHBOARD=true`.

```ts
const Routes = Layer.mergeAll(MyRoutes, LiveTelemetry.LiveTelemetryHttpLayer);

HttpRouter.serve(Routes).pipe(
  Layer.provide(LiveTelemetry.LiveTelemetryLayer),
  Layer.provide(PrettyLogger.LoggerLayer), // both stack, in either order
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })),
);
```

Read the same data from code with the `LiveTelemetry` service: `telemetry.snapshot()`. Mount the
page elsewhere with `makeLiveTelemetryHttpLayer({ path: '/admin/telemetry' })`.

| Config                             | Default      | Effect                                    |
| ---------------------------------- | ------------ | ----------------------------------------- |
| `EFFECT_LIVE_TELEMETRY`            | `true`       | `false` turns the layer and routes off.   |
| `EFFECT_DEBUG_TRACE_LIMIT`         | `200`        | Completed traces kept.                    |
| `EFFECT_DEBUG_COMPLETED_TRACE_TTL` | `30 minutes` | How long a completed trace is kept.       |
| `EFFECT_DEBUG_ACTIVE_TRACE_LIMIT`  | `1000`       | Running traces tracked.                   |
| `EFFECT_DEBUG_ACTIVE_TRACE_TTL`    | `5 minutes`  | A running trace silent this long is lost. |
| `EFFECT_DEBUG_TRACE_ENTRY_LIMIT`   | `5000`       | Spans, logs and events kept per trace.    |
| `EFFECT_DEBUG_ATTRIBUTE_LIMIT`     | `64`         | Attributes kept per span.                 |
| `EFFECT_DEBUG_VALUE_LENGTH_LIMIT`  | `4000`       | Characters kept per value.                |

## `HttpLogger`: quiet HTTP logs, useful span names

Effect's `HttpMiddleware.logger` logs every request. `httpErrorLogger` logs only 5xx responses
and defects, once, with their cause and path (never the query string), and records
`http.server.request.count` and `http.server.request.duration` for every request but `OPTIONS`
and health probes (`unmeteredPaths` in `makeHttpErrorLogger`). It runs in
every environment.

```ts
HttpRouter.serve(Routes, { disableLogger: true, middleware: HttpLogger.httpErrorLogger });
```

`makeHttpSpanNameGenerator(api)` names server spans after the declared route
(`GET /users/:id`), not the concrete path, so span names stay low-cardinality and carry no ids:

```ts
Layer.succeed(HttpMiddleware.SpanNameGenerator)(HttpLogger.makeHttpSpanNameGenerator(Api));
```
