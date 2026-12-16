[Documentation](README.md) › Getting started

# Getting started

From zero to a use case that can't read orders without a policy. This example runs as a test:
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

More on modeling actors (agents, tenants…): [Actors](actors.md).

## 2. Policies

A policy is a name and an `Effect<boolean>`. Group them per domain.

```ts
// order.policy.ts
export const OrderPolicy = {
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),
  readOwn: (orderId: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const actor = yield* Access.currentActor;
        if (actor.actorType === 'system') return false;
        return (yield* OrderRepo.use((orders) => orders.ownerOf(orderId))) === actor.userId;
      }),
    ),
};
```

Every kind of check: [Writing policies](policies.md).

## 3. Data that requires a policy

Add `Policy.Required` to the methods that must only run under a policy. Only the type changes.

```ts
// order.repo.ts
class OrderRepo extends Context.Service<
  OrderRepo,
  {
    readonly ownerOf: (orderId: string) => Effect.Effect<string | undefined>;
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

More: [Guarding your data](guarded.md).

## 4. Use cases

`Access.withPolicy(policy)` runs the policy, then the query. A denial fails with `Forbidden`.

```ts
// orders.usecases.ts
class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly orderId: string }> {}

export const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  const orders = yield* OrderRepo;
  return yield* orders.find(orderId).pipe(
    Access.withPolicy(Access.any(OrderPolicy.read, OrderPolicy.readOwn(orderId))),
    Access.denyAs(() => new OrderNotFound({ orderId })), // a foreign order looks missing
  );
});
```

## 5. Run it as an actor

```ts
// anywhere: an HTTP handler, an MCP tool, a job
const order = getOrder('order-1').pipe(Access.provide(actor));
```

For `HttpApi`, the [HTTP gate](http.md) authenticates and provides the actor for you.

---

Next: [Actors](actors.md) · See also: [Writing policies](policies.md), [Guarding your data](guarded.md)
