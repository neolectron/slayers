// Effectful `roles`: how often `make`'s `roles` runs per request, and what it costs when it is a
// sync effect, a microtask (resolved promise) or a 1ms "database" round-trip.
import { Effect, Schema } from 'effect';
import { bench, do_not_optimize, group, summary } from 'mitata';
import * as Policy from '../src/Policy.ts';
import { check, note, runSuite } from './lib.ts';

type Role = 'admin' | 'owner' | 'editor';
const User = Schema.TaggedStruct('User', { id: Schema.String });
type User = typeof User.Type;
const heldRoles: ReadonlyArray<Role> = ['owner', 'editor'];
type Roles = (actor: User) => ReadonlyArray<Role> | Effect.Effect<ReadonlyArray<Role>>;

let calls = 0;

const loaders: Record<string, Roles> = {
  'roles: plain array': () => {
    calls++;
    return heldRoles;
  },
  'roles: Effect.sync': () =>
    Effect.sync(() => {
      calls++;
      return heldRoles;
    }),
  'roles: Effect.promise (microtask)': () =>
    Effect.promise(() => {
      calls++;
      return Promise.resolve(heldRoles);
    }),
  'roles: Effect.sleep 1ms (DB-like)': () =>
    Effect.sleep('1 millis').pipe(
      Effect.andThen(
        Effect.sync(() => {
          calls++;
          return heldRoles;
        }),
      ),
    ),
};

// One request: `any(admin, owner)` then `editor`, under enforce, as a fresh decoded actor, with or
// without the `rolesInMemory` adapter around it.
const useCaseWith = (roles: Roles, cached: boolean): Effect.Effect<string, Policy.Forbidden> => {
  const Access = Policy.make({ actor: User, key: '@slayers/policy/bench/Roles', roles });
  const { hasRole } = Access.currentActor;
  return Effect.suspend(() =>
    Effect.succeed('data').pipe(
      Access.withPolicy(
        Effect.andThen(
          Access.any(
            Access.policy('admin', hasRole('admin')),
            Access.policy('owner', hasRole('owner')),
          ),
          Access.policy('editor', hasRole('editor')),
        ),
      ),
      Policy.enforce('documents.update'),
      (request) =>
        cached
          ? Effect.provideServiceEffect(request, Access.RolesCache, Access.rolesInMemory)
          : request,
      Access.provide(User.make({ id: 'carol' })),
    ),
  );
};

const cases = Object.entries(loaders).flatMap(([name, load]) => {
  const sync = !name.includes('promise') && !name.includes('sleep');
  return [
    { name, program: useCaseWith(load, false), sync },
    { name: `${name} + rolesInMemory`, program: useCaseWith(load, true), sync },
  ];
});

// Count `roles` invocations for one request of each variant (sequentially: `calls` is shared).
await Effect.runPromise(
  Effect.forEach(cases, ({ name, program }) =>
    Effect.gen(function* () {
      calls = 0;
      const value = yield* program;
      check(name, value === 'data');
      note(`roles calls per request — ${name}`, calls);
    }),
  ),
);

summary(() => {
  group('sync roles (runSync)', () => {
    for (const { name, program, sync } of cases)
      if (sync) bench(name, () => do_not_optimize(Effect.runSync(program)));
  });
});
summary(() => {
  group('async roles (runPromise)', () => {
    for (const { name, program, sync } of cases)
      if (!sync) bench(name, async () => do_not_optimize(await Effect.runPromise(program)));
  });
});

await runSuite('roles');
