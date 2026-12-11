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

![The live telemetry dashboard, replaying a request over its service graph](../../docs/live-telemetry.png)

`LiveTelemetryLayer` keeps the running traces and the recently completed ones in memory, bounded
by count, age, entries per trace and value length, and counts every span name it sees (the
runtime service graph). `LiveTelemetryHttpLayer` serves the dashboard at `/_debug/telemetry`.

```ts
const Routes = Layer.mergeAll(MyRoutes, LiveTelemetry.LiveTelemetryHttpLayer);

HttpRouter.serve(Routes).pipe(
  Layer.provide(LiveTelemetry.LiveTelemetryLayer),
  Layer.provide(PrettyLogger.LoggerLayer), // both stack, in either order
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })), // also gives FileSystem and Path
);
```

That's all: the page is an [`effect/ui`](https://effect.website) app served as plain ES modules.
There is no build step, no bundle, no CDN and no other dependency: the browser loads the
dashboard's modules and the `effect` modules they import from your own installed `effect`,
through an import map (about 270 modules, 1.2 MB gzipped, mounted in 0.3 to 0.5 s on localhost,
cached for good after the first visit). Its own requests stay out of the dashboard, and out of the
terminal unless `EFFECT_SPAN_LOG_DASHBOARD=true`.

What it shows:

- **Root spans**, newest first, with the ones still running on top. A new trace replays as it
  completes. Hover or focus one to preview it; click it to replay it.
- **The replay**: play, pause, auto-replay (with a 500 ms countdown between loops), 0.5× to 4×,
  and a scrubber with a mark where each span ends and each log is written. A trace of 50 ms and
  one of 20 s both take 6 to 30 s at 1×.
- **The span waterfall**, indented by depth, with each span's progress during the replay, its
  outcome and, one click away, its logs (annotations and causes included).
- **The service graph**: one lane per kind (use cases, services, repositories, adapters,
  authorization, HTTP, context, infrastructure, other), one node per service or program the trace
  touched, the calls between them as curves that a dot travels along as the replay reaches them,
  and each node's totals since the server started. Nodes that run at the same time share a row.
  Drag a lane by its handle to reorder the lanes; hide a node from its card, its right-click menu
  or its span's eye. Both choices are kept in `localStorage`. Zoom, fit and pan (drag the
  background).
- **Search** (`/`) over services, methods and spans, which also filters the graph.
- **Keyboard**: `J`/`K` previous and next trace, `⇧J`/`⇧K` previous and next span, `Space`
  play or pause, `R` auto-replay, `O` the selected span's logs, `Esc` close, `Ctrl+/` (`⌘/`) the
  list of shortcuts.

It follows the system's light or dark theme and reduced-motion setting: with reduced motion a
replay jumps to its end and nothing shakes or loops. A failed poll keeps the last data on screen
with a "Reconnecting" badge. It plays no sound.

### The service graph

Without anything else, the graph comes from the span names seen at runtime: `Orders.get` is the
method `get` of an `Orders` node in the Services lane (a `…Repository` goes to Repositories, an
`…Adapter` to Adapters), `Policy.*` spans go to Authorization, SQL spans (`kysely.*`, `sql.*`…)
to Infrastructure, other client spans to Adapters and server spans to HTTP, one node per route.

For the real map, generate it from your code with
[`@slayers/effect-debug-graph`](../effect-debug-graph) and point `EFFECT_DEBUG_SERVICE_GRAPH` at
the file. Spans then map to its services, use cases and programs by span name; a span it doesn't
know still gets a node of its own. The dashboard reloads the file every 3 seconds, so
`slayers-effect-graph --watch` keeps it current.

```sh
slayers-effect-graph -p tsconfig.json -o effect-graph.json --watch
EFFECT_DEBUG_SERVICE_GRAPH=effect-graph.json node src/main.ts
```

![The same request, with the service graph from the span names only](../../docs/live-telemetry-runtime-graph.png)

### URLs and data

Mount it elsewhere with `makeLiveTelemetryHttpLayer({ path: '/admin/telemetry' })`. Under the
path:

| URL                       | What                                                                        |
| ------------------------- | --------------------------------------------------------------------------- |
| `/`                       | The page.                                                                   |
| `/api/snapshot.json`      | Running and completed traces, operations and calls: `telemetry.snapshot()`. |
| `/api/service-graph.json` | The file of `EFFECT_DEBUG_SERVICE_GRAPH`, as is, or `null`.                 |
| `/app/*`                  | The dashboard's modules and styles.                                         |
| `/effect@<version>/*`     | `effect`'s own modules, gzipped and cached as immutable.                    |

Read the same data from code with the `LiveTelemetry` service: `telemetry.snapshot()`.

| Config                             | Default      | Effect                                                     |
| ---------------------------------- | ------------ | ---------------------------------------------------------- |
| `EFFECT_LIVE_TELEMETRY`            | `true`       | `false` turns the layer and routes off.                    |
| `EFFECT_DEBUG_SERVICE_GRAPH`       |              | A JSON graph from `@slayers/effect-debug-graph` to draw.   |
| `EFFECT_DEBUG_TRACE_LIMIT`         | `200`        | Completed traces kept.                                     |
| `EFFECT_DEBUG_COMPLETED_TRACE_TTL` | `30 minutes` | How long a completed trace is kept.                        |
| `EFFECT_DEBUG_ACTIVE_TRACE_LIMIT`  | `1000`       | Running traces tracked.                                    |
| `EFFECT_DEBUG_ACTIVE_TRACE_TTL`    | `5 minutes`  | A running trace silent this long is lost.                  |
| `EFFECT_DEBUG_TRACE_ENTRY_LIMIT`   | `5000`       | Spans, logs and events kept per trace.                     |
| `EFFECT_DEBUG_ATTRIBUTE_LIMIT`     | `64`         | Attributes kept per span.                                  |
| `EFFECT_DEBUG_VALUE_LENGTH_LIMIT`  | `4000`       | Characters kept per value.                                 |
| `EFFECT_DEBUG_OPERATION_LIMIT`     | `1000`       | Span names counted for the runtime graph (4× that, calls). |

The page needs a recent browser (it uses an import map, `popover`, CSS anchor positioning and
`zoom`); its tests run it in Chrome.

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
