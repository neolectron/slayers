# @slayers/policy

Authorization for Effect applications. It knows nothing about your users, roles, database or auth
provider: you describe your actors with a Schema, and the library gives you the current-actor
service, named and traced policies, combinators, and a way to make any method require a policy, so
reaching your data without one is a type error. Its only (peer) dependency is `effect`.

- `@slayers/policy`: `make`, which gives your app its `Access` (`policy`, `any`, `not`, `denyAs`,
  `withPolicy`, `currentActor`, `RolesCache`…), plus `Required`, `Policy` and `Forbidden`.
- `@slayers/policy/http`: the optional `HttpApi` gate (`makeGate`, `Requires`, `Public`).

Guides, with short examples: [writing policies](../../docs/policy/policies.md),
[guarding your data](../../docs/policy/guarded.md), [HTTP](../../docs/policy/http.md),
[roles](../../docs/policy/roles.md).
The words they use: [glossary](GLOSSARY.md).

## 1. Define your actors

Any shape works, and any field you put on an actor is yours: `yield* Access.currentActor` gives
the actor back, typed. A union with a field that says which kind of actor it is (`actorType` here)
reads best: a plain `if` or `switch` on it narrows to that kind, with its fields. Then tell `make`
where an actor's roles come from (`roles`, a plain function or an effect that loads them).
`listRolesOf` stands for your own query, here an `Effect<ReadonlyArray<'admin' | 'sdr'>>`.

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

export const Access = Policy.make({
  actor: Actor,
  key: 'my-app/Access',
  roles: listRolesOf,
});
```

On the current actor, `yield* Access.currentActor.hasRole('admin')` is then typed with your roles
(`hasRole('owner')` is a type error here) and needs what `roles` needs. Without `roles`, `hasRole`
takes no role. When the roles are on the actor, `roles: (staff) => staff.roles` works too. Each
check loads them, unless you provide an `Access.RolesCache` adapter where it should apply: yours,
or `Access.rolesInMemory` ([roles](../../docs/policy/roles.md)).

`Access` is typed from the schema, with no type argument or declaration merging:

| Member                                 | What it is                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `Access.currentActor`                  | `Effect<Actor, never, CurrentActor>`: your actor, with all its fields.     |
| `Access.currentActor.hasRole('admin')` | `Effect<boolean>`: whether it holds one of these roles, read with `roles`. |
| `Access.provide(actor)`                | Pipeable: runs an effect as `actor`.                                       |
| `Access.policy(name, allows)`          | A named `Policy`: allows when the `Effect<boolean>` `allows` is `true`.    |
| `Access.named(name, effect)`           | Names any effect as a policy, keeping what it returns.                     |
| `Access.any(first, second)`            | `first`, or `second` when `first` is forbidden.                            |
| `Access.not(policy)`                   | Allows what `policy` forbids.                                              |
| `Access.denyAs(() => error)`           | Pipeable: replaces a denial with your error, such as a not found.          |
| `Access.withPolicy(policy)`            | Pipeable: runs `policy`, then the effect with `Policy.Required`.           |

## 2. Define policies

Policies are plain values, or functions when they take arguments. Name them after permissions,
and keep "every" and "own" apart: `order:read` and `order:read-own` are two things you grant
separately. `OrderRepo` stands for your own data access (section 3).

```ts
// order.policy.ts
import { Access } from './access.ts';

export const OrderPolicy = {
  /** Any order: a role. */
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),
  /** One's own order: compares the order's owner with the current user. */
  readOwn: (orderId: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const actor = yield* Access.currentActor;
        if (actor.actorType === 'system') return false; // acts for no user
        return (yield* OrderRepo.use((orders) => orders.ownerOf(orderId))) === actor.userId;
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

A policy is always `Access.policy(name, Effect<boolean>)`: one shape, whatever it reads.

- A **field check** maps the actor: `Effect.map(Access.currentActor, (a) => a.actorType === 'user')`.
- A **role check** gives `Access.policy` an `Effect<boolean>`: `Access.currentActor.hasRole('admin')`.
- An **ownership check** is an effect that reads data: `readOwn` compares the order's owner with
  the actor's own `userId` field. A system actor has none, and the type makes you handle it.
- `refund` also checks the **kind of actor**: an assistant holds the roles of the admin it acts
  for, but may not refund. It is a plain `if` on the actor's own `actorType`: any field you put on
  your actors is there to test, so a rule like "agents may not do this", or one on a field only
  agents have, is ordinary code.

Each named policy runs in a `Policy.<name>` span annotated `policy.decision = allow | deny | error`.

## 3. Guard your data, apply policies in use cases

Put `Policy.Required` in the requirements of the methods that must only run under a policy. Only
the types change: an implementation that requires less than its interface is accepted.

```ts
// order.repo.ts
class OrderRepo extends Context.Service<
  OrderRepo,
  {
    readonly ownerOf: (orderId: string) => Effect.Effect<string | undefined>; // free to call
    readonly find: (orderId: string) => Effect.Effect<Order | undefined, SqlError, Policy.Required>;
    readonly listAll: () => Effect.Effect<ReadonlyArray<Order>, SqlError, Policy.Required>;
    readonly listOwn: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<Order>, SqlError, Policy.Required>;
  }
>()('my-app/OrderRepo') {}
```

`Access.withPolicy(policy)` runs the policy, then the effect it wraps with `Policy.Required`. A denial
fails with `Forbidden` before it runs. Reading the repository without it doesn't compile, in an HTTP
route, an MCP tool or a job alike.

```ts
// orders.usecases.ts
class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly orderId: string }> {}

const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  const orders = yield* OrderRepo;
  return yield* orders.find(orderId).pipe(
    // Any order with `order:read`, else one's own with `order:read-own`.
    Access.withPolicy(Access.any(OrderPolicy.read, OrderPolicy.readOwn(orderId))),
    // Someone else's order answers like a missing one, so order ids don't leak.
    Access.denyAs(() => new OrderNotFound({ orderId })),
  );
});

const listOrders = Effect.fn('Orders.list')(function* () {
  const orders = yield* OrderRepo;
  const actor = yield* Access.currentActor;
  // Every order with `order:list`, else one's own with `order:list-own`, else Forbidden.
  return yield* Access.any(
    orders.listAll().pipe(Access.withPolicy(OrderPolicy.list)),
    (actor.actorType === 'system' ? Effect.succeed([]) : orders.listOwn(actor.userId)).pipe(
      Access.withPolicy(OrderPolicy.listOwn),
    ),
  );
});
```

- `withPolicy` has to **wrap** what it guards: a policy `yield*`ed before the query doesn't
  provide `Policy.Required`.
- It takes a `Policy` (from `Access.policy`, `any`, `not`), not any effect: `Effect.ignore(policy)`
  is a plain effect, so a swallowed denial can't unlock anything.
- A policy that depends on an argument goes in the body, as above; one that doesn't can be the last
  argument of an `Effect.fn`: `Effect.fn('Orders.mine')(function* () { … }, Access.withPolicy(p))`.
- `Access.any(first, second)` succeeds with the first alternative not forbidden (other errors stop
  it; denied alternatives do not mark the trace as failed).
- **Ownership denial → not found.** `Access.denyAs(() => new XNotFound(...))` answers a foreign id
  like a missing one.

These examples run as a test: [`Readme.test.ts`](src/Readme.test.ts).

## 4. HttpApi: the gate (optional)

One middleware authenticates each request and runs the policy its endpoint declares, before the
handler:

```ts
import * as HttpPolicy from '@slayers/policy/http';

const Gate = HttpPolicy.makeGate(Access, { authenticate, error: Unauthorized });

const OrdersGroup = HttpApiGroup.make('orders')
  .add(HttpApiEndpoint.get('get', '/orders/:id', { success: Order }))
  .annotateEndpoints(HttpPolicy.Requires, OrderPolicy.signedIn)
  .middleware(Gate.Middleware);

expect(Gate.coverage(Api).missing).toEqual([]); // in a test: every endpoint declares a policy
```

401 when authentication fails, 403 when the policy denies. See [HTTP](../../docs/policy/http.md),
[roles](../../docs/policy/roles.md).

## 5. Testing with a fake actor

Provide any actor with `Access.provide`, and a fake repository when the policy reads one.

```ts
it.effect('denies an order of another user', () =>
  Effect.gen(function* () {
    const denied = yield* OrderPolicy.readOwn('order-of-kim').pipe(
      Access.provide(UserActor.make({ actorType: 'user', userId: 'sam' })),
      Effect.flip,
    );
    assert.instanceOf(denied, Policy.Forbidden);
  }).pipe(Effect.provide([OrdersTest, RolesTest])),
);
```

## Scripts

`pnpm test`, `pnpm typecheck` (effect-tsgo) and `pnpm build`. Lint and format run from the
repository root.
