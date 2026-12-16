[Documentation](README.md) › Writing policies

# Writing policies

A policy has one shape: a name and an `Effect<boolean>`.

```ts
Access.policy(name, allows); // allows: Effect<boolean, E, R>  →  Policy<E | Forbidden, R>
```

- `true` allows, `false` denies with `Forbidden` (a 403 in `HttpApi`).
- A failure of `allows` (the database is down) keeps its own error: it's not a denial.
- Whatever `allows` needs (the actor, your services) shows up in the policy's type.

## Every kind of check

```ts
export const OrderPolicy = {
  // a field of the actor
  signedIn: Access.policy(
    'order:signed-in',
    Effect.map(Access.currentActor, (actor) => actor.actorType === 'user'),
  ),

  // a role
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),

  // ownership: read your data
  readOwn: (orderId: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const actor = yield* Access.currentActor;
        if (actor.actorType === 'system') return false;
        return (yield* OrderRepo.use((orders) => orders.ownerOf(orderId))) === actor.userId;
      }),
    ),

  // several conditions: one policy, one name, one decision
  refund: Access.policy(
    'order:refund',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      if (actor.actorType !== 'user') return false; // in person, not an agent acting for one
      return yield* Access.currentActor.hasRole('admin');
    }),
  ),

  // an external service: a feature flag, a billing plan…
  export: Access.policy(
    'order:export',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      return yield* Billing.use((billing) => billing.hasFeature(actor, 'exports')); // …
    }),
  ),

  // anyone, but named and traced: public reads, system jobs
  browse: Access.policy('catalog:browse', Effect.succeed(true)),
};
```

Name policies after permissions, and keep "every" and "own" apart: `order:read` and
`order:read-own` are two things you grant separately.

## Combine them

```ts
// the first, or the second when the first denies: still a Policy
Access.any(OrderPolicy.read, OrderPolicy.readOwn(id));

// three alternatives
Access.any(OrderPolicy.read, Access.any(OrderPolicy.readOwn(id), OrderPolicy.readShared(id)));

// allows what it denies: still a Policy
Access.not(OrderPolicy.suspended);

// both: two withPolicy around the same effect
orders
  .find(id)
  .pipe(Access.withPolicy(OrderPolicy.signedIn), Access.withPolicy(OrderPolicy.readOwn(id)));
```

`any` stops on a real error (other than `Forbidden`): it only tries the alternative on a denial.

## Answer a denial differently: `denyAs`

A 403 on `GET /orders/42` tells the caller order 42 exists. Answer it like a missing one, at the use
site, where the id is known:

```ts
orders.find(id).pipe(
  Access.withPolicy(Access.any(OrderPolicy.read, OrderPolicy.readOwn(id))),
  Access.denyAs(() => new OrderNotFound({ id })), // 404 instead of 403
);

// the same policy, answered as a 403 somewhere else
exports.run(id).pipe(Access.withPolicy(OrderPolicy.readOwn(id)));
```

Keep policies returning `true`/`false` rather than failing with their own errors: `any` needs to
recognize a denial, and the same policy can deserve a 404 in one place and a 403 in another.

## Run a policy on its own

A policy is a plain `Effect<void, Forbidden | E, R>`: yield it, test it, or run it with `Effect.exit`.

```ts
const canRefund = OrderPolicy.refund.pipe(Effect.isSuccess); // Effect<boolean>, e.g. to show a button
```

To guard data with it, wrap the data with `withPolicy`: [Guarding your data](guarded.md).

---

Next: [Guarding your data](guarded.md) · See also: [Recipes](recipes.md), [Testing](testing.md), [Tracing](tracing.md)
