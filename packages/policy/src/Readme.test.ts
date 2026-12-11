// The READMEs' policies, verbatim, so the documented examples stay true.
import { assert, describe, it } from '@effect/vitest';
import { Context, Data, Effect, Layer, Match, Schema } from 'effect';
import * as Policy from './Policy.ts';

// --- Actors --------------------------------------------------------------------------------------

const User = Schema.TaggedStruct('User', { id: Schema.String });
const Agent = Schema.TaggedStruct('Agent', { runId: Schema.String, onBehalfOf: User });
const System = Schema.TaggedStruct('System', { process: Schema.String });
const Actor = Schema.Union([User, Agent, System]);

type Role = 'admin' | 'sdr';

/** Your roles, wherever they are stored. */
class Roles extends Context.Service<
  Roles,
  { readonly of: (userId: string) => Effect.Effect<ReadonlyArray<Role>> }
>()('my-app/Roles') {}

const Auth = Policy.make({
  actor: Actor,
  key: 'my-app/Auth',
  // An agent holds the roles of the user it acts for; a system process holds none.
  roles: (actor) =>
    Match.valueTags(actor, {
      User: (user) => Roles.use((roles) => roles.of(user.id)),
      Agent: (agent) => Roles.use((roles) => roles.of(agent.onBehalfOf.id)),
      System: () => Effect.succeed([]),
    }),
});

/** The id of the user an actor is or acts for. */
const userIdOf = (actor: typeof Actor.Type) =>
  Match.valueTags(actor, {
    User: (user) => user.id,
    Agent: (agent) => agent.onBehalfOf.id,
    System: () => undefined,
  });

// --- Policies ------------------------------------------------------------------------------------

interface Order {
  readonly id: string;
  readonly owner: string;
}

/** Which orders a list may return. */
type OrderScope = Data.TaggedEnum<{ All: {}; Own: { readonly owner: string } }>;
const OrderScope = Data.taggedEnum<OrderScope>();

class Orders extends Context.Service<
  Orders,
  {
    readonly ownerOf: (id: string) => Effect.Effect<string | undefined>;
    readonly find: (id: string) => Effect.Effect<Order>;
    readonly list: (scope: OrderScope) => Effect.Effect<ReadonlyArray<Order>>;
  }
>()('my-app/Orders') {}

const OrderPolicy = {
  /** Any order: a role of the current actor. */
  read: Auth.policy('order:read', Auth.currentActor.hasRole('admin')),
  /** One's own order: it needs the order's owner, so it is an effect. */
  readOwn: (orderId: string) =>
    Auth.policyEffect('order:read-own', (actor) =>
      Orders.use((orders) => orders.ownerOf(orderId)).pipe(
        Effect.map((owner) => owner !== undefined && owner === userIdOf(actor)),
      ),
    ),
  /** Every order: succeeds with the scope `All`. */
  list: Auth.policy('order:list', Auth.currentActor.hasRole('admin')).pipe(
    Effect.as(OrderScope.All()),
  ),
  /** One's own orders: succeeds with the scope `Own`, filtered on the actor's user. */
  listOwn: Auth.policy('order:list-own', Auth.currentActor.hasRole('sdr')).pipe(
    Effect.andThen(Auth.currentActor),
    Effect.map((actor) => OrderScope.Own({ owner: userIdOf(actor) ?? '' })),
  ),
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
  // All orders with `order:list`, else one's own with `order:list-own`, else Forbidden.
  const scope = yield* Policy.any(OrderPolicy.list, OrderPolicy.listOwn);
  return yield* Orders.use((orders) => orders.list(scope));
});

// --- Proof ---------------------------------------------------------------------------------------

const orders: ReadonlyArray<Order> = [
  { id: 'order-1', owner: 'sam' },
  { id: 'order-2', owner: 'kim' },
];
const OrdersTest = Layer.succeed(Orders)({
  ownerOf: (id) => Effect.succeed(orders.find((order) => order.id === id)?.owner),
  find: (id) => Effect.succeed(orders.find((order) => order.id === id) as Order),
  list: OrderScope.$match({
    All: () => Effect.succeed(orders),
    Own: ({ owner }) => Effect.succeed(orders.filter((order) => order.owner === owner)),
  }),
});
const stored: Readonly<Record<string, ReadonlyArray<Role>>> = { ada: ['admin'], sam: ['sdr'] };
const RolesTest = Layer.succeed(Roles)({ of: (userId) => Effect.succeed(stored[userId] ?? []) });
const TestLayer = Layer.mergeAll(OrdersTest, RolesTest);

const admin = User.make({ id: 'ada' });
const sam = User.make({ id: 'sam' });
const kim = User.make({ id: 'kim' });
const agentForSam = Agent.make({ runId: 'run-1', onBehalfOf: sam });
const agentForAdmin = Agent.make({ runId: 'run-2', onBehalfOf: admin });
const cron = System.make({ process: 'cron' });

describe('README policies', () => {
  it.effect('currentActor.hasRole reads the roles effect, typed with its roles', () =>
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
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('roles can also be read off the actor, without an effect', () =>
    Effect.gen(function* () {
      const Staff = Schema.TaggedStruct('Staff', { roles: Schema.Array(Schema.Literals(['ops'])) });
      const StaffAuth = Policy.make({
        actor: Staff,
        key: 'my-app/StaffAuth',
        roles: (staff) => staff.roles,
      });
      const isOps = StaffAuth.currentActor.hasRole('ops');
      const answers = yield* Effect.forEach([['ops'] as const, [] as const], (roles) =>
        isOps.pipe(StaffAuth.provide(Staff.make({ roles }))),
      );
      assert.deepStrictEqual(answers, [true, false]);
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
      const answers = yield* Effect.all([
        get(admin, 'order-2'),
        get(sam, 'order-1'),
        get(agentForSam, 'order-1'),
        get(sam, 'order-2'),
        get(sam, 'order-404'),
        get(cron, 'order-1'),
      ]);
      assert.deepStrictEqual(answers, [
        'order-2',
        'order-1',
        'order-1',
        'not found',
        'not found',
        'not found',
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('listOrders: every order for an admin, its own for an sdr, Forbidden otherwise', () =>
    Effect.gen(function* () {
      const list = (actor: typeof Actor.Type) =>
        listOrders().pipe(
          Effect.map((found) => found.map((order) => order.id)),
          Effect.catchIf(Schema.is(Policy.Forbidden), () => Effect.succeed('forbidden')),
          Auth.provide(actor),
        );
      const answers = yield* Effect.forEach([admin, sam, agentForSam, kim, cron], list);
      assert.deepStrictEqual(answers, [
        ['order-1', 'order-2'],
        ['order-1'],
        ['order-1'],
        'forbidden',
        'forbidden',
      ]);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect('refund: an admin in person, not an agent acting for one', () =>
    Effect.gen(function* () {
      const refund = (actor: typeof Actor.Type) =>
        OrderPolicy.refund.pipe(
          Effect.as('allow'),
          Effect.catchIf(Schema.is(Policy.Forbidden), () => Effect.succeed('deny')),
          Auth.provide(actor),
        );
      const answers = yield* Effect.forEach([admin, agentForAdmin], refund);
      assert.deepStrictEqual(answers, ['allow', 'deny']);
    }).pipe(Effect.provide(TestLayer)),
  );
});
