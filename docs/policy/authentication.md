[Documentation](README.md) › Authentication

# Authentication: custom gates

The [HTTP gate](http.md) doesn't know how you authenticate. You give it an `authenticate` effect:
it reads the request and returns an actor, or fails with your error. What it needs (a sessions
store, a JWT verifier, Redis) is provided to `Gate.layer`.

```ts
HttpPolicy.makeGate(Access, {
  error: Unauthorized, // a Schema error, e.g. { httpApiStatus: 401 }
  authenticate, // Effect<Actor, Unauthorized, R>
});
```

## One gate per strategy

```ts
import { HttpServerRequest } from 'effect/http';

const request = HttpServerRequest.HttpServerRequest;

// Authorization: Bearer <JWT>
export const BearerGate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: Effect.gen(function* () {
    const header = (yield* request).headers['authorization'] ?? '';
    if (!header.startsWith('Bearer ')) return yield* new Unauthorized();
    const claims = yield* Jwt.use((jwt) => jwt.verify(header.slice(7))).pipe(
      Effect.mapError(() => new Unauthorized()),
    ); // your verifier: jose, your IdP SDK…
    return UserActor.make({ actorType: 'user', userId: claims.sub, orgId: claims.org });
  }),
});

// X-Api-Key: a partner integration, stored in your database
export const ApiKeyGate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: Effect.gen(function* () {
    const key = (yield* request).headers['x-api-key'];
    if (key === undefined) return yield* new Unauthorized();
    const partner = yield* ApiKeys.use((keys) => keys.find(key)); // …
    if (partner === undefined) return yield* new Unauthorized();
    return PartnerActor.make({ actorType: 'partner', partnerId: partner.id, orgId: partner.orgId });
  }),
});

// session cookie: the web app
export const SessionGate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: Effect.gen(function* () {
    const sessionId = (yield* request).cookies['sid'];
    if (sessionId === undefined) return yield* new Unauthorized();
    return yield* Sessions.use((sessions) => sessions.actorOf(sessionId)); // e.g. in Redis: new IORedis({ … })
  }),
});

// a signed webhook: the caller is a system, proven by its signature
export const StripeWebhookGate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: Effect.gen(function* () {
    const req = yield* request;
    const body = yield* req.text.pipe(Effect.mapError(() => new Unauthorized()));
    yield* Stripe.use((stripe) => stripe.verify(body, req.headers['stripe-signature'])); // …
    return SystemActor.make({ actorType: 'system', process: 'stripe-webhook' });
  }),
});

// local development: a fixed actor, never in production
export const DevGate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: Effect.succeed(UserActor.make({ actorType: 'user', userId: 'dev', orgId: 'dev' })),
});
```

Then put each gate on the groups it serves:

```ts
HttpApi.make('api')
  .add(AppGroup.middleware(SessionGate.Middleware))
  .add(PublicApiGroup.middleware(ApiKeyGate.Middleware))
  .add(WebhooksGroup.middleware(StripeWebhookGate.Middleware));

ApiLive.pipe(
  Layer.provide([SessionGate.layer, ApiKeyGate.layer, StripeWebhookGate.layer]),
  Layer.provide([Sessions.layer, ApiKeys.layer, Stripe.layer]), // what the `authenticate`s need
);
```

## Accept several credentials on one gate

```ts
// a Bearer token, else an API key
export const ApiGate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: Effect.orElse(bearer, () => apiKey), // the two effects above, unwrapped
});
```

---

Next: [Other transports](transports.md) · See also: [HTTP gate](http.md), [Actors](actors.md), [Recipes](recipes.md)
