[Documentation](README.md) › Recipes

# Recipes

Common authorization rules, written with the plain building blocks: actor fields, `Access.policy`,
`any`, `not`, `denyAs` and `withPolicy`.

## Multi-tenancy

The tenant is a field of the actor. Check it in a policy, and scope queries with it.

```ts
const TenantPolicy = {
  // the resource belongs to the actor's organization
  sameOrg: (orgId: string) =>
    Access.policy(
      'tenant:same-org',
      Effect.map(
        Access.currentActor,
        (actor) => actor.actorType !== 'system' && actor.orgId === orgId,
      ),
    ),
};

const getInvoice = Effect.fn('Invoices.get')(function* (id: string) {
  const invoices = yield* InvoiceRepo;
  const invoice = yield* invoices.findUnscoped(id); // reads the org id only, unflagged
  return yield* invoices.find(id).pipe(
    Access.withPolicy(TenantPolicy.sameOrg(invoice.orgId)),
    Access.denyAs(() => new InvoiceNotFound({ id })), // another tenant's invoice looks missing
  );
});

// or scope every query by the actor's org, under a coarse policy
const listInvoices = Effect.fn('Invoices.list')(function* () {
  const actor = yield* Access.currentActor;
  const invoices = yield* InvoiceRepo;
  return yield* invoices.listByOrg(actor.orgId);
}, Access.withPolicy(InvoicePolicy.signedIn));
```

## Agents acting for a user

An agent holds the roles of the user it acts for (`roles` can load them from `actor.userId`), but
some actions must stay with a human.

```ts
Policy.make({
  actor: Actor,
  key: 'app/Access',
  roles: (actor) =>
    actor.actorType === 'system' ? Effect.succeed([]) : RolesRepo.of(actor.userId), // …
});

const OrderPolicy = {
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')), // user or agent
  refund: Access.policy(
    'order:refund',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      if (actor.actorType === 'agent') return false; // humans only
      return yield* Access.currentActor.hasRole('admin');
    }),
  ),
};
```

## Hide that a resource exists (404 instead of 403)

```ts
orders.find(id).pipe(
  Access.withPolicy(OrderPolicy.readOwn(id)),
  Access.denyAs(() => new OrderNotFound({ id })),
);
```

## Admin override

```ts
// admins read everything, others their own
Access.any(OrderPolicy.read, OrderPolicy.readOwn(id));

// admins see every order, others a filtered list: one query per policy
Access.any(
  orders.listAll().pipe(Access.withPolicy(OrderPolicy.read)),
  orders.listOwn(actor.userId).pipe(Access.withPolicy(OrderPolicy.signedIn)),
);
```

## Block a suspended account

```ts
const AccountPolicy = {
  suspended: Access.policy('account:suspended', Effect.gen(function* () {
    const actor = yield* Access.currentActor;
    return actor.actorType === 'user' && (yield* Accounts.use((a) => a.isSuspended(actor.userId))); // …
  })),
};

// on every endpoint of a gated group
.annotateEndpoints(HttpPolicy.Requires, Access.not(AccountPolicy.suspended))
```

## Feature flags and billing plans

```ts
const ExportPolicy = {
  allowed: Access.policy(
    'export:allowed',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      if (actor.actorType === 'system') return true;
      return yield* Billing.use((billing) => billing.planOf(actor.orgId)).pipe(
        Effect.map((plan) => plan !== 'free'),
      ); // …
    }),
  ),
};
```

## Show or hide a button

A policy is a plain effect: ask it without failing.

```ts
const withActions = (order: Order) =>
  Effect.map(OrderPolicy.refund.pipe(Effect.isSuccess), (refund) => ({
    ...order,
    actions: { refund },
  }));
```

## Jobs and public reads

Name the rule instead of skipping the check:

```ts
const SystemPolicy = {
  cleanup: Access.policy(
    'system:cleanup',
    Effect.map(Access.currentActor, (a) => a.actorType === 'system'),
  ),
};
const CatalogPolicy = {
  browse: Access.policy('catalog:browse', Effect.succeed(true)), // anyone, still traced
};
```

---

Next: [Testing](testing.md) · See also: [Writing policies](policies.md), [Actors](actors.md), [Other transports](transports.md)
