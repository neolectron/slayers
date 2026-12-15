# HTTP

Both Effect HTTP styles get the same guarantees: a route that evaluates policies only compiles
under enforcement, and at run time a request no policy allowed answers 500.

## `HttpApi`: `HttpPolicy.Enforce`

```ts
import * as HttpPolicy from '@slayers/policy/http';

const Api = HttpApi.make('api')
  .add(HealthGroup.annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' }))
  .add(OrdersGroup.middleware(Authentication))
  .middleware(HttpPolicy.Enforce); // last, so it guards every group above

const OrdersLive = HttpApiBuilder.group(Api, 'orders', (handlers) =>
  handlers.handle('get', ({ params }) => getOrder(params.id)),
).pipe(Layer.provide([AuthenticationLive, HttpPolicy.layer]));
```

- `Enforce` provides `Policy.Authorization`: a handler calling `getOrder` compiles only under it.
- A `Public` endpoint skips enforcement, with its reason.
- A denial is a `Forbidden` error: declare it on the endpoint and it answers 403.
- A test keeps every new group under `Enforce`:

```ts
const { unguarded, public: publicEndpoints } = HttpPolicy.coverage(Api);
expect(unguarded).toEqual([]);
expect([...publicEndpoints.keys()]).toEqual(['health.health']);
```

## `HttpRouter`: `enforceRoutes` and `enforceAllRoutes`

For raw routes (webhooks, streams, downloads), two middlewares do the same:

```ts
// Some routes: provide the middleware to them.
const OrderRoutes = HttpRouter.add('GET', '/orders/:id', getOrderRoute).pipe(
  Layer.provide(HttpPolicy.enforceRoutes().layer),
);

// Every route of the server, those added later included.
const App = Routes.pipe(Layer.provide(
    HttpPolicy.enforceAllRoutes({ public: { 'GET /health': 'Liveness probe' } }),
  ),
));
```

- Both provide `Policy.Authorization`, so a route that evaluates policies only compiles where one
  of them is provided.
- `enforceAllRoutes` also guards, at run time, a route merged into the server without it: a new
  route that forgets its policy answers 500 on its first request.
- **Let denials fail.** The middleware answers `Forbidden` with a 403 _after_ enforcing. A route
  that catches `Forbidden` and answers it with a 2xx swallows the denial, and gets a 500.
- **Error answers pass.** A response with status 400 or above carries nothing to authorize, so a
  route answering its own errors (invalid parameters, a not found) before any policy ran is fine.
  Only a success needs a policy that allowed it. This is a convention, not a check: a route can
  still put data in an error body, so don't.
- Public routes are declared in the options, by `METHOD /route/:path` with their reason:
  `enforceRoutes({ public: { 'GET /health': 'Liveness probe' } })`. A `skipEnforcement` inside a
  handler exempts nothing.

## What stays a runtime check

The types prove every policy runs under enforcement. They can't see a route that evaluates no
policy at all, nor a denial swallowed inside: that is what the ledger (500) and `coverage` catch.
To make "this route reads orders without a policy" a type error too, protect the service it reads:
[protected services](permits.md).

Terms: [glossary](../../packages/policy/GLOSSARY.md).
