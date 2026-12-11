# slayers

**A sack of layers for Effect programmers.**

Small, focused packages for [Effect](https://effect.website) 4. Each one is a service or a layer
you drop into your program. They were extracted from production apps.

| Package                                                      | What you get                                                                           |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [`@slayers/effect-debug`](packages/effect-debug)             | Span trees in your terminal, a live telemetry dashboard, and quiet HTTP error logging. |
| [`@slayers/effect-debug-graph`](packages/effect-debug-graph) | A dev-time CLI that maps your services, use cases and calls for the dashboard.         |
| [`@slayers/effect-kysely`](packages/effect-kysely)           | Kysely queries as Effects: typed SQL errors, cancellable queries, nested transactions. |
| [`@slayers/policy`](packages/policy)                         | Authorization: actors, named and traced policies, and per-request enforcement.         |

## See it

`pnpm demo` starts [one server that uses the three libraries](examples/demo/src/main.ts): Kysely on an
in-memory Postgres, a policy for who can read an order, and the debug layers.

```sh
curl -H 'x-user: alice' localhost:3000/orders/1   # 200: alice owns it
curl -H 'x-user: bob' localhost:3000/orders/1     # 404: someone else's order looks missing
curl localhost:3000/boom                          # 500: logged once, with its cause
```

**In the terminal**, each request prints as one tree, logs included:

![Pretty span trees in the terminal](docs/pretty-logger.png)

**In the browser**, at [localhost:3000/\_debug/telemetry](http://localhost:3000/_debug/telemetry),
each request replays over the service graph: the spans light up in their lanes as the replay
reaches them, a dot travels each call, and the waterfall follows along.

![The live telemetry dashboard](docs/live-telemetry.png)

The demo draws its graph from a map of its code that `pnpm demo` generates first with
[`@slayers/effect-debug-graph`](packages/effect-debug-graph). Without one, the dashboard builds the
graph from the span names it sees.

## effect-debug

```ts
import { HttpLogger, LiveTelemetry, PrettyLogger } from '@slayers/effect-debug';

const Server = HttpRouter.serve(Layer.mergeAll(Routes, LiveTelemetry.LiveTelemetryHttpLayer), {
  disableLogger: true, // Effect's default logs one line per request
  middleware: HttpLogger.httpErrorLogger, // instead: each 5xx logged once with its cause, plus metrics
}).pipe(
  Layer.provide(LiveTelemetry.LiveTelemetryLayer), // the dashboard's data
  Layer.provide(PrettyLogger.PrettyLoggerLayer), // one span tree per request in the terminal
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })),
);
```

Each layer does what its name says whenever you provide it: none of them reads `NODE_ENV`. To get
trees on your machine and JSON lines in production, choose with your own config:

```ts
const LoggerLayer = Layer.unwrap(
  Config.String('NODE_ENV').pipe(
    Config.withDefault('development'),
    Effect.map((env) =>
      env === 'development' ? PrettyLogger.PrettyLoggerLayer : PrettyLogger.JsonLoggerLayer,
    ),
  ),
);
```

The dashboard is an `effect/ui` app that the server hands to the browser as plain modules,
`effect` included, from your own `node_modules`: no build step, no CDN, no dependency but
`effect`. Provide it only where you want it. Its tuning is read with `Config`: see
[the package README](packages/effect-debug/README.md).

## effect-kysely

```ts
import * as EffectKysely from '@slayers/effect-kysely';

class Database extends Context.Service<Database, EffectKysely.EffectKysely<DB>>()('app/Database') {
  static readonly layer = Layer.effect(this, EffectKysely.scoped(connect)); // destroyed with its scope
}

// A repository function: it knows the database, not whether a transaction is open.
const insertOrder = (order: NewOrder) =>
  Database.use((db) => db.insertInto('orders').values(order).$call(db.execute));

const placeOrder = Effect.fn('Orders.place')(function* (order: NewOrder) {
  const db = yield* Database;
  yield* insertOrder(order); // joins the transaction, no `trx` passed around
  yield* reserveStock(order); // and so does every query this one runs
  yield* db.afterCommit(sendConfirmation(order)); // only once the transaction commits
}, EffectKysely.transactional(Database)); // the whole use case is one transaction
```

Inside a transaction, every query run through `db`, at any depth of the call stack, uses that
transaction's connection. Wrap a part of a program with `effect.pipe(db.transaction)`, or a whole
`Effect.fn` with `EffectKysely.transactional(Database)`. A failure, a defect or an
interruption rolls it back. A transaction inside a transaction becomes a savepoint. PostgreSQL
errors become `SqlError`s with a reason you can match, like `UniqueViolation`.
[More](packages/effect-kysely/README.md).

## policy

```ts
import * as Policy from '@slayers/policy';

const Auth = Policy.make({ actor: Schema.Union([User, Anonymous]), key: 'app/Auth' });

const OrderPolicy = {
  /** A role check: a predicate over the actor. */
  signedIn: Auth.policy('order:list', Schema.is(User)),
  /** An ownership check: it reads the database, so it is an effect. */
  read: (id: number) =>
    Auth.policyEffect('order:read', (actor) =>
      Match.value(actor).pipe(
        Match.tag('User', (user) => ownerOf(id).pipe(Effect.map((owner) => owner === user.id))),
        Match.orElse(() => Effect.succeed(false)),
      ),
    ),
};

const getOrder = Effect.fn('Orders.get')(function* (id: number) {
  // Someone else's order answers exactly like a missing one, so order ids don't leak.
  yield* OrderPolicy.read(id).pipe(Policy.denyAs(() => new OrderNotFound({ id })));
  return yield* findOrder(id);
}, Policy.withPolicy(OrderPolicy.signedIn));
```

Each policy runs in a `Policy.<name>` span (you can see them in the trees above).
`HttpPolicy.Enforce` turns a request that answered without evaluating any policy into a 500, and
`HttpPolicy.coverage(Api)` lists the endpoints it does not guard, for a test. [More](packages/policy/README.md).

## Develop

Node 26 and pnpm 11 (`pnpm` downloads the Node version on its own).

```sh
pnpm install
pnpm check   # format, lint, typecheck, test, build
pnpm demo
```

Packages are written in TypeScript with `.ts` imports. Inside the workspace they resolve to
`src/`; `pnpm publish` ships the compiled `dist/`.
