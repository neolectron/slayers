# slayers

**A sack of layers for Effect programmers.**

Small focused packages for [Effect](https://effect.website). Each one is a service or a layer you drop into your program. Extracted from real working production apps.

| Package                                            | What you get                                                                                                                                    |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@slayers/effect-debug`](packages/effect-debug)   | Span trees in your terminal, a live telemetry dashboard, an MCP server for agents, quiet HTTP error logging, and a CLI that maps your services. |
| [`@slayers/tail-sampling`](packages/tail-sampling) | Tail sampling for any exporter: failed, slow and marked traces kept whole, as soon as it is known.                                              |
| [`@slayers/effect-kysely`](packages/effect-kysely) | Kysely queries as Effects: typed SQL errors, cancellable queries, nested transactions.                                                          |
| [`@slayers/policy`](packages/policy)               | Authorization: actors, named and traced policies, and per-request enforcement.                                                                  |

## Effect-debug

Help you and your agent observe and **debug Effect apps while building**.

**A single line change**, and see what happens in your Effect app without running any containers to the side.

**In the terminal and webUI**, your logs, traces, errors, and defects prints as one tree:

![Pretty span trees in the terminal](docs/pretty-logger.png)

![The live telemetry dashboard](docs/live-telemetry.png)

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

**For your coding agent**, the same layer serves an MCP server at `/_debug/telemetry/mcp`: tools to search traces, logs, grouped errors and metrics, and [MCP Events](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/3415-events-extension.md) that wake the agent with the whole trace and stack as soon as a request fails, see [how](packages/effect-debug/README.md#mcp-the-same-data-for-agents).

Bring your own storage layer to persist traces and logs if your app kills or reloads, see [how](packages/effect-debug/README.md#where-the-data-lives).

**No build step, no CDN, no dependency**
The dashboard is an `effect/ui` app that the server hands to the browser as plain modules. Provide it only where you want it. Configure it with `Effect.Config`: see
[the package README](packages/effect-debug/README.md).

## Effect-kysely (a nice querybuilder)

A kysely adapter for Effect that supports transactions, rollbacks, and doesn't patch Kysely's builders.

**Usage**

```ts
import * as EffectKysely from '@slayers/effect-kysely';

class Database extends Context.Service<Database, EffectKysely.EffectKysely<DB>>()('app/Database') {
  static readonly layer = Layer.effect(this, EffectKysely.scoped(connect)); // destroyed with its scope
}

const insertOrder = Effect.fn('Orders.insert')(function* (order: NewOrder) {
  const db = yield* Database;
  yield* db.insertInto('orders').values(order).$call(db.execute);
});
```

**First class transactions**

A transaction begins when its effect starts, commits when it succeeds, and rolls back if it fails, dies or is interrupted.

Inside a transaction, every db query at any depth of the call
stack uses the transaction's connection. Unlike most querybuilders there's no transaction argument (you can if you wish tho):

```ts
// Repository functions: they know the database, not whether a transaction is open.
const insertOrder = Effect.fn('Orders.insert')(...);
const reserveStock = Effect.fn('Orders.reserveStock')(function* (order: NewOrder) {...}, EffectKysely.requireTransaction); // typesafe requirement of transactions !! 🔥

const placeOrder = (order: NewOrder) =>
  Effect.gen(function* () {
    const db = yield* Database;
    yield* Effect.gen(function* () {
      // BEGIN only this Effect run in the transaction
      yield* insertOrder(order);
      yield* reserveStock(order);
      yield* db.afterCommit(sendConfirmation(order));
      // COMMIT, or ROLLBACK if anything above failed
    }).pipe(db.transaction); // Also clears the Transaction flag if any
  });
```

A transaction inside a transaction becomes a savepoint. Functions that are only correct inside a transaction (`FOR UPDATE`, advisory locks) can say so with `EffectKysely.requireTransaction`, and
calling them outside one is a type error. PostgreSQL errors become `SqlError`s with a reason you can match, like `UniqueViolation`. [More](packages/effect-kysely/README.md).

## Policy system

**An Effectful policy system** that help you build robust permission checks.

- You can enforce each routes to have a policy.
- Dynamically fetch for owner of ressources to check their permissions.
- Bring your own Actors to check who's acting on a ressource

**1. Who can act.** Describe your actors with a Schema. Any field you add is yours, and policies read it, typed.

```ts
// access.ts
import { Schema } from 'effect';
import * as Policy from '@slayers/policy';

const UserActor = Schema.Struct({ actorType: Schema.Literal('user'), userId: Schema.String });
const AgentActor = Schema.Struct({
  actorType: Schema.Literal('agent'),
  runId: Schema.String,
  userId: Schema.String, // the user it acts for
});
const SystemActor = Schema.Struct({ actorType: Schema.Literal('system'), process: Schema.String });
const Actor = Schema.Union([UserActor, AgentActor, SystemActor]);
```

**2. Your app's `Access`.** Give `Policy.make` the actor schema and where its roles come from.

```ts
export const Access = Policy.make({
  actor: Actor,
  key: 'app/Access',
  roles: (actor) => listRolesOf(actor), // provide an Effect that resolves the possible roles for an actor.
});
```

**3. Policies.** Define your policies **per domain**, a simple plain object.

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
        const actor = yield* Access.currentActor; // your actor, with its own fields
        if (actor.actorType === 'system') return false; // acts for no user
        const owner = yield* OrderService.getOwnerOf(orderId);
        return owner === actor.userId; // the current actor is the owner of the order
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

**5. Provide your actor:** and get a type error if you forget. No more missed unprotected routes

```ts
// In your HTTP handler, with the actor your authentication decoded from the request:
Effect.gen(function* () {
  const order = yield* getOrder(orderId).pipe(Access.provide(actor));
});
```

A policy's requirements (the current actor,`OrderService`…) show up in the type of the Effect that yields it, so a missing one is a type error. [More](packages/policy/README.md)

Each policy runs in a `Policy.<name>` span (you can see them in the trees above).
`HttpPolicy.Enforce` turns a request that answered without evaluating any policy into a 500, and `HttpPolicy.coverage(Api)` lists the endpoints it does not guard, for a test. [More](packages/policy/README.md).

## Tail-sampler

Keep the traces that matter, whole, in whatever exporter you use.

```ts
import * as TailSampling from '@slayers/tail-sampling';

const Observability = TailSampling.layer.pipe(Layer.provideMerge(Otlp.layerJson({ baseUrl })));
```

A trace is kept as soon as one of these is known, and streams from then on:

- it was drawn by chance at its start (`EFFECT_SAMPLE_RATE`, drawn from the trace id, so services sampling at the same rate keep the same traces);
- a span fails, dies or answers a 5xx, or an error is logged in it;
- it runs for `EFFECT_SAMPLE_SLOW` (1 second by default);
- or if the code says so:

```ts
HttpRouter.add('POST', '/payments', pay.pipe(TailSampling.keep)); // always kept
HttpRouter.add('GET', '/health', check.pipe(TailSampling.drop)); // never kept by chance
```

Otherwise it is dropped when its root span ends. Only the traces not drawn are held, at most
`EFFECT_SAMPLE_SLOW` long and 512 spans and logs each. The root span says why
(`tail_sampling.reason`). Under it, `effect-debug`'s dashboard keeps the same traces and the terminal still prints them all. [More](packages/tail-sampling/README.md).
