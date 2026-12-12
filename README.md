# slayers

**A sack of layers for Effect programmers.**

Small, focused packages for [Effect](https://effect.website) 4. Each one is a service or a layer
you drop into your program.

| Package                                            | What you get                                                                                                          |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| [`@slayers/effect-debug`](packages/effect-debug)   | Span trees in your terminal, a live telemetry dashboard, quiet HTTP error logging, and a CLI that maps your services. |
| [`@slayers/effect-kysely`](packages/effect-kysely) | Kysely queries as Effects: typed SQL errors, cancellable queries, nested transactions.                                |
| [`@slayers/policy`](packages/policy)               | Authorization: actors, named and traced policies, and per-request enforcement.                                        |
| [`@slayers/tail-sampling`](packages/tail-sampling) | Tail sampling for any exporter: failed, slow and marked traces kept whole, as soon as it is known.                    |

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

The span trees in your terminal and the live dashboard, added to a plain Effect HTTP server:

```diff
+import { DebugLayer, LiveTelemetry } from '@slayers/effect-debug';

 const Routes = Layer.mergeAll(
   MyRoutes,
+  LiveTelemetry.LiveTelemetryHttpLayer, // the dashboard, at /_debug/telemetry
 );

 const HttpLive = HttpRouter.serve(Routes).pipe(
   Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })),
 );

 Layer.launch(HttpLive).pipe(
+  Effect.provide(DebugLayer), // span trees in the terminal, and the data the dashboard shows
   NodeRuntime.runMain,
 );
```

The dashboard's data is kept in memory by default. To keep it in your own database, replace
`DebugLayer` with `makeDebugLayer(MyTelemetryStore)`
([how](packages/effect-debug/README.md#where-the-data-lives)).
The dashboard can live elsewhere: `LiveTelemetry.makeLiveTelemetryHttpLayer({ path: '/admin/telemetry' })`.
For quieter HTTP logs, replace Effect's one line per request with one log per 5xx, plus request
metrics:

```diff
-import { DebugLayer, LiveTelemetry } from '@slayers/effect-debug';
+import { DebugLayer, HttpLogger, LiveTelemetry } from '@slayers/effect-debug';

-const HttpLive = HttpRouter.serve(Routes).pipe(
+const HttpLive = HttpRouter.serve(Routes, {
+  disableLogger: true,
+  middleware: HttpLogger.httpErrorLogger,
+}).pipe(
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

**1. Who can act.** Describe your actors with a Schema. A field of your own, `actorType`, says
which kind each one is:

```ts
// access.ts
import { Match, Schema } from 'effect';
import * as Policy from '@slayers/policy';

const UserActor = Schema.Struct({ actorType: Schema.Literal('user'), id: Schema.String });
const AgentActor = Schema.Struct({
  actorType: Schema.Literal('agent'),
  runId: Schema.String,
  onBehalfOf: UserActor,
});
const SystemActor = Schema.Struct({ actorType: Schema.Literal('system'), process: Schema.String });
const Actor = Schema.Union([UserActor, AgentActor, SystemActor]);
```

**2. Your app's `Access`.** Give `Policy.make` the actor schema, the user each kind of actor is or
acts for, and where its roles come from (`listRolesOf` stands for your own query).
`Match.discriminatorsExhaustive` is Effect's: a type error if an actor type has no handler.

```ts
export const Access = Policy.make({
  actor: Actor,
  key: 'app/Access',
  // The user each kind of actor is or acts for: one handler per `actorType`.
  userId: Match.type<typeof Actor.Type>().pipe(
    Match.discriminatorsExhaustive('actorType')({
      user: (user) => user.id,
      agent: (agent) => agent.onBehalfOf.id,
      system: () => undefined, // a system process acts for no user
    }),
  ),
  roles: (actor) => listRolesOf(actor),
});
```

**3. Policies.** One plain object per domain. Each entry is a named check, and an effect:

```ts
// order.policy.ts
import { Access } from './access.ts';

export const OrderPolicy = {
  /** Any order: a role. */
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),
  /** One's own order: the order's owner is the current user. */
  readOwn: (orderId: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const owner = yield* OrderService.ownerOf(orderId);
        return owner === (yield* Access.currentActor.userId);
      }),
    ),
  /** An admin, in person: an assistant acting for one holds its roles, but may not refund. */
  refund: Access.policy(
    'order:refund',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      if (actor.actorType !== 'user') return false;
      return yield* Access.currentActor.hasRole('admin');
    }),
  ),
};
```

**4. Import the policies in your code and yield them:**

```ts
// orders.usecases.ts
import { Access } from './access.ts';
import { OrderPolicy } from './order.policy.ts';

export const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  // Any order with `order:read`, else one's own with `order:read-own`.
  yield* Access.any(OrderPolicy.read, OrderPolicy.readOwn(orderId)).pipe(
    // Someone else's order answers like a missing one, so order ids don't leak.
    Access.denyAs(() => new OrderNotFound({ orderId })),
  );
  return yield* OrderService.find(orderId);
});
```

**5. Run them as someone.** Where a request comes in, provide the actor it runs as:

```ts
// In your HTTP handler, with the actor your authentication decoded from the request:
const order = yield * getOrder(orderId).pipe(Access.provide(actor));
```

`OrderService` stands for your own data access. A policy's requirements (the current actor,
`OrderService`…) show up in the type of the use case that yields it, so a missing one is a type
error. [More](packages/policy/README.md): list scopes (`order:list` / `order:list-own`),
`Access.not`, `Access.withPolicy`, and the HttpApi adapter.

Each policy runs in a `Policy.<name>` span (you can see them in the trees above).
`HttpPolicy.Enforce` turns a request that answered without evaluating any policy into a 500, and
`HttpPolicy.coverage(Api)` lists the endpoints it does not guard, for a test. [More](packages/policy/README.md).

## tail-sampling

Keep the traces that matter, whole, in whatever exporter you use. Provide it over the exporter:

```ts
import * as TailSampling from '@slayers/tail-sampling';

const Observability = TailSampling.layer.pipe(Layer.provideMerge(Otlp.layerJson({ baseUrl })));
```

A trace is kept as soon as one of these is known, and streams from then on:

- it was drawn by chance at its start (`EFFECT_SAMPLE_RATE`, drawn from the trace id, so services
  sampling at the same rate keep the same traces);
- a span fails, dies or answers a 5xx, or an error is logged in it;
- it runs for `EFFECT_SAMPLE_SLOW` (1 second by default);
- the code says so:

```ts
HttpRouter.add('POST', '/payments', pay.pipe(TailSampling.keep)); // always kept
HttpRouter.add('GET', '/health', check.pipe(TailSampling.drop)); // never kept by chance
```

Otherwise it is dropped when its root span ends. Only the traces not drawn are held, at most
`EFFECT_SAMPLE_SLOW` long and 512 spans and logs each. The root span says why
(`tail_sampling.reason`). Under it, `effect-debug`'s dashboard keeps the same traces and the
terminal still prints them all. [More](packages/tail-sampling/README.md).

## Develop

Node 26 and pnpm 11 (`pnpm` downloads the Node version on its own).

```sh
pnpm install
pnpm check   # format, lint, typecheck, test, build
pnpm demo
```

Packages are written in TypeScript with `.ts` imports. Inside the workspace they resolve to
`src/`; `pnpm publish` ships the compiled `dist/`.
