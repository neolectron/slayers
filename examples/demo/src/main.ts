/**
 * One server wearing every layer in the sack:
 *
 * - `@slayers/effect-kysely` runs the queries (an in-memory PGlite Postgres),
 * - `@slayers/policy` decides who may read which order,
 * - `@slayers/effect-debug` prints each request as a span tree, logs 5xx once, and serves the
 *   live telemetry dashboard at http://localhost:3000/_debug/telemetry.
 *
 *   pnpm demo
 *   curl -H 'x-user: alice' localhost:3000/orders/1   # 200, alice owns it
 *   curl -H 'x-user: bob' localhost:3000/orders/1     # 404, a foreign order looks missing
 *   curl localhost:3000/orders/1                      # 403, nobody signed in
 *   curl localhost:3000/boom                          # 500, logged once with its cause
 */
import { createServer } from 'node:http';

import { PGlite } from '@electric-sql/pglite';
import { NodeHttpServer, NodeRuntime } from '@effect/platform-node';
import { HttpLogger, LiveTelemetry, PrettyLogger } from '@slayers/effect-debug';
import * as EffectKysely from '@slayers/effect-kysely';
import * as Policy from '@slayers/policy';
import { Context, Data, Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { Kysely, PGliteDialect } from 'kysely';

// --- Database: Kysely queries as Effects -------------------------------------------------------

interface DB {
  readonly orders: { readonly id: number; readonly owner: string; readonly item: string };
}

class Database extends Context.Service<Database, EffectKysely.EffectKysely<DB>>()('demo/Database') {
  static readonly layer = Layer.effect(
    this,
    EffectKysely.scoped(
      Effect.promise(async () => {
        const pglite = await PGlite.create();
        await pglite.exec(`
          CREATE TABLE orders (id int PRIMARY KEY, owner text NOT NULL, item text NOT NULL);
          INSERT INTO orders VALUES (1, 'alice', 'Effect stickers'), (2, 'bob', 'A sack');
        `);
        return new Kysely<DB>({ dialect: new PGliteDialect({ pglite }) });
      }),
    ),
  );
}

// --- Authorization: actors and policies --------------------------------------------------------

const User = Schema.TaggedStruct('User', { id: Schema.String });
const Anonymous = Schema.TaggedStruct('Anonymous', {});
const Auth = Policy.make({ actor: Schema.Union([User, Anonymous]), key: 'demo/Auth' });

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly id: number }> {}

const OrderPolicy = {
  signedIn: Auth.policy('order:list', (actor) => actor._tag === 'User'),
  read: (owner: string) =>
    Auth.policy('order:read', (actor) => actor._tag === 'User' && actor.id === owner),
};

// --- Use case ----------------------------------------------------------------------------------

const getOrder = Effect.fn('Orders.get')(function* (id: number) {
  const db = yield* Database;
  yield* Effect.logDebug('loading order').pipe(Effect.annotateLogs({ 'order.id': id }));
  const order = yield* db
    .selectFrom('orders')
    .selectAll()
    .where('id', '=', id)
    .$call(db.executeTakeFirstOrUndefined);
  if (order === undefined) return yield* new OrderNotFound({ id });
  yield* OrderPolicy.read(order.owner).pipe(Policy.denyAs(() => new OrderNotFound({ id })));
  yield* Effect.logInfo(`served ${order.item}`);
  return order;
}, Policy.withPolicy(OrderPolicy.signedIn));

// --- HTTP --------------------------------------------------------------------------------------

const currentUser = Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
  const id = request.headers['x-user'];
  return id === undefined ? Anonymous.make({}) : User.make({ id });
});

const Routes = Layer.mergeAll(
  HttpRouter.add(
    'GET',
    '/orders/:id',
    Effect.gen(function* () {
      const { id } = yield* HttpRouter.schemaPathParams(
        Schema.Struct({ id: Schema.FiniteFromString }),
      );
      const actor = yield* currentUser;
      const order = yield* getOrder(id).pipe(Auth.provide(actor));
      return HttpServerResponse.jsonUnsafe(order);
    }).pipe(
      Effect.catchTags({
        OrderNotFound: () => Effect.succeed(HttpServerResponse.empty({ status: 404 })),
        Forbidden: () => Effect.succeed(HttpServerResponse.empty({ status: 403 })),
        SchemaError: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
      }),
    ),
  ),
  HttpRouter.add(
    'GET',
    '/boom',
    Effect.die(new Error('the sack has a hole')).pipe(Effect.withSpan('Sack.carry')),
  ),
  LiveTelemetry.LiveTelemetryHttpLayer,
);

const Server = HttpRouter.serve(Routes, {
  disableLogger: true,
  middleware: HttpLogger.httpErrorLogger,
}).pipe(
  Layer.provide(Database.layer),
  Layer.provide(LiveTelemetry.LiveTelemetryLayer),
  Layer.provide(PrettyLogger.LoggerLayer),
  Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })),
);

NodeRuntime.runMain(Layer.launch(Server));
