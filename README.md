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
  disableLogger: true,
  middleware: HttpLogger.httpErrorLogger, // logs only 5xx, once, and records request metrics
}).pipe(
  Layer.provide(LiveTelemetry.LiveTelemetryLayer), // the dashboard's data
  Layer.provide(PrettyLogger.LoggerLayer), // trees in development, JSON lines in production
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })),
);
```

The trees and the dashboard only run when `NODE_ENV=development` (the default). The dashboard is
an `effect/ui` app that the server hands to the browser as plain modules, `effect` included,
from your own `node_modules`: no build step, no CDN, no dependency but `effect`. Everything is
configured with `Config`: see [the package README](packages/effect-debug/README.md).

## effect-kysely

```ts
import * as EffectKysely from '@slayers/effect-kysely';

class Database extends Context.Service<Database, EffectKysely.EffectKysely<DB>>()('app/Database') {
  static readonly layer = Layer.effect(this, EffectKysely.scoped(connect)); // destroyed with its scope
}

const order =
  yield *
  db.selectFrom('orders').selectAll().where('id', '=', id).$call(db.executeTakeFirstOrUndefined); // Effect<Order | undefined, SqlError>

yield *
  db.transaction((trx) =>
    Effect.gen(function* () {
      yield* trx.insertInto('orders').values(order).$call(trx.execute);
      yield* trx.afterCommit(sendConfirmation(order)); // runs only once the transaction commits
    }),
  );
```

A failure, a defect or an interruption rolls the transaction back. A transaction inside a
transaction becomes a savepoint. PostgreSQL errors become `SqlError`s with a reason you can match,
like `UniqueViolation`. [More](packages/effect-kysely/README.md).

## policy

```ts
import * as Policy from '@slayers/policy';

const Auth = Policy.make({ actor: Schema.Union([User, Anonymous]), key: 'app/Auth' });

const OrderPolicy = {
  signedIn: Auth.policy('order:list', (actor) => actor._tag === 'User'),
  read: (owner: string) =>
    Auth.policy('order:read', (actor) => actor._tag === 'User' && actor.id === owner),
};

const getOrder = Effect.fn('Orders.get')(function* (id: number) {
  const order = yield* findOrder(id);
  // A foreign order answers like a missing one, so ids don't leak.
  yield* OrderPolicy.read(order.owner).pipe(Policy.denyAs(() => new OrderNotFound({ id })));
  return order;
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
