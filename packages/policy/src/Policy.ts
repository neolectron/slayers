import { Cause, Context, Data, Effect, Exit, Option, Schema } from 'effect';

/** An actor is not allowed to do what it asked. Carries no detail about why. */
export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()(
  'Forbidden',
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

/**
 * A unit of work run under `enforce` (a request, a tool call) succeeded without evaluating any
 * policy. Raised as a defect: its result was produced without an authorization decision.
 */
export class PolicyNotEvaluated extends Data.TaggedError('PolicyNotEvaluated')<{
  readonly operation: string;
}> {
  override get message() {
    return `${this.operation} completed without evaluating any policy: apply a policy to the use case it runs, or declare the operation public where its transport is defined.`;
  }
}

/** The names of the policies evaluated under each open `audit`, outermost first. */
const Ledgers = Context.Reference<ReadonlyArray<Array<string>>>('@slayers/policy/Ledgers', {
  defaultValue: () => [],
});

/** Set while a policy runs where a denial is an expected outcome: an alternative of `any`, or inside `not`. */
const DenialExpected = Context.Reference<boolean>('@slayers/policy/DenialExpected', {
  defaultValue: () => false,
});

const isForbidden = Schema.is(Forbidden);

const forbidden = new Forbidden({ message: 'Forbidden' });

/**
 * Runs `self` in its own span annotated with the decision it reached: `allow`, `deny` (Forbidden)
 * or `error`. Where a denial is expected, a denied span still ends successfully so traces only
 * show real failures.
 */
const traced =
  (span: string, policy: string) =>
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
        span,
        { attributes: { 'policy.name': policy } },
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

const expectingDenial = <A, E, R>(policy: Effect.Effect<A, E, R>) =>
  Effect.provideService(policy, DenialExpected, true);

/**
 * Names `self` as the policy `name`. It runs in a `Policy.<name>` span annotated with its decision
 * and counts as an evaluated policy for every open `audit`.
 */
const named = <A, E, R>(name: string, self: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Ledgers, (ledgers) => {
    for (const ledger of ledgers) ledger.push(name);
    return self.pipe(traced(`Policy.${name}`, name));
  });

/** Succeeds with `first`, or with `second` when `first` is forbidden. Other failures stop there. */
const any = <A1, E1, R1, A2, E2, R2>(
  first: Effect.Effect<A1, E1, R1>,
  second: Effect.Effect<A2, E2, R2>,
) =>
  expectingDenial(first).pipe(
    Effect.catchIf(isForbidden, () => expectingDenial(second)),
    traced('Policy.any', 'any'),
  );

/** Allows exactly what `policy` forbids, and forbids what it allows. */
const not = <A, E, R>(policy: Effect.Effect<A, E, R>) =>
  expectingDenial(policy).pipe(
    Effect.matchEffect({
      onFailure: (error) => (isForbidden(error) ? Effect.void : Effect.fail(error)),
      onSuccess: () => Effect.fail(forbidden),
    }),
    traced('Policy.not', 'not'),
  );

/** Replaces a denial of `self` with `onDenied`, such as a not-found error that does not reveal the resource exists. */
const denyAs =
  <E2>(onDenied: () => E2) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    Effect.catchIf(self, isForbidden, () => Effect.fail(onDenied()));

/** Runs `policy` before `self`; pipeable onto a use case or an `Effect.fn`. */
const withPolicy =
  <A, E, R>(policy: Effect.Effect<A, E, R>) =>
  <A2, E2, R2>(self: Effect.Effect<A2, E2, R2>) =>
    Effect.andThen(policy, self);

/** Runs `self` and returns its result with the names of the policies it evaluated. */
export const audit = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Ledgers, (ledgers) => {
    const ledger: Array<string> = [];
    return self.pipe(
      Effect.provideService(Ledgers, [...ledgers, ledger]),
      Effect.map((value) => ({ value, policies: ledger })),
    );
  });

/**
 * Runs `self` as `operation` and turns a success without any evaluated policy into a
 * `PolicyNotEvaluated` defect. Transports wrap each request or tool call with it.
 */
export const enforce =
  (operation: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    audit(self).pipe(
      Effect.flatMap(({ value, policies }) =>
        policies.length === 0
          ? Effect.die(new PolicyNotEvaluated({ operation }))
          : Effect.succeed(value),
      ),
    );

/**
 * `Auth.policy(name, allows)`: allows the current actor when `allows` holds. `allows` is a
 * predicate over the actor, or an `Effect<boolean>` such as `Auth.currentActor.hasRole('admin')`.
 */
export interface PolicyConstructor<Actor, Current> {
  (name: string, allows: (actor: Actor) => boolean): Effect.Effect<void, Forbidden, Current>;
  <E, R>(
    name: string,
    allows: Effect.Effect<boolean, E, R>,
  ): Effect.Effect<void, E | Forbidden, R | Current>;
}

/** The identifier of an application's current-actor service, branded by its actor type. */
export interface CurrentActor<Actor> {
  readonly [CurrentActorTypeId]: Actor;
}
declare const CurrentActorTypeId: unique symbol;

/**
 * Creates the authorization toolkit of an application whose actors decode with `actor`: the
 * current actor service, ways to provide and narrow it, and named policies over it.
 *
 * `roles` says where an actor's roles come from: read off the actor, or an effect that loads them
 * (from your database…). `Auth.currentActor.hasRole` is then typed with them, and requires what
 * that effect requires. Without it, an application has no roles and `hasRole` takes none.
 *
 * `userId` says which user an actor is or acts for: `Auth.currentActor.userId` is then that id,
 * or `Forbidden` for an actor that acts for no user (a system process). Without it, `userId` is
 * always `Forbidden`.
 */
export const make = <
  S extends Schema.Top,
  Role extends string = never,
  RolesError = never,
  RolesRequirements = never,
  UserId extends string = never,
>(options: {
  readonly actor: S;
  readonly key: string;
  readonly roles?: (
    actor: S['Type'],
  ) => ReadonlyArray<Role> | Effect.Effect<ReadonlyArray<Role>, RolesError, RolesRequirements>;
  readonly userId?: (actor: S['Type']) => UserId | undefined;
}) => {
  const CurrentActor = Context.Service<CurrentActor<S['Type']>, S['Type']>(
    `${options.key}/CurrentActor`,
  );

  const rolesOf = (
    actor: S['Type'],
  ): Effect.Effect<ReadonlyArray<Role>, RolesError, RolesRequirements> => {
    const roles = options.roles?.(actor) ?? [];
    return Effect.isEffect(roles) ? roles : Effect.succeed(roles);
  };

  // Typed by `PolicyConstructor`; inside, both forms are an effect of unknowns.
  const policy = (
    name: string,
    allows: ((actor: S['Type']) => boolean) | Effect.Effect<boolean, unknown, unknown>,
  ) =>
    named(
      name,
      Effect.flatMap(
        Effect.isEffect(allows) ? allows : Effect.map(CurrentActor, allows),
        (allowed) => (allowed ? Effect.void : Effect.fail(forbidden)),
      ),
    );

  return {
    /** The service holding the actor a request, a tool call or a job runs as. */
    CurrentActor,
    /**
     * The actor the current effect runs as, and what `make` knows about it:
     * - `yield* Auth.currentActor.hasRole('admin')`: whether it holds one of these roles, read with
     *   `make`'s `roles` and typed from them;
     * - `yield* Auth.currentActor.userId`: the user it is or acts for, read with `make`'s `userId`,
     *   or `Forbidden` when it acts for none.
     */
    currentActor: Object.assign(
      Effect.map(CurrentActor, (actor) => actor),
      {
        hasRole: (
          ...roles: ReadonlyArray<Role>
        ): Effect.Effect<boolean, RolesError, CurrentActor<S['Type']> | RolesRequirements> =>
          Effect.flatMap(CurrentActor, (actor) =>
            Effect.map(rolesOf(actor), (held) => held.some((role) => roles.includes(role))),
          ),
        userId: Effect.flatMap(CurrentActor, (actor) => {
          const id = options.userId?.(actor);
          return id === undefined ? Effect.fail(forbidden) : Effect.succeed(id);
        }) as Effect.Effect<UserId, Forbidden, CurrentActor<S['Type']>>,
      },
    ),
    /** Runs `self` as `actor`. */
    provide:
      (actor: S['Type']) =>
      <A, E, R>(self: Effect.Effect<A, E, R>) =>
        Effect.provideService(self, CurrentActor, actor),
    /** The current actor when it decodes with `member`; Forbidden otherwise. Not a policy. */
    refine: <M extends Schema.Top>(member: M) =>
      Effect.flatMap(CurrentActor, (actor) => {
        const isMember = Schema.is(member);
        return isMember(actor) ? Effect.succeed(actor) : Effect.fail(forbidden);
      }),
    /**
     * The policy `name`: allows the current actor when `allows` holds. `allows` is a predicate over
     * the actor, or an `Effect<boolean>` such as `Auth.currentActor.hasRole('admin')`.
     */
    policy: policy as unknown as PolicyConstructor<S['Type'], CurrentActor<S['Type']>>,
    /** The policy `name`: allows the current actor when the effect `allows` returns for it succeeds with true. */
    policyEffect: <E, R>(
      name: string,
      allows: (actor: S['Type']) => Effect.Effect<boolean, E, R>,
    ) =>
      named(
        name,
        Effect.flatMap(CurrentActor, (actor) =>
          Effect.flatMap(allows(actor), (allowed) =>
            allowed ? Effect.void : Effect.fail(forbidden),
          ),
        ),
      ),
    /** Names any effect as the policy `name`: its span, its decision, and it counts for `enforce`. */
    named,
    /** Succeeds with `first`, or with `second` when `first` is forbidden. Other failures stop there. */
    any,
    /** Allows exactly what `policy` forbids, and forbids what it allows. */
    not,
    /** Replaces a denial with `onDenied`, such as a not-found error that hides that the resource exists. */
    denyAs,
    /** Runs `policy` before `self`; pipeable onto a use case or the last argument of an `Effect.fn`. */
    withPolicy,
  };
};
