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

const UserActor = Schema.Struct({ actorType: Schema.Literal('user'), id: Schema.String });
const AgentActor = Schema.Struct({
  actorType: Schema.Literal('agent'),
  runId: Schema.String,
  onBehalfOf: UserActor,
});
const SystemActor = Schema.Struct({ actorType: Schema.Literal('system'), process: Schema.String });
const Actor = Schema.Union([UserActor, AgentActor, SystemActor]);

/** The user each kind of actor is or acts for. */
const userIdOf = Match.type<typeof Actor.Type>().pipe(
  Match.discriminatorsExhaustive('actorType')({
    user: (user) => user.id,
    agent: (agent) => agent.onBehalfOf.id,
    system: () => undefined, // a system process acts for no user
  }),
);

const Access = Policy.make({
  actor: Actor,
  key: 'my-app/Access',
  userId: userIdOf,
  roles: listRolesOf,
});

// --- Policies ------------------------------------------------------------------------------------

const OrderPolicy = {
  /** Any order: a role. */
  read: Access.policy('order:read', Access.currentActor.hasRole('admin')),
  /** One's own order: compares the order's owner with the current user. */
  readOwn: (orderId: string) =>
    Access.policy(
      'order:read-own',
      Effect.gen(function* () {
        const owner = yield* OrderService.ownerOf(orderId);
        const userId = yield* Access.currentActor.userId;
        return owner === userId;
      }),
    ),
  /** Listing every order: a role. */
  list: Access.policy('order:list', Access.currentActor.hasRole('admin')),
  /** Listing one's own orders: a role; the use case passes the current user to the query. */
  listOwn: Access.policy('order:list-own', Access.currentActor.hasRole('sdr')),
  /** An admin, in person: not an assistant acting for one. */
  refund: Access.policy(
    'order:refund',
    Effect.gen(function* () {
      const actor = yield* Access.currentActor;
      // An assistant acting for an admin holds the admin's roles, but may not refund.
      if (actor.actorType !== 'user') return false;
      return yield* Access.currentActor.hasRole('admin');
    }),
  ),
};

// --- Use cases -----------------------------------------------------------------------------------

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly orderId: string }> {}

const getOrder = Effect.fn('Orders.get')(function* (orderId: string) {
  // Any order with `order:read`, else one's own with `order:read-own`.
  yield* Access.any(OrderPolicy.read, OrderPolicy.readOwn(orderId)).pipe(
    // Someone else's order answers like a missing one, so order ids don't leak.
    Access.denyAs(() => new OrderNotFound({ orderId })),
  );
  return yield* OrderService.find(orderId);
});

const listOrders = Effect.fn('Orders.list')(function* () {
  // Every order with `order:list`, else one's own with `order:list-own`, else Forbidden.
  return yield* Access.any(
    OrderPolicy.list.pipe(Effect.andThen(OrderService.listAll())),
    OrderPolicy.listOwn.pipe(
      Effect.andThen(Access.currentActor.userId),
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

const admin = UserActor.make({ actorType: 'user', id: 'ada' });
const sam = UserActor.make({ actorType: 'user', id: 'sam' });
const kim = UserActor.make({ actorType: 'user', id: 'kim' });
const agentForSam = AgentActor.make({ actorType: 'agent', runId: 'run-1', onBehalfOf: sam });
const agentForAdmin = AgentActor.make({ actorType: 'agent', runId: 'run-2', onBehalfOf: admin });
const cron = SystemActor.make({ actorType: 'system', process: 'cron' });

const orForbidden = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(effect, Schema.is(Policy.Forbidden), () => Effect.succeed('forbidden' as const));

describe('README policies', () => {
  it('groups userId by actor type, and a missing type is a type error', () => {
    void Match.type<typeof Actor.Type>().pipe(
      // @ts-expect-error `system` has no handler
      Match.discriminatorsExhaustive('actorType')({
        user: (user) => user.id,
        agent: (agent) => agent.onBehalfOf.id,
      }),
    );
  });

  it.effect('currentActor: hasRole and userId, typed from make', () =>
    Effect.gen(function* () {
      // @ts-expect-error 'owner' is not a role of this application
      void Access.currentActor.hasRole('owner');
      const Bare = Policy.make({ actor: Actor, key: 'my-app/Bare' });
      // @ts-expect-error without `roles`, an application has no roles to check
      void Bare.currentActor.hasRole('admin');

      const isAdmin = yield* Effect.forEach([admin, agentForAdmin, sam, cron], (actor) =>
        Access.currentActor.hasRole('admin').pipe(Access.provide(actor)),
      );
      assert.deepStrictEqual(isAdmin, [true, true, false, false]);

      const userIds = yield* Effect.forEach([sam, agentForSam, cron], (actor) =>
        orForbidden(Access.currentActor.userId).pipe(Access.provide(actor)),
      );
      assert.deepStrictEqual(userIds, ['sam', 'sam', 'forbidden']);
      const bare = yield* orForbidden(Bare.currentActor.userId).pipe(Bare.provide(sam));
      assert.strictEqual(bare, 'forbidden');

      // `currentActor` is still the actor itself.
      assert.deepStrictEqual(yield* Access.currentActor.pipe(Access.provide(sam)), sam);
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
          Access.provide(actor),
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
          Access.provide(actor),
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
        orForbidden(OrderPolicy.refund.pipe(Effect.as('allow' as const))).pipe(
          Access.provide(actor),
        ),
      );
      assert.deepStrictEqual(answers, ['allow', 'forbidden']);
    }).pipe(Effect.provide(StorageTest)),
  );
});
