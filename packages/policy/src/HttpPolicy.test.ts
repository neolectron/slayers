import { assert, describe, expectTypeOf, it } from '@effect/vitest';
import { Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServer, HttpServerResponse } from 'effect/http';
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
} from 'effect/http-api';
import * as HttpPolicy from './HttpPolicy.ts';
import * as Policy from './Policy.ts';

const Actor = Schema.TaggedStruct('User', { id: Schema.String });
const Access = Policy.make({ actor: Actor, key: '@slayers/policy/test/HttpAuth' });
const readDocuments = Access.policy(
  'document:read',
  Effect.map(Access.currentActor, (actor) => actor.id === 'alice'),
);
const deleteDocuments = Access.policy('document:delete', Effect.succeed(false));

class Authenticated extends HttpApiMiddleware.Service<
  Authenticated,
  { provides: typeof Access.CurrentActor.Identifier }
>()('@slayers/policy/test/Authenticated') {}

const Api = HttpApi.make('test')
  .add(
    HttpApiGroup.make('probes')
      .add(HttpApiEndpoint.get('health', '/health', { success: Schema.String }))
      .annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' }),
  )
  .add(
    HttpApiGroup.make('documents')
      .add(
        HttpApiEndpoint.get('list', '/documents', {
          success: Schema.String,
          error: Policy.Forbidden,
        }),
      )
      .add(HttpApiEndpoint.get('leak', '/leak', { success: Schema.String }))
      .add(HttpApiEndpoint.get('swallow', '/swallow', { success: Schema.String }))
      .middleware(Authenticated),
  )
  .middleware(HttpPolicy.Enforce);

const LateApi = Api.add(
  HttpApiGroup.make('late').add(HttpApiEndpoint.get('late', '/late', { success: Schema.String })),
);

const handler = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Api).pipe(
    Layer.provide([
      HttpApiBuilder.group(Api, 'probes', (handlers) =>
        handlers.handle('health', () => Effect.succeed('ok')),
      ),
      HttpApiBuilder.group(Api, 'documents', (handlers) =>
        handlers
          .handle('list', () => Effect.succeed('documents').pipe(Access.withPolicy(readDocuments)))
          .handle('leak', () => Effect.succeed('documents'))
          .handle('swallow', () =>
            Effect.ignore(deleteDocuments).pipe(Effect.as('deleted documents')),
          ),
      ),
    ]),
    Layer.provide([
      HttpPolicy.layer,
      Layer.succeed(Authenticated)((httpEffect) =>
        httpEffect.pipe(Access.provide(Actor.make({ id: 'alice' }))),
      ),
      HttpServer.layerServices,
    ]),
  ),
  { disableLogger: true },
);

const statusOf = (path: string) =>
  Effect.promise(() => handler.handler(new Request(`http://localhost${path}`))).pipe(
    Effect.map((response) => response.status),
  );

describe('HttpPolicy', () => {
  it('lists endpoints added after the Enforce middleware as unguarded, and the public ones', () => {
    const { unguarded, public: publicEndpoints } = HttpPolicy.coverage(LateApi);
    assert.deepStrictEqual(unguarded, ['late.late']);
    assert.deepStrictEqual([...publicEndpoints], [['probes.health', 'Liveness probe']]);
  });

  it.effect('answers a public endpoint and one that evaluated a policy', () =>
    Effect.gen(function* () {
      const healthStatus = yield* statusOf('/health');
      assert.strictEqual(healthStatus, 200);
      const documentsStatus = yield* statusOf('/documents');
      assert.strictEqual(documentsStatus, 200);
    }),
  );

  it.effect('refuses with a 500 an endpoint that evaluated no policy', () =>
    Effect.gen(function* () {
      const leakStatus = yield* statusOf('/leak');
      assert.strictEqual(leakStatus, 500);
    }),
  );

  it.effect('refuses with a 500 an endpoint whose handler swallowed a denial', () =>
    Effect.gen(function* () {
      const swallowStatus = yield* statusOf('/swallow');
      assert.strictEqual(swallowStatus, 500);
    }),
  );
});

describe('HttpPolicy on HttpRouter routes', () => {
  const ok = Effect.succeed(HttpServerResponse.text('ok'));
  /** A route of the application: runs as its actor, and lets a denial fail. */
  const route = Access.provide(Actor.make({ id: 'alice' }));
  const routes = Layer.mergeAll(
    HttpRouter.add('GET', '/documents', route(ok.pipe(Access.withPolicy(readDocuments)))),
    HttpRouter.add('GET', '/delete', route(ok.pipe(Access.withPolicy(deleteDocuments)))),
    HttpRouter.add(
      'GET',
      '/swallow',
      route(Effect.ignore(deleteDocuments).pipe(Effect.andThen(ok))),
    ),
    HttpRouter.add('GET', '/leak', ok),
    HttpRouter.add('GET', '/invalid', Effect.succeed(HttpServerResponse.empty({ status: 400 }))),
    HttpRouter.add('GET', '/health', ok),
    // An exemption inside the handler exempts nothing: only the transport declares a route public.
    HttpRouter.add('GET', '/sneaky', ok.pipe(Policy.skipEnforcement('looks public'))),
  );
  const options = { public: { 'GET /health': 'Liveness probe' } };
  const paths = ['/documents', '/delete', '/swallow', '/leak', '/invalid', '/health', '/sneaky'];
  // An error the route answers itself (400) is not enforced: it passes.
  const expected = [200, 403, 500, 500, 400, 200, 500];
  const statusesOf = (app: Layer.Layer<never, never, HttpRouter.HttpRouter>, of = paths) =>
    Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(app, { disableLogger: true })),
      ({ handler }) =>
        Effect.forEach(of, (path) =>
          Effect.promise(() => handler(new Request(`http://localhost${path}`))).pipe(
            Effect.map((response) => response.status),
          ),
        ),
      ({ dispose }) => Effect.promise(dispose),
    );

  it.effect('enforceRoutes guards the routes it is provided to', () =>
    Effect.gen(function* () {
      const app = routes.pipe(Layer.provide(HttpPolicy.enforceRoutes(options).layer));
      assert.deepStrictEqual(yield* statusesOf(app), expected);
    }),
  );

  it.effect(
    'enforceAllRoutes guards every route of the server, even one not provided with it',
    () =>
      Effect.gen(function* () {
        const app = Layer.mergeAll(
          routes.pipe(Layer.provide(HttpPolicy.enforceAllRoutes(options))),
          HttpRouter.add('GET', '/late', ok),
        );
        assert.deepStrictEqual(yield* statusesOf(app, [...paths, '/late']), [...expected, 500]);
      }),
  );

  it('a route that evaluates a policy requires Authorization and lets denials fail: they take both', () => {
    type Needs<T> = T extends Layer.Layer<infer _A, infer _E, infer R> ? R : never;
    const guarded = HttpRouter.add(
      'GET',
      '/documents',
      route(ok.pipe(Access.withPolicy(readDocuments))),
    );
    expectTypeOf<Needs<typeof guarded>>().toEqualTypeOf<
      | HttpRouter.HttpRouter
      | HttpRouter.Request.From<'Requires', Policy.Authorization>
      | HttpRouter.Request.From<'Error', Policy.Forbidden>
    >();
    const provided = guarded.pipe(Layer.provide(HttpPolicy.enforceRoutes().layer));
    expectTypeOf<Needs<typeof provided>>().toEqualTypeOf<HttpRouter.HttpRouter>();
    const everywhere = guarded.pipe(Layer.provide(HttpPolicy.enforceAllRoutes()));
    expectTypeOf<Needs<typeof everywhere>>().toEqualTypeOf<HttpRouter.HttpRouter>();
  });
});
