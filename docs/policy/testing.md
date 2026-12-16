[Documentation](README.md) › Testing

# Testing

Policies and use cases are plain effects: provide a fake actor and fake services, then assert.
No HTTP server needed. The examples use [`@effect/vitest`](https://www.npmjs.com/package/@effect/vitest).

## Fake actors

```ts
const sam = UserActor.make({ actorType: 'user', userId: 'sam', orgId: 'acme' });
const kim = UserActor.make({ actorType: 'user', userId: 'kim', orgId: 'acme' });
const cron = SystemActor.make({ actorType: 'system', process: 'cron' });
```

## A policy on its own

```ts
it.effect('readOwn allows the owner, denies the others', () =>
  Effect.gen(function* () {
    yield* OrderPolicy.readOwn('order-of-sam').pipe(Access.provide(sam)); // allows: no error

    const denied = yield* OrderPolicy.readOwn('order-of-sam').pipe(
      Access.provide(kim),
      Effect.flip,
    );
    assert.instanceOf(denied, Policy.Forbidden);
  }).pipe(Effect.provide(OrderRepo.layerTest)),
);
```

## A use case

```ts
it.effect('sam reads his order, kim gets a not found', () =>
  Effect.gen(function* () {
    const order = yield* getOrder('order-of-sam').pipe(Access.provide(sam));
    assert.strictEqual(order?.id, 'order-of-sam');

    const other = yield* getOrder('order-of-sam').pipe(Access.provide(kim), Effect.flip);
    assert.instanceOf(other, OrderNotFound);
  }).pipe(Effect.provide(OrderRepo.layerTest)),
);
```

A test layer for a guarded repository doesn't need `Policy.Required` either:

```ts
class OrderRepo extends Context.Service<OrderRepo, { … }>()('app/OrderRepo') {
  static readonly layerTest = Layer.succeed(OrderRepo)({
    ownerOf: (id) => Effect.succeed(id === 'order-of-sam' ? 'sam' : 'kim'),
    find: (id) => Effect.succeed({ id }),
  });
}
```

## Roles

```ts
// roles from a fake store, by user
const RolesTest = Layer.succeed(RolesRepo)({
  of: (actor) => Effect.succeed(actor.userId === 'ada' ? ['admin'] : []),
});

// count loads, to prove a cache works
let loads = 0;
const counted = Policy.make({
  actor: Actor,
  key: 'test/Access',
  roles: () => Effect.sync(() => (loads++, ['admin'])),
});
```

## Compile-time guarantees

Prove that forgetting a policy doesn't compile, with `expectTypeOf`:

```ts
type Needs<T> = T extends Effect.Effect<infer _A, infer _E, infer R> ? R : never;

it('reading orders requires a policy', () => {
  const read = OrderRepo.use((orders) => orders.find('1'));
  expectTypeOf<Policy.Required>().toExtend<Needs<typeof read>>();

  const guarded = read.pipe(Access.withPolicy(OrderPolicy.read));
  expectTypeOf<Policy.Required>().not.toExtend<Needs<typeof guarded>>();
});
```

## The HTTP coverage test

```ts
it('every endpoint declares a policy or is public', () => {
  const { missing, ungated, public: open } = Gate.coverage(Api);
  expect(missing).toEqual([]);
  expect(ungated).toEqual([]);
  expect([...open.keys()]).toEqual(['health.health']);
});
```

## A request through the gate

```ts
const { handler } = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Api).pipe(Layer.provide([OrdersLive, Gate.layer, HttpServer.layerServices])),
);

it.effect('answers 401 without a token, 403 to a denial', () =>
  Effect.gen(function* () {
    const status = (headers: Record<string, string>) =>
      Effect.promise(() => handler(new Request('http://localhost/orders', { headers }))).pipe(
        Effect.map((response) => response.status),
      );
    assert.strictEqual(yield* status({}), 401);
    assert.strictEqual(yield* status({ authorization: 'Bearer kim' }), 403);
  }),
);
```

The library's own tests are examples too: [`Policy.test.ts`](../../packages/policy/src/Policy.test.ts),
[`HttpPolicy.test.ts`](../../packages/policy/src/HttpPolicy.test.ts).

---

Next: [Tracing](tracing.md) · See also: [Writing policies](policies.md), [HTTP gate](http.md)
