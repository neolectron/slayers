# @slayers/policy

Authorization for Effect applications. Describe your actors with a Schema, write policies as
plain effects, and let the types make sure your data is never read without one. Works the same in
an HTTP route, an MCP tool or a background job. Its only (peer) dependency is `effect`.

## Features

- **Your actors, your fields.** Users, agents acting for a user, the system: any Schema, read back
  typed with `yield* Access.currentActor`.
- **Policies are plain effects.** `Access.policy(name, Effect<boolean>)`: read the actor, its roles,
  your database. Combine them with `any`, `not`, and answer a denial as a 404 with `denyAs`.
- **Policies enforced on your data, at the type level.** Add `Policy.Required` to a repository
  method's type: calling it without a policy doesn't compile, in any transport.
- **A swallowed denial can't leak data.** `withPolicy` only accepts a real `Policy`, so
  `Effect.ignore(policy)` unlocks nothing.
- **Optional HTTP gate.** One `HttpApi` middleware authenticates the request and runs the policy each
  endpoint declares, before the handler.
- **Bring your own authentication.** The gate takes your `authenticate` effect: a Bearer token, an API
  key, a session cookie, a signed webhook.
- **Bring your own roles and your own cache.** Load roles from anywhere; cache them per request in
  memory, or in Redis with your TTL, through the `RolesCache` port.
- **Coverage test.** One assertion lists every endpoint that declares no policy.
- **Traced decisions.** Every policy is a `Policy.<name>` span annotated `allow`, `deny` or `error`.
- **Typed roles.** `hasRole('owner')` is a type error when your app has no `owner` role.

## The idea

```ts
// 1. Who acts, and where their roles come from.
const Access = Policy.make({ actor: Actor, key: 'app/Access', roles: (actor) => Roles.of(actor) });

// 2. Policies: plain effects returning a boolean.
const OrderPolicy = {
  signedIn: Access.policy(
    'order:signed-in',
    Effect.map(Access.currentActor, (a) => a.actorType === 'user'),
  ),
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),
  readOwn: (id: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const actor = yield* Access.currentActor;
        return (yield* OrderRepo.use((r) => r.ownerOf(id))) === actor.userId;
      }),
    ),
};

// 3. Data that requires a policy: in the type only, the query stays a plain query.
class OrderRepo extends Context.Service<
  OrderRepo,
  {
    readonly find: (id: string) => Effect.Effect<Order | undefined, SqlError, Policy.Required>;
    readonly ownerOf: (id: string) => Effect.Effect<string>;
  }
>()('app/OrderRepo') {}

// 4. Use cases run the policy around the data.
const getOrder = Effect.fn('Orders.get')(function* (id: string) {
  const orders = yield* OrderRepo;
  return yield* orders.find(id).pipe(
    Access.withPolicy(Access.any(OrderPolicy.read, OrderPolicy.readOwn(id))),
    Access.denyAs(() => new OrderNotFound({ id })), // someone else's order looks missing
  );
});

orders.find(id); // ❌ type error: Policy.Required is missing
orders.find(id).pipe(Access.withPolicy(Effect.ignore(OrderPolicy.read))); // ❌ not a Policy
```

```ts
// 5. HTTP: one gate, a policy per endpoint, checked before the handler.
const Gate = HttpPolicy.makeGate(Access, { error: Unauthorized, authenticate: bearerSession });

const OrdersGroup = HttpApiGroup.make('orders')
  .add(HttpApiEndpoint.get('get', '/orders/:id', { success: Order }))
  .annotateEndpoints(HttpPolicy.Requires, OrderPolicy.signedIn)
  .middleware(Gate.Middleware);

// 6. Roles: no cache, in memory per request, or your own store.
handler.pipe(Effect.provideServiceEffect(Access.RolesCache, Access.rolesInMemory));
Layer.effect(Access.RolesCache, redisRolesCache); // shared, with your TTL
```

## Documentation

Start with [Getting started](../../docs/policy/getting-started.md), then read what you need. Every
page links to the others: the [documentation home](../../docs/policy/README.md) lists them all.

| Page                                                    | What you'll find                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [Getting started](../../docs/policy/getting-started.md) | From zero to a guarded use case, in one file.                                   |
| [Actors](../../docs/policy/actors.md)                   | Users, agents, the system, tenants: modeling who acts, and providing them.      |
| [Writing policies](../../docs/policy/policies.md)       | Field, role, ownership, combined and constant policies; `any`, `not`, `denyAs`. |
| [Guarding your data](../../docs/policy/guarded.md)      | `Policy.Required` and `withPolicy`: forgetting a policy is a type error.        |
| [Roles](../../docs/policy/roles.md)                     | Loading roles, and caching them: none, in memory, Redis, your own.              |
| [HTTP gate](../../docs/policy/http.md)                  | `makeGate`, endpoint policies, public endpoints, coverage.                      |
| [Authentication](../../docs/policy/authentication.md)   | Gates for Bearer tokens, API keys, session cookies, signed webhooks.            |
| [Other transports](../../docs/policy/transports.md)     | Raw `HttpRouter` routes, MCP tools, jobs and queues.                            |
| [Recipes](../../docs/policy/recipes.md)                 | Multi-tenancy, agents acting for users, 404 masking, admin overrides.           |
| [Testing](../../docs/policy/testing.md)                 | Fake actors, policies in isolation, use cases, the coverage test.               |
| [Tracing](../../docs/policy/tracing.md)                 | What each decision looks like in your traces.                                   |
| [API reference](../../docs/policy/api.md)               | Every export, in one table.                                                     |
| [Glossary](GLOSSARY.md)                                 | The words the docs use, one sentence each.                                      |
| [Benchmarks](../../docs/benchmarks/policy.md)           | What it costs, on Node, Bun and Deno.                                           |

## Install

```sh
pnpm add @slayers/policy effect
```

## Scripts

`pnpm test`, `pnpm typecheck` (effect-tsgo), `pnpm build` and `pnpm bench`. Lint and format run from
the repository root.
