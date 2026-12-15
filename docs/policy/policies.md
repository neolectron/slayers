# Writing policies

A policy has one shape: a name and an `Effect<boolean>`.

```ts
Access.policy(name, allows); // allows: Effect<boolean, E, R>
```

`true` allows, `false` denies with `Forbidden`, a failure of `allows` is an error (traced as
`policy.decision = error`). Whatever the effect needs (the current actor, your database) shows up in
the policy's type.

## Recipes

```ts
import { Effect } from 'effect';
import { Access } from './access.ts';

export const OrderPolicy = {
  // A field of the actor: map it.
  signedIn: Access.policy(
    'order:signed-in',
    Effect.map(Access.currentActor, (actor) => actor.actorType === 'user'),
  ),

  // A role: hasRole is already an Effect<boolean>.
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),

  // Data: read it in an Effect.gen, with your own services.
  readOwn: (orderId: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const actor = yield* Access.currentActor;
        if (actor.actorType === 'system') return false;
        return (yield* OrderRepo.ownerOf(orderId)) === actor.userId;
      }),
    ),

  // Several conditions at once: one policy, one name, one decision.
  refund: Access.policy(
    'order:refund',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      if (actor.actorType !== 'user') return false; // in person, not an agent
      return yield* Access.currentActor.hasRole('admin');
    }),
  ),

  // A constant: a route that anyone may use, but that you want named and traced.
  browse: Access.policy('catalog:browse', Effect.succeed(true)),
};
```

## Combining policies

```ts
Access.any(OrderPolicy.read, OrderPolicy.readOwn(id)); // the second when the first denies
Access.not(OrderPolicy.read); // allows what it denies
OrderPolicy.readOwn(id).pipe(Access.denyAs(() => new OrderNotFound({ id }))); // a denial as a 404
```

## `named`: when the decision isn't a boolean

`Access.named(name, effect)` names any effect as a policy: it allows when the effect succeeds, and
keeps what it returns. Use it to group policies under one name, or when the check returns data:

```ts
// The scope a list may read: decided once, used by the query.
const listScope = Access.named(
  'order:list',
  Access.any(
    OrderPolicy.read.pipe(Effect.as('all' as const)),
    OrderPolicy.signedIn.pipe(Effect.as('own' as const)),
  ),
);
```

Terms: [glossary](../../packages/policy/GLOSSARY.md).
