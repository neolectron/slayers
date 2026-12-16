# HTTP: the gate

An optional `HttpApi` middleware that authenticates each request and runs the policy its endpoint
declares, **before** the handler. One middleware, so authentication and policy always run in that
order.

## Build it once

```ts
// http-access.ts
import * as HttpPolicy from '@slayers/policy/http';

class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  'Unauthorized',
  {},
  { httpApiStatus: 401 },
) {}

export const Gate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  // your code: read the request, return the actor, or fail
  authenticate: Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const token = request.headers['authorization'];
    if (token === undefined) return yield* new Unauthorized();
    return yield* Sessions.actorOf(token);
  }),
});
```

## Declare a policy per endpoint

```ts
const OrdersGroup = HttpApiGroup.make('orders')
  .add(HttpApiEndpoint.get('get', '/orders/:id', { success: Order, error: OrderNotFound }))
  .add(
    HttpApiEndpoint.get('stats', '/orders/stats', { success: Stats }).annotate(
      HttpPolicy.Requires,
      OrderPolicy.admin,
    ),
  )
  .annotateEndpoints(HttpPolicy.Requires, OrderPolicy.signedIn) // every endpoint of the group
  .middleware(Gate.Middleware);

// Public endpoints: a group without the gate.
const HealthGroup = HttpApiGroup.make('health')
  .add(HttpApiEndpoint.get('health', '/health', { success: Schema.String }))
  .annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' });

export const Api = HttpApi.make('api').add(OrdersGroup).add(HealthGroup);

const ApiLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([OrdersLive, HealthLive]),
  Layer.provide(Gate.layer), // with what `authenticate` needs (Sessions…)
);
```

For each request of a gated endpoint:

```
authenticate            → fails: your error (401)
provide the actor       → handlers read it with Access.currentActor
run its Requires policy → denies: 403 · none declared: 500 (PolicyNotDeclared)
handler
```

The route policy sees the actor, not the data the handler loads: ownership checks stay in the use
case, with `Access.withPolicy` and [`Policy.Required`](guarded.md).

## Keep every endpoint covered: a test

```ts
it('every endpoint declares a policy or is public', () => {
  const { missing, ungated, public: open } = Gate.coverage(Api);
  expect(missing).toEqual([]); // an endpoint with neither Requires nor Public
  expect(ungated).toEqual([]); // Requires, but not under the gate: its policy would never run
  expect([...open.keys()]).toEqual(['health.health']); // the reviewed public ones
});
```

## Raw `HttpRouter` routes, MCP tools, jobs

No gate: provide the actor and let the use case carry its policy.

```ts
HttpRouter.add(
  'GET',
  '/orders/:id',
  Effect.gen(function* () {
    const { id } = yield* HttpRouter.schemaPathParams(Schema.Struct({ id: Schema.String }));
    const actor = yield* currentUser;
    const order = yield* getOrder(id).pipe(Access.provide(actor)); // withPolicy is inside getOrder
    return HttpServerResponse.jsonUnsafe(order);
  }).pipe(
    Effect.catchTags({
      OrderNotFound: () => Effect.succeed(HttpServerResponse.empty({ status: 404 })),
      Forbidden: () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
    }),
  ),
);
```

`Policy.Required` still makes a route that reads guarded data without a policy a type error.

Terms: [glossary](../../packages/policy/GLOSSARY.md).
