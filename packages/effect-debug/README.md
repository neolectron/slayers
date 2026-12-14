# @slayers/effect-debug

See what your Effect program did, from the terminal or the browser. Each layer does what its name
says as soon as you provide it, whatever the environment: none of them reads `NODE_ENV`. Choose
which ones run where yourself ([see below](#choosing-by-environment)). Their tuning is read with
`Config`.

```ts
import { DebugLayer, ServiceMap } from '@slayers/effect-debug';

// The whole program: span trees in the terminal, the dashboard and the MCP server on a port of
// their own, and the services as their layers build.
Layer.launch(HttpLive).pipe(Effect.provide(DebugLayer), ServiceMap.observe, NodeRuntime.runMain);
```

Each tool is a layer of its own; `DebugLayer` is all three:

| Layer                            | What it does                                                                      |
| -------------------------------- | --------------------------------------------------------------------------------- |
| `PrettyLogger.PrettyLoggerLayer` | The span trees in the terminal.                                                   |
| `Dashboard.layer`                | Records the traces and serves the dashboard on the debug server.                  |
| `Mcp.layer`                      | The same data for agents: an MCP server at `/mcp` on the debug server.            |
| `ServiceMap.observe` (no layer)  | Records the layers your app builds, so the dashboard shows services before spans. |

The terminal and the dashboard share one capture: a single tracer and logger that turn each span,
span event and log into an entry, which the terminal renders and the dashboard stores. Both show
the same traces, with the same values.

The capture decorates the tracer you already have (Effect's `Otlp`…), which still gets every span
and the logs as span events. The settings it shares:

| Config                            | Default | Effect                     |
| --------------------------------- | ------- | -------------------------- |
| `EFFECT_DEBUG_ATTRIBUTE_LIMIT`    | `64`    | Attributes kept per span.  |
| `EFFECT_DEBUG_VALUE_LENGTH_LIMIT` | `4000`  | Characters kept per value. |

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

The same goes for the dashboard: provide `Dashboard.layer` only where you want it (`Layer.empty`
elsewhere).

## `Dashboard`: a dashboard in the browser

![The live telemetry dashboard, replaying a request over its service graph](../../docs/live-telemetry.png)

`Dashboard.layer` keeps the running traces and the recently completed ones in memory, bounded by
count, age, entries per trace and value length, and counts every span name it sees. It serves the
dashboard on the **debug server**, an HTTP server of its own, apart from your app's: nothing to add
to your routes, and no route of yours can collide with it.

```ts
Layer.launch(HttpLive).pipe(Effect.provide(Dashboard.layer), NodeRuntime.runMain);
// Effect debug: http://127.0.0.1:4242
```

| Config              | Default     | Effect                                                                             |
| ------------------- | ----------- | ---------------------------------------------------------------------------------- |
| `EFFECT_DEBUG_PORT` | `4242`      | The debug server's port. Taken: a free one, logged. `0`: any free port.            |
| `EFFECT_DEBUG_HOST` | `127.0.0.1` | Where it listens. It serves your app's data without authentication: keep it local. |

`Dashboard.Server` gives its `url`. The debug server itself is not traced: neither the page's
polls nor the MCP sessions show in the terminal or the dashboard.

That's all: the page is an [`effect/ui`](https://effect.website) app served as plain ES modules.
There is no build step, no bundle, no CDN and no other dependency: the browser loads the
dashboard's modules and the `effect` modules they import from your own installed `effect`,
through an import map (about 270 modules, 1.2 MB gzipped, mounted in 0.3 to 0.5 s on localhost,
cached for good after the first visit).

What it shows:

- **Root spans**, newest first, with the ones still running on top, each with its duration (amber
  from 250 ms, red from 1 s) and, when it failed, what failed (`OrderNotFound`, `Defect`). A new
  trace replays as it completes. Hover or focus one to preview it; click it to replay it.
- **The traces filter**, above the list: clauses that must all hold, each shown as a chip you can
  remove, and a clause it can't read shown as a warning chip, never silently ignored.

  | Clause                               | Keeps the traces                                     |
  | ------------------------------------ | ---------------------------------------------------- |
  | `duration>=500ms` (`> >= < <= = !=`) | by duration: `150us`, `500ms`, `2s`, `1m`            |
  | `status:error`, `status!=ok`         | `ok`, `error` or `running`                           |
  | `error:OrderNotFound`                | with a span failed with that tag (`Defect`…)         |
  | `span~Orders`, `span!~Policy`        | with (or without) a span whose name contains it      |
  | `name:"GET /orders/1"`               | whose root is named so                               |
  | `http.route=/orders/:id`, `attr.k~v` | with a span whose attribute is (contains) that value |
  | `kysely`                             | with the word in a span name                         |

  `:` is `=`, `~` contains, `!~` doesn't; text compares ignore case; quote a value with spaces.

- **Where it broke**: a failed trace names the span its failure started in (the failed span none of
  whose children failed) and its error, in the header. One click selects that span, marked
  `origin` in the waterfall, and opens its cause with the stack trace. **Copy prompt**, there or
  on any failed span's cause, copies a prompt that hands the failure to your coding agent: the
  trace, the path to the span, its attributes, the cause, its logs, and how to read more from the
  MCP server.
- **The trace's anatomy**: a bar under its name splits its time by column (each span's own time,
  less its children's), in the columns' colors.
- **The replay**: play, pause, auto-replay (with a 500 ms countdown between loops), 0.5× to 4×,
  and a scrubber with a mark where each span ends and each log is written. A trace of 50 ms and
  one of 20 s both take 6 to 30 s at 1×.
- **The span waterfall**, indented by depth and edged in its column's color, with each span's
  progress during the replay, its outcome and error tag, its duration and own time (hover it) and,
  one click away, its cause and logs (annotations and causes included). **Find a span** (`F`) by
  name, error tag or attribute: the other rows fade, the paths to the matches stay, `Enter` and
  `⇧Enter` step through them. Fold a span's children with its chevron or `←`/`→`: a folded row
  says how many it hides; a span the search finds shows even under a fold.
- **The service graph**: one node per service or program the trace touched, in columns taken
  from the span names (see below), the calls between them as curves that a dot travels along as
  the replay reaches them, and each node's totals since the server started. Nodes that run at the
  same time share a row. The eye button reveals every node discovered since the server started:
  the services seen built (with `ServiceMap.observe`) and every node a span ran in. The trace's
  nodes stay on top, the others show faint, joined by their dependencies and the calls seen
  before. The more spans arrive, the more of the app shows. The calls seen flow along the edges
  as moving dots, faster on the busier ones (not under reduced motion). Drag a column by its handle to
  reorder the columns; hide a node from its card, its right-click menu or its span's eye. These
  choices are kept in `localStorage`. Zoom, fit and pan (drag the background).
- **Search** (`/`) over services, methods and spans, which also filters the graph.
- **Keyboard**: `J`/`K` previous and next trace, `⇧J`/`⇧K` previous and next span, `Space`
  play or pause, `R` auto-replay, `O` the selected span's logs, `F` find a span, `←`/`→` fold, `Esc` close, `Ctrl+/` (`⌘/`) the
  list of shortcuts.

It follows the system's light or dark theme and reduced-motion setting: with reduced motion a
replay jumps to its end and nothing shakes or loops. A failed poll keeps the last data on screen
with a "Reconnecting" badge. It plays no sound.

### The service graph

The graph joins three sources by service key (`app/Orders`): what the code declares, what the app
built, and what ran.

- **Spans**: `Orders.get` is the method `get` of a node `Orders`, or of the service named
  `Orders` when one is known.
- **Layers built**, with `ServiceMap.observe`: a node for each service of the app, as soon as its
  layer builds, before any request, joined to the services its build read.
- **The code**, with the `slayers-effect-graph` command: every service, its methods by span name,
  every program, and what requires and calls what.

A span name is a dot path, and the columns come from it: `app.orders.repo.find` belongs to
`app.orders.repo`, in the column `app` at path depth 1 and `app.orders` at depth 2. A service with
no span yet is in the column of its name. Server spans go to the Handlers column, one node per
route; a name without a dot goes to Top level. The columns button sets the depth, and adds columns
of your own: a name and a glob over span names or service keys (`*Repository.*`, `kysely.*`), the
first match winning.

## `ServiceMap`: the services, as the app builds them

`ServiceMap.observe` records every layer your app builds: the service keys it provides, the ones
it read while building (its dependencies, as they ran), how long it took and how it ended. Apply
it last, around everything that provides layers, so it sees them all:

```ts
Layer.launch(HttpLive).pipe(
  Effect.provide([Database.layer, DebugLayer]),
  ServiceMap.observe,
  NodeRuntime.runMain,
);
```

The dashboard and the MCP server read them; so can you, with `ServiceMap.builds`. Effect's own
services (`effect/FileSystem`…) and the debug tools' are left out. A layer built without Effect's
memo map, such as `Layer.succeed`, has no build of its own: its services show in the `context` of
the builds that get them.

It is no layer: whatever a layer provides, `Layer.build` replaces the memo map, which `observe`
replaces for the effect it wraps. It works on Effect internals (a forked memo map asks its parent
first; a service is read through the context's map): a release of Effect that changes either
breaks it, and its tests.

## `Mcp`: the same data for agents

`Mcp.layer` serves an MCP server (Streamable HTTP) at `/mcp` on the debug server, over the
dashboard's data. It requires what `Dashboard.layer` records (`DebugLayer` has both):

```ts
Effect.provide(Mcp.layer.pipe(Layer.provideMerge(Dashboard.layer)));
```

Point your agent at it:

```json
{
  "mcpServers": {
    "my-app": { "type": "http", "url": "http://127.0.0.1:4242/mcp" }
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

The agent's requests stay out of the telemetry: the debug server is not traced.

### Events: the agent wakes up when the program fails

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

## `slayers-effect-graph`: the services, from their types

For the map of what has not run yet, generate it from your code with the `slayers-effect-graph`
command this package ships, and point `EFFECT_DEBUG_SERVICE_GRAPH` at the file. The dashboard
reloads it every 3 seconds, so `--watch` keeps it current.

```sh
pnpm add -D typescript@7.0.2   # the command's optional peer
slayers-effect-graph -p tsconfig.json -o effect-graph.json --watch
EFFECT_DEBUG_SERVICE_GRAPH=effect-graph.json node src/main.ts
```

The command reads your project without running it, with the TypeScript 7 checker
(`typescript/unstable/sync`, which starts a `tsgo` process), and is an `effect/cli` program. The
`typescript` peer is optional, only needed for the command, and pinned to `7.0.2` because that API
is unstable.

| Option                  | Meaning                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------- |
| `-p, --project <file>`  | The `tsconfig.json` to analyze. Its files are the input. Default `./tsconfig.json`.                       |
| `-o, --out <file>`      | Where to write. Default: standard output.                                                                 |
| `-f, --format <format>` | `json` (default), `mermaid` (a class diagram of the services) or `layers` (a flowchart of the layers).    |
| `-r, --root <dir>`      | Analyze only files under `<dir>`. Default: the tsconfig directory.                                        |
| `-x, --exclude <glob>`  | Skip files, relative to the tsconfig directory. Repeatable. `*.test.*` and `*.spec.*` are always skipped. |
| `-w, --watch`           | Regenerate on change. Needs `--out`.                                                                      |

From code, `@slayers/effect-debug/graph` exports `generate({ project, root, exclude })`, which
returns the graph, `createGenerator(options)`, which keeps `tsgo` running between runs (call
`generate({ changed, created, deleted })`, then `close()`), and `command`, the `effect/cli`
command itself, to mount as a subcommand of your own CLI.

#### What it finds

It reads types, not names: no file or class naming convention is assumed.

- **Services**: classes whose instance has a literal `key` and a `Service` shape
  (`Context.Service`). Their **methods** are the properties of the shape that return an `Effect`,
  located at their implementation (in `make`, or in the object `Layer.effect` builds).
- **Layers**: every variable or static property typed `Layer<ROut, E, RIn>`: what it provides
  (`ROut`), requires (`RIn`) and fails with (`E`), and the named layers it is built from. A
  service requires what its layers require.
- **Programs**: top-level declarations typed `Effect` or `(…) => Effect`, with the services their
  type requires (`R`).
- **Calls**: references the checker resolves to a method or a program, through imports, aliases
  and the local helpers of a method (a call through a helper is a call of its caller).
- **Span names**: the literal given to `Effect.fn('…')` or `Effect.withSpan('…')`, when the
  checker resolves the call to `effect`'s own. A method without one has no span: `spanName` is
  `null`.

Services are named by their key, so the dashboard joins this graph with the layers it saw built.
A library's services (`effect/FileSystem`) show by key in `requires`, without a node of their own.

## The JSON

`file` is relative to the tsconfig directory, `line` is 1-based. Arrays are sorted.

```ts
interface ArchitectureGraph {
  version: 2;
  generatedAt: string; // ISO date
  services: Array<{
    key: string; // 'app/Orders'
    name: string; // the class
    file: string;
    line: number;
    methods: Array<{
      id: string; // '<key>#<method>'
      name: string;
      spanName: string | null;
      calls: Array<string>; // method and program ids
      file: string;
      line: number;
    }>;
    requires: Array<string>; // service keys
    layers: Array<string>; // ids of the layers providing it
  }>;
  programs: Array<{
    id: string; // '<file>#<name>'
    name: string;
    spanName: string | null;
    exported: boolean;
    requires: Array<string>; // service keys, from its Effect's R
    calls: Array<string>;
    file: string;
    line: number;
  }>;
  layers: Array<{
    id: string; // 'Orders.layer', or the variable
    provides: Array<string>;
    requires: Array<string>;
    errors: Array<string>;
    uses: Array<string>; // layer ids it is built from
    file: string;
    line: number;
  }>;
  stats: { services: number; methods: number; programs: number; layers: number; calls: number };
}
```

The package exports these types (`ArchitectureGraph`, `ArchitectureService`, …) for consumers.

### URLs and data

On the debug server:

| URL                       | What                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| `/`                       | The page.                                                                                |
| `/api/snapshot.json`      | Running and completed traces, operations and calls from the store, and the layers built. |
| `/api/service-graph.json` | The file of `EFFECT_DEBUG_SERVICE_GRAPH`, as is, or `null`.                              |
| `/app/*`                  | The dashboard's modules and styles.                                                      |
| `/effect@<version>/*`     | `effect`'s own modules, gzipped and cached as immutable.                                 |
| `/mcp`                    | The MCP server, with `Mcp.layer` ([below](#mcp-the-same-data-for-agents)).               |

Read the same data from code: `yield* (yield* Dashboard.LiveTelemetry).snapshot`.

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

`Dashboard.layer` turns every span, log and span event into a `TelemetryEntry` (plain JSON:
`SpanStarted`, `LogWritten`, `SpanEnded`…) and hands it to a `TelemetryStore`. The dashboard asks
the store for a snapshot each time it polls. The default store keeps everything in the memory of
your process, bounded by the limits above: lost on restart, one per server instance.

To keep it elsewhere, give your own store:

```diff
-Effect.provide(DebugLayer)
+Effect.provide(makeDebugLayer(MyTelemetryStore)) // or Dashboard.make(MyTelemetryStore)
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
its batch, both with a warning; your requests never wait or fail for the telemetry. The traces
the tail sampling drops are removed before they are written. When `snapshot` fails, the data URL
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
