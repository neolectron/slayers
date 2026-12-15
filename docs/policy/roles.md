# Roles

Two ports, both yours to implement:

| Port                | Answers                         | Default                     |
| ------------------- | ------------------------------- | --------------------------- |
| `make`'s `roles`    | how an actor's roles are loaded | none: an app without roles  |
| `Access.RolesCache` | whether to load them again      | no cache: every check loads |

```ts
const Access = Policy.make({ actor: Actor, key: 'app/Access', roles: (actor) => Roles.of(actor) });
```

## The `RolesCache` port

`hasRole` reads roles through `Access.RolesCache`. An adapter gets the actor and the effect that
loads its roles, and answers them however it likes:

```ts
interface RolesCache<Actor, Role> {
  readonly lookup: <E, R>(
    actor: Actor,
    load: Effect<ReadonlyArray<Role>, E, R>,
  ) => Effect<ReadonlyArray<Role>, E, R>;
}
```

It can't add errors or requirements: build what it needs when you build it (in a layer), and fall
back on `load` when its store fails.

## Where it applies: where you provide it

| You want               | Provide                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------- |
| No cache               | nothing                                                                               |
| Once per request       | `Effect.provideServiceEffect(Access.RolesCache, Access.rolesInMemory)` on the request |
| Only some routes       | the same, on those handlers                                                           |
| Shared across requests | your adapter in a layer: `Layer.succeed(Access.RolesCache, redisRoles)`               |

`Access.rolesInMemory` is the one adapter shipped: an effect building a fresh in-memory map, keyed
by actor, that lives as long as it is provided. Per request:

```ts
const AuthenticationLive = Layer.succeed(Authentication)((httpEffect) =>
  Effect.flatMap(currentUser, (actor) =>
    httpEffect.pipe(
      Access.provide(actor),
      Effect.provideServiceEffect(Access.RolesCache, Access.rolesInMemory),
    ),
  ),
);
```

Your own, shared by every request, with your store and your expiry:

```ts
const RedisRolesLive = Layer.effect(
  Access.RolesCache,
  Effect.gen(function* () {
    const redis = yield* Redis;
    return {
      lookup: (actor, load) =>
        redis.get(`roles:${actor.userId}`).pipe(
          Effect.flatMap(
            Option.match({
              onSome: Effect.succeed,
              onNone: () =>
                Effect.tap(load, (roles) => redis.set(`roles:${actor.userId}`, roles, '5 minutes')),
            }),
          ),
          Effect.catchTag('RedisError', () => load), // the store down: load them
        ),
    };
  }),
);
```

With a 1 ms query and 3 checks, `rolesInMemory` takes a request from 3.3 ms to 1.1 ms
([benchmarks](../benchmarks/policy.md)).

Terms: [glossary](../../packages/policy/GLOSSARY.md).
