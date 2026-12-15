// Full HttpApi requests through HttpRouter.toWebHandler, with and without HttpPolicy.Enforce.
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

const ok = { success: Schema.String, error: Policy.Forbidden };
const documents = HttpApiGroup.make('documents')
  .add(HttpApiEndpoint.get('plain', '/plain', ok))
  .add(HttpApiEndpoint.get('single', '/single', ok))
  .add(HttpApiEndpoint.get('any2', '/any2', ok))
  .middleware(Authenticated);
const probes = HttpApiGroup.make('probes')
  .add(HttpApiEndpoint.get('health', '/health', { success: Schema.String }))
  .annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' });

const Bare = HttpApi.make('bare').add(probes).add(documents);
const Guarded = HttpApi.make('guarded').add(probes).add(documents).middleware(HttpPolicy.Enforce);

const authenticated = Layer.succeed(Authenticated)((httpEffect) =>
  // A fresh decoded actor per request.
  Effect.suspend(() => httpEffect.pipe(Access.provide(Actor.make({ id: 'alice', admin: false })))),
);

const handlers = {
  health: () => Effect.succeed('ok'),
  plain: () => Effect.succeed('documents'),
  single: () => Effect.succeed('documents').pipe(Access.withPolicy(isAlice)),
  any2: () => Effect.succeed('documents').pipe(Access.withPolicy(Access.any(isAdmin, isAlice))),
};
const services = Layer.mergeAll(authenticated, HttpServer.layerServices);
// Without Enforce, nothing discharges Authorization: the baseline exempts its handlers.
const bareHandlers = {
  single: () => handlers.single().pipe(Policy.skipEnforcement('baseline')),
  any2: () => handlers.any2().pipe(Policy.skipEnforcement('baseline')),
};

// Same groups and handlers; only Guarded runs HttpPolicy.Enforce.
const bare = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Bare).pipe(
    Layer.provide([
      HttpApiBuilder.group(Bare, 'probes', (h) => h.handle('health', handlers.health)),
      HttpApiBuilder.group(Bare, 'documents', (h) =>
        h
          .handle('plain', handlers.plain)
          .handle('single', bareHandlers.single)
          .handle('any2', bareHandlers.any2),
      ),
    ]),
    Layer.provide(services),
  ),
  { disableLogger: true },
);
const guarded = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Guarded).pipe(
    Layer.provide([
      HttpApiBuilder.group(Guarded, 'probes', (h) => h.handle('health', handlers.health)),
      HttpApiBuilder.group(Guarded, 'documents', (h) =>
        h
          .handle('plain', handlers.plain)
          .handle('single', handlers.single)
          .handle('any2', handlers.any2),
      ),
    ]),
    Layer.provide([HttpPolicy.layer, services]),
  ),
  { disableLogger: true },
);

const request = async (handler: typeof bare, path: string) => {
  const response = await handler.handler(new Request(`http://localhost${path}`));
  return [response.status, await response.text()] as const;
};

const cases: Array<[string, typeof bare, string, number]> = [
  ['no Enforce: plain endpoint (no policy)', bare, '/plain', 200],
  ['no Enforce: single policy', bare, '/single', 200],
  ['no Enforce: public /health', bare, '/health', 200],
  ['Enforce: single policy', guarded, '/single', 200],
  ['Enforce: any, 2nd branch allows', guarded, '/any2', 200],
  ['Enforce: Public /health', guarded, '/health', 200],
  ['Enforce: no policy -> 500', guarded, '/plain', 500],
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
await guarded.dispose();
