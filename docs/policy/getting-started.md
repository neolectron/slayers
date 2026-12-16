[Documentation](README.md) › Getting started

# Getting started

From zero to code that can't read orders without a policy. This example runs as a test:
[`Readme.test.ts`](../../packages/policy/src/Readme.test.ts).

```sh
pnpm add @slayers/policy effect
```

## 1. Who acts

Describe your actors with a Schema, and give `Policy.make` a key and where roles come from.

```ts
// access.ts
import { Effect, Schema } from 'effect';
import * as Policy from '@slayers/policy';

const UserActor = Schema.Struct({ actorType: Schema.Literal('user'), userId: Schema.String });
const SystemActor = Schema.Struct({ actorType: Schema.Literal('system'), process: Schema.String });
export const Actor = Schema.Union([UserActor, SystemActor]);

export const Access = Policy.make({
  actor: Actor,
  key: 'my-app/Access',
  roles: (actor) => listRolesOf(actor), // your query: Effect<ReadonlyArray<'admin' | 'sdr'>>
});
```

By default, every role check runs `roles` again. To load them once per request, provide the
in-memory cache around the request:

```ts
program.pipe(Effect.provideServiceEffect(Access.RolesCache, Access.rolesInMemory));

// or use your own caching like redis
const RedisRolesCache = Layer.effect(
  Access.RolesCache,
  Effect.sync(() => {
    const redis = new IORedis({ … });
    return {
      lookup: (actor, load) => … // read `roles:${actor.userId}`, else run `load` and store it
    };
  }),
);
```

More: [Actors](actors.md) (agents, tenants…), [Roles](roles.md) (the full Redis adapter).

## 2. Policies

A policy is a name and an `Effect<boolean>`: `true` allows, `false` denies. Group them per domain.

```ts
// order.policy.ts
export const OrderPolicy = {
  // admins read every order
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),

  // a user reads the orders they own
  readOwn: (orderId: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const actor = yield* Access.currentActor;
        if (actor.actorType === 'system') return false; // the system owns no order
        const owner = yield* OrderRepo.use((orders) => orders.ownerOf(orderId));
        return owner === actor.userId;
      }),
    ),
};
```

Every kind of check: [Writing policies](policies.md).

## 3. Data that requires a policy (optional)

This step is optional: policies work without it. It makes forgetting a policy a **type error**.

Add `Policy.Required` to the type of the methods that must only run under a policy. Methods without
it stay free to call, and the implementation doesn't change.

```ts
// order.repo.ts
class OrderRepo extends Context.Service<
  OrderRepo,
  {
    readonly ownerOf: (orderId: string) => Effect.Effect<string | undefined>; // free to call
    readonly find: (orderId: string) => Effect.Effect<Order | undefined, SqlError, Policy.Required>;
  }
>()('my-app/OrderRepo') {
  static readonly layer = Layer.effect(OrderRepo, Effect.gen(function* () {
    const db = yield* Database; // your database
    return OrderRepo.of({
      ownerOf: (orderId) => …,
      find: (orderId) => …, // a plain query: no policy code in here
    });
  }));
}
```

```ts
orders.find(id); // ❌ type error: Policy.Required is missing
orders.ownerOf(id); // ✅ not flagged
```

More: [Guarding your data](guarded.md).

## 4. Apply the policy

`Access.withPolicy(policy)` runs the policy, then the effect it wraps. A denial fails with
`Forbidden` and the query never runs.

```ts
// orders.ts
class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly orderId: string }> {}

export const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  const orders = yield* OrderRepo;
  return yield* orders.find(orderId).pipe(
    // admins, else the owner
    Access.withPolicy(Access.any(OrderPolicy.read, OrderPolicy.readOwn(orderId))),
    // someone else's order looks missing (404), so ids don't leak
    Access.denyAs(() => new OrderNotFound({ orderId })),
  );
});
```

What doesn't compile once `find` requires a policy:

```ts
Effect.gen(function* () {
  yield* OrderPolicy.read; // run before, not around
  return yield* orders.find(id); // ❌ type error: Policy.Required is missing
});

orders.find(id).pipe(Access.withPolicy(Effect.ignore(OrderPolicy.read))); // ❌ not a Policy: a swallowed denial unlocks nothing
orders.find(id).pipe(Access.withPolicy(Effect.void)); // ❌ not a Policy
```

## 5. Run it as an actor

Not optional: a policy reads the current actor, so code that runs one requires it in its type, and
running it without an actor is a type error.

```ts
getOrder('order-1'); // Effect<Order | undefined, …, CurrentActor | OrderRepo | …>: needs an actor

// anywhere: an HTTP handler, an MCP tool, a job
getOrder('order-1').pipe(Access.provide(actor)); // ✅

Effect.runPromise(getOrder('order-1').pipe(Effect.provide(OrderRepo.layer))); // ❌ type error: no actor
```

With `HttpApi`, you don't write this: the [HTTP gate](http.md) authenticates the request and provides
the actor for you. Elsewhere (raw routes, MCP tools, jobs): [Other transports](transports.md).

---

Next: [Actors](actors.md) · See also: [Writing policies](policies.md), [Guarding your data](guarded.md)
