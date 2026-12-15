// Core combinators, run synchronously, against plain-Effect baselines; then the share of spans.
import { Data, Effect, Exit, Schema, Tracer } from 'effect';
import { bench, do_not_optimize, group, summary } from 'mitata';
import * as Policy from '../src/Policy.ts';
import { check, note, runSuite } from './lib.ts';

const User = Schema.TaggedStruct('User', { id: Schema.String, admin: Schema.Boolean });
const Access = Policy.make({ actor: User, key: '@slayers/policy/bench/Access' });
const alice = User.make({ id: 'alice', admin: false });

class NotFound extends Data.TaggedError('NotFound')<{}> {}

const isAlice = Access.policy(
  'is-alice',
  Effect.map(Access.currentActor, (actor) => actor.id === 'alice'),
);
const isAdmin = Access.policy(
  'is-admin',
  Effect.map(Access.currentActor, (actor) => actor.admin),
);
const isBob = Access.policy(
  'is-bob',
  Effect.map(Access.currentActor, (actor) => actor.id === 'bob'),
);
const useCase = Effect.succeed('data');

const asAlice = Access.provide(alice);
/** A policy on its own, outside any enforced unit of work. */
const alone = Policy.skipEnforcement('bench');

const programs: Record<string, Effect.Effect<unknown, unknown>> = {
  'baseline Effect.void': Effect.void,
  'baseline provide actor + succeed': asAlice(Effect.as(Access.CurrentActor, 'data')),
  'policy (predicate)': asAlice(alone(isAlice)),
  'policy + enforce': asAlice(useCase.pipe(Access.withPolicy(isAlice), Policy.enforce('op'))),
  'any: 1st allows': asAlice(alone(Access.any(isAlice, isAdmin))),
  'any: 2nd allows': asAlice(alone(Access.any(isAdmin, isAlice))),
  'any: both deny + denyAs NotFound': asAlice(
    Access.any(isAdmin, isBob).pipe(
      Access.denyAs(() => new NotFound()),
      alone,
    ),
  ),
  'not(p) allows': asAlice(alone(Access.not(isAdmin))),
  '5 sequential policies + enforce': asAlice(
    useCase.pipe(
      Access.withPolicy(isAlice),
      Access.withPolicy(Access.not(isAdmin)),
      Access.withPolicy(Access.not(isBob)),
      Access.withPolicy(Access.any(isAdmin, isAlice)),
      Access.withPolicy(isAlice),
      Policy.enforce('op'),
    ),
  ),
  'baseline 5 plain predicates (no Policy)': asAlice(
    useCase.pipe(
      Effect.andThen(
        Effect.flatMap(Access.CurrentActor, (a) =>
          a.id === 'alice' && !a.admin && a.id.length > 0 ? Effect.void : Effect.fail('no'),
        ),
      ),
    ),
  ),
};
const pick = (name: string) => programs[name] ?? Effect.die(`no case ${name}`);

// Sanity: every case reaches the outcome its name claims.
for (const [name, program] of Object.entries(programs)) {
  const exit = Effect.runSyncExit(program);
  if (name.includes('denyAs')) {
    check(name, Exit.isFailure(exit) && String(exit.cause).includes('NotFound'));
  } else check(name, Exit.isSuccess(exit));
}

summary(() => {
  group('combinators (runSyncExit)', () => {
    for (const [name, program] of Object.entries(programs)) {
      bench(name, () => do_not_optimize(Effect.runSyncExit(program)));
    }
  });
});

// Tracing: `named`/`traced` open a span per policy, plus one per any/not.
const spans: Array<Tracer.Span> = [];
const recordingTracer = Tracer.make({
  span(options) {
    const span = new Tracer.NativeSpan(options);
    if (spans.length > 1024) spans.length = 0;
    spans.push(span);
    return span;
  },
});

const traceCases: Record<string, Effect.Effect<unknown, unknown>> = {
  'policy + enforce': pick('policy + enforce'),
  'any: 2nd allows': pick('any: 2nd allows'),
  '5 sequential policies + enforce': pick('5 sequential policies + enforce'),
  'baseline Effect.withSpan(void)': Effect.void.pipe(Effect.withSpan('x')),
};

for (const [name, program] of Object.entries(traceCases)) {
  const p = program;
  const disabled = Effect.withTracerEnabled(p, false);
  const recorded = Effect.withTracer(p, recordingTracer);
  summary(() => {
    group(`tracing: ${name}`, () => {
      bench(`${name} [default tracer]`, () => do_not_optimize(Effect.runSyncExit(p))).baseline();
      bench(`${name} [tracer disabled]`, () => do_not_optimize(Effect.runSyncExit(disabled)));
      bench(`${name} [recording tracer]`, () => do_not_optimize(Effect.runSyncExit(recorded)));
    });
  });
}

spans.length = 0;
Effect.runSync(Effect.withTracer(pick('5 sequential policies + enforce'), recordingTracer));
note('spans per request (5 sequential policies + enforce)', spans.length);
spans.length = 0;

await runSuite('policy');
