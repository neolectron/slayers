# @slayers/policy

Authorization for Effect applications. It knows nothing about your users, roles, database or auth
provider: you describe your actors with a Schema, and the library gives you the current-actor
service, named and traced policies, combinators and a per-request ledger that refuses an answer
nothing authorized. Its only (peer) dependency is `effect`.

- `@slayers/policy`: `make`, which gives your app its `Auth` (everything a use case needs:
  `policy`, `any`, `not`, `denyAs`, `withPolicy`, `currentActor`…), plus what transports use:
  `enforce`, `audit`, `Forbidden`, `PolicyNotEvaluated`.
- `@slayers/policy/http`: the HttpApi adapter (`Enforce` middleware, `Public` annotation, `coverage`).

## 1. Define your actors

Any shape works; a tagged union reads best. Then tell `make` two things about an actor: which user
it is or acts for (`userId`), and its roles (`roles`, a plain function or an effect that loads
them). `listRolesOf` stands for your own query, here an `Effect<ReadonlyArray<'admin' | 'sdr'>>`.

```ts
// auth.ts
import { Effect, Match, Schema } from 'effect';
import * as Policy from '@slayers/policy';

const User = Schema.TaggedStruct('User', { id: Schema.String });
const Agent = Schema.TaggedStruct('Agent', { runId: Schema.String, onBehalfOf: User });
const System = Schema.TaggedStruct('System', { process: Schema.String });
const Actor = Schema.Union([User, Agent, System]);

/** The user an actor is or acts for; a system process acts for nobody. */
const userIdOf = (actor: typeof Actor.Type) =>
  Match.valueTags(actor, {
    User: (user) => user.id,
    Agent: (agent) => agent.onBehalfOf.id,
    System: () => undefined,
  });

export const Auth = Policy.make({
  actor: Actor,
  key: 'my-app/Auth',
  userId: userIdOf,
  roles: listRolesOf,
});
```

On the current actor, `yield* Auth.currentActor.hasRole('admin')` is then typed with your roles
(`hasRole('owner')` is a type error here) and needs what `roles` needs, and
`yield* Auth.currentActor.userId` is the user id, or `Forbidden` for a system process. Without
`roles`, `hasRole` takes no role; without `userId`, `userId` is always `Forbidden`. When the roles
are on the actor, `roles: (staff) => staff.roles` works too.

Tell actors apart with `Match` and `Schema.is`, never by reading `_tag` yourself.

`Auth` is typed from the schema, with no type argument or declaration merging:

| Member                               | What it is                                                                   |
| ------------------------------------ | ---------------------------------------------------------------------------- |
| `Auth.currentActor`                  | `Effect<Actor, never, CurrentActor>`.                                        |
| `Auth.currentActor.hasRole('admin')` | `Effect<boolean>`: whether it holds one of these roles, read with `roles`.   |
| `Auth.currentActor.userId`           | `Effect<string, Forbidden>`: the user it is or acts for, read with `userId`. |
| `Auth.provide(actor)`                | Pipeable: runs an effect as `actor`.                                         |
| `Auth.refine(User)`                  | The current actor narrowed to one member, or `Forbidden`. Not a policy.      |
| `Auth.policy(name, allows)`          | A named policy from an `Effect<boolean>` or a predicate over the actor.      |
| `Auth.policyEffect(name, allows)`    | A named policy from `(actor) => Effect<boolean>`.                            |
| `Auth.named(name, effect)`           | Names any effect as a policy, keeping what it returns.                       |
| `Auth.any(first, second)`            | `first`, or `second` when `first` is forbidden.                              |
| `Auth.not(policy)`                   | Allows what `policy` forbids.                                                |
| `Auth.denyAs(() => error)`           | Pipeable: replaces a denial with your error, such as a not found.            |
| `Auth.withPolicy(policy)`            | Pipeable: runs `policy` first; the last argument of an `Effect.fn`.          |

## 2. Define policies

Policies are plain values, or functions when they take arguments. Name them after permissions,
and keep "every" and "own" apart: `order:read` and `order:read-own` are two things you grant
separately. `OrderService` stands for your own data access.

```ts
// order.policy.ts
import { Auth } from './auth.ts';

export const OrderPolicy = {
  /** Any order: a role. */
  read: Auth.policy('order:read', Auth.currentActor.hasRole('admin')),
  /** One's own order: compares the order's owner with the current user. */
  readOwn: (orderId: string) =>
    Auth.policy(
      'order:read-own',
      Effect.gen(function* () {
        const owner = yield* OrderService.ownerOf(orderId);
        const userId = yield* Auth.currentActor.userId;
        return owner === userId;
      }),
    ),
  /** Listing every order: a role. */
  list: Auth.policy('order:list', Auth.currentActor.hasRole('admin')),
  /** Listing one's own orders: a role; the use case passes the current user to the query. */
  listOwn: Auth.policy('order:list-own', Auth.currentActor.hasRole('sdr')),
  /** An admin, in person: not an assistant acting for one. */
  refund: Auth.policy(
    'order:refund',
    // `refine` is Forbidden for anything but a User; then the role.
    Auth.refine(User).pipe(Effect.andThen(Auth.currentActor.hasRole('admin'))),
  ),
};
```

- A **role check** gives `Auth.policy` an `Effect<boolean>`: `Auth.currentActor.hasRole('admin')`.
- An **ownership check** is an effect that reads data: `readOwn` compares the order's owner with
  `Auth.currentActor.userId`.
- `refund` also checks the **kind of actor**, with `Auth.refine` (below): an assistant holds the
  roles of the admin it acts for, but may not refund.

Each named policy runs in a `Policy.<name>` span annotated `policy.decision = allow | deny | error`.

### `Auth.refine`

`Auth.refine(User)` is the current actor narrowed to one member of the union, typed as that
member, or `Forbidden` when it is another. Use it where only one kind of actor makes sense and you
need its fields: `const user = yield* Auth.refine(User)` gives a typed `user.id`. It is not a
policy: it has no name, no span, and does not count for `enforce`. Wrap it in `Auth.policy` when
the check is the authorization, as `refund` does.

## 3. Apply them in use cases

`yield*` a policy inside the use case, or pipe `Auth.withPolicy(policy)` onto an `Effect.fn`.
`Auth.any(first, second)` succeeds with the first alternative not forbidden (other errors stop
it; denied alternatives do not mark the trace as failed).

```ts
// orders.usecases.ts
import { Auth } from './auth.ts';
import { OrderPolicy } from './order.policy.ts';

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly orderId: string }> {}

const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  // Any order with `order:read`, else one's own with `order:read-own`.
  yield* Auth.any(OrderPolicy.read, OrderPolicy.readOwn(orderId)).pipe(
    // Someone else's order answers like a missing one, so order ids don't leak.
    Auth.denyAs(() => new OrderNotFound({ orderId })),
  );
  return yield* OrderService.find(orderId);
});

const listOrders = Effect.fn('Orders.list')(function* () {
  // Every order with `order:list`, else one's own with `order:list-own`, else Forbidden.
  return yield* Auth.any(
    OrderPolicy.list.pipe(Effect.andThen(OrderService.listAll())),
    OrderPolicy.listOwn.pipe(
      Effect.andThen(Auth.currentActor.userId),
      Effect.andThen((userId) => OrderService.listOwn(userId)),
    ),
  );
});
```

A list has no single order to check, so `listOrders` picks the query with the policy that
allowed: `listAll()` for `order:list`, `listOwn(userId)` for `order:list-own`.

**Ownership denial → not found.** When a policy proves the caller does not own a resource, a 403
tells them the id exists. Map that denial with `Auth.denyAs(() => new XNotFound(...))`, so a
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

Provide any actor with `Auth.provide`, and a fake repository when the policy reads one.

```ts
it.effect('denies an order of another user', () =>
  Effect.gen(function* () {
    const denied = yield* OrderPolicy.readOwn('order-of-kim').pipe(
      Auth.provide(User.make({ id: 'sam' })),
      Effect.flip,
    );
    assert.instanceOf(denied, Policy.Forbidden);
  }).pipe(Effect.provide([OrdersTest, RolesTest])),
);
```

## Scripts

`pnpm test`, `pnpm typecheck` (effect-tsgo) and `pnpm build`. Lint and format run from the
repository root.
