// The READMEs' policies, verbatim, so the documented examples stay true.
import { assert, describe, it } from '@effect/vitest';
import { Context, Data, Effect, Layer, Match, Schema } from 'effect';
import * as Policy from './Policy.ts';

// --- Actors --------------------------------------------------------------------------------------

const Role = Schema.Literals(['admin', 'sdr']);
const User = Schema.TaggedStruct('User', { id: Schema.String, roles: Schema.Array(Role) });
const Agent = Schema.TaggedStruct('Agent', { runId: Schema.String, onBehalfOf: User });
const System = Schema.TaggedStruct('System', { process: Schema.String });
const Actor = Schema.Union([User, Agent, System]);

/** The user an actor is or acts for; a system process acts for nobody. */
const userOf = (actor: typeof Actor.Type) =>
  Match.valueTags(actor, {
    User: (user) => user,
    Agent: (agent) => agent.onBehalfOf,
    System: () => undefined,
  });

const Auth = Policy.make({
  actor: Actor,
  key: 'my-app/Auth',
  // Where an actor's roles are: an agent holds those of the user it acts for.
  roles: (actor) => userOf(actor)?.roles ?? [],
});

// --- Policies ------------------------------------------------------------------------------------

interface Order {
  readonly id: string;
  readonly owner: string;
}

class Orders extends Context.Service<
  Orders,
  {
    readonly ownerOf: (id: string) => Effect.Effect<string | undefined>;
    readonly find: (id: string) => Effect.Effect<Order>;
    readonly list: (owner?: string) => Effect.Effect<ReadonlyArray<Order>>;
  }
>()('my-app/Orders') {}

const OrderPolicy = {
  /** Any order: a role of the current actor. */
  read: Auth.policy('order:read', Auth.currentActor.hasRole('admin')),
  /** One's own order: it needs the order's owner, so it is an effect. */
  readOwn: (orderId: string) =>
    Auth.policyEffect('order:read-own', (actor) =>
      Orders.use((orders) => orders.ownerOf(orderId)).pipe(
        Effect.map((owner) => owner !== undefined && owner === userOf(actor)?.id),
      ),
    ),
  list: Auth.policy('order:list', Auth.currentActor.hasRole('admin')),
  listOwn: Auth.policy('order:list-own', Auth.currentActor.hasRole('sdr')),
  /** An admin, in person: not an assistant acting for one. */
  refund: Auth.policy(
    'order:refund',
    // `refine` is Forbidden for anything but a User; then the role.
    Auth.refine(User).pipe(Effect.andThen(Auth.currentActor.hasRole('admin'))),
  ),
};

// --- Use cases -----------------------------------------------------------------------------------

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly orderId: string }> {}

const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  // Any order with `order:read`, or one's own with `order:read-own`.
  yield* Policy.any(OrderPolicy.read, OrderPolicy.readOwn(orderId)).pipe(
    // Someone else's order answers like a missing one, so order ids don't leak.
    Policy.denyAs(() => new OrderNotFound({ orderId })),
  );
  return yield* Orders.use((orders) => orders.find(orderId));
});

const listOrders = Effect.fn('Orders.list')(function* () {
  // A policy can return a value: here, which orders the actor may see.
  const scope = yield* Policy.any(
    OrderPolicy.list.pipe(Effect.as('all' as const)),
    OrderPolicy.listOwn.pipe(Effect.as('own' as const)),
  );
  const actor = yield* Auth.currentActor;
  return yield* Orders.use((orders) =>
    orders.list(scope === 'all' ? undefined : userOf(actor)?.id),
  );
});

// --- Proof ---------------------------------------------------------------------------------------

const orders: ReadonlyArray<Order> = [
  { id: 'order-1', owner: 'sam' },
  { id: 'order-2', owner: 'kim' },
];
const OrdersTest = Layer.succeed(Orders)({
  ownerOf: (id) => Effect.succeed(orders.find((order) => order.id === id)?.owner),
  find: (id) => Effect.succeed(orders.find((order) => order.id === id) as Order),
  list: (owner) =>
    Effect.succeed(owner === undefined ? orders : orders.filter((order) => order.owner === owner)),
});

const admin = User.make({ id: 'ada', roles: ['admin'] });
const sam = User.make({ id: 'sam', roles: ['sdr'] });
const agentForSam = Agent.make({ runId: 'run-1', onBehalfOf: sam });
const agentForAdmin = Agent.make({ runId: 'run-2', onBehalfOf: admin });
const cron = System.make({ process: 'cron' });

const decision = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.as('allow' as const),
    Effect.catchIf(Schema.is(Policy.Forbidden), () => Effect.succeed('deny' as const)),
  );

describe('README policies', () => {
  it.effect('types currentActor.hasRole with the roles of the actor schema', () =>
    Effect.gen(function* () {
      // @ts-expect-error 'owner' is not a role of this application
      void Auth.currentActor.hasRole('owner');
      const NoRoles = Policy.make({ actor: Actor, key: 'my-app/NoRoles' });
      // @ts-expect-error without `roles`, an application has no roles to check
      void NoRoles.currentActor.hasRole('admin');

      const isAdmin = Auth.currentActor.hasRole('admin');
      const answers = yield* Effect.forEach([admin, agentForAdmin, sam, cron], (actor) =>
        isAdmin.pipe(Auth.provide(actor)),
      );
      assert.deepStrictEqual(answers, [true, true, false, false]);
      // `currentActor` is still the actor itself.
      const current = yield* Auth.currentActor.pipe(Auth.provide(sam));
      assert.deepStrictEqual(current, sam);
    }),
  );

  it.effect('getOrder: any order for an admin, one’s own for the others, not found otherwise', () =>
    Effect.gen(function* () {
      const get = (actor: typeof Actor.Type, orderId: string) =>
        getOrder(orderId).pipe(
          Effect.map((order) => order.id),
          Effect.catchTag('OrderNotFound', () => Effect.succeed('not found')),
          Auth.provide(actor),
        );
      assert.deepStrictEqual(
        yield* Effect.all([
          get(admin, 'order-2'),
          get(sam, 'order-1'),
          get(agentForSam, 'order-1'),
          get(sam, 'order-2'),
          get(sam, 'order-404'),
          get(cron, 'order-1'),
        ]),
        ['order-2', 'order-1', 'order-1', 'not found', 'not found', 'not found'],
      );
    }).pipe(Effect.provide(OrdersTest)),
  );

  it.effect('listOrders: all orders for an admin, own ones for an sdr, nothing otherwise', () =>
    Effect.gen(function* () {
      const list = (actor: typeof Actor.Type) =>
        listOrders().pipe(
          Effect.map((found) => found.map((order) => order.id)),
          Effect.catchIf(Schema.is(Policy.Forbidden), () => Effect.succeed('forbidden')),
          Auth.provide(actor),
        );
      assert.deepStrictEqual(yield* Effect.all([list(admin), list(sam), list(cron)]), [
        ['order-1', 'order-2'],
        ['order-1'],
        'forbidden',
      ]);
    }).pipe(Effect.provide(OrdersTest)),
  );

  it.effect('refund: an admin in person, not an agent acting for one', () =>
    Effect.gen(function* () {
      const refund = (actor: typeof Actor.Type) =>
        decision(OrderPolicy.refund).pipe(Auth.provide(actor));
      assert.deepStrictEqual(yield* Effect.all([refund(admin), refund(agentForAdmin)]), [
        'allow',
        'deny',
      ]);
    }),
  );
});
