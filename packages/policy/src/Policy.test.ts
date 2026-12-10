import { assert, describe, it } from '@effect/vitest';
import { Context, Data, Effect, Exit, Layer, Schema, Tracer } from 'effect';
import * as Policy from './Policy.ts';

const User = Schema.TaggedStruct('User', { id: Schema.String, admin: Schema.Boolean });
const Robot = Schema.TaggedStruct('Robot', { name: Schema.String });
const Actor = Schema.Union([User, Robot]);

const Auth = Policy.make({ actor: Actor, key: '@slayers/policy/test/Auth' });

const alice = User.make({ id: 'alice', admin: false });
const admin = User.make({ id: 'root', admin: true });
const robot = Robot.make({ name: 'cron' });

class Documents extends Context.Service<
  Documents,
  { readonly ownerOf: (documentId: string) => Effect.Effect<string> }
>()('@slayers/policy/test/Documents') {
  static readonly layerTest = Layer.succeed(Documents)({
    ownerOf: (documentId) => Effect.succeed(documentId === 'doc-of-alice' ? 'alice' : 'bob'),
  });
}

class DocumentNotFound extends Data.TaggedError('DocumentNotFound')<{
  readonly documentId: string;
}> {}

const DocumentPolicy = {
  manage: Auth.policy('document:manage', (actor) => actor._tag === 'User'),
  edit: (documentId: string) =>
    Auth.policyEffect('document:edit', (actor) =>
      Effect.map(
        Documents.use((documents) => documents.ownerOf(documentId)),
        (owner) => actor._tag === 'User' && actor.id === owner,
      ),
    ),
  administer: Auth.policy('document:administer', (actor) => actor._tag === 'User' && actor.admin),
};

const editDocument = Effect.fn('editDocument')(function* (documentId: string) {
  yield* DocumentPolicy.edit(documentId).pipe(
    Policy.denyAs(() => new DocumentNotFound({ documentId })),
  );
  return `edited ${documentId}`;
}, Policy.withPolicy(DocumentPolicy.manage));

describe('Policy', () => {
  it.effect('allows what a policy allows and forbids the rest', () =>
    Effect.gen(function* () {
      const managed = yield* DocumentPolicy.manage.pipe(Auth.provide(alice), Effect.exit);
      assert.isTrue(Exit.isSuccess(managed));
      const denied = yield* DocumentPolicy.manage.pipe(Auth.provide(robot), Effect.flip);
      assert.instanceOf(denied, Policy.Forbidden);
    }),
  );

  it.effect(
    'denies a resource owned by another actor, as not found when the use case says so',
    () =>
      Effect.gen(function* () {
        const editResult = yield* editDocument('doc-of-alice').pipe(Auth.provide(alice));
        assert.strictEqual(editResult, 'edited doc-of-alice');
        const ownerDenied = yield* DocumentPolicy.edit('doc-of-bob').pipe(
          Auth.provide(alice),
          Effect.flip,
        );
        assert.instanceOf(ownerDenied, Policy.Forbidden);
        const hidden = yield* editDocument('doc-of-bob').pipe(Auth.provide(alice), Effect.flip);
        assert.instanceOf(hidden, DocumentNotFound);
        const roleDenied = yield* editDocument('doc-of-alice').pipe(
          Auth.provide(robot),
          Effect.flip,
        );
        assert.instanceOf(roleDenied, Policy.Forbidden);
      }).pipe(Effect.provide(Documents.layerTest)),
  );

  it.effect('falls back to the second alternative only when the first is forbidden', () =>
    Effect.gen(function* () {
      const scope = Policy.any(
        DocumentPolicy.administer.pipe(Effect.as('all' as const)),
        DocumentPolicy.manage.pipe(Effect.as('own' as const)),
      );
      const adminScope = yield* scope.pipe(Auth.provide(admin));
      assert.strictEqual(adminScope, 'all');
      const aliceScope = yield* scope.pipe(Auth.provide(alice));
      assert.strictEqual(aliceScope, 'own');
      const failure = yield* Policy.any(
        Effect.fail(new DocumentNotFound({ documentId: 'x' })),
        DocumentPolicy.manage,
      ).pipe(Auth.provide(alice), Effect.flip);
      assert.instanceOf(failure, DocumentNotFound);
    }),
  );

  it.effect('inverts a policy with not', () =>
    Effect.gen(function* () {
      const notAdmin = Policy.not(DocumentPolicy.administer);
      const aliceCheck = yield* notAdmin.pipe(Auth.provide(alice), Effect.exit);
      assert.isTrue(Exit.isSuccess(aliceCheck));
      const adminError = yield* notAdmin.pipe(Auth.provide(admin), Effect.flip);
      assert.instanceOf(adminError, Policy.Forbidden);
    }),
  );

  it.effect('narrows the current actor to one member of the actor schema', () =>
    Effect.gen(function* () {
      const user = yield* Auth.refine(User).pipe(Auth.provide(alice));
      assert.strictEqual(user.id, 'alice');
      const refineError = yield* Auth.refine(User).pipe(Auth.provide(robot), Effect.flip);
      assert.instanceOf(refineError, Policy.Forbidden);
    }),
  );

  it.effect('records the evaluated policies and fails a success that evaluated none', () =>
    Effect.gen(function* () {
      const audited = yield* Policy.audit(
        Effect.tap(Policy.audit(DocumentPolicy.manage), () => DocumentPolicy.manage),
      ).pipe(Auth.provide(alice));
      assert.deepStrictEqual(audited.policies, ['document:manage', 'document:manage']);
      assert.deepStrictEqual(audited.value.policies, ['document:manage']);

      const unchecked = yield* Effect.succeed('data').pipe(
        Policy.enforce('documents.list'),
        Effect.exit,
      );
      assert.isTrue(Exit.hasDies(unchecked));
      assert.include(String(unchecked), 'documents.list completed without evaluating any policy');

      const listed = yield* Effect.succeed('data').pipe(
        Policy.withPolicy(DocumentPolicy.manage),
        Policy.enforce('documents.list'),
        Auth.provide(alice),
      );
      assert.strictEqual(listed, 'data');
      const denied = yield* Effect.succeed('data').pipe(
        Policy.withPolicy(DocumentPolicy.manage),
        Policy.enforce('documents.list'),
        Auth.provide(robot),
        Effect.flip,
      );
      assert.instanceOf(denied, Policy.Forbidden);
    }),
  );

  it.effect('traces each decision as allow, deny or error', () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.Span> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const run = <A, E>(
        effect: Effect.Effect<A, E, Context.Service.Identifier<typeof Auth.CurrentActor>>,
        actor: typeof Actor.Type,
      ) => effect.pipe(Auth.provide(actor), Effect.exit, Effect.withTracer(tracer));

      yield* run(DocumentPolicy.manage, alice);
      yield* run(DocumentPolicy.manage, robot);
      yield* run(Policy.any(DocumentPolicy.administer, DocumentPolicy.manage), alice);
      yield* run(Policy.any(Effect.die('database unavailable'), DocumentPolicy.manage), alice);

      assert.deepStrictEqual(
        spans.map((span) => ({
          name: span.name,
          decision: span.attributes.get('policy.decision'),
          outcome:
            span.status._tag === 'Ended' && Exit.isSuccess(span.status.exit)
              ? 'success'
              : 'failure',
        })),
        [
          { name: 'Policy.document:manage', decision: 'allow', outcome: 'success' },
          { name: 'Policy.document:manage', decision: 'deny', outcome: 'failure' },
          { name: 'Policy.any', decision: 'allow', outcome: 'success' },
          { name: 'Policy.document:administer', decision: 'deny', outcome: 'success' },
          { name: 'Policy.document:manage', decision: 'allow', outcome: 'success' },
          { name: 'Policy.any', decision: 'error', outcome: 'failure' },
        ],
      );
    }),
  );
});
