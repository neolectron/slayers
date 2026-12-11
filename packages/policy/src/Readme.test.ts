// The README's policies, verbatim, so the documented example stays true.
import { assert, describe, it } from '@effect/vitest';
import { Context, Effect, Layer, Match, Schema } from 'effect';
import * as Policy from './Policy.ts';

const User = Schema.TaggedStruct('User', { id: Schema.String, admin: Schema.Boolean });
const Agent = Schema.TaggedStruct('Agent', { runId: Schema.String, onBehalfOf: User });
const System = Schema.TaggedStruct('System', { process: Schema.String });
const Actor = Schema.Union([User, Agent, System]);

const Auth = Policy.make({ actor: Actor, key: 'my-app/Auth' });

class Documents extends Context.Service<
  Documents,
  { readonly ownerOf: (id: string) => Effect.Effect<string | undefined> }
>()('my-app/Documents') {}

const isAdmin = (actor: typeof Actor.Type) => Schema.is(User)(actor) && actor.admin;

const ownedBy = (documentId: string, userId: string) =>
  Documents.use((documents) => documents.ownerOf(documentId)).pipe(
    Effect.map((owner) => owner === userId),
  );

const DocumentPolicy = {
  read: Auth.policy('document:read', Schema.is(Schema.Union([User, Agent]))),
  administer: Auth.policy('document:administer', isAdmin),
  edit: (documentId: string) =>
    Auth.policyEffect('document:edit', (actor) =>
      Match.value(actor).pipe(
        Match.tag('User', (user) => ownedBy(documentId, user.id)),
        Match.tag('Agent', (agent) => ownedBy(documentId, agent.onBehalfOf.id)),
        Match.tag('System', () => Effect.succeed(false)),
        Match.exhaustive,
      ),
    ),
};

const owners: Record<string, string> = { 'doc-1': 'alice' };
const DocumentsTest = Layer.succeed(Documents)({
  ownerOf: (id) => Effect.succeed(owners[id]),
});

const alice = User.make({ id: 'alice', admin: false });
const bob = User.make({ id: 'bob', admin: true });
const agentForAlice = Agent.make({ runId: 'run-1', onBehalfOf: alice });
const cron = System.make({ process: 'cron' });

const decision = <E, R>(policy: Effect.Effect<void, E, R>) =>
  policy.pipe(
    Effect.as('allow' as const),
    Effect.catchIf(Schema.is(Policy.Forbidden), () => Effect.succeed('deny' as const)),
  );

describe('README policies', () => {
  it.effect('edit: the owner and an agent acting for the owner, nobody else', () =>
    Effect.gen(function* () {
      const asActor = (actor: typeof Actor.Type) =>
        decision(DocumentPolicy.edit('doc-1')).pipe(Auth.provide(actor));
      assert.deepStrictEqual(
        yield* Effect.all([asActor(alice), asActor(agentForAlice), asActor(bob), asActor(cron)]),
        ['allow', 'allow', 'deny', 'deny'],
      );
      const missing = yield* decision(DocumentPolicy.edit('doc-2')).pipe(Auth.provide(alice));
      assert.strictEqual(missing, 'deny');
    }).pipe(Effect.provide(DocumentsTest)),
  );

  it.effect('read and administer are role checks', () =>
    Effect.gen(function* () {
      const read = (actor: typeof Actor.Type) =>
        decision(DocumentPolicy.read).pipe(Auth.provide(actor));
      const administer = (actor: typeof Actor.Type) =>
        decision(DocumentPolicy.administer).pipe(Auth.provide(actor));
      assert.deepStrictEqual(yield* Effect.all([read(alice), read(agentForAlice), read(cron)]), [
        'allow',
        'allow',
        'deny',
      ]);
      assert.deepStrictEqual(yield* Effect.all([administer(alice), administer(bob)]), [
        'deny',
        'allow',
      ]);
    }),
  );
});
