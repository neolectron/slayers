# slayers

**A sack of layers for Effect programmers.**

Small, focused packages for [Effect](https://effect.website) 4. Each one is a service or a layer
you drop into your program. They were extracted from production apps.

| Package                                            | What you get                                                                                                          |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [`@slayers/effect-debug`](packages/effect-debug)   | Span trees in your terminal, a live telemetry dashboard, quiet HTTP error logging, and a CLI that maps your services. |
| [`@slayers/effect-kysely`](packages/effect-kysely) | Kysely queries as Effects: typed SQL errors, cancellable queries, nested transactions.                                |
| [`@slayers/policy`](packages/policy)               | Authorization: actors, named and traced policies, and per-request enforcement.                                        |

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
the `slayers-effect-graph` command of `@slayers/effect-debug`. Without one, the dashboard builds the
graph from the span names it sees.

## effect-debug

Two parts, provided in two places. For the whole program, `DebugLayer`: one span tree per
request in the terminal, and the data the dashboard shows.

```ts
import { DebugLayer, HttpLogger, LiveTelemetry } from '@slayers/effect-debug';

Layer.launch(HttpLive).pipe(Effect.provide(DebugLayer), NodeRuntime.runMain);
```

For the HTTP server, the dashboard's routes (they read that data) and a quieter request logger:

```ts
const Routes = Layer.mergeAll(MyRoutes, LiveTelemetry.LiveTelemetryHttpLayer); // /_debug/telemetry
// or elsewhere: LiveTelemetry.makeLiveTelemetryHttpLayer({ path: '/admin/telemetry' })

const HttpLive = HttpRouter.serve(Routes, {
  disableLogger: true, // Effect's default logs one line per request
  middleware: HttpLogger.httpErrorLogger, // instead: each 5xx once with its cause, plus metrics
}).pipe(Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })));
```

Each layer does what its name says whenever you provide it: none of them reads `NODE_ENV`. To get
trees on your machine and JSON lines in production, choose with your own config:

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
```

A transaction is the effect you wrap: it begins when that effect starts, commits when it succeeds,
and rolls back if it fails, dies or is interrupted. Three ways to write it, same behavior.

**With a callback**, as in Kysely:

```ts
const placeOrder = (order: NewOrder) =>
  Effect.gen(function* () {
    const db = yield* Database;
    yield* db.transaction((trx) =>
      Effect.gen(function* () {
        // BEGIN
        yield* trx.insertInto('orders').values(order).$call(trx.execute);
        yield* reserveStock(order); // a function that never sees `trx` joins too
        yield* trx.afterCommit(sendConfirmation(order)); // only once committed
        // COMMIT, or ROLLBACK if anything above failed
      }),
    );
  });
```

**Without `trx`**: inside a transaction, every query run through `db`, at any depth of the call
stack, uses the transaction's connection, so repository functions need no transaction argument:

```ts
// Repository functions: they know the database, not whether a transaction is open.
const insertOrder = (order: NewOrder) =>
  Database.use((db) => db.insertInto('orders').values(order).$call(db.execute));
const reserveStock = (order: NewOrder) =>
  Database.use((db) => db.updateTable('stock').set(…).where(…).$call(db.execute));

const placeOrder = (order: NewOrder) =>
  Effect.gen(function* () {
    const db = yield* Database;
    yield* Effect.gen(function* () {
      // BEGIN
      yield* insertOrder(order);
      yield* reserveStock(order);
      yield* db.afterCommit(sendConfirmation(order));
      // COMMIT, or ROLLBACK if anything above failed
    }).pipe(db.transaction);
  });
```

**On a whole `Effect.fn`**: the function body is the transaction, BEGIN on its first line and
COMMIT after its last:

```ts
const placeOrder = Effect.fn('Orders.place')(function* (order: NewOrder) {
  const db = yield* Database;
  yield* insertOrder(order);
  yield* reserveStock(order);
  yield* db.afterCommit(sendConfirmation(order));
}, EffectKysely.transactional(Database));
```

A transaction inside a transaction becomes a savepoint. Functions that are only correct inside a
transaction (`FOR UPDATE`, advisory locks) can say so with `EffectKysely.requireTransaction`, and
calling them outside one is a type error. PostgreSQL errors become `SqlError`s with a reason you
can match, like `UniqueViolation`. [More](packages/effect-kysely/README.md).

## policy

```ts
// access.ts: once per app
import * as Policy from '@slayers/policy';

export const Access = Policy.make({
  actor: Actor, // your Schema of users, agents…
  key: 'app/Access',
  userId: (actor) => actor.id, // the user it is or acts for: Access.currentActor.userId
  roles: (actor) => listRolesOf(actor), // your query, typed into Access.currentActor.hasRole
});
```

```ts
// order.policy.ts: the permissions of one domain, a plain object of policies
import { Access } from './access.ts';

export const OrderPolicy = {
  /** Any order: a role. */
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),
  /** One's own order: compares the order's owner with the current user. */
  readOwn: (orderId: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const owner = yield* OrderService.ownerOf(orderId);
        const userId = yield* Access.currentActor.userId;
        return owner === userId;
      }),
    ),
  /** Listing every order: a role. */
  list: Access.policy('order:list', Access.currentActor.hasRole('admin')),
  /** Listing one's own orders: a role; the use case passes the current user to the query. */
  listOwn: Access.policy('order:list-own', Access.currentActor.hasRole('sdr')),
  /** An admin, in person: not an assistant acting for one. */
  refund: Access.policy(
    'order:refund',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      // An assistant acting for an admin holds the admin's roles, but may not refund.
      if (actor.actorType !== 'user') return false;
      return yield* Access.currentActor.hasRole('admin');
    }),
  ),
};
```

```ts
// orders.usecases.ts: import the policies and yield* them like any effect
import { Access } from './access.ts';
import { OrderPolicy } from './order.policy.ts';

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly orderId: string }> {}

const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  // Any order with `order:read`, else one's own with `order:read-own`.
  yield* Access.any(OrderPolicy.read, OrderPolicy.readOwn(orderId)).pipe(
    // Someone else's order answers like a missing one, so order ids don't leak.
    Access.denyAs(() => new OrderNotFound({ orderId })),
  );
  return yield* OrderService.find(orderId);
});

const listOrders = Effect.fn('Orders.list')(function* () {
  // Every order with `order:list`, else one's own with `order:list-own`, else Forbidden.
  return yield* Access.any(
    OrderPolicy.list.pipe(Effect.andThen(OrderService.listAll())),
    OrderPolicy.listOwn.pipe(
      Effect.andThen(Access.currentActor.userId),
      Effect.andThen((userId) => OrderService.listOwn(userId)),
    ),
  );
});
```

`OrderPolicy` is not a service: each entry is already an effect (`Effect<void, Forbidden, …>`)
whose requirements, such as the current actor or `OrderService`, show up in the use case's type.
So you import it, and `yield*` the policy itself. `listRolesOf` and `OrderService` stand for your
own data access ([full example](packages/policy/README.md)). Everything a use case needs is on
`Access`.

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
