# Protected services

Enforcement proves a policy ran. A **protected service** proves the right code path ran one: its
methods require a `Policy.Permit`, and only `Access.withPolicy` grants it, once its policy allowed.
Reaching the service without a policy is a type error, in any route, old or new.

## Protect a service

Wrap each method that must only answer what a policy allowed with `Policy.protect`:

```ts
class OrderRepo extends Context.Service<
  OrderRepo,
  { readonly find: (id: string) => Effect.Effect<Order, never, Policy.Permit> }
>()('app/OrderRepo') {
  static readonly layer = Layer.effect(
    OrderRepo,
    Effect.gen(function* () {
      const sql = yield* Database;
      return OrderRepo.of({ find: (id) => Policy.protect(sql.findOrder(id)) });
    }),
  );
}
```

Protect what you choose: a repository, one sensitive method, nothing at all.

## Grant a permit

`Access.withPolicy(policy)` runs the policy, then the effect it wraps with a `Permit`, but only if
a named policy in it allowed: `withPolicy(Effect.void)` or a swallowed denial dies before the
protected effect runs. No one else can build a `Permit`.

```ts
const getOrder = Effect.fn('Orders.get')(function* (id: string) {
  return yield* OrderRepo.use((orders) => orders.find(id));
}, Access.withPolicy(OrderPolicy.read)); // compiles: the body runs with a Permit

const leaky = Effect.fn('Orders.leaky')(function* (id: string) {
  return yield* OrderRepo.use((orders) => orders.find(id));
}); // requires Permit: no transport provides it, so no route can run it
```

It has to **wrap** the access: a policy `yield*`ed before it does not grant the permit, because an
effect can't remove a requirement from the code that follows it.

```ts
Effect.gen(function* () {
  yield* OrderPolicy.read;
  return yield* orders.find(id); // still requires Permit
});

orders.find(id).pipe(Access.withPolicy(OrderPolicy.read)); // ok
```

With alternatives, give each branch its own:

```ts
Access.any(
  OrderRepo.use((o) => o.listAll()).pipe(Access.withPolicy(OrderPolicy.list)),
  OrderRepo.use((o) => o.listOwn(userId)).pipe(Access.withPolicy(OrderPolicy.listOwn)),
);
```

## Limits

- A permit says _a_ policy allowed, not which one: any policy unlocks every protected service.
  Choosing the right policy stays a code review question.
- Public work that reads a protected service names its rule as a policy that allows everyone, so
  it shows in traces and in review: `Access.withPolicy(Access.named('public:catalog', Effect.void))`.
  It is a real allow: it authorizes the whole unit of work, like any policy.

Terms: [glossary](../../packages/policy/GLOSSARY.md).
