[Documentation](README.md) › Actors

# Actors

An actor is whoever a unit of work runs as. It's any Schema you like: every field you put on it is
yours, read back typed.

## Model them

A union with a discriminant reads best: a plain `if` or `switch` narrows to one kind, with its
fields.

```ts
const UserActor = Schema.Struct({
  actorType: Schema.Literal('user'),
  userId: Schema.String,
  orgId: Schema.String, // multi-tenant: just a field
});
const AgentActor = Schema.Struct({
  actorType: Schema.Literal('agent'),
  runId: Schema.String,
  userId: Schema.String, // the user it acts for
  orgId: Schema.String,
});
const SystemActor = Schema.Struct({ actorType: Schema.Literal('system'), process: Schema.String });

export const Actor = Schema.Union([UserActor, AgentActor, SystemActor]);

export const Access = Policy.make({ actor: Actor, key: 'my-app/Access' });
```

## Read the current actor

```ts
const whoAmI = Effect.gen(function* () {
  const actor = yield* Access.currentActor; // typed: UserActor | AgentActor | SystemActor
  switch (actor.actorType) {
    case 'user':
      return `user ${actor.userId} of ${actor.orgId}`;
    case 'agent':
      return `agent ${actor.runId} for ${actor.userId}`;
    case 'system':
      return `system: ${actor.process}`;
  }
});
// whoAmI: Effect<string, never, CurrentActor<…>>, the requirement says it needs an actor
```

## Provide one

```ts
// a request, after your authentication decoded it
handler.pipe(Access.provide(UserActor.make({ actorType: 'user', userId: 'sam', orgId: 'acme' })));

// a job runs as the system
nightlyCleanup.pipe(Access.provide(SystemActor.make({ actorType: 'system', process: 'cron' })));

// an agent tool call, acting for the user who started the run
toolCall.pipe(Access.provide(AgentActor.make({ actorType: 'agent', runId, userId, orgId })));
```

With `HttpApi`, the [HTTP gate](http.md) provides it from your `authenticate` effect.

## Roles

`make`'s `roles` says where an actor's roles come from, and types `hasRole` with them:

```ts
// no roles: hasRole takes none
Policy.make({ actor: Actor, key: 'app/Access' });

// roles on the actor
Policy.make({ actor: Staff, key: 'app/Access', roles: (staff) => staff.roles });

// roles from your database: hasRole then requires what this effect requires
Policy.make({ actor: Actor, key: 'app/Access', roles: (actor) => RolesRepo.of(actor) });

Access.currentActor.hasRole('admin', 'owner'); // Effect<boolean>: holds one of them
Access.currentActor.hasRole('ceo'); // ❌ type error: not a role of this app
```

Caching them: [Roles](roles.md).

---

Next: [Writing policies](policies.md) · See also: [Recipes](recipes.md) (tenants, agents), [Roles](roles.md)
