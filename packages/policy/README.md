# @slayers/policy

Authorization for Effect applications. It knows nothing about your users, roles, database or auth
provider: you describe your actors with a Schema, and the library gives you the current-actor
service, named and traced policies, combinators and a per-request ledger that refuses an answer
nothing authorized. Its only (peer) dependency is `effect`.

- `@slayers/policy`: the core (`make`, `named`, `any`, `not`, `denyAs`, `withPolicy`, `audit`,
  `enforce`, `Forbidden`, `PolicyNotEvaluated`).
- `@slayers/policy/http`: the HttpApi adapter (`Enforce` middleware, `Public` annotation, `coverage`).

## 1. Define your actors

Any shape works; a tagged union reads best.

```ts
import { Match, Schema } from 'effect';
import * as Policy from '@slayers/policy';

const Role = Schema.Literals(['admin', 'sdr']);
const User = Schema.TaggedStruct('User', { id: Schema.String, roles: Schema.Array(Role) });
const Agent = Schema.TaggedStruct('Agent', { runId: Schema.String, onBehalfOf: User });
const System = Schema.TaggedStruct('System', { process: Schema.String });
export const Actor = Schema.Union([User, Agent, System]);

/** The user an actor is or acts for; a system process acts for nobody. */
const userOf = (actor: typeof Actor.Type) =>
  Match.valueTags(actor, {
    User: (user) => user,
    Agent: (agent) => agent.onBehalfOf,
    System: () => undefined,
  });

export const Auth = Policy.make({
  actor: Actor,
  key: 'my-app/Auth',
  // Where an actor's roles are: an agent holds those of the user it acts for.
  roles: (actor) => userOf(actor)?.roles ?? [],
});
```

`roles` is optional: it tells the library where your actors keep their roles, so
`Auth.currentActor.hasRole` only accepts roles your schema declares (`hasRole('owner')` is a type
error here). Without it, an application has no roles and `hasRole` takes none. Tell actors apart with
`Match` and `Schema.is`, never by reading `_tag` yourself.

`Auth` is typed from the schema, with no type argument or declaration merging:

| Member                               | What it is                                                                                               |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `Auth.CurrentActor`                  | The `Context.Service` holding the actor. Its identifier type is `typeof Auth.CurrentActor.Identifier`.   |
| `Auth.currentActor`                  | `Effect<Actor, never, CurrentActor>`.                                                                    |
| `Auth.currentActor.hasRole('admin')` | `Effect<boolean>`: whether the current actor holds one of these roles, read with `roles`. Typed from it. |
| `Auth.provide(actor)`                | Pipeable: runs an effect as `actor`.                                                                     |
| `Auth.refine(User)`                  | The current actor narrowed to one member, or `Forbidden`. Not a policy.                                  |
| `Auth.policy(name, allows)`          | A named policy from an `Effect<boolean>` (such as `hasRole`) or a predicate over the actor.              |
| `Auth.policyEffect(name, allows)`    | A named policy from an effectful predicate: it may read services and fail.                               |

## 2. Define policies

Policies are plain values, or functions when they take arguments. Name them after permissions,
and keep "any" and "own" apart: `order:read` and `order:read-own` are two things you grant
separately.

```ts
export const OrderPolicy = {
  /** Any order: a role of the current actor. */
  read: Auth.policy('order:read', Auth.currentActor.hasRole('admin')),
  /** One's own order: it needs the order's owner, so it is an effect. */
  readOwn: (orderId: string) =>
    Auth.policyEffect('order:read-own', (actor) =>
      Orders.use((orders) => orders.ownerOf(orderId)).pipe(
        Effect.map((owner) => owner !== undefined && owner === userOf(actor)?.id),
      ),
    ),
  list: Auth.policy('order:list', Auth.currentActor.hasRole('admin')),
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
  `Auth.policy` also takes a plain predicate over the actor, `(actor) => boolean`.
- An **ownership check** needs data, so it is an effect: `Auth.policyEffect(name, (actor) =>
Effect<boolean>)`. It may use services (here `Orders`, your repository) and fail.
  `OrderPolicy.readOwn(id)` is an `Effect<void, Forbidden, CurrentActor | Orders>`: its error and
  requirements are inferred.
- `refund` also checks the kind of actor: `Auth.refine(User)` is Forbidden for an assistant, which
  holds the roles of the admin it acts for but may not refund.

Each named policy runs in a `Policy.<name>` span annotated `policy.decision = allow | deny | error`.

## 3. Apply them in use cases

`yield*` a policy inside the use case, or pipe `Policy.withPolicy(policy)` onto an `Effect.fn`.
`Policy.any(first, second)` succeeds with the first alternative not forbidden (other errors stop
it; denied alternatives do not mark the trace as failed), and `Policy.not(policy)` inverts one.

```ts
const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  // Any order with `order:read`, or one's own with `order:read-own`.
  yield* Policy.any(OrderPolicy.read, OrderPolicy.readOwn(orderId)).pipe(
    // Someone else's order answers like a missing one, so order ids don't leak.
    Policy.denyAs(() => new OrderNotFound({ orderId })),
  );
  return yield* Orders.use((orders) => orders.find(orderId));
});

const listOrders = Effect.fn('Orders.list')(function* () {
  // A policy can return a value: here, which orders the actor may see.
  const scope = yield* Policy.any(
    OrderPolicy.list.pipe(Effect.as('all' as const)),
    OrderPolicy.listOwn.pipe(Effect.as('own' as const)),
  );
  const actor = yield* Auth.currentActor;
  return yield* Orders.use((orders) =>
    orders.list(scope === 'all' ? undefined : userOf(actor)?.id),
  );
});
```

**Ownership denial → not found.** When a policy proves the caller does not own a resource, a 403
tells them the id exists. Map that denial with `Policy.denyAs(() => new XNotFound(...))`, so a
foreign id and a missing one answer the same.

**Scopes.** A list has no single resource to check. Give each alternative a value
(`Effect.as('all')`, `Effect.as('own')`) and filter the query with the one that allowed.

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
      Auth.provide(User.make({ id: 'sam', roles: ['sdr'] })),
      Effect.flip,
    );
    assert.instanceOf(denied, Policy.Forbidden);
  }).pipe(Effect.provide(OrdersTest)),
);
```

## Scripts

`pnpm test`, `pnpm typecheck` (effect-tsgo) and `pnpm build`. Lint and format run from the
repository root.
