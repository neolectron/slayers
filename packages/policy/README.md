# @slayers/policy

Authorization for Effect applications. It knows nothing about your users, roles, database or auth
provider: you describe your actors with a Schema, and the library gives you the current-actor
service, named and traced policies, combinators and a per-request ledger that refuses an answer
nothing authorized. Its only (peer) dependency is `effect`.

- `@slayers/policy`: `make`, which gives your app its `Access` (everything a use case needs:
  `policy`, `any`, `not`, `denyAs`, `withPolicy`, `RolesCache`, `currentActor`…), `protect` and
  `skipEnforcement`, plus what transports use: `enforce`, `Authorization`, `Forbidden`,
  `PolicyNotEvaluated`.
- `@slayers/policy/http`: the HttpApi adapter (`Enforce` middleware, `Public` annotation,
  `coverage`) and the HttpRouter one (`enforceRoutes`, `enforceAllRoutes`).

Guides, with short examples: [writing policies](../../docs/policy/policies.md),
[enforcement](../../docs/policy/enforcement.md), [HTTP](../../docs/policy/http.md),
[protected services](../../docs/policy/permits.md), [roles](../../docs/policy/roles.md).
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

| Member                                 | What it is                                                                                |
| -------------------------------------- | ----------------------------------------------------------------------------------------- |
| `Access.currentActor`                  | `Effect<Actor, never, CurrentActor>`: your actor, with all its fields.                    |
| `Access.currentActor.hasRole('admin')` | `Effect<boolean>`: whether it holds one of these roles, read with `roles`.                |
| `Access.provide(actor)`                | Pipeable: runs an effect as `actor`.                                                      |
| `Access.policy(name, allows)`          | A named policy: allows when the `Effect<boolean>` `allows` succeeds with `true`.          |
| `Access.named(name, effect)`           | Names any effect as a policy, keeping what it returns.                                    |
| `Access.any(first, second)`            | `first`, or `second` when `first` is forbidden.                                           |
| `Access.not(policy)`                   | Allows what `policy` forbids.                                                             |
| `Access.denyAs(() => error)`           | Pipeable: replaces a denial with your error, such as a not found.                         |
| `Access.withPolicy(policy)`            | Pipeable: runs `policy` first and grants a `Permit`; the last argument of an `Effect.fn`. |
| `Access.RolesCache`                    | The port roles are read through: provide your cache adapter, or `Access.rolesInMemory`.   |

## 2. Define policies

Policies are plain values, or functions when they take arguments. Name them after permissions,
and keep "every" and "own" apart: `order:read` and `order:read-own` are two things you grant
separately. `OrderService` stands for your own data access.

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
        return (yield* OrderService.ownerOf(orderId)) === actor.userId;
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

A policy is always `Access.policy(name, Effect<boolean>)`: one shape, whatever it reads. More
recipes: [writing policies](../../docs/policy/policies.md).

- A **field check** maps the actor: `Effect.map(Access.currentActor, (a) => a.actorType === 'user')`.
- A **role check** gives `Access.policy` an `Effect<boolean>`: `Access.currentActor.hasRole('admin')`.
- An **ownership check** is an effect that reads data: `readOwn` compares the order's owner with
  the actor's own `userId` field. A system actor has none, and the type makes you handle it.
- `refund` also checks the **kind of actor**: an assistant holds the roles of the admin it acts
  for, but may not refund. It is a plain `if` on the actor's own `actorType`: any field you put on
  your actors is there to test, so a rule like "agents may not do this", or one on a field only
  agents have, is ordinary code.

Each named policy runs in a `Policy.<name>` span annotated `policy.decision = allow | deny | error`.

## 3. Apply them in use cases

`yield*` a policy inside the use case, or pipe `Access.withPolicy(policy)` onto an `Effect.fn`.
`Access.any(first, second)` succeeds with the first alternative not forbidden (other errors stop
it; denied alternatives do not mark the trace as failed).

```ts
// orders.usecases.ts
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
      Effect.andThen(Access.currentActor),
      Effect.andThen((actor) =>
        actor.actorType === 'system' ? Effect.succeed([]) : OrderService.listOwn(actor.userId),
      ),
    ),
  );
});
```

A list has no single order to check, so `listOrders` picks the query with the policy that
allowed: `listAll()` for `order:list`, `listOwn(actor.userId)` for `order:list-own`.

**Ownership denial → not found.** When a policy proves the caller does not own a resource, a 403
tells them the id exists. Map that denial with `Access.denyAs(() => new XNotFound(...))`, so a
foreign id and a missing one answer the same.

These examples run as a test: [`Readme.test.ts`](src/Readme.test.ts).

## 4. Enforce: every request evaluates a policy

Every policy requires `Policy.Authorization`: an effect that evaluates one, and that nothing
enforces, does not compile. A transport discharges it (`HttpPolicy.Enforce`,
`HttpPolicy.enforceRoutes`, `Policy.enforce`), and `Policy.skipEnforcement(reason)` exempts a whole
unit of work (a job, a unit test); inside an enforced one it exempts nothing. See
[enforcement](../../docs/policy/enforcement.md).

`Policy.enforce(operation)(effect)` runs `effect` with a fresh ledger that every named policy
marks with its decision. If the effect succeeds and no policy allowed it, it dies with
`PolicyNotEvaluated`: the result was produced without an authorization decision, so it must not be
sent. That covers a handler that evaluated no policy, and one that caught a denial and answered
anyway (`Effect.ignore`, a broad `Effect.catch`): to fall back on another policy, use
`Access.any`. Only a decision at the top of the use case counts: a policy that allows inside a
`not`, or inside another policy that denied, does not. It is a defect, not an error, so no
`catchTag` in a handler can turn it back into an answer. Failures (a denial, an invalid payload)
pass through.

### HttpApi

```ts
import * as HttpPolicy from '@slayers/policy/http';

const Api = HttpApi.make('api')
  .add(HealthGroup.annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' }))
  .add(DocumentsGroup.middleware(Authentication))
  .middleware(HttpPolicy.Enforce); // last, so it guards every group above

const DocumentsLive = HttpApiBuilder.group(Api, 'documents', (handlers) => …).pipe(
  Layer.provide([AuthenticationLive, HttpPolicy.layer]),
);
```

A non-public endpoint that answers without evaluating a policy responds 500 and logs the
`PolicyNotEvaluated` defect, in every environment, so tests fail loudly on it. The static half is a
test:

```ts
const { unguarded, public: publicEndpoints } = HttpPolicy.coverage(Api);
expect(unguarded).toEqual([]); // a group added after `.middleware(HttpPolicy.Enforce)` shows up here
expect([...publicEndpoints.keys()]).toEqual(['health.health']); // reviewed public endpoints
```

## 5. Testing with a fake actor

Provide any actor with `Access.provide`, and a fake repository when the policy reads one. A policy
tested on its own is exempt from enforcement.

```ts
it.effect('denies an order of another user', () =>
  Effect.gen(function* () {
    const denied = yield* OrderPolicy.readOwn('order-of-kim').pipe(
      Policy.skipEnforcement('unit test'),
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
