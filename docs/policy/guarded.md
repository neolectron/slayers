# Guarding your data

Put `Policy.Required` in the requirements of a method that must only run under a policy. Only
`Access.withPolicy` provides it, so calling that method without a policy is a type error, in any
transport: an HTTP route, an MCP tool, a job.

## Flag the methods, in the types only

```ts
class OrderRepo extends Context.Service<
  OrderRepo,
  {
    readonly find: (id: string) => Effect.Effect<Order | undefined, SqlError, Policy.Required>;
    readonly list: <T extends Filter>(filter: T) => Effect.Effect<Order[], SqlError, Policy.Required>;
    readonly count: () => Effect.Effect<number, SqlError>; // not flagged: free to call
  }
>()('app/OrderRepo') {
  static readonly layer = Layer.effect(
    OrderRepo,
    Effect.gen(function* () {
      const db = yield* Database;
      return OrderRepo.of({
        // Plain queries: an implementation may require less than its interface declares.
        find: (id) => db.selectFrom('orders').selectAll().where('id', '=', id).$call(db.executeTakeFirst),
        list: (filter) => …,
        count: () => …,
      });
    }),
  );
}
```

Nothing to wrap at runtime, generic methods keep their types, and an app that doesn't flag anything
doesn't change.

## Provide it with `withPolicy`

```ts
const getOrder = Effect.fn('Orders.get')(function* (id: string) {
  const orders = yield* OrderRepo;
  return yield* orders.find(id).pipe(Access.withPolicy(OrderPolicy.read)); // ✅
});

const listMine = Effect.fn('Orders.mine')(function* () {
  const orders = yield* OrderRepo;
  return yield* orders.list({ mine: true });
}, Access.withPolicy(OrderPolicy.signedIn)); // ✅ a policy without arguments: last argument of Effect.fn
```

`withPolicy` runs the policy first: a denial fails with `Forbidden` and the query never runs.

## What doesn't compile

```ts
orders.find(id); // ❌ Policy.Required is missing

Effect.gen(function* () {
  yield* OrderPolicy.read; // run before, not around
  return yield* orders.find(id); // ❌ still missing
});

orders.find(id).pipe(Access.withPolicy(Effect.ignore(OrderPolicy.read))); // ❌ not a Policy
orders.find(id).pipe(Access.withPolicy(Effect.void)); // ❌ not a Policy
```

A swallowed or mapped denial is a plain effect again, not a `Policy`, so it can't unlock anything.
`Policy.Required` has a private brand: providing it by hand takes a cast, which shows in review.

## Jobs and public reads

They need a policy too: name the rule, so it is traced and easy to grep.

```ts
const SystemPolicy = {
  cleanup: Access.policy(
    'system:cleanup',
    Effect.map(Access.currentActor, (a) => a.actorType === 'system'),
  ),
};

const nightlyCleanup = OrderRepo.use((orders) => orders.purgeExpired()).pipe(
  Access.withPolicy(SystemPolicy.cleanup),
  Access.provide(SystemActor.make({ actorType: 'system', process: 'cron' })),
);
```

## Limits

- A `Policy.Required` says _a_ policy allowed, not which one: choosing the right one stays a review
  question.
- It guards the methods you flag, and nothing else.

Terms: [glossary](../../packages/policy/GLOSSARY.md).
