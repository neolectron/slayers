# @slayers/policy

Authorization for Effect applications. It knows nothing about your users, roles, database or auth
provider: you describe your actors with a Schema, and the library gives you the current-actor
service, named and traced policies, combinators and a per-request ledger that refuses an answer
nothing authorized. Its only (peer) dependency is `effect`.

- `@slayers/policy`: `make`, which gives your app its `Access` (everything a use case needs:
  `policy`, `any`, `not`, `denyAs`, `withPolicy`, `currentActor`…), plus what transports use:
  `enforce`, `audit`, `Forbidden`, `PolicyNotEvaluated`.
- `@slayers/policy/http`: the HttpApi adapter (`Enforce` middleware, `Public` annotation, `coverage`).

## 1. Define your actors

Any shape works. A union with a field of your own that says which kind of actor it is
(`actorType` here) reads best: a plain `if` or `switch` on it narrows to that kind, with its
fields, and `Match.discriminatorsExhaustive('actorType')` groups code by actor type, with a type
error for a forgotten one. Then tell `make` two things about an actor: which user
it is or acts for (`userId`), and its roles (`roles`, a plain function or an effect that loads
them). `listRolesOf` stands for your own query, here an `Effect<ReadonlyArray<'admin' | 'sdr'>>`.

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

/** The user each kind of actor is or acts for. */
const userIdOf = Match.type<typeof Actor.Type>().pipe(
  Match.discriminatorsExhaustive('actorType')({
    user: (user) => user.id,
    agent: (agent) => agent.onBehalfOf.id,
    system: () => undefined, // a system process acts for no user
  }),
);

export const Access = Policy.make({
  actor: Actor,
  key: 'my-app/Access',
  userId: userIdOf,
  roles: listRolesOf,
});
```

On the current actor, `yield* Access.currentActor.hasRole('admin')` is then typed with your roles
(`hasRole('owner')` is a type error here) and needs what `roles` needs, and
`yield* Access.currentActor.userId` is the user id, or `Forbidden` for a system process. Without
`roles`, `hasRole` takes no role; without `userId`, `userId` is always `Forbidden`. When the roles
are on the actor, `roles: (staff) => staff.roles` works too.

`Access` is typed from the schema, with no type argument or declaration merging:

| Member                                 | What it is                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------- |
| `Access.currentActor`                  | `Effect<Actor, never, CurrentActor>`.                                        |
| `Access.currentActor.hasRole('admin')` | `Effect<boolean>`: whether it holds one of these roles, read with `roles`.   |
| `Access.currentActor.userId`           | `Effect<string, Forbidden>`: the user it is or acts for, read with `userId`. |
| `Access.provide(actor)`                | Pipeable: runs an effect as `actor`.                                         |
| `Access.policy(name, allows)`          | A named policy from an `Effect<boolean>` or a predicate over the actor.      |
| `Access.policyEffect(name, allows)`    | A named policy from `(actor) => Effect<boolean>`.                            |
| `Access.named(name, effect)`           | Names any effect as a policy, keeping what it returns.                       |
| `Access.any(first, second)`            | `first`, or `second` when `first` is forbidden.                              |
| `Access.not(policy)`                   | Allows what `policy` forbids.                                                |
| `Access.denyAs(() => error)`           | Pipeable: replaces a denial with your error, such as a not found.            |
| `Access.withPolicy(policy)`            | Pipeable: runs `policy` first; the last argument of an `Effect.fn`.          |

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

- A **role check** gives `Access.policy` an `Effect<boolean>`: `Access.currentActor.hasRole('admin')`.
- An **ownership check** is an effect that reads data: `readOwn` compares the order's owner with
  `Access.currentActor.userId`.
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
      Effect.andThen(Access.currentActor.userId),
      Effect.andThen((userId) => OrderService.listOwn(userId)),
    ),
  );
});
```

A list has no single order to check, so `listOrders` picks the query with the policy that
allowed: `listAll()` for `order:list`, `listOwn(userId)` for `order:list-own`.

**Ownership denial → not found.** When a policy proves the caller does not own a resource, a 403
tells them the id exists. Map that denial with `Access.denyAs(() => new XNotFound(...))`, so a
foreign id and a missing one answer the same.

These examples run as a test: [`Readme.test.ts`](src/Readme.test.ts).

## 4. Enforce: every request evaluates a policy

`Policy.enforce(operation)(effect)` runs `effect` with a fresh ledger that every named policy
marks. If the effect succeeds and no policy was evaluated, it dies with `PolicyNotEvaluated`: the
result was produced without an authorization decision, so it must not be sent. Failures (a denial,
an invalid payload) pass through. `Policy.audit(effect)` returns `{ value, policies }` for
transports that report the defect themselves (an MCP dispatcher, a tool loop).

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

Provide any actor with `Access.provide`, and a fake repository when the policy reads one.

```ts
it.effect('denies an order of another user', () =>
  Effect.gen(function* () {
    const denied = yield* OrderPolicy.readOwn('order-of-kim').pipe(
      Access.provide(User.make({ id: 'sam' })),
      Effect.flip,
    );
    assert.instanceOf(denied, Policy.Forbidden);
  }).pipe(Effect.provide([OrdersTest, RolesTest])),
);
```

## Scripts

`pnpm test`, `pnpm typecheck` (effect-tsgo) and `pnpm build`. Lint and format run from the
repository root.
