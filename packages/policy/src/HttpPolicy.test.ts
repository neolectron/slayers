import { assert, describe, it } from '@effect/vitest';
import { Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServer, HttpServerRequest } from 'effect/http';
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import * as HttpPolicy from './HttpPolicy.ts';
import * as Policy from './Policy.ts';

const Actor = Schema.TaggedStruct('User', { id: Schema.String });
const Access = Policy.make({ actor: Actor, key: '@slayers/policy/test/HttpAuth' });
const readDocuments = Access.policy(
  'document:read',
  Effect.map(Access.currentActor, (actor) => actor.id === 'alice'),
);

class Unauthorized extends Schema.TaggedError<Unauthorized>()(
  'Unauthorized',
  {},
  { httpApiStatus: 401 },
) {}

/** Stands for your sessions: the `x-user` header names the actor. */
const Gate = HttpPolicy.makeGate(Access, {
  error: Unauthorized,
  authenticate: Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const userId = request.headers['x-user'];
    if (userId === undefined) return yield* new Unauthorized();
    return Actor.make({ id: userId });
  }),
});

const errors = { error: [Policy.Forbidden, Unauthorized] };

const Api = HttpApi.make('test')
  .add(
    HttpApiGroup.make('probes')
      .add(HttpApiEndpoint.get('health', '/health', { success: Schema.String }))
      .annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' }),
  )
  .add(
    HttpApiGroup.make('documents')
      .add(HttpApiEndpoint.get('list', '/documents', { success: Schema.String, ...errors }))
      .annotateEndpoints(HttpPolicy.Requires, readDocuments)
      .middleware(Gate.Middleware),
  );

const handler = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Api).pipe(
    Layer.provide([
      HttpApiBuilder.group(Api, 'probes', (handlers) =>
        handlers.handle('health', () => Effect.succeed('ok')),
      ),
      HttpApiBuilder.group(Api, 'documents', (handlers) =>
        handlers
          // The handler reads the actor the gate provided.
          .handle('list', () =>
            Effect.map(Access.currentActor, (actor) => `documents of ${actor.id}`),
          ),
      ),
    ]),
    Layer.provide([Gate.layer, HttpServer.layerServices]),
  ),
  { disableLogger: true },
);

const request = (path: string, userId?: string) =>
  Effect.promise(async () => {
    const response = await handler.handler(
      new Request(`http://localhost${path}`, {
        headers: userId === undefined ? {} : { 'x-user': userId },
      }),
    );
    return [response.status, await response.text()] as const;
  });

describe('HttpPolicy gate', () => {
  it.effect('authenticates, runs the endpoint policy, then the handler with the actor', () =>
    Effect.gen(function* () {
      const [status, body] = yield* request('/documents', 'alice');
      assert.strictEqual(status, 200);
      assert.include(body, 'documents of alice');
    }),
  );

  it.effect('answers 401 when authentication fails, 403 when the policy denies', () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* request('/documents'))[0], 401);
      assert.strictEqual((yield* request('/documents', 'bob'))[0], 403);
    }),
  );

  it.effect('answers a public endpoint, outside the gate, without authentication', () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* request('/health'))[0], 200);
    }),
  );

  it('coverage lists the endpoints with no policy declared, or not under the gate', () => {
    const Late = Api.add(
      HttpApiGroup.make('late')
        .add(HttpApiEndpoint.get('forgotten', '/forgotten', { success: Schema.String }))
        .add(
          HttpApiEndpoint.get('ungated', '/ungated', { success: Schema.String }).annotate(
            HttpPolicy.Requires,
            readDocuments,
          ),
        ),
    );
    const { missing, ungated, public: open } = Gate.coverage(Late);
    assert.deepStrictEqual(missing, ['late.forgotten']);
    assert.deepStrictEqual(ungated, ['late.ungated']);
    assert.deepStrictEqual([...open], [['probes.health', 'Liveness probe']]);
  });
});

describe('HttpPolicy gate, misdeclared endpoints', () => {
  const Misdeclared = HttpApi.make('misdeclared').add(
    HttpApiGroup.make('documents')
      .add(HttpApiEndpoint.get('undeclared', '/undeclared', { success: Schema.String }))
      .middleware(Gate.Middleware),
  );
  const misdeclared = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(Misdeclared).pipe(
      Layer.provide(
        HttpApiBuilder.group(Misdeclared, 'documents', (handlers) =>
          handlers.handle('undeclared', () => Effect.succeed('nothing guarded this')),
        ),
      ),
      Layer.provide([Gate.layer, HttpServer.layerServices]),
    ),
    { disableLogger: true },
  );

  it.effect('answers 500 for a gated endpoint that declares no policy, without running it', () =>
    Effect.gen(function* () {
      const response = yield* Effect.promise(() =>
        misdeclared.handler(
          new Request('http://localhost/undeclared', { headers: { 'x-user': 'alice' } }),
        ),
      );
      assert.strictEqual(response.status, 500);
    }),
  );
});
