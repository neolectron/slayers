import { Cause, Context, Effect, Exit, Option, Schema } from 'effect';

/** An actor is not allowed to do what it asked. Carries no detail about why. */
export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()(
  'Forbidden',
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

declare const PolicyTypeId: unique symbol;

/**
 * A named rule that allows the current actor something, or denies it with `Forbidden`. It is an
 * `Effect<void>` you can run anywhere, branded so that only `Access.policy`, `Access.any` and
 * `Access.not` build one: `Effect.ignore(policy)` or `Effect.orElseSucceed(policy, …)` is a plain
 * effect again, so it can't unlock what `withPolicy` guards.
 */
export interface Policy<E = Forbidden, R = never> extends Effect.Effect<void, E, R> {
  readonly [PolicyTypeId]: typeof PolicyTypeId;
}

const asPolicy = <E, R>(self: Effect.Effect<void, E, R>) => self as Policy<E, R>;

const RequiredTypeId: unique symbol = Symbol('@slayers/policy/Required');

/**
 * Put it in the requirements of a method that must only run under a policy, such as a repository
 * query: `find: (id) => Effect<Order, SqlError, Policy.Required>`. Only `Access.withPolicy` provides
 * it, once its policy allowed, so calling the method without one is a type error. The
 * implementation doesn't need it: a query that requires less than its interface declares is
 * accepted. A method without it is free to call.
 */
export class Required extends Context.Service<
  Required,
  { readonly [RequiredTypeId]: typeof RequiredTypeId }
>()('@slayers/policy/Required') {}

const required = Required.of({ [RequiredTypeId]: RequiredTypeId });

/** Set while a policy runs where a denial is an expected outcome: an alternative of `any`, or inside `not`. */
const DenialExpected = Context.Reference<boolean>('@slayers/policy/DenialExpected', {
  defaultValue: () => false,
});

const isForbidden = Schema.is(Forbidden);

const forbidden = new Forbidden({ message: 'Forbidden' });

/**
 * Runs `self` in a `Policy.<name>` span annotated with the decision it reached: `allow`, `deny`
 * (Forbidden) or `error`. Where a denial is expected, a denied span still ends successfully so
 * traces only show real failures.
 */
const traced =
  (name: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.flatMap(DenialExpected, (denialExpected) => {
      const decided = self.pipe(
        Effect.tap(() => Effect.annotateCurrentSpan('policy.decision', 'allow')),
        Effect.tapCause((cause) =>
          Effect.annotateCurrentSpan(
            'policy.decision',
            Option.exists(Cause.findErrorOption(cause), isForbidden) ? 'deny' : 'error',
          ),
        ),
      );
      const inSpan = Effect.withSpan(
        `Policy.${name}`,
        { attributes: { 'policy.name': name } },
        { captureStackTrace: false },
      );
      if (!denialExpected) return inSpan(decided);
      return decided.pipe(
        Effect.map(Exit.succeed),
        Effect.catchIf(isForbidden, (error) => Effect.succeed(Exit.fail(error))),
        inSpan,
        Effect.flatten,
      );
    });

const expectingDenial = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.provideService(self, DenialExpected, true);

/** `Access.any`: a policy from two policies, or the first of two effects that is not forbidden. */
export interface Any {
  <E1, R1, E2, R2>(first: Policy<E1, R1>, second: Policy<E2, R2>): Policy<E1 | E2, R1 | R2>;
  <A1, E1, R1, A2, E2, R2>(
    first: Effect.Effect<A1, E1, R1>,
    second: Effect.Effect<A2, E2, R2>,
  ): Effect.Effect<A1 | A2, E1 | E2, R1 | R2>;
}

const any: Any = <A1, E1, R1, A2, E2, R2>(
  first: Effect.Effect<A1, E1, R1>,
  second: Effect.Effect<A2, E2, R2>,
) =>
  expectingDenial(first).pipe(
    Effect.catchIf(isForbidden, () => expectingDenial(second)),
    traced('any'),
  ) as never;

/** Allows exactly what `policy` forbids, and forbids what it allows. */
const not = <E, R>(policy: Policy<E, R>): Policy<E | Forbidden, R> =>
  asPolicy(
    expectingDenial(policy).pipe(
      Effect.matchEffect({
        onFailure: (error) => (isForbidden(error) ? Effect.void : Effect.fail(error)),
        onSuccess: () => Effect.fail(forbidden),
      }),
      traced('not'),
    ),
  );

/** Replaces a denial of `self` with `onDenied`, such as a not-found error that does not reveal the resource exists. */
const denyAs =
  <E2>(onDenied: () => E2) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, Exclude<E, Forbidden> | E2, R> =>
    Effect.catchIf(self, isForbidden, () => Effect.fail(onDenied())) as never;

/**
 * Runs `policy`, then `self` with the `Required` that guarded methods need. A denial fails with
 * `Forbidden` before `self` runs. Pipeable onto an effect, or the last argument of an `Effect.fn`.
 */
const withPolicy =
  <E, R>(policy: Policy<E, R>) =>
  <A, E2, R2>(
    self: Effect.Effect<A, E2, R2>,
  ): Effect.Effect<A, E | E2, R | Exclude<R2, Required>> =>
    Effect.andThen(policy, Effect.provideService(self, Required, required));

/** The identifier of an application's current-actor service, branded by its actor type. */
export interface CurrentActor<Actor> {
  readonly [CurrentActorTypeId]: Actor;
}
declare const CurrentActorTypeId: unique symbol;

/**
 * The port `hasRole` reads roles through: given the actor and the effect that loads its roles
 * (`make`'s `roles`), answer them, from a cache or by running `load`. It can't add errors or
 * requirements of its own: an adapter handles its store's failures, by falling back on `load`.
 */
export interface RolesCache<Actor, Role> {
  readonly lookup: <E, R>(
    actor: Actor,
    load: Effect.Effect<ReadonlyArray<Role>, E, R>,
  ) => Effect.Effect<ReadonlyArray<Role>, E, R>;
}

/**
 * Creates the authorization toolkit of an application whose actors decode with `actor`: the
 * current actor service, ways to provide it, and named policies over it.
 *
 * `roles` says where an actor's roles come from: read off the actor, or an effect that loads them
 * (from your database…). `Access.currentActor.hasRole` is then typed with them, and requires what
 * that effect requires. Without it, an application has no roles and `hasRole` takes none.
 *
 * Anything else about an actor (its user id, its tenant…) is a field of your schema: read it from
 * `yield* Access.currentActor`, typed.
 */
export const make = <
  S extends Schema.Top,
  Role extends string = never,
  RolesError = never,
  RolesRequirements = never,
>(options: {
  readonly actor: S;
  readonly key: string;
  readonly roles?: (
    actor: S['Type'],
  ) => ReadonlyArray<Role> | Effect.Effect<ReadonlyArray<Role>, RolesError, RolesRequirements>;
}) => {
  const CurrentActor = Context.Service<CurrentActor<S['Type']>, S['Type']>(
    `${options.key}/CurrentActor`,
  );

  type Roles = Effect.Effect<ReadonlyArray<Role>, RolesError, RolesRequirements>;

  const rolesOf = (actor: S['Type']): Roles => {
    const roles = options.roles?.(actor) ?? [];
    return Effect.isEffect(roles) ? roles : Effect.succeed(roles);
  };

  type Cache = RolesCache<S['Type'], Role>;

  /** No cache: every check loads the roles. */
  const uncached: Cache = { lookup: (_actor, load) => load };

  /** This application's `RolesCache` port; `uncached` unless provided. */
  const RolesCacheRef = Context.Reference<Cache>(`${options.key}/RolesCache`, {
    defaultValue: () => uncached,
  });

  /**
   * Builds an in-memory adapter, for one request: each actor's roles load once while it is
   * provided, keyed by the actor value, so an actor provided another way inside reads its own. A
   * load that fails is not kept: the next check loads again. It never forgets a success, so don't
   * share it across requests.
   */
  const rolesInMemory: Effect.Effect<Cache> = Effect.sync(() => {
    const loaded = new Map<S['Type'], Effect.Effect<ReadonlyArray<Role>, unknown, unknown>>();
    return {
      lookup: <E, R>(actor: S['Type'], load: Effect.Effect<ReadonlyArray<Role>, E, R>) =>
        Effect.suspend(() => {
          const hit = loaded.get(actor) as Effect.Effect<ReadonlyArray<Role>, E, R> | undefined;
          if (hit !== undefined) return hit;
          return Effect.flatMap(Effect.cached(load), (cached) => {
            // Concurrent checks share one load; a failed one leaves, so a retry loads again.
            const forgetOnFailure = Effect.onError(cached, () =>
              Effect.sync(() => {
                if (loaded.get(actor) === forgetOnFailure) loaded.delete(actor);
              }),
            );
            loaded.set(actor, forgetOnFailure);
            return forgetOnFailure;
          });
        }),
    };
  });

  const hasRole = (
    ...roles: ReadonlyArray<Role>
  ): Effect.Effect<boolean, RolesError, CurrentActor<S['Type']> | RolesRequirements> =>
    Effect.flatMap(CurrentActor, (actor) =>
      Effect.flatMap(RolesCacheRef, (cache) =>
        Effect.map(
          cache.lookup(
            actor,
            Effect.suspend(() => rolesOf(actor)),
          ),
          (held) => held.some((role) => roles.includes(role)),
        ),
      ),
    );

  return {
    /** The service holding the actor a request, a tool call or a job runs as. */
    CurrentActor,
    /**
     * The actor the current effect runs as, with every field of your schema, and
     * `yield* Access.currentActor.hasRole('admin')`: whether it holds one of these roles, read with
     * `make`'s `roles` and typed from them.
     */
    currentActor: Object.assign(
      Effect.map(CurrentActor, (actor) => actor),
      { hasRole },
    ),
    /** Runs `self` as `actor`. */
    provide:
      (actor: S['Type']) =>
      <A, E, R>(
        self: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, E, Exclude<R, CurrentActor<S['Type']>>> =>
        Effect.provideService(self, CurrentActor, actor),
    /**
     * The port `hasRole` loads roles through (`RolesCache`). Without an adapter, every check loads
     * them. Provide one where it should apply: your own adapter in a layer for the app,
     * `Effect.provideServiceEffect` on a request, some routes or one use case.
     */
    RolesCache: RolesCacheRef,
    /**
     * A fresh in-memory `RolesCache` adapter: each actor's roles load once while it is provided.
     * `Effect.provideServiceEffect(Access.RolesCache, Access.rolesInMemory)` on a request caches
     * for that request only.
     */
    rolesInMemory,
    /**
     * The policy `name`: allows when the effect `allows` succeeds with `true`, denies with
     * `Forbidden` when it succeeds with `false`. Read the actor with `Access.currentActor`, its roles
     * with `Access.currentActor.hasRole`, and anything else (an owner from your database) with your
     * own services. It runs in a `Policy.<name>` span annotated with its decision.
     */
    policy: <E, R>(name: string, allows: Effect.Effect<boolean, E, R>): Policy<E | Forbidden, R> =>
      asPolicy(
        Effect.flatMap(allows, (allowed) => (allowed ? Effect.void : Effect.fail(forbidden))).pipe(
          traced(name),
        ),
      ),
    /**
     * Two policies: the first, or the second when the first denies. Two effects: the first, or the
     * second when the first is forbidden. Other failures stop there.
     */
    any,
    /** Allows exactly what `policy` forbids, and forbids what it allows. */
    not,
    /** Pipeable: replaces a denial with `onDenied`, such as a not-found error that hides that the resource exists. */
    denyAs,
    /**
     * Runs `policy`, then `self` with the `Required` that guarded methods need; pipeable onto an
     * effect, or the last argument of an `Effect.fn`.
     */
    withPolicy,
  };
};
