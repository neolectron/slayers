# @slayers/effect-debug-graph

**A map of your Effect services, for the live telemetry dashboard.**

A dev-time CLI that reads an Effect project without running it and writes a JSON graph: its
`Context.Service`s, their methods, the use cases, who requires whom and which method calls which.
The dashboard of [`@slayers/effect-debug`](../effect-debug) loads this file to draw the whole
service map, then lights up nodes as runtime spans arrive.

It is optional, and the only package here that depends on `typescript`: it uses the API of
TypeScript 7 (`typescript/unstable/sync`, which starts a `tsgo` process). Nothing in it runs in
your app.

## Use it

```sh
pnpm add -D @slayers/effect-debug-graph
pnpm slayers-effect-graph --project ./tsconfig.json --out effect-graph.json
```

Then point the dashboard at the file with the `EFFECT_DEBUG_SERVICE_GRAPH` config key, for
example in `.env`:

```sh
EFFECT_DEBUG_SERVICE_GRAPH=effect-graph.json
```

Keep it fresh while you work with `--watch`: it rewrites the file (atomically) on each change.

```sh
slayers-effect-graph -p tsconfig.json -o effect-graph.json --watch
```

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

From code:

```ts
import { generate } from '@slayers/effect-debug-graph';

const graph = generate({ project: 'tsconfig.json', root: 'src/lib' });
```

`createGenerator(options)` keeps the TypeScript process alive between runs: call
`generate({ changed, created, deleted })` with the files that changed, then `close()`.

## What it finds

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
