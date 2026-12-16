[Documentation](README.md) › Other transports

# Other transports

The [HTTP gate](http.md) is only for `HttpApi`. Everywhere else, the pattern is the same two steps:
provide the actor, and let the use case carry its policy with `withPolicy`. `Policy.Required` keeps
a forgotten policy a type error in every one of them.

```ts
// the same use case, whatever calls it
export const refundOrder = Effect.fn('Orders.refund')(function* (orderId: string) {
  const payments = yield* PaymentsClient;
  return yield* payments.refund(orderId); // requires Policy.Required
}, Access.withPolicy(OrderPolicy.refund));
```

## Raw `HttpRouter` routes

```ts
const currentUser = Effect.flatMap(
  HttpServerRequest.HttpServerRequest,
  (request) => Sessions.use((sessions) => sessions.actorOf(request.headers['authorization'] ?? '')), // …
);

const Routes = Layer.mergeAll(
  HttpRouter.add(
    'POST',
    '/orders/:id/refund',
    Effect.gen(function* () {
      const { id } = yield* HttpRouter.schemaPathParams(Schema.Struct({ id: Schema.String }));
      const actor = yield* currentUser;
      yield* refundOrder(id).pipe(Access.provide(actor));
      return HttpServerResponse.empty({ status: 204 });
    }).pipe(
      Effect.catchTags({
        Forbidden: () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
        OrderNotFound: () => Effect.succeed(HttpServerResponse.empty({ status: 404 })),
      }),
    ),
  ),

  // public: no actor, no policy
  HttpRouter.add('GET', '/health', Effect.succeed(HttpServerResponse.text('ok'))),
);
```

## MCP tools and AI agents

An agent acts for the user who started it: give it its own kind of actor, so policies can tell it
apart (see [Recipes](recipes.md#agents-acting-for-a-user)).

```ts
const refundTool = Tool.make('refund_order', { … }); // your MCP / effect/ai tool definition

const handleRefund = ({ orderId }: { orderId: string }, run: AgentRun) =>
  refundOrder(orderId).pipe(
    Access.provide(AgentActor.make({ actorType: 'agent', runId: run.id, userId: run.userId, orgId: run.orgId })),
    Effect.catchTag('Forbidden', () => Effect.succeed({ error: 'not allowed' })), // tell the model, don't crash
  );
```

## Jobs, crons, queues

They run as the system, and still name their rule, so it is traced and easy to grep:

```ts
const SystemPolicy = {
  cleanup: Access.policy(
    'system:cleanup',
    Effect.map(Access.currentActor, (a) => a.actorType === 'system'),
  ),
};

// a cron
const nightlyCleanup = OrderRepo.use((orders) => orders.purgeExpired()).pipe(
  Access.withPolicy(SystemPolicy.cleanup),
  Access.provide(SystemActor.make({ actorType: 'system', process: 'cron:cleanup' })),
);

// a queue consumer: the message carries who asked
const onMessage = (message: RefundRequested) =>
  Schema.decodeUnknownEffect(Actor)(message.actor).pipe(
    Effect.flatMap((actor) => refundOrder(message.orderId).pipe(Access.provide(actor))),
  );

queue.consume(onMessage); // … your queue client
```

## A CLI or a script

```ts
const main = migrateOrders.pipe(
  Access.withPolicy(SystemPolicy.migrate),
  Access.provide(SystemActor.make({ actorType: 'system', process: 'cli:migrate' })),
);
NodeRuntime.runMain(main.pipe(Effect.provide(AppLive)));
```

---

Next: [Recipes](recipes.md) · See also: [Actors](actors.md), [Guarding your data](guarded.md), [HTTP gate](http.md)
