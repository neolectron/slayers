[Documentation](README.md) › Roles

# Roles

Two ports, both yours:

| Port                | Decides                    | Default                     |
| ------------------- | -------------------------- | --------------------------- |
| `make({ roles })`   | how an actor's roles load  | none: an app without roles  |
| `Access.RolesCache` | whether to load them again | no cache: every check loads |

## Load them from anywhere

```ts
// roles on the actor
Policy.make({ actor: Staff, key: 'app/Access', roles: (staff) => staff.roles });

// roles from your database
Policy.make({
  actor: Actor,
  key: 'app/Access',
  roles: (actor) => RolesRepo.use((r) => r.of(actor)),
});

// roles from your identity provider
Policy.make({
  actor: Actor,
  key: 'app/Access',
  roles: (actor) => Auth0.use((a) => a.rolesOf(actor.userId)),
});
```

`hasRole` is typed with the roles these return, and requires what they require.

## Cache them: bring your own cache

Every `hasRole` runs `roles`. A request checking 3 roles queries 3 times, unless you provide a
`RolesCache` adapter. Provide it where it should apply: a whole app, a request, some routes, one use
case.

```ts
// no cache (the default): every check loads the roles
getOrder(id).pipe(Access.provide(actor));

// in memory, once per request: the shipped adapter, fresh for each run
getOrder(id).pipe(
  Access.provide(actor),
  Effect.provideServiceEffect(Access.RolesCache, Access.rolesInMemory),
);

// in memory, for every request behind your authentication middleware
const AuthenticationLive = Layer.succeed(Authentication)((httpEffect) =>
  Effect.flatMap(currentUser, (actor) =>
    httpEffect.pipe(
      Access.provide(actor),
      Effect.provideServiceEffect(Access.RolesCache, Access.rolesInMemory),
    ),
  ),
);

// connect your custom cache, e.g. Redis, shared by every request, with your TTL
class Redis extends Context.Service<Redis, IORedis>()('app/Redis') {
  static readonly layer = Layer.succeed(Redis)(new IORedis({ … }));
}

const RedisRolesCache = Layer.effect(
  Access.RolesCache,
  Effect.gen(function* () {
    const redis = yield* Redis;
    return {
      lookup: (actor, load) =>
        Effect.tryPromise(() => redis.get(`roles:${actor.userId}`)).pipe(
          Effect.flatMap((hit) =>
            hit !== null
              ? Effect.succeed(JSON.parse(hit))
              : Effect.tap(load, (roles) =>
                  Effect.promise(() => redis.set(`roles:${actor.userId}`, JSON.stringify(roles), 'EX', 300)),
                ),
          ),
          Effect.catch(() => load), // Redis down: load them, don't fail
        ),
    };
  }),
).pipe(Layer.provide(Redis.layer));

// a cache with a TTL in memory, from Effect's Cache: …
// a per-tenant cache, invalidated on role changes: …  same port, your adapter
```

An adapter is one function:

```ts
interface RolesCache<Actor, Role> {
  readonly lookup: <E, R>(
    actor: Actor,
    load: Effect<ReadonlyArray<Role>, E, R>, // make's `roles` for this actor
  ) => Effect<ReadonlyArray<Role>, E, R>;
}
```

It can't add errors or requirements of its own: build what it needs in its layer, and fall back on
`load` when its store fails.

`Access.rolesInMemory` is meant for one request: it keys by actor (an actor provided differently
inside reads its own roles), shares concurrent loads, retries a failed load, and never forgets a
success, so don't share it across requests.

Route policies of the [HTTP gate](http.md) run before the handler, with the services given to
`Gate.layer`: they read the adapter provided there (a shared one, such as Redis), not one provided
inside a handler.

With a 1 ms query and 3 checks, `rolesInMemory` takes a request from 3.3 ms to 1.1 ms
([benchmarks](../benchmarks/policy.md)).

---

Next: [HTTP gate](http.md) · See also: [Actors](actors.md), [Testing](testing.md)
