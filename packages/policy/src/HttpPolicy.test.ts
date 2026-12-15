import { assert, describe, it } from '@effect/vitest';
import { Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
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
