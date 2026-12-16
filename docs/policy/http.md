[Documentation](README.md) › HTTP gate

# HTTP gate

An optional `HttpApi` middleware. For each request of the endpoints it guards, it authenticates,
provides the actor, runs the policy the endpoint declares, then the handler. One middleware, so
these always run in that order.

```
authenticate            → fails: your error (e.g. 401)
provide the actor       → handlers read it with Access.currentActor
run its Requires policy → denies: 403 · none declared: 500 (PolicyNotDeclared)
handler                 → its own withPolicy checks still apply
```

## Build it once

```ts
// http-access.ts
import * as HttpPolicy from '@slayers/policy/http';

export class Unauthorized extends Schema.TaggedError<Unauthorized>()('Unauthorized', {}, { httpApiStatus: 401 }) {}

export const Gate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: …, // an Effect that reads the request and returns the actor
});
```

`authenticate` is yours: Bearer tokens, API keys, cookies, webhooks. See [Authentication](authentication.md).

## Declare a policy per endpoint

```ts
// api.ts
const OrdersGroup = HttpApiGroup.make('orders')
  .add(HttpApiEndpoint.get('list', '/orders', { success: Schema.Array(Order) }))
  .add(HttpApiEndpoint.get('get', '/orders/:id', { success: Order, error: OrderNotFound }))
  // one endpoint: its own policy
  .add(
    HttpApiEndpoint.get('stats', '/orders/stats', { success: Stats }).annotate(
      HttpPolicy.Requires,
      OrderPolicy.admin,
    ),
  )
  // every other endpoint of the group
  .annotateEndpoints(HttpPolicy.Requires, OrderPolicy.signedIn)
  .middleware(Gate.Middleware);

// public endpoints: a group without the gate, with the reason
const HealthGroup = HttpApiGroup.make('health')
  .add(HttpApiEndpoint.get('health', '/health', { success: Schema.String }))
  .annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' });

export const Api = HttpApi.make('api').add(OrdersGroup).add(HealthGroup);

// server.ts
const ApiLive = HttpApiBuilder.layer(Api).pipe(
  Layer.provide([OrdersLive, HealthLive]),
  Layer.provide(Gate.layer), // plus whatever `authenticate` needs: Sessions.layer, Redis.layer…
);
```

## Route policy vs use-case policy

The route policy runs before the handler, so it sees the actor, not the data the handler will load.
Use both:

```ts
// the gate: a coarse check, before anything runs
.annotateEndpoints(HttpPolicy.Requires, OrderPolicy.signedIn)

// the use case: the fine check, on the data, guarded by Policy.Required
orders.find(id).pipe(Access.withPolicy(OrderPolicy.readOwn(id)), Access.denyAs(() => new OrderNotFound({ id })));
```

## Several gates

One per kind of caller, each on its own groups:

```ts
// users of the web app: session cookie
export const UserGate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: fromSessionCookie,
});

// partners: API key
export const PartnerGate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: fromApiKey,
});

HttpApi.make('api')
  .add(OrdersGroup.middleware(UserGate.Middleware))
  .add(PartnerOrdersGroup.middleware(PartnerGate.Middleware));
```

## Keep every endpoint covered

```ts
it('every endpoint declares a policy or is public', () => {
  const { missing, ungated, public: open } = Gate.coverage(Api);
  expect(missing).toEqual([]); // neither Requires nor Public
  expect(ungated).toEqual([]); // Requires, but not under this gate: the policy would never run
  expect([...open.keys()]).toEqual(['health.health']); // the reviewed public ones
});
```

This test fails the day someone adds an endpoint without a policy.

## Errors on the wire

| Status | When                                                                           |
| ------ | ------------------------------------------------------------------------------ |
| 401    | `authenticate` failed with your error (its `httpApiStatus`)                    |
| 403    | the endpoint's policy denied (`Forbidden`), or a handler's `withPolicy` denied |
| 404…   | a handler's `denyAs(() => new NotFound(…))`                                    |
| 500    | a gated endpoint declares no `Requires` (`PolicyNotDeclared`), or a defect     |

Raw `HttpRouter` routes don't use the gate: see [Other transports](transports.md).

---

Next: [Authentication](authentication.md) · See also: [Guarding your data](guarded.md), [Testing](testing.md)
