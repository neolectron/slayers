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

/** Unit tests evaluate policies on their own, outside any transport that enforces them. */
const unenforced = Policy.skipEnforcement('unit test');

class Documents extends Context.Service<
  Documents,
  {
    readonly ownerOf: (documentId: string) => Effect.Effect<string>;
    /** Protected: only answers what a policy allowed. */
    readonly read: (documentId: string) => Effect.Effect<string, never, Policy.Permit>;
  }
>()('@slayers/policy/test/Documents') {
  static readonly layerTest = Layer.succeed(Documents)({
    ownerOf: (documentId) => Effect.succeed(documentId === 'doc-of-alice' ? 'alice' : 'bob'),
    read: (documentId) => Policy.protect(Effect.succeed(`content of ${documentId}`)),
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

const editDocument = Effect.fn('editDocument')(function* (documentId: string) {
  yield* DocumentPolicy.edit(documentId).pipe(
    Access.denyAs(() => new DocumentNotFound({ documentId })),
  );
  return `edited ${documentId}`;
}, Access.withPolicy(DocumentPolicy.manage));

describe('Policy', () => {
  it.effect('allows what a policy allows and forbids the rest', () =>
    Effect.gen(function* () {
      const managed = yield* DocumentPolicy.manage.pipe(
        unenforced,
        Access.provide(alice),
        Effect.exit,
      );
      assert.isTrue(Exit.isSuccess(managed));
      const denied = yield* DocumentPolicy.manage.pipe(
        unenforced,
        Access.provide(robot),
        Effect.flip,
      );
      assert.instanceOf(denied, Policy.Forbidden);
    }),
  );

  it.effect(
    'denies a resource owned by another actor, as not found when the use case says so',
    () =>
      Effect.gen(function* () {
        const run =
          <A, E>(effect: Effect.Effect<A, E, AsActor | Documents | Policy.Authorization>) =>
          (actor: typeof Actor.Type) =>
            effect.pipe(unenforced, Access.provide(actor));
        assert.strictEqual(yield* run(editDocument('doc-of-alice'))(alice), 'edited doc-of-alice');
        const ownerDenied = yield* Effect.flip(run(DocumentPolicy.edit('doc-of-bob'))(alice));
        assert.instanceOf(ownerDenied, Policy.Forbidden);
        const hidden = yield* Effect.flip(run(editDocument('doc-of-bob'))(alice));
        assert.instanceOf(hidden, DocumentNotFound);
        const roleDenied = yield* Effect.flip(run(editDocument('doc-of-alice'))(robot));
        assert.instanceOf(roleDenied, Policy.Forbidden);
      }).pipe(Effect.provide(Documents.layerTest)),
  );

  it.effect('falls back to the second alternative only when the first is forbidden', () =>
    Effect.gen(function* () {
      const scope = Access.any(
        DocumentPolicy.administer.pipe(Effect.as('all' as const)),
        DocumentPolicy.manage.pipe(Effect.as('own' as const)),
      ).pipe(unenforced);
      assert.strictEqual(yield* scope.pipe(Access.provide(admin)), 'all');
      assert.strictEqual(yield* scope.pipe(Access.provide(alice)), 'own');
      const failure = yield* Access.any(
        Effect.fail(new DocumentNotFound({ documentId: 'x' })),
        DocumentPolicy.manage,
      ).pipe(unenforced, Access.provide(alice), Effect.flip);
      assert.instanceOf(failure, DocumentNotFound);
    }),
  );

  it.effect('inverts a policy with not', () =>
    Effect.gen(function* () {
      const notAdmin = Access.not(DocumentPolicy.administer).pipe(unenforced);
      const aliceCheck = yield* notAdmin.pipe(Access.provide(alice), Effect.exit);
      assert.isTrue(Exit.isSuccess(aliceCheck));
      const adminError = yield* notAdmin.pipe(Access.provide(admin), Effect.flip);
      assert.instanceOf(adminError, Policy.Forbidden);
    }),
  );

  it.effect('records the evaluated policies and fails a success that evaluated none', () =>
    Effect.gen(function* () {
      const swallowed = yield* Effect.ignore(DocumentPolicy.manage).pipe(
        Policy.enforce('documents.view'),
        Access.provide(robot),
        Effect.exit,
      );
      assert.isTrue(Exit.hasDies(swallowed));
      assert.include(String(swallowed), '(document:manage: deny)');

      const unchecked = yield* Effect.succeed('data').pipe(
        Policy.enforce('documents.list'),
        Effect.exit,
      );
      assert.isTrue(Exit.hasDies(unchecked));
      assert.include(String(unchecked), 'documents.list completed without evaluating any policy');

      const listed = yield* Effect.succeed('data').pipe(
        Access.withPolicy(DocumentPolicy.manage),
        Policy.enforce('documents.list'),
        Access.provide(alice),
      );
      assert.strictEqual(listed, 'data');
      const denied = yield* Effect.succeed('data').pipe(
        Access.withPolicy(DocumentPolicy.manage),
        Policy.enforce('documents.list'),
        Access.provide(robot),
        Effect.flip,
      );
      assert.instanceOf(denied, Policy.Forbidden);
    }),
  );

  describe('enforce fails closed when the handler swallows what its policies decided', () => {
    const leaks = (handler: Effect.Effect<unknown, unknown, AsActor | Policy.Authorization>) =>
      Effect.gen(function* () {
        const exit = yield* handler.pipe(
          Effect.as('leaked'),
          Policy.enforce('documents.leak'),
          Access.provide(alice),
          Effect.exit,
        );
        assert.isTrue(Exit.hasDies(exit), `expected a PolicyNotEvaluated defect, got ${exit}`);
        assert.include(String(exit), 'documents.leak completed although no policy allowed it');
      });

    it.effect('a denial ignored, caught or turned into an exit', () =>
      Effect.gen(function* () {
        yield* leaks(Effect.ignore(DocumentPolicy.administer));
        yield* leaks(Effect.exit(DocumentPolicy.administer));
        yield* leaks(Effect.orElseSucceed(DocumentPolicy.administer, () => 'fallback'));
        yield* leaks(
          Effect.ignore(Access.any(DocumentPolicy.administer, DocumentPolicy.administer)),
        );
      }),
    );

    it.effect('a failure (not a denial) ignored', () =>
      leaks(Effect.ignore(Access.policy('database', Effect.fail('unavailable')))),
    );

    it.effect('a policy that allows inside a denied not, or inside a denied policy', () =>
      Effect.gen(function* () {
        yield* leaks(Effect.ignore(Access.not(DocumentPolicy.manage)));
        const deniedAfter = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.ignore(
            Access.named(
              'document:archive',
              Effect.andThen(effect, Effect.fail(new Policy.Forbidden({ message: 'no' }))),
            ),
          );
        // Even when it allowed the work enforced inside the denied policy.
        yield* leaks(deniedAfter(DocumentPolicy.manage.pipe(Policy.enforce('documents.inner'))));
        yield* leaks(deniedAfter(DocumentPolicy.manage));
      }),
    );

    it.effect('still allows what a top-level decision allowed', () =>
      Effect.gen(function* () {
        const allowed = (
          handler: Effect.Effect<unknown, unknown, AsActor | Policy.Authorization>,
        ) => handler.pipe(Effect.as('ok'), Policy.enforce('documents.ok'), Access.provide(alice));
        // An alternative denied, then the other one allowed.
        assert.strictEqual(
          yield* allowed(Access.any(DocumentPolicy.administer, DocumentPolicy.manage)),
          'ok',
        );
        // A not whose policy denied.
        assert.strictEqual(yield* allowed(Access.not(DocumentPolicy.administer)), 'ok');
        // A named effect that evaluates other policies inside.
        assert.strictEqual(
          yield* allowed(Access.named('document:view', DocumentPolicy.manage)),
          'ok',
        );
        // A unit of work enforced inside a policy: its own policy allows it.
        assert.strictEqual(
          yield* allowed(
            Access.named(
              'document:batch',
              Effect.succeed('one').pipe(
                Access.withPolicy(DocumentPolicy.manage),
                Policy.enforce('documents.one'),
              ),
            ),
          ),
          'ok',
        );
        // A denial swallowed, then a policy that allowed.
        assert.strictEqual(
          yield* allowed(
            Effect.andThen(Effect.ignore(DocumentPolicy.administer), DocumentPolicy.manage),
          ),
          'ok',
        );
      }),
    );
  });

  describe('skipEnforcement', () => {
    it.effect('runs a whole unit of work without enforcement; its policies still decide', () =>
      Effect.gen(function* () {
        const denied = yield* DocumentPolicy.administer.pipe(
          Policy.skipEnforcement('nightly job'),
          Access.provide(alice),
          Effect.flip,
        );
        assert.instanceOf(denied, Policy.Forbidden);
        assert.strictEqual(
          yield* Effect.succeed('public').pipe(Policy.skipEnforcement('login page')),
          'public',
        );
      }),
    );

    it.effect('inside an enforced unit of work, exempts nothing', () =>
      Effect.gen(function* () {
        // A shared "public" helper called by a handler with no policy of its own.
        const publicHelper = Effect.succeed('catalog').pipe(Policy.skipEnforcement('public'));
        const exit = yield* publicHelper.pipe(
          Effect.as('secret'),
          Policy.enforce('documents.secret'),
          Effect.exit,
        );
        assert.isTrue(Exit.hasDies(exit), `expected a PolicyNotEvaluated defect, got ${exit}`);
        // Its policies still count for the unit of work around it.
        assert.strictEqual(
          yield* DocumentPolicy.manage.pipe(
            Policy.skipEnforcement('helper'),
            Effect.as('ok'),
            Policy.enforce('documents.ok'),
            Access.provide(alice),
          ),
          'ok',
        );
      }),
    );
  });

  describe('Permit', () => {
    it.effect('withPolicy grants it to protected services, once its policy allowed', () =>
      Effect.gen(function* () {
        const read = Documents.use((documents) => documents.read('doc-of-alice')).pipe(
          Access.withPolicy(DocumentPolicy.manage),
          unenforced,
        );
        assert.strictEqual(yield* read.pipe(Access.provide(alice)), 'content of doc-of-alice');
        assert.instanceOf(yield* Effect.flip(read.pipe(Access.provide(robot))), Policy.Forbidden);
      }).pipe(Effect.provide(Documents.layerTest)),
    );

    it.effect('withPolicy grants none to an effect that no named policy allowed', () =>
      Effect.gen(function* () {
        let read = false;
        const reading = Effect.sync(() => {
          read = true;
        }).pipe(Policy.protect);
        for (const notAPolicy of [
          Effect.void,
          Effect.ignore(DocumentPolicy.administer),
          Access.not(DocumentPolicy.manage).pipe(Effect.ignore),
        ]) {
          const exit = yield* reading.pipe(
            Access.withPolicy(notAPolicy),
            unenforced,
            Access.provide(alice),
            Effect.exit,
          );
          assert.isTrue(Exit.hasDies(exit), `expected a defect, got ${exit}`);
        }
        assert.isFalse(read, 'the protected effect never ran');
      }),
    );
  });

  describe('roles loaded by an effect', () => {
    const Staff = Schema.Struct({ id: Schema.String });
    const loadsOf = new Map<string, number>();
    const Staffed = Policy.make({
      actor: Staff,
      key: '@slayers/policy/test/Staffed',
      roles: (staff) =>
        Effect.sync(() => {
          loadsOf.set(staff.id, (loadsOf.get(staff.id) ?? 0) + 1);
          return staff.id === 'root' ? (['admin'] as const) : (['member'] as const);
        }),
    });
    const checks = Effect.all([
      Staffed.currentActor.hasRole('admin'),
      Staffed.currentActor.hasRole('member'),
      Staffed.any(
        Staffed.policy('staff:admin', Staffed.currentActor.hasRole('admin')),
        Staffed.policy('staff:member', Staffed.currentActor.hasRole('member')),
      ),
    ]).pipe(unenforced);

    const inMemory = Effect.provideServiceEffect(Staffed.RolesCache, Staffed.rolesInMemory);

    it.effect('load on every check without a RolesCache adapter', () =>
      Effect.gen(function* () {
        loadsOf.clear();
        yield* checks.pipe(Staffed.provide({ id: 'kim' }));
        assert.strictEqual(loadsOf.get('kim'), 4);
      }),
    );

    it.effect('load once per run with rolesInMemory, however many roles it checks', () =>
      Effect.gen(function* () {
        loadsOf.clear();
        const program = checks.pipe(inMemory, Staffed.provide({ id: 'kim' }));
        const [admin, member] = yield* program;
        assert.isFalse(admin);
        assert.isTrue(member);
        assert.strictEqual(loadsOf.get('kim'), 1);
        yield* program;
        assert.strictEqual(loadsOf.get('kim'), 2, 'a new run loads them again');
      }),
    );

    it.effect('an actor provided another way inside reads its own roles', () =>
      Effect.gen(function* () {
        loadsOf.clear();
        const [admin] = yield* checks.pipe(
          Effect.provideService(Staffed.CurrentActor, { id: 'root' }),
          inMemory,
          Staffed.provide({ id: 'kim' }),
        );
        assert.isTrue(admin, "root's roles, not kim's");
        assert.strictEqual(loadsOf.get('root'), 1);
        assert.strictEqual(loadsOf.get('kim'), undefined);
      }),
    );

    it.effect('rolesInMemory keeps no failed load: the next check loads again', () =>
      Effect.gen(function* () {
        let attempts = 0;
        const Flaky = Policy.make({
          actor: Staff,
          key: '@slayers/policy/test/Flaky',
          roles: () =>
            Effect.suspend(() =>
              ++attempts === 1
                ? Effect.fail('database down' as const)
                : Effect.succeed(['admin'] as const),
            ),
        });
        const twice = Effect.gen(function* () {
          const first = yield* Effect.flip(Flaky.currentActor.hasRole('admin'));
          const second = yield* Flaky.currentActor.hasRole('admin');
          const third = yield* Flaky.currentActor.hasRole('admin');
          return [first, second, third];
        });
        const answers = yield* twice.pipe(
          Effect.provideServiceEffect(Flaky.RolesCache, Flaky.rolesInMemory),
          Flaky.provide({ id: 'kim' }),
        );
        assert.deepStrictEqual(answers, ['database down', true, true]);
        assert.strictEqual(attempts, 2, 'reloaded once after the failure, then cached');
      }),
    );

    it.effect('any adapter fits the port: one of your own, shared across runs', () =>
      Effect.gen(function* () {
        loadsOf.clear();
        // Stands for Redis, an LRU with a TTL…: keyed by user id, it outlives each run.
        const store = new Map<string, ReadonlyArray<'admin' | 'member'>>();
        const shared: Policy.RolesCache<typeof Staff.Type, 'admin' | 'member'> = {
          lookup: (staff, load) =>
            Effect.suspend(() => {
              const hit = store.get(staff.id);
              return hit !== undefined
                ? Effect.succeed(hit)
                : Effect.tap(load, (roles) => Effect.sync(() => store.set(staff.id, roles)));
            }),
        };
        const program = checks.pipe(
          Staffed.provide({ id: 'kim' }),
          Effect.provideService(Staffed.RolesCache, shared),
        );
        yield* program;
        yield* program;
        assert.strictEqual(loadsOf.get('kim'), 1, 'loaded once, then read from the store');
      }),
    );
  });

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
        effect: Effect.Effect<A, E, AsActor | Policy.Authorization>,
        actor: typeof Actor.Type,
      ) => effect.pipe(unenforced, Access.provide(actor), Effect.exit, Effect.withTracer(tracer));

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
  it('a RolesCache adapter adds no requirement, wherever it is provided', () => {
    const cached = DocumentPolicy.manage.pipe(
      Effect.provideServiceEffect(Access.RolesCache, Access.rolesInMemory),
    );
    expectTypeOf<Needs<typeof cached>>().toEqualTypeOf<AsActor | Policy.Authorization>();
  });

  const read = Documents.use((documents) => documents.read('doc'));

  it('a policy requires Authorization, which enforcement or an exemption discharges', () => {
    expectTypeOf<Needs<typeof DocumentPolicy.manage>>().toEqualTypeOf<
      AsActor | Policy.Authorization
    >();
    const enforced = DocumentPolicy.manage.pipe(Policy.enforce('op'));
    expectTypeOf<Needs<typeof enforced>>().toEqualTypeOf<AsActor>();
    const exempt = DocumentPolicy.manage.pipe(Policy.skipEnforcement('why'));
    expectTypeOf<Needs<typeof exempt>>().toEqualTypeOf<AsActor>();
  });

  it('a protected service requires a Permit, which only withPolicy grants', () => {
    expectTypeOf<Needs<typeof read>>().toEqualTypeOf<Documents | Policy.Permit>();
    const enforcedOnly = read.pipe(Policy.enforce('op'));
    expectTypeOf<Needs<typeof enforcedOnly>>().toEqualTypeOf<Documents | Policy.Permit>();
    const policyBefore = Effect.andThen(DocumentPolicy.manage, read);
    expectTypeOf<Needs<typeof policyBefore>>().toExtend<
      Policy.Permit | AsActor | Documents | Policy.Authorization
    >();
    expectTypeOf<Policy.Permit>().toExtend<Needs<typeof policyBefore>>();
    const getDocument = Effect.fn('getDocument')(function* () {
      return yield* read;
    }, Access.withPolicy(DocumentPolicy.manage));
    expectTypeOf<Needs<ReturnType<typeof getDocument>>>().toEqualTypeOf<
      Documents | AsActor | Policy.Authorization
    >();
    const publicRule = read.pipe(Access.withPolicy(Access.named('public:docs', Effect.void)));
    expectTypeOf<Needs<typeof publicRule>>().toEqualTypeOf<Documents | Policy.Authorization>();
    const wrapped = read.pipe(Access.withPolicy(DocumentPolicy.manage));
    expectTypeOf<Needs<typeof wrapped>>().toEqualTypeOf<
      Documents | AsActor | Policy.Authorization
    >();
  });
});
