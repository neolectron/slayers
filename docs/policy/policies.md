# Writing policies

A policy has one shape: a name and an `Effect<boolean>`.

```ts
Access.policy(name, allows); // allows: Effect<boolean, E, R> → Policy<E | Forbidden, R>
```

`true` allows, `false` denies with `Forbidden` (a 403 in `HttpApi`), a failure of `allows` keeps its
own error (traced as `policy.decision = error`). Whatever the effect needs (the current actor, your
database) shows up in the policy's type. Each policy runs in a `Policy.<name>` span.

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
        return (yield* OrderRepo.use((orders) => orders.ownerOf(orderId))) === actor.userId;
      }),
    ),

  // Several conditions: one policy, one name, one decision.
  refund: Access.policy(
    'order:refund',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      if (actor.actorType !== 'user') return false; // in person, not an agent
      return yield* Access.currentActor.hasRole('admin');
    }),
  ),

  // Anyone, named and traced: a job, a public read.
  browse: Access.policy('catalog:browse', Effect.succeed(true)),
};
```

## Combining

```ts
Access.any(OrderPolicy.read, OrderPolicy.readOwn(id)); // a Policy: the second when the first denies
Access.not(OrderPolicy.read); // a Policy: allows what it denies
```

## Answering a denial differently: `denyAs`

A denial is `Forbidden`. Where a 403 would leak that a resource exists, answer it as something else,
at the use site, where the id is known:

```ts
orders.find(id).pipe(
  Access.withPolicy(Access.any(OrderPolicy.read, OrderPolicy.readOwn(id))),
  Access.denyAs(() => new OrderNotFound({ id })),
);
```

Keep policies returning `true`/`false` rather than failing with their own errors: `any` tries the
second alternative only on a denial, and the same policy may answer 404 in one use case and 403 in
another.

Terms: [glossary](../../packages/policy/GLOSSARY.md).
