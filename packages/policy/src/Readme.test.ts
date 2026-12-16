// The READMEs' examples, so the documented code stays true. The READMEs leave the helpers of the
// "Your code" section undefined: they stand for your own database calls.
import { assert, describe, it } from '@effect/vitest';
import { Context, Data, Effect, Layer, Schema } from 'effect';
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
  Effect.map(
    Storage,
    (storage): ReadonlyArray<Role> =>
      actor.actorType === 'system' ? [] : (storage.roles[actor.userId] ?? []),
  );

/** Your repository. Reading orders requires a policy: `Policy.Required` in the types only. */
class OrderRepo extends Context.Service<
  OrderRepo,
  {
    readonly ownerOf: (orderId: string) => Effect.Effect<string | undefined>;
    readonly find: (orderId: string) => Effect.Effect<Order | undefined, never, Policy.Required>;
    readonly listAll: () => Effect.Effect<ReadonlyArray<Order>, never, Policy.Required>;
    readonly listOwn: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<Order>, never, Policy.Required>;
  }
>()('my-app/OrderRepo') {
  static readonly layer = Layer.effect(
    OrderRepo,
    Effect.map(Storage, (storage) =>
      OrderRepo.of({
        ownerOf: (orderId) => Effect.succeed(storage.orders.find((o) => o.id === orderId)?.owner),
        find: (orderId) => Effect.succeed(storage.orders.find((o) => o.id === orderId)),
        listAll: () => Effect.succeed(storage.orders),
        listOwn: (userId) => Effect.succeed(storage.orders.filter((o) => o.owner === userId)),
      }),
    ),
  );
}

// --- Actors --------------------------------------------------------------------------------------

const UserActor = Schema.Struct({ actorType: Schema.Literal('user'), userId: Schema.String });
const AgentActor = Schema.Struct({
  actorType: Schema.Literal('agent'),
  runId: Schema.String,
  userId: Schema.String, // the user it acts for
});
const SystemActor = Schema.Struct({ actorType: Schema.Literal('system'), process: Schema.String });
const Actor = Schema.Union([UserActor, AgentActor, SystemActor]);

const Access = Policy.make({
  actor: Actor,
  key: 'my-app/Access',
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
        const actor = yield* Access.currentActor;
        if (actor.actorType === 'system') return false; // acts for no user
        return (yield* OrderRepo.use((orders) => orders.ownerOf(orderId))) === actor.userId;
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
  const orders = yield* OrderRepo;
  return yield* orders.find(orderId).pipe(
    // Any order with `order:read`, else one's own with `order:read-own`.
    Access.withPolicy(Access.any(OrderPolicy.read, OrderPolicy.readOwn(orderId))),
    // Someone else's order answers like a missing one, so order ids don't leak.
    Access.denyAs(() => new OrderNotFound({ orderId })),
  );
});

const listOrders = Effect.fn('Orders.list')(function* () {
  const orders = yield* OrderRepo;
  const actor = yield* Access.currentActor;
  // Every order with `order:list`, else one's own with `order:list-own`, else Forbidden.
  return yield* Access.any(
    orders.listAll().pipe(Access.withPolicy(OrderPolicy.list)),
    (actor.actorType === 'system' ? Effect.succeed([]) : orders.listOwn(actor.userId)).pipe(
      Access.withPolicy(OrderPolicy.listOwn),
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
const AppTest = OrderRepo.layer.pipe(Layer.provideMerge(StorageTest));

const admin = UserActor.make({ actorType: 'user', userId: 'ada' });
const sam = UserActor.make({ actorType: 'user', userId: 'sam' });
const kim = UserActor.make({ actorType: 'user', userId: 'kim' });
const agentForSam = AgentActor.make({ actorType: 'agent', runId: 'run-1', userId: 'sam' });
const agentForAdmin = AgentActor.make({ actorType: 'agent', runId: 'run-2', userId: 'ada' });
const cron = SystemActor.make({ actorType: 'system', process: 'cron' });

const orForbidden = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.catchIf(effect, Schema.is(Policy.Forbidden), () => Effect.succeed('forbidden' as const));

describe('README policies', () => {
  it.effect('currentActor: the actor with its own fields, and hasRole typed from make', () =>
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

      // `currentActor` is the actor itself: any field of the schema, typed.
      const actor = yield* Access.currentActor.pipe(Access.provide(agentForSam));
      assert.deepStrictEqual(actor, agentForSam);
      if (actor.actorType === 'agent') assert.strictEqual(actor.runId, 'run-1');
      // @ts-expect-error a system actor has no `userId` field
      void ((system: typeof SystemActor.Type) => system.userId);
    }).pipe(Effect.provide(AppTest)),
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
    }).pipe(Effect.provide(AppTest)),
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
    }).pipe(Effect.provide(AppTest)),
  );

  it.effect('refund: an admin in person, not an agent acting for one', () =>
    Effect.gen(function* () {
      const answers = yield* Effect.forEach([admin, agentForAdmin], (actor) =>
        orForbidden(OrderPolicy.refund.pipe(Effect.as('allow' as const))).pipe(
          Access.provide(actor),
        ),
      );
      assert.deepStrictEqual(answers, ['allow', 'forbidden']);
    }).pipe(Effect.provide(AppTest)),
  );
});
