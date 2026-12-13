# @slayers/effect-debug

See what your Effect program did, from the terminal or the browser. Each layer does what its name
says as soon as you provide it, whatever the environment: none of them reads `NODE_ENV`. Choose
which ones run where yourself ([see below](#choosing-by-environment)). Their tuning is read with
`Config`.

```ts
import { DebugLayer, HttpLogger, LiveTelemetry, PrettyLogger } from '@slayers/effect-debug';

// The whole program: span trees in the terminal and the dashboard's data.
Layer.launch(HttpLive).pipe(Effect.provide(DebugLayer), NodeRuntime.runMain);
```

`DebugLayer` is `PrettyLoggerLayer` and `LiveTelemetryLayer` together. Provide either one alone
when you only want that one; together, in any order or side by side in `Layer.mergeAll`, they share
one capture: a single tracer and logger that turn each span, span event and log into an entry,
which the terminal renders and the dashboard stores. Both show the same traces, with the same
values, and the dashboard's own requests are left out of both.

The capture decorates the tracer you already have (Effect's `Otlp`…), which still gets every span
and the logs as span events. The settings it shares:

| Config                            | Default | Effect                                                     |
| --------------------------------- | ------- | ---------------------------------------------------------- |
| `EFFECT_DEBUG_ATTRIBUTE_LIMIT`    | `64`    | Attributes kept per span.                                  |
| `EFFECT_DEBUG_VALUE_LENGTH_LIMIT` | `4000`  | Characters kept per value.                                 |
| `EFFECT_DEBUG_DASHBOARD_TRACES`   | `false` | `true` keeps the dashboard's own requests, in both places. |

## `PrettyLogger`: one tree per trace

![Pretty span trees in the terminal](../../docs/pretty-logger.png)

Each trace is buffered until its root span ends, then printed once as a tree: spans with their
duration and outcome, the logs and span events in the order they happened, and the cause of a
failure under the span it failed in. A failed trace goes to stderr. A trace still running after
`EFFECT_DEBUG_TERMINAL_FLUSH` (a worker loop under one span) prints what it has so far, then what
is new each time: the buffer only holds what has not been printed.

```ts
Effect.runFork(program.pipe(Effect.provide(PrettyLogger.PrettyLoggerLayer)));
```

| Export                         | What it does                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------ |
| `PrettyLoggerLayer`            | Replaces Effect's console logger with the span trees.                          |
| `makePrettyLoggerLayer(write)` | The span trees, handed to `write` (a file, a test buffer…) instead of console. |
| `LogLevelLayer`                | The minimum log level from `LOG_LEVEL`, `Info` when unset.                     |
| `withErrorLogging`             | Logs a failure's cause before it propagates; ignores interruptions.            |

`PrettyLoggerLayer` keeps the other loggers you installed (an OpenTelemetry exporter…). For JSON
lines, use Effect's own `Logger.layer([Logger.consoleJson])`.

| Config                             | Default     | Effect                                                                      |
| ---------------------------------- | ----------- | --------------------------------------------------------------------------- |
| `EFFECT_DEBUG_TERMINAL_PATTERN`    | `.`         | Only spans whose name matches appear.                                       |
| `EFFECT_DEBUG_TERMINAL_ATTRIBUTES` | `false`     | `true` prints span attributes next to spans.                                |
| `EFFECT_DEBUG_TERMINAL_FLUSH`      | `5 seconds` | A trace running this long prints what it has so far, then again as it goes. |
| `FORCE_COLOR`                      |             | `0` disables colors.                                                        |

### Choosing by environment

Trees on your machine, JSON lines in production, decided by your own `NODE_ENV`:

```ts
const LoggerLayer = Layer.unwrap(
  Config.String('NODE_ENV').pipe(
    Config.withDefault('development'),
    Effect.map((env) =>
      env === 'development' ? PrettyLogger.PrettyLoggerLayer : Logger.layer([Logger.consoleJson]),
    ),
  ),
);
```

The same goes for the dashboard: provide `LiveTelemetryLayer` and `LiveTelemetryHttpLayer` only
where you want them (`Layer.empty` elsewhere).

## `LiveTelemetry`: a dashboard in the browser

![The live telemetry dashboard, replaying a request over its service graph](../../docs/live-telemetry.png)

`LiveTelemetryLayer` keeps the running traces and the recently completed ones in memory, bounded
by count, age, entries per trace and value length, and counts every span name it sees (the
runtime service graph). `LiveTelemetryHttpLayer` serves the dashboard at `/_debug/telemetry`.

```ts
// The HTTP server gets the routes,
const Routes = Layer.mergeAll(MyRoutes, LiveTelemetry.LiveTelemetryHttpLayer);
// or at another URL: LiveTelemetry.makeLiveTelemetryHttpLayer({ path: '/admin/telemetry' })
// and the whole program the data they read.
Layer.launch(HttpRouter.serve(Routes)).pipe(Effect.provide(DebugLayer), NodeRuntime.runMain);
```

The routes read files from your installed `effect` with `FileSystem` and `Path`, which a platform
server layer such as `NodeHttpServer.layer` already provides.

That's all: the page is an [`effect/ui`](https://effect.website) app served as plain ES modules.
There is no build step, no bundle, no CDN and no other dependency: the browser loads the
dashboard's modules and the `effect` modules they import from your own installed `effect`,
through an import map (about 270 modules, 1.2 MB gzipped, mounted in 0.3 to 0.5 s on localhost,
cached for good after the first visit). Its own requests stay out of the dashboard, and out of the
terminal, unless `EFFECT_DEBUG_DASHBOARD_TRACES=true`.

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

For the real map, generate it from your code with the `slayers-effect-graph` command this
package ships, and point `EFFECT_DEBUG_SERVICE_GRAPH` at the file. Spans then map to its services,
use cases and programs by span name; a span it doesn't know still gets a node of its own. The
dashboard reloads the file every 3 seconds, so `--watch` keeps it current.

```sh
pnpm add -D typescript@7.0.2 @effect/platform-node   # the command's two optional peers
slayers-effect-graph -p tsconfig.json -o effect-graph.json --watch
EFFECT_DEBUG_SERVICE_GRAPH=effect-graph.json node src/main.ts
```

The command reads your project without running it, with TypeScript 7's own API
(`typescript/unstable/sync`, which starts a `tsgo` process), and is an `effect/cli` program run by
`@effect/platform-node`. Both are optional peers, only needed for the command: the layers never
load them. Because that TypeScript API is unstable, the peer is pinned to `7.0.2`.

| Option                  | Meaning                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `-p, --project <file>`  | The `tsconfig.json` to analyze. Its files are the input. Default `./tsconfig.json`.                                      |
| `-o, --out <file>`      | Where to write. Default: standard output.                                                                                |
| `-f, --format <format>` | `json` (default), `mermaid` (a class diagram of the services) or `layers` (a flowchart of the Layer roots).              |
| `-r, --root <dir>`      | Analyze only files under `<dir>`. Its subdirectories are the domains. Default: the deepest directory holding every file. |
| `-x, --exclude <glob>`  | Skip files, relative to the tsconfig directory. Repeatable. `*.test.*` and `*.spec.*` are always skipped.                |
| `-g, --group <s=group>` | Files ending with `<s>` get `<group>`, like `.handlers.ts=http`. Repeatable. The group `usecase` marks use-case files.   |
| `-k, --kind <s=kind>`   | Service classes ending with `<s>` get `<kind>`, like `Gateway=adapter`. Repeatable.                                      |
| `-w, --watch`           | Regenerate on change. Needs `--out`.                                                                                     |

For a layout like `src/lib/<domain>/<domain>.service.ts`:

```sh
slayers-effect-graph -p tsconfig.json --root src/lib -x 'src/lib/db/migrations/**' -o effect-graph.json
```

From code, `@slayers/effect-debug/graph` exports `generate({ project, root, … })`, which returns
the graph, `createGenerator(options)`, which keeps `tsgo` running between runs (call
`generate({ changed, created, deleted })`, then `close()`), and `command`, the `effect/cli`
command itself, to mount as a subcommand of your own CLI.

#### What it finds

The analysis is syntactic: it follows naming conventions, not types.

- **Services**: top-level classes that extend `Context.Service<...>()('key', ...)`. Their methods
  come from the object returned by `make`, or by the function given to `Layer.effect(Service, ...)`.
  Without one, from the members of the shape type that mention `Effect<`.
- **Dependencies**: variables bound with `yield*` to a service (`const orders = yield* Orders`).
- **Calls**: `orders.place(...)` where `orders` is such a variable and `place` a known method.
  Calls made through a local helper of the service are kept, with the helper's name in `via`.
- **Use cases**: exported `Effect.fn('name')` programs in files of the `usecase` group
  (`*.usecases.ts` by default).
- **Programs**: every span name in the project. Use cases and methods first, then any other
  variable whose initializer calls `*.fn('name')` or `*.withSpan('name')`.
- **Layer roots**: top-level variables built with `Layer.mergeAll` that mention services.

Default groups, by file suffix: `.usecases.ts` → `usecase`, `.service.ts` → `service`,
`.repo.ts`/`.repository.ts` → `repository`, `.adapter.ts` → `adapter`, `.authorization.ts` →
`authorization`, `.http.ts` → `http`, `.layer.ts` → `infrastructure`, anything else → `other`.
Default service kinds, by class name suffix: `Repository`, `Adapter`, `Service`, else `context`.

## Matching runtime spans

Every node carries the span name it opens at runtime:

| Node     | `spanName`                                                                                    |
| -------- | --------------------------------------------------------------------------------------------- |
| Method   | the literal of `Effect.fn('…')`/`Effect.withSpan('…')` in its body, else `<Service>.<method>` |
| Use case | the literal of its `Effect.fn('…')`                                                           |
| Program  | the literal of `fn('…')`/`withSpan('…')` in its initializer                                   |

`programs` lists each span name once (a use case wins over a method, a method over a plain
program), so `programs.find((p) => p.spanName === span.name)` maps a span to its node: `owner` is
the service for methods, and `id` is the method id (`<Service>.<method>`), `usecase:<spanName>`
or `program:<spanName>`. Spans with no match (HTTP, SQL, unnamed `Effect.fn`s) are not in the
graph.

## The JSON

`file` is relative to the tsconfig directory, `line` is 1-based. Arrays are sorted.

```ts
interface ArchitectureGraph {
  generatedAt: string; // ISO date
  services: Array<{
    id: string; // the class name
    name: string;
    kind: string; // repository | adapter | service | context, or a --kind
    key: string; // 'app/Orders', or the class name
    domain: string; // first directory under --root, or 'application'
    file: string;
    line: number;
    methods: Array<{ id: string; name: string; spanName: string; file: string; line: number }>;
    dependencies: Array<string>; // service names
  }>;
  useCases: Array<{
    id: string; // usecase:<spanName>
    name: string; // the exported variable
    spanName: string;
    domain: string;
    file: string;
    line: number;
    dependencies: Array<string>; // service names
    calls: Array<string>; // method ids
  }>;
  programs: Array<{
    id: string;
    name: string;
    spanName: string;
    domain: string;
    group: string; // usecase, a service kind, or the group of its file
    owner: string | null; // the service, for methods
    file: string;
    line: number;
    dependencies?: Array<string>; // use cases only
    calls?: Array<string>; // use cases only
  }>;
  edges: Array<{
    kind: 'requires' | 'calls'; // requires: service → service, calls: method → method
    from: string;
    to: string;
    sourceService: string;
    targetService: string;
    via?: string; // the local helper a call goes through
  }>;
  layerRoots: Array<{
    id: string;
    name: string;
    services: Array<string>;
    file: string;
    line: number;
  }>;
  stats: {
    services: number;
    methods: number;
    programs: number;
    useCases: number;
    useCaseCalls: number;
    serviceDependencies: number;
    methodCalls: number;
  };
}
```

The package exports these types (`ArchitectureGraph`, `ArchitectureService`, …) for consumers.

### URLs and data

Mount it elsewhere with `makeLiveTelemetryHttpLayer({ path: '/admin/telemetry' })`. Under the
path:

| URL                       | What                                                                 |
| ------------------------- | -------------------------------------------------------------------- |
| `/`                       | The page.                                                            |
| `/api/snapshot.json`      | Running and completed traces, operations and calls, from the store.  |
| `/api/service-graph.json` | The file of `EFFECT_DEBUG_SERVICE_GRAPH`, as is, or `null`.          |
| `/mcp`                    | The MCP server, for agents ([below](#mcp-the-same-data-for-agents)). |
| `/app/*`                  | The dashboard's modules and styles.                                  |
| `/effect@<version>/*`     | `effect`'s own modules, gzipped and cached as immutable.             |

Read the same data from code: `yield* (yield* LiveTelemetry.LiveTelemetry).snapshot`.

| Config                             | Default      | Effect                                                     |
| ---------------------------------- | ------------ | ---------------------------------------------------------- |
| `EFFECT_DEBUG_SERVICE_GRAPH`       |              | A JSON graph from `slayers-effect-graph` to draw.          |
| `EFFECT_DEBUG_TRACE_LIMIT`         | `200`        | Completed traces kept (memory store).                      |
| `EFFECT_DEBUG_COMPLETED_TRACE_TTL` | `30 minutes` | How long a completed trace is kept.                        |
| `EFFECT_DEBUG_ACTIVE_TRACE_LIMIT`  | `1000`       | Running traces tracked.                                    |
| `EFFECT_DEBUG_ACTIVE_TRACE_TTL`    | `5 minutes`  | A running trace silent this long is lost.                  |
| `EFFECT_DEBUG_TRACE_ENTRY_LIMIT`   | `5000`       | Spans, logs and events kept per trace.                     |
| `EFFECT_DEBUG_ATTRIBUTE_LIMIT`     | `64`         | Attributes kept per span.                                  |
| `EFFECT_DEBUG_VALUE_LENGTH_LIMIT`  | `4000`       | Characters kept per value.                                 |
| `EFFECT_DEBUG_OPERATION_LIMIT`     | `1000`       | Span names counted for the runtime graph (4× that, calls). |
| `EFFECT_DEBUG_LOG_LIMIT`           | `1000`       | Most recent logs kept, those outside any span included.    |

The limits from `EFFECT_DEBUG_TRACE_LIMIT` to `EFFECT_DEBUG_TRACE_ENTRY_LIMIT`,
`EFFECT_DEBUG_OPERATION_LIMIT` and `EFFECT_DEBUG_LOG_LIMIT` are the memory store's; another store
decides what it keeps.

### MCP: the same data, for agents

`LiveTelemetryHttpLayer` also serves an MCP server (Streamable HTTP) at `/_debug/telemetry/mcp`.
Nothing to add: the layers you already have serve it. Point your agent at it:

```json
{
  "mcpServers": {
    "my-app": { "type": "http", "url": "http://localhost:3000/_debug/telemetry/mcp" }
  }
}
```

The tools follow [Maple](https://github.com/MapleTechLabs/maple)'s (and Sentry's, SigNoz's): find,
then read. They answer in text an agent reads at once, with the ids the other tools take.

| Tool            | What it answers                                                                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `overview`      | Start here: traces, failures, each operation's calls, failures, p50 and p95, the error groups, the latest failed traces.                                               |
| `search_traces` | Traces by `since`, `status`, `span_name`, `error_tag`, `min_duration_ms`/`max_duration_ms`, `attribute_key`/`attribute_value`, `text`; `limit`, `offset`.              |
| `inspect_trace` | One trace as the terminal prints it: spans, logs, events, and the cause with its stack trace where the failure started. `errors_only` for a big one.                   |
| `inspect_span`  | One span in full: attributes, logs, events, failure.                                                                                                                   |
| `search_logs`   | Logs by `since`, `min_level`, `search`, `trace_id`, `span_id`, `annotation_key`/`annotation_value`, those written outside any span included.                           |
| `find_errors`   | Errors grouped by kind (an expected error with its `_tag`, a defect), span and message, with a stable `fingerprint`, counts, how many were handled, and sample traces. |
| `error_detail`  | One group by `fingerprint`: the full cause, and its latest trace, failed spans only.                                                                                   |
| `get_metrics`   | The program's Effect metrics, as they are now.                                                                                                                         |

The agent's requests stay out of the telemetry, like the dashboard's.

#### Events: the agent wakes up when the program fails

The server offers [MCP Events](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/3415-events-extension.md)
(SEP-3415), by push (`events/stream`, no public URL needed) and poll. An agent subscribed to
`trace.failed` gets each failure as it happens: you click around, a request breaks, and the agent
already has the trace.

| Event             | Arguments                                                            | Sent                                                                                    |
| ----------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `trace.failed`    | `span_name`, `error_tag`, `include_handled`, `include_interruptions` | A trace whose root failed (a 500), or a defect anywhere, with its whole tree and cause. |
| `log.written`     | `min_level` (`WARN`, `ERROR` default, `FATAL`), `search`             | A log at that level, inside a span or not.                                              |
| `trace.completed` | `span_name`, `status`, `min_duration_ms`                             | Every trace that ends, or the slow ones.                                                |

- **Whole traces.** A failure is sent when its trace ends, not span by span. A trace still running
  10 seconds after a defect (a worker loop) is sent as it is, once.
- **Repeats grouped.** The same failure again within 30 seconds is counted, then sent once more
  with `repeated`: ten clicks on a broken button make two events, not ten.
- **Expected errors caught by the program** (a 404 for a missing order) are not failures unless
  `include_handled`.
- **Cursors.** A client that reconnects gets what it missed. After a restart it is told that some
  may be gone (`truncated`).

The events come from the capture as it happens, whatever the store. In DeepSeek Harness, add the
server under Settings › MCP events and subscribe a thread or an agent to `trace.failed`.

With the memory store, `overview` warns the agent that a restart (a `--watch` reload) forgets
everything; give a persistent store ([below](#where-the-data-lives)) to keep it. A store says
whether it is with `persistent` (`batched` stores are, unless `persistent: false`).

### Tail sampling

Under [`@slayers/tail-sampling`](../tail-sampling), the dashboard keeps the traces your exporter
keeps: when a trace's root span ends with `tail_sampling.decision=drop`, the store forgets it. Provide
the sampling under the debug layers, so they see every span as it happens (the terminal prints them
all):

```ts
Effect.provide(DebugLayer.pipe(Layer.provideMerge(TailSampling.layer)));
```

A trace still running shows in the dashboard until its root ends. This package does not depend on
`@slayers/tail-sampling`: it reads the attribute.

### Where the data lives

`LiveTelemetryLayer` turns every span, log and span event into a `TelemetryEntry` (plain JSON:
`SpanStarted`, `LogWritten`, `SpanEnded`…) and hands it to a `TelemetryStore`. The dashboard asks
the store for a snapshot each time it polls. The default store keeps everything in the memory of
your process, bounded by the limits above: lost on restart, one per server instance.

To keep it elsewhere, give your own store:

```diff
-Effect.provide(DebugLayer)
+Effect.provide(makeDebugLayer(MyTelemetryStore))
```

A store has three members: `record(entry)`, called inside your requests, which must return at once,
`snapshot`, an effect the dashboard and the MCP tools wait for, and `persistent`, whether what it
keeps survives a restart. `TelemetryStore.batched` gives you both from a
write and a read, with the queueing done for you:

```ts
import { TelemetryStore } from '@slayers/effect-debug';

const MyTelemetryStore = TelemetryStore.batched({
  write: (entries) => saveEntries(entries), // every second, and once more on shutdown
  snapshot: loadRecentEntries.pipe(Effect.map((entries) => TelemetryStore.snapshotOf(entries))),
});
```

`saveEntries` and `loadRecentEntries` are yours. `snapshotOf` rebuilds the traces and the runtime
graph from the entries you read back. `record` only queues: the writes run on a background fiber,
untraced. A full queue (`capacity`, 10 000 by default) drops new entries and a failed write loses
its batch, both with a warning; your requests never wait or fail for the telemetry. The
dashboard's own requests, and the traces the tail sampling drops, are removed before they are
written. When `snapshot` fails, the data URL
answers 503 and the page keeps its last data with a "Reconnecting" badge.

The demo saves its telemetry to PostgreSQL with Kysely, in about 80 lines:
[`KyselyTelemetryStore.ts`](../../examples/demo/src/KyselyTelemetryStore.ts). Restart `pnpm demo`
and the dashboard still shows the earlier requests.

The page needs a recent browser (it uses an import map, `popover`, CSS anchor positioning and
`zoom`); its tests run it in Chrome.

## `HttpLogger`: log the 5xx, not every request

Effect's default `HttpMiddleware.logger` writes one log line for every request. Once requests
are spans (in the trees, the dashboard or your tracing backend), those lines only repeat them,
and the few that matter, the server errors, drown among them.

`httpErrorLogger` replaces it:

- successful and 4xx responses log nothing: they are already visible as spans and in the metrics;
- each 5xx response or defect is logged exactly once, at `Error`, with its cause, method, path
  (never the query string) and status;
- every request is counted in `http.server.request.count` and timed in
  `http.server.request.duration`, by method, route template (`/users/:id`, not the concrete
  path), status code and outcome. `OPTIONS` and health probes are left out (`unmeteredPaths` in
  `makeHttpErrorLogger`).

```ts
HttpRouter.serve(Routes, { disableLogger: true, middleware: HttpLogger.httpErrorLogger });
```

`makeHttpSpanNameGenerator(api)` names server spans after the declared route
(`GET /users/:id`), not the concrete path, so span names stay low-cardinality and carry no ids:

```ts
Layer.succeed(HttpMiddleware.SpanNameGenerator)(HttpLogger.makeHttpSpanNameGenerator(Api));
```
