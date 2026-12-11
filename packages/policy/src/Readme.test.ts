// The READMEs' examples, so the documented code stays true. The READMEs leave the helpers of the
// "Your code" section undefined: they stand for your own database calls.
import { assert, describe, it } from '@effect/vitest';
import { Context, Data, Effect, Layer, Match, Schema } from 'effect';
import * as Policy from './Policy.ts';

// --- Your code: where roles and orders are stored -----------------------------------------------

type Role = 'admin' | 'sdr';

interface Order {
  readonly id: string;
  readonly owner: string;
}

class Storage extends Context.Service<
  Storage,
  {
    readonly roles: Readonly<Record<string, ReadonlyArray<Role>>>;
    readonly orders: ReadonlyArray<Order>;
  }
>()('my-app/Storage') {}

/** The roles of the user an actor is or acts for. */
const listRolesOf = (actor: typeof Actor.Type) =>
  Effect.map(Storage, (storage): ReadonlyArray<Role> => {
    const userId = userIdOf(actor);
    return userId === undefined ? [] : (storage.roles[userId] ?? []);
  });

const OrderService = {
  ownerOf: (orderId: string) =>
    Effect.map(Storage, (storage) => storage.orders.find((o) => o.id === orderId)?.owner),
  find: (orderId: string) =>
    Effect.map(Storage, (storage) => storage.orders.find((o) => o.id === orderId)),
  listAll: () => Effect.map(Storage, (storage) => storage.orders),
  listOwn: (userId: string) =>
    Effect.map(Storage, (storage) => storage.orders.filter((o) => o.owner === userId)),
};

// --- Actors --------------------------------------------------------------------------------------

const User = Schema.TaggedStruct('User', { id: Schema.String });
const Agent = Schema.TaggedStruct('Agent', { runId: Schema.String, onBehalfOf: User });
const System = Schema.TaggedStruct('System', { process: Schema.String });
const Actor = Schema.Union([User, Agent, System]);

/** The user an actor is or acts for; a system process acts for nobody. */
const userIdOf = (actor: typeof Actor.Type) =>
  Match.valueTags(actor, {
    User: (user) => user.id,
    Agent: (agent) => agent.onBehalfOf.id,
    System: () => undefined,
  });

const Auth = Policy.make({
  actor: Actor,
  key: 'my-app/Auth',
  userId: userIdOf,
  roles: listRolesOf,
});

// --- Policies ------------------------------------------------------------------------------------

const OrderPolicy = {
  /** Any order: a role. */
  read: Auth.policy('order:read', Auth.currentActor.hasRole('admin')),
  /** One's own order: compares the order's owner with the current user. */
  readOwn: (orderId: string) =>
    Auth.policy(
      'order:read-own',
      Effect.gen(function* () {
        const owner = yield* OrderService.ownerOf(orderId);
        const userId = yield* Auth.currentActor.userId;
        return owner === userId;
      }),
    ),
  /** Listing every order: a role. */
  list: Auth.policy('order:list', Auth.currentActor.hasRole('admin')),
  /** Listing one's own orders: a role; the use case passes the current user to the query. */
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
  // Any order with `order:read`, else one's own with `order:read-own`.
  yield* Auth.any(OrderPolicy.read, OrderPolicy.readOwn(orderId)).pipe(
    // Someone else's order answers like a missing one, so order ids don't leak.
    Auth.denyAs(() => new OrderNotFound({ orderId })),
  );
  return yield* OrderService.find(orderId);
});

const listOrders = Effect.fn('Orders.list')(function* () {
  // Every order with `order:list`, else one's own with `order:list-own`, else Forbidden.
  return yield* Auth.any(
    OrderPolicy.list.pipe(Effect.andThen(OrderService.listAll())),
    OrderPolicy.listOwn.pipe(
      Effect.andThen(Auth.currentActor.userId),
      Effect.andThen((userId) => OrderService.listOwn(userId)),
    ),
  );
});

// --- Proof ---------------------------------------------------------------------------------------

const StorageTest = Layer.succeed(Storage)({
  roles: { ada: ['admin'], sam: ['sdr'] },
  orders: [
    { id: 'order-1', owner: 'sam' },
    { id: 'order-2', owner: 'kim' },
  ],
});

const admin = User.make({ id: 'ada' });
const sam = User.make({ id: 'sam' });
const kim = User.make({ id: 'kim' });
const agentForSam = Agent.make({ runId: 'run-1', onBehalfOf: sam });
const agentForAdmin = Agent.make({ runId: 'run-2', onBehalfOf: admin });
const cron = System.make({ process: 'cron' });

const orForbidden = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(effect, Schema.is(Policy.Forbidden), () => Effect.succeed('forbidden' as const));

describe('README policies', () => {
  it.effect('currentActor: hasRole and userId, typed from make', () =>
    Effect.gen(function* () {
      // @ts-expect-error 'owner' is not a role of this application
      void Auth.currentActor.hasRole('owner');
      const Bare = Policy.make({ actor: Actor, key: 'my-app/Bare' });
      // @ts-expect-error without `roles`, an application has no roles to check
      void Bare.currentActor.hasRole('admin');

      const isAdmin = yield* Effect.forEach([admin, agentForAdmin, sam, cron], (actor) =>
        Auth.currentActor.hasRole('admin').pipe(Auth.provide(actor)),
      );
      assert.deepStrictEqual(isAdmin, [true, true, false, false]);

      const userIds = yield* Effect.forEach([sam, agentForSam, cron], (actor) =>
        orForbidden(Auth.currentActor.userId).pipe(Auth.provide(actor)),
      );
      assert.deepStrictEqual(userIds, ['sam', 'sam', 'forbidden']);
      const bare = yield* orForbidden(Bare.currentActor.userId).pipe(Bare.provide(sam));
      assert.strictEqual(bare, 'forbidden');

      // `currentActor` is still the actor itself.
      assert.deepStrictEqual(yield* Auth.currentActor.pipe(Auth.provide(sam)), sam);
    }).pipe(Effect.provide(StorageTest)),
  );

  it.effect('roles can also be read off the actor, without an effect', () =>
    Effect.gen(function* () {
      const Staff = Schema.TaggedStruct('Staff', { roles: Schema.Array(Schema.Literals(['ops'])) });
      const StaffAuth = Policy.make({
        actor: Staff,
        key: 'my-app/StaffAuth',
        roles: (staff) => staff.roles,
      });
      const answers = yield* Effect.forEach([['ops'] as const, [] as const], (roles) =>
        StaffAuth.currentActor.hasRole('ops').pipe(StaffAuth.provide(Staff.make({ roles }))),
      );
      assert.deepStrictEqual(answers, [true, false]);
    }),
  );

  it.effect('getOrder: any order for an admin, one’s own for the others, not found otherwise', () =>
    Effect.gen(function* () {
      const get = (actor: typeof Actor.Type, orderId: string) =>
        getOrder(orderId).pipe(
          Effect.map((order) => order?.id),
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
    }).pipe(Effect.provide(StorageTest)),
  );

  it.effect('listOrders: every order for an admin, its own for an sdr, Forbidden otherwise', () =>
    Effect.gen(function* () {
      const list = (actor: typeof Actor.Type) =>
        listOrders().pipe(
          Effect.map((found) => found.map((order) => order.id)),
          orForbidden,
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
    }).pipe(Effect.provide(StorageTest)),
  );

  it.effect('refund: an admin in person, not an agent acting for one', () =>
    Effect.gen(function* () {
      const answers = yield* Effect.forEach([admin, agentForAdmin], (actor) =>
        orForbidden(OrderPolicy.refund.pipe(Effect.as('allow' as const))).pipe(Auth.provide(actor)),
      );
      assert.deepStrictEqual(answers, ['allow', 'forbidden']);
    }).pipe(Effect.provide(StorageTest)),
  );
});
