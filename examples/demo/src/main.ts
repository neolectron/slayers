/**
 * One server wearing every layer in the sack:
 *
 * - `@slayers/effect-kysely` runs the queries (an in-memory PGlite Postgres),
 * - `@slayers/policy` decides who may read which order,
 * - `@slayers/effect-debug` prints each request as a span tree, logs 5xx once, and serves the
 *   live telemetry dashboard at http://localhost:4242 and its MCP server at
 *   http://localhost:4242/mcp, on a port of their own. Its data is saved in a PGlite database
 *   (`KyselyTelemetryStore`), so it is still there after a restart. `ServiceMap.observe` shows
 *   the services as their layers build, before any request.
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
import { HttpLogger, makeDebugLayer, PrettyLogger, ServiceMap } from '@slayers/effect-debug';
import * as EffectKysely from '@slayers/effect-kysely';
import * as Policy from '@slayers/policy';
import * as HttpPolicy from '@slayers/policy/http';
import * as TailSampling from '@slayers/tail-sampling';
import { Context, Data, Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { Kysely, PGliteDialect } from 'kysely';
import * as KyselyTelemetryStore from './KyselyTelemetryStore.ts';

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

const UserActor = Schema.Struct({ actorType: Schema.Literal('user'), userId: Schema.String });
const AnonymousActor = Schema.Struct({ actorType: Schema.Literal('anonymous') });
const Access = Policy.make({
  actor: Schema.Union([UserActor, AnonymousActor]),
  key: 'demo/Access',
});

class OrderNotFound extends Data.TaggedError('OrderNotFound')<{ readonly id: number }> {}

/** The owner of an order, or undefined when there is no such order. */
const ownerOf = (id: number) =>
  Database.use((db) =>
    db
      .selectFrom('orders')
      .select('owner')
      .where('id', '=', id)
      .$call(db.executeTakeFirstOrUndefined),
  ).pipe(Effect.map((row) => row?.owner));

const OrderPolicy = {
  /** Signed in: a plain predicate over the actor. */
  signedIn: Access.policy(
    'order:list',
    Effect.map(Access.currentActor, (actor) => actor.actorType === 'user'),
  ),
  /** One's own order: it reads the database, so it is an effect that requires `Database`. */
  read: (id: number) =>
    Access.policy(
      'order:read',
      Effect.gen(function* () {
        const actor = yield* Access.currentActor;
        if (actor.actorType !== 'user') return false;
        return (yield* ownerOf(id)) === actor.userId;
      }),
    ),
};

// --- Use case ----------------------------------------------------------------------------------

const getOrder = Effect.fn('Orders.get')(function* (id: number) {
  const db = yield* Database;
  // Someone else's order answers exactly like a missing one, so order ids don't leak.
  yield* OrderPolicy.read(id).pipe(Access.denyAs(() => new OrderNotFound({ id })));
  yield* Effect.logDebug('loading order').pipe(Effect.annotateLogs({ 'order.id': id }));
  const order = yield* db
    .selectFrom('orders')
    .selectAll()
    .where('id', '=', id)
    .$call(db.executeTakeFirstOrDie);
  yield* Effect.logInfo(`served ${order.item}`);
  return order;
}, Access.withPolicy(OrderPolicy.signedIn));

// --- HTTP --------------------------------------------------------------------------------------

const currentUser = Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
  const userId = request.headers['x-user'];
  return userId === undefined
    ? AnonymousActor.make({ actorType: 'anonymous' })
    : UserActor.make({ actorType: 'user', userId });
});

const Routes = Layer.mergeAll(
  // Enforced: the route compiles only under `enforceRoutes`, which answers a 500 if no policy
  // allowed the request and a 403 to a denial. Its other errors are the route's to answer.
  HttpRouter.add(
    'GET',
    '/orders/:id',
    Effect.gen(function* () {
      const { id } = yield* HttpRouter.schemaPathParams(
        Schema.Struct({ id: Schema.FiniteFromString }),
      );
      const actor = yield* currentUser;
      const order = yield* getOrder(id).pipe(Access.provide(actor));
      return HttpServerResponse.jsonUnsafe(order);
    }).pipe(
      Effect.catchTags({
        OrderNotFound: () => Effect.succeed(HttpServerResponse.empty({ status: 404 })),
        SchemaError: () => Effect.succeed(HttpServerResponse.empty({ status: 400 })),
      }),
    ),
  ).pipe(Layer.provide(HttpPolicy.enforceRoutes().layer)),
  // Health checks are never kept by chance; a failing one still is.
  HttpRouter.add(
    'GET',
    '/health',
    Effect.succeed(HttpServerResponse.empty({ status: 204 })).pipe(TailSampling.drop),
  ),
  HttpRouter.add(
    'GET',
    '/boom',
    Effect.die(new Error('the sack has a hole')).pipe(Effect.withSpan('Sack.carry')),
  ),
);

// --- Server: HTTP only ------------------------------------------------------------------------

const HttpLive = HttpRouter.serve(Routes, {
  disableLogger: true, // Effect's default logs one line per request
  middleware: HttpLogger.httpErrorLogger, // instead: each 5xx once with its cause, plus metrics
}).pipe(Layer.provide(NodeHttpServer.layer(createServer, { port: 3000 })));

// --- Run: the whole program gets the database and the debug layers -----------------------------

const DebugLayer = makeDebugLayer(
  KyselyTelemetryStore.layer({
    dataDir: new URL('../node_modules/.cache/telemetry', import.meta.url).pathname,
  }),
);

Layer.launch(HttpLive).pipe(
  Effect.provide([
    Database.layer,
    // Sampled under the debug layers: the terminal prints every trace, the dashboard keeps the
    // ones the sampling keeps (all of them unless EFFECT_SAMPLE_RATE is set).
    DebugLayer.pipe(Layer.provideMerge(TailSampling.layer)),
    PrettyLogger.LogLevelLayer,
  ]),
  // Last: it sees every layer built above, the database and the debug layers included.
  ServiceMap.observe,
  NodeRuntime.runMain,
);
