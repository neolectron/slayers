import { Cause, Context, Data, Effect, Exit, Option, Schema } from 'effect';

/** An actor is not allowed to do what it asked. Carries no detail about why. */
export class Forbidden extends Schema.TaggedError<Forbidden, { readonly brand: unique symbol }>()(
  'Forbidden',
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

/** What a policy decided: it allowed, it denied (`Forbidden`), or it failed otherwise. */
export type Decision = 'allow' | 'deny' | 'error';

/** A named policy evaluated under `enforce`, with its decision. */
export interface Evaluated {
  readonly name: string;
  readonly decision: Decision;
}

/**
 * A unit of work run under `enforce` (a request, a tool call) succeeded without a policy allowing
 * it: it evaluated none, or every policy it evaluated denied or failed and the handler swallowed
 * that. Raised as a defect: its result was produced without an authorization decision.
 */
export class PolicyNotEvaluated extends Data.TaggedError('PolicyNotEvaluated')<{
  readonly operation: string;
  /** The policies it evaluated, none of which allowed it. */
  readonly policies: ReadonlyArray<Evaluated>;
}> {
  override get message() {
    if (this.policies.length === 0)
      return `${this.operation} completed without evaluating any policy: apply a policy to the use case it runs, or declare the operation public where its transport is defined.`;
    const evaluated = this.policies.map(({ name, decision }) => `${name}: ${decision}`).join(', ');
    return `${this.operation} completed although no policy allowed it (${evaluated}): a denial or a failure was caught and ignored. Let it fail the request, or use Access.any for alternatives.`;
  }
}

/** What an open audit records: every named policy evaluated, and whether one allowed the work. */
interface Ledger {
  readonly policies: Array<Evaluated>;
  allowed: boolean;
}

/** Where a decision is made. */
interface Evaluation {
  /** The ledgers of the open `enforce`s, outermost first: every named policy enters them. */
  readonly ledgers: ReadonlyArray<Ledger>;
  /**
   * The ledgers a policy that allows here allows the work of: those opened since the innermost
   * enclosing policy or combinator, whose own decision is the one that counts for the others.
   */
  readonly allowing: ReadonlyArray<Ledger>;
  /** Inside an alternative of `any` or a `not`, where a denial is an expected outcome. */
  readonly denialExpected: boolean;
  /** The evaluations inside a policy or combinator run here, built once (see `inside`). */
  insideExpected: Evaluation | undefined;
  insideUnexpected: Evaluation | undefined;
}

const makeEvaluation = (
  ledgers: ReadonlyArray<Ledger>,
  allowing: ReadonlyArray<Ledger>,
  denialExpected: boolean,
): Evaluation => ({
  ledgers,
  allowing,
  denialExpected,
  insideExpected: undefined,
  insideUnexpected: undefined,
});

const Evaluation = Context.Reference<Evaluation>('@slayers/policy/Evaluation', {
  defaultValue: () => makeEvaluation([], [], false),
});

/** The evaluation inside a policy or combinator run under `outer`. */
const inside = (outer: Evaluation, expectsDenial: boolean): Evaluation =>
  expectsDenial || outer.denialExpected
    ? (outer.insideExpected ??= makeEvaluation(outer.ledgers, [], true))
    : (outer.insideUnexpected ??= makeEvaluation(outer.ledgers, [], false));

const isForbidden = Schema.is(Forbidden);

const forbidden = new Forbidden({ message: 'Forbidden' });

const failureDecision = (cause: Cause.Cause<unknown>): Decision =>
  Option.exists(Cause.findErrorOption(cause), isForbidden) ? 'deny' : 'error';

/**
 * Runs `self` as a decision in a `Policy.<policy>` span annotated with it: `allow`, `deny`
 * (Forbidden) or `error`. A named policy (`record`) enters every open ledger. An `allow` allows the
 * work of the ledgers opened outside any other policy or combinator: a policy that allows inside a
 * `not`, or inside a policy that denied, does not. Where a denial is expected, a denied span still
 * ends successfully so traces only show real failures.
 */
const decide = <A, E, R>(
  policy: string,
  record: boolean,
  expectsDenial: boolean,
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  const inSpan = Effect.withSpan(
    `Policy.${policy}`,
    { attributes: { 'policy.name': policy } },
    { captureStackTrace: false },
  );
  return Effect.flatMap(Evaluation, (evaluation) => {
    const mark = (decision: Decision) => {
      for (const ledger of evaluation.ledgers) {
        if (record) ledger.policies.push({ name: policy, decision });
      }
      if (decision === 'allow') for (const ledger of evaluation.allowing) ledger.allowed = true;
      return Effect.annotateCurrentSpan('policy.decision', decision);
    };
    const evaluated = Effect.provideService(self, Evaluation, inside(evaluation, expectsDenial));
    if (!evaluation.denialExpected)
      return inSpan(
        Effect.matchCauseEffect(evaluated, {
          onSuccess: (value) => Effect.as(mark('allow'), value),
          onFailure: (cause) =>
            Effect.andThen(mark(failureDecision(cause)), Effect.failCause(cause)),
        }),
      );
    // A denial is expected: the span ends successfully and carries the denial out as a value.
    return Effect.flatten(
      inSpan(
        Effect.matchCauseEffect(evaluated, {
          onSuccess: (value): Effect.Effect<Exit.Exit<A, E>> =>
            Effect.as(mark('allow'), Exit.succeed(value)),
          onFailure: (cause): Effect.Effect<Exit.Exit<A, E>, E> => {
            const decision = failureDecision(cause);
            return decision === 'deny'
              ? Effect.as(mark(decision), Exit.failCause(cause))
              : Effect.andThen(mark(decision), Effect.failCause(cause));
          },
        }),
      ),
    );
  });
};

/**
 * Names `self` as the policy `name`. It runs in a `Policy.<name>` span annotated with its decision
 * and enters every open ledger; at top level, its success allows the work.
 */
const named = <A, E, R>(name: string, self: Effect.Effect<A, E, R>) =>
  decide(name, true, false, self);

/** Succeeds with `first`, or with `second` when `first` is forbidden. Other failures stop there. */
const any = <A1, E1, R1, A2, E2, R2>(
  first: Effect.Effect<A1, E1, R1>,
  second: Effect.Effect<A2, E2, R2>,
) =>
  decide(
    'any',
    false,
    true,
    Effect.catchIf(first, isForbidden, () => second),
  );

/** Allows exactly what `policy` forbids, and forbids what it allows. */
const not = <A, E, R>(policy: Effect.Effect<A, E, R>) =>
  decide(
    'not',
    false,
    true,
    Effect.matchEffect(policy, {
      onFailure: (error) => (isForbidden(error) ? Effect.void : Effect.fail(error)),
      onSuccess: () => Effect.fail(forbidden),
    }),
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

/** Runs `self` with a ledger of its own; internal: only `enforce` decides what it means. */
const audit = <A, E, R>(self: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Evaluation, (outer) => {
    const ledger: Ledger = { policies: [], allowed: false };
    return self.pipe(
      Effect.provideService(
        Evaluation,
        makeEvaluation(
          [...outer.ledgers, ledger],
          [...outer.allowing, ledger],
          outer.denialExpected,
        ),
      ),
      Effect.map((value) => ({ value, policies: ledger.policies, allowed: ledger.allowed })),
    );
  });

/**
 * Runs `self` as `operation` and turns a success that no policy allowed into a
 * `PolicyNotEvaluated` defect: one that evaluated no policy, or swallowed the denial of every
 * policy it evaluated. A defect, not an error: no `catchTag` in the handler can turn it back into
 * an answer. Transports wrap each request or tool call with it.
 */
export const enforce =
  (operation: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>) =>
    audit(self).pipe(
      Effect.flatMap(({ value, policies, allowed }) =>
        allowed
          ? Effect.succeed(value)
          : Effect.die(new PolicyNotEvaluated({ operation, policies })),
      ),
    );

/**
 * `Access.policy(name, allows)`: allows the current actor when `allows` holds. `allows` is a
 * predicate over the actor, or an `Effect<boolean>` such as `Access.currentActor.hasRole('admin')`.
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
     * The actor the current effect runs as, with every field of your schema, and
     * `yield* Access.currentActor.hasRole('admin')`: whether it holds one of these roles, read with
     * `make`'s `roles` and typed from them.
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
      },
    ),
    /** Runs `self` as `actor`. */
    provide:
      (actor: S['Type']) =>
      <A, E, R>(self: Effect.Effect<A, E, R>) =>
        Effect.provideService(self, CurrentActor, actor),
    /**
     * The policy `name`: allows the current actor when `allows` holds. `allows` is a predicate over
     * the actor, or an `Effect<boolean>` such as `Access.currentActor.hasRole('admin')`.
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
