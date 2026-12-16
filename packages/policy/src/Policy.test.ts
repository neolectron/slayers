import { assert, describe, expectTypeOf, it } from '@effect/vitest';
import { Context, Data, Effect, Exit, Layer, Schema, Tracer } from 'effect';
import * as Policy from './Policy.ts';

const User = Schema.TaggedStruct('User', { id: Schema.String, admin: Schema.Boolean });
const Robot = Schema.TaggedStruct('Robot', { name: Schema.String });
const Actor = Schema.Union([User, Robot]);

const Access = Policy.make({ actor: Actor, key: '@slayers/policy/test/Access' });
type AsActor = typeof Access.CurrentActor.Identifier;

const alice = User.make({ id: 'alice', admin: false });
const admin = User.make({ id: 'root', admin: true });
const robot = Robot.make({ name: 'cron' });

class Documents extends Context.Service<
  Documents,
  {
    readonly ownerOf: (documentId: string) => Effect.Effect<string>;
    /** Guarded: only runs under a policy. The implementation doesn't need `Required`. */
    readonly read: (documentId: string) => Effect.Effect<string, never, Policy.Required>;
  }
>()('@slayers/policy/test/Documents') {
  static readonly layerTest = Layer.succeed(Documents)({
    ownerOf: (documentId) => Effect.succeed(documentId === 'doc-of-alice' ? 'alice' : 'bob'),
    read: (documentId) => Effect.succeed(`content of ${documentId}`),
  });
}

class DocumentNotFound extends Data.TaggedError('DocumentNotFound')<{
  readonly documentId: string;
}> {}

const DocumentPolicy = {
  manage: Access.policy(
    'document:manage',
    Effect.map(Access.currentActor, (actor) => actor._tag === 'User'),
  ),
  edit: (documentId: string) =>
    Access.policy(
      'document:edit',
      Effect.gen(function* () {
        const actor = yield* Access.currentActor;
        const owner = yield* Documents.use((documents) => documents.ownerOf(documentId));
        return actor._tag === 'User' && actor.id === owner;
      }),
    ),
  administer: Access.policy(
    'document:administer',
    Effect.map(Access.currentActor, (actor) => actor._tag === 'User' && actor.admin),
  ),
};

const readDocument = Effect.fn('readDocument')(function* (documentId: string) {
  const documents = yield* Documents;
  return yield* documents.read(documentId).pipe(
    Access.withPolicy(Access.any(DocumentPolicy.administer, DocumentPolicy.edit(documentId))),
    Access.denyAs(() => new DocumentNotFound({ documentId })),
  );
});

describe('Policy', () => {
  it.effect('allows what a policy allows and forbids the rest', () =>
    Effect.gen(function* () {
      const managed = yield* DocumentPolicy.manage.pipe(Access.provide(alice), Effect.exit);
      assert.isTrue(Exit.isSuccess(managed));
      const denied = yield* DocumentPolicy.manage.pipe(Access.provide(robot), Effect.flip);
      assert.instanceOf(denied, Policy.Forbidden);
    }),
  );

  it.effect('withPolicy runs a guarded method once its policy allowed, and only then', () =>
    Effect.gen(function* () {
      const read = (actor: typeof Actor.Type, documentId: string) =>
        readDocument(documentId).pipe(Access.provide(actor));
      assert.strictEqual(yield* read(alice, 'doc-of-alice'), 'content of doc-of-alice');
      assert.strictEqual(yield* read(admin, 'doc-of-bob'), 'content of doc-of-bob');
      assert.instanceOf(yield* Effect.flip(read(alice, 'doc-of-bob')), DocumentNotFound);
      assert.instanceOf(yield* Effect.flip(read(robot, 'doc-of-alice')), DocumentNotFound);

      let ran = false;
      const denied = yield* Effect.sync(() => {
        ran = true;
      }).pipe(Access.withPolicy(DocumentPolicy.administer), Access.provide(alice), Effect.flip);
      assert.instanceOf(denied, Policy.Forbidden);
      assert.isFalse(ran, 'a denial stops before the guarded effect runs');
    }).pipe(Effect.provide(Documents.layerTest)),
  );

  it.effect('any: a policy from two policies, or the first effect not forbidden', () =>
    Effect.gen(function* () {
      const either = Access.any(DocumentPolicy.administer, DocumentPolicy.manage);
      assert.isTrue(Exit.isSuccess(yield* either.pipe(Access.provide(alice), Effect.exit)));
      assert.instanceOf(yield* either.pipe(Access.provide(robot), Effect.flip), Policy.Forbidden);

      const scope = Access.any(
        Effect.as(DocumentPolicy.administer, 'all' as const),
        Effect.as(DocumentPolicy.manage, 'own' as const),
      );
      assert.strictEqual(yield* scope.pipe(Access.provide(admin)), 'all');
      assert.strictEqual(yield* scope.pipe(Access.provide(alice)), 'own');
      const failure = yield* Access.any(
        Effect.fail(new DocumentNotFound({ documentId: 'x' })),
        DocumentPolicy.manage,
      ).pipe(Access.provide(alice), Effect.flip);
      assert.instanceOf(failure, DocumentNotFound, 'other failures stop there');
    }),
  );

  it.effect('inverts a policy with not', () =>
    Effect.gen(function* () {
      const notAdmin = Access.not(DocumentPolicy.administer);
      assert.isTrue(Exit.isSuccess(yield* notAdmin.pipe(Access.provide(alice), Effect.exit)));
      assert.instanceOf(yield* notAdmin.pipe(Access.provide(admin), Effect.flip), Policy.Forbidden);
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
      const run = <A, E>(effect: Effect.Effect<A, E, AsActor>, actor: typeof Actor.Type) =>
        effect.pipe(Access.provide(actor), Effect.exit, Effect.withTracer(tracer));

      yield* run(DocumentPolicy.manage, alice);
      yield* run(DocumentPolicy.manage, robot);
      yield* run(Access.any(DocumentPolicy.administer, DocumentPolicy.manage), alice);
      yield* run(Access.any(Effect.die('database unavailable'), DocumentPolicy.manage), alice);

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

/** What an effect still requires: it runs only once that is `never`. */
type Needs<T> = T extends Effect.Effect<infer _A, infer _E, infer R> ? R : never;

describe('compile-time guarantees', () => {
  const read = Documents.use((documents) => documents.read('doc'));

  it('a guarded method requires Required, which only withPolicy provides', () => {
    expectTypeOf<Needs<typeof read>>().toEqualTypeOf<Documents | Policy.Required>();
    const before = Effect.andThen(DocumentPolicy.manage, read);
    expectTypeOf<Policy.Required>().toExtend<Needs<typeof before>>();
    const guarded = read.pipe(Access.withPolicy(DocumentPolicy.manage));
    expectTypeOf<Needs<typeof guarded>>().toEqualTypeOf<Documents | AsActor>();
    const inFn = Effect.fn('getDocument')(function* () {
      return yield* read;
    }, Access.withPolicy(DocumentPolicy.manage));
    expectTypeOf<Needs<ReturnType<typeof inFn>>>().toEqualTypeOf<Documents | AsActor>();
  });

  it('a swallowed or mapped denial is no longer a Policy, so it unlocks nothing (#2)', () => {
    expectTypeOf(DocumentPolicy.manage).toExtend<Policy.Policy<unknown, unknown>>();
    expectTypeOf(Access.any(DocumentPolicy.manage, DocumentPolicy.administer)).toExtend<
      Policy.Policy<unknown, unknown>
    >();
    expectTypeOf(Access.not(DocumentPolicy.manage)).toExtend<Policy.Policy<unknown, unknown>>();
    expectTypeOf(Effect.ignore(DocumentPolicy.manage)).not.toExtend<
      Policy.Policy<unknown, unknown>
    >();
    expectTypeOf(Effect.orElseSucceed(DocumentPolicy.manage, () => undefined)).not.toExtend<
      Policy.Policy<unknown, unknown>
    >();
    expectTypeOf(Effect.as(DocumentPolicy.manage, undefined)).not.toExtend<
      Policy.Policy<unknown, unknown>
    >();
    expectTypeOf(Access.withPolicy).parameter(0).not.toEqualTypeOf<Effect.Effect<void>>();
  });
});
