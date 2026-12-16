// Full HttpApi requests through HttpRouter.toWebHandler: an authentication middleware with policies
// in the handlers, against the gate (authentication + endpoint policy in one middleware).
import { Effect, Layer, Schema } from 'effect';
import { HttpRouter, HttpServer } from 'effect/http';
import {
  HttpApi,
  HttpApiBuilder,
  HttpApiEndpoint,
  HttpApiGroup,
  HttpApiMiddleware,
} from 'effect/http-api';
import { bench, do_not_optimize, group, summary } from 'mitata';
import * as HttpPolicy from '../src/HttpPolicy.ts';
import * as Policy from '../src/Policy.ts';
import { check, runSuite } from './lib.ts';

const Actor = Schema.TaggedStruct('User', { id: Schema.String, admin: Schema.Boolean });
const Access = Policy.make({ actor: Actor, key: '@slayers/policy/bench/HttpAuth' });
const isAlice = Access.policy(
  'is-alice',
  Effect.map(Access.currentActor, (actor) => actor.id === 'alice'),
);
const isAdmin = Access.policy(
  'is-admin',
  Effect.map(Access.currentActor, (actor) => actor.admin),
);

class Authenticated extends HttpApiMiddleware.Service<
  Authenticated,
  { provides: typeof Access.CurrentActor.Identifier }
>()('@slayers/policy/bench/Authenticated') {}

// A fresh decoded actor per request, in both setups.
const alice = Effect.sync(() => Actor.make({ id: 'alice', admin: false }));
const Gate = HttpPolicy.makeGate(Access, { authenticate: alice, error: Policy.Forbidden });

const ok = { success: Schema.String, error: Policy.Forbidden };
const probes = HttpApiGroup.make('probes')
  .add(HttpApiEndpoint.get('health', '/health', { success: Schema.String }))
  .annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' });

// Baseline: authentication middleware, policies in the handlers.
const Bare = HttpApi.make('bare')
  .add(probes)
  .add(
    HttpApiGroup.make('documents')
      .add(HttpApiEndpoint.get('plain', '/plain', ok))
      .add(HttpApiEndpoint.get('single', '/single', ok))
      .add(HttpApiEndpoint.get('any2', '/any2', ok))
      .middleware(Authenticated),
  );
// The gate: each endpoint declares its policy.
const Gated = HttpApi.make('gated')
  .add(probes)
  .add(
    HttpApiGroup.make('documents')
      .add(HttpApiEndpoint.get('single', '/single', ok).annotate(HttpPolicy.Requires, isAlice))
      .add(
        HttpApiEndpoint.get('any2', '/any2', ok).annotate(
          HttpPolicy.Requires,
          Access.any(isAdmin, isAlice),
        ),
      )
      .middleware(Gate.Middleware),
  );

const health = () => Effect.succeed('ok');
const plain = () => Effect.succeed('documents');
const authenticated = Layer.succeed(Authenticated)((httpEffect) =>
  Effect.flatMap(alice, (actor) => httpEffect.pipe(Access.provide(actor))),
);

const bare = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Bare).pipe(
    Layer.provide([
      HttpApiBuilder.group(Bare, 'probes', (h) => h.handle('health', health)),
      HttpApiBuilder.group(Bare, 'documents', (h) =>
        h
          .handle('plain', plain)
          .handle('single', () => plain().pipe(Access.withPolicy(isAlice)))
          .handle('any2', () => plain().pipe(Access.withPolicy(Access.any(isAdmin, isAlice)))),
      ),
    ]),
    Layer.provide([authenticated, HttpServer.layerServices]),
  ),
  { disableLogger: true },
);
const gated = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Gated).pipe(
    Layer.provide([
      HttpApiBuilder.group(Gated, 'probes', (h) => h.handle('health', health)),
      HttpApiBuilder.group(Gated, 'documents', (h) =>
        h.handle('single', plain).handle('any2', plain),
      ),
    ]),
    Layer.provide([Gate.layer, HttpServer.layerServices]),
  ),
  { disableLogger: true },
);

const request = async (handler: typeof bare, path: string) => {
  const response = await handler.handler(new Request(`http://localhost${path}`));
  return [response.status, await response.text()] as const;
};

const cases: Array<[string, typeof bare, string, number]> = [
  ['auth middleware: no policy', bare, '/plain', 200],
  ['auth middleware: withPolicy in handler', bare, '/single', 200],
  ['auth middleware: withPolicy(any), 2nd allows', bare, '/any2', 200],
  ['public /health', bare, '/health', 200],
  ['gate: endpoint policy', gated, '/single', 200],
  ['gate: endpoint policy any, 2nd allows', gated, '/any2', 200],
];

const statuses = await Promise.all(cases.map(([, handler, path]) => request(handler, path)));
for (const [i, [name, , , status]] of cases.entries()) {
  const got = statuses[i]?.[0];
  check(`${name}: expected ${status}, got ${got}`, got === status);
}

summary(() => {
  group('HttpApi via toWebHandler (runPromise per request)', () => {
    for (const [name, handler, path] of cases)
      bench(name, async () => do_not_optimize(await request(handler, path)));
  });
});

await runSuite('http');
await bare.dispose();
await gated.dispose();
