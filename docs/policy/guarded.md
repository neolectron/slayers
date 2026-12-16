[Documentation](README.md) › Guarding your data

# Guarding your data

Put `Policy.Required` in the requirements of a method that must only run under a policy. Only
`Access.withPolicy` provides it, so calling that method without a policy doesn't compile, in an HTTP
route, an MCP tool or a job alike. It's optional: flag what you choose, nothing else changes.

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
      const db = yield* Database; // e.g. @slayers/effect-kysely, or any client
      return OrderRepo.of({
        // plain queries: an implementation may require less than its interface declares
        find: (id) => db.selectFrom('orders').selectAll().where('id', '=', id).$call(db.executeTakeFirst),
        list: (filter) => …,
        count: () => …,
      });
    }),
  );
}
```

No wrapper at runtime, generic methods keep their types.

## Provide it with `withPolicy`

```ts
// a policy that depends on an argument: in the body, around the query
const getOrder = Effect.fn('Orders.get')(function* (id: string) {
  const orders = yield* OrderRepo;
  return yield* orders.find(id).pipe(Access.withPolicy(OrderPolicy.readOwn(id)));
});

// a policy without arguments: the last argument of Effect.fn guards the whole body
const listMine = Effect.fn('Orders.mine')(function* () {
  const orders = yield* OrderRepo;
  return yield* orders.list({ mine: true });
}, Access.withPolicy(OrderPolicy.signedIn));

// a different query per policy: one withPolicy per branch
const listOrders = Effect.fn('Orders.list')(function* () {
  const orders = yield* OrderRepo;
  const actor = yield* Access.currentActor;
  return yield* Access.any(
    orders.list({ all: true }).pipe(Access.withPolicy(OrderPolicy.read)),
    orders.list({ owner: actor.userId }).pipe(Access.withPolicy(OrderPolicy.signedIn)),
  );
});
```

`withPolicy` runs the policy first: on a denial, the query never runs.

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

A swallowed or mapped denial is a plain effect again, not a `Policy`, so it unlocks nothing.
`Policy.Required` has a private brand: providing it by hand takes a cast, which shows in review.

## Where to put the flag

```ts
// a whole repository: every read and write needs a policy
readonly find: (…) => Effect.Effect<…, …, Policy.Required>;
readonly update: (…) => Effect.Effect<…, …, Policy.Required>;

// only the sensitive part
readonly findPublicProfile: (id: string) => Effect.Effect<Profile>; // free
readonly findBankDetails: (id: string) => Effect.Effect<BankDetails, SqlError, Policy.Required>;

// a client to another service, not your database
class PaymentsClient extends Context.Service<PaymentsClient, {
  readonly refund: (orderId: string) => Effect.Effect<void, PaymentError, Policy.Required>;
}>()('app/PaymentsClient') {}
```

## Limits

- `Policy.Required` says _a_ policy allowed, not which one: choosing the right one stays a review
  question.
- It guards the methods you flag, and nothing else. For HTTP, the [gate](http.md) adds a policy per
  endpoint on top.

---

Next: [Roles](roles.md) · See also: [HTTP gate](http.md), [Other transports](transports.md), [Testing](testing.md)
