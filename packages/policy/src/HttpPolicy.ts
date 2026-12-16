import { Context, Data, Effect, Layer, Option, Schema } from 'effect';
import type { HttpRouter } from 'effect/http';
import { HttpApi, HttpApiMiddleware } from 'effect/http-api';
import type { HttpApiGroup } from 'effect/http-api';
import { Forbidden } from './Policy.ts';
import type { Policy } from './Policy.ts';

/**
 * The policy an endpoint requires, checked by its gate (`makeGate`) before its handler runs. Annotate an
 * endpoint, or every endpoint of a group with `annotateEndpoints`. A route policy sees what the
 * middlewares around it provide (the current actor), not what the handler loads: ownership checks
 * belong in the use case, with `Access.withPolicy`.
 */
export class Requires extends Context.Service<Requires, Policy<unknown, unknown>>()(
  '@slayers/policy/http/Requires',
) {}

/**
 * Declares an endpoint public: it answers without authentication nor policy, for the stated reason
 * (a probe, a login page, a webhook that checks its own secret). Public endpoints go in groups
 * without a gate.
 */
export class Public extends Context.Service<Public, { readonly reason: string }>()(
  '@slayers/policy/http/Public',
) {}

/**
 * An endpoint under a gate declares no policy (`Requires`), or is declared `Public` although a
 * gate authenticates it. Raised as a defect, before its handler runs: the client gets a 500.
 */
export class PolicyNotDeclared extends Data.TaggedError('PolicyNotDeclared')<{
  readonly operation: string;
}> {
  override get message() {
    return `${this.operation} is gated but declares no policy: annotate it with HttpPolicy.Requires, or, if it is public, annotate it with HttpPolicy.Public and move it to a group without the gate.`;
  }
}

const isForbidden = Schema.is(Forbidden);

/**
 * The identifier of an application's gate middleware. `HttpApi` reads what a middleware provides
 * and fails with from its identifier, under this key: the instance type of a middleware class.
 */
export interface GateMiddleware<I, AuthError extends Schema.Top> {
  readonly '~effect/http-api/HttpApiMiddleware': {
    readonly requires: never;
    readonly provides: I;
    readonly error: readonly [typeof Forbidden, AuthError];
    readonly clientError: never;
    readonly requiredForClient: false;
  };
}

/** The middleware class of a gate. */
export type GateMiddlewareClass<I, AuthError extends Schema.Top> = HttpApiMiddleware.ServiceClass<
  GateMiddleware<I, AuthError>,
  string,
  {
    requires: never;
    provides: I;
    error: readonly [typeof Forbidden, AuthError];
    clientError: never;
    requiredForClient: false;
    security: never;
  }
>;

/** What `makeGate` builds. */
export interface Gate<I, AuthError extends Schema.Top, R> {
  /** The middleware: add it to every group whose endpoints need an actor. */
  readonly Middleware: GateMiddlewareClass<I, AuthError>;
  /** Its implementation: provide it to the API layer, with what `authenticate` requires. */
  readonly layer: Layer.Layer<GateMiddleware<I, AuthError>, never, Exclude<R, HttpRouter.Provided>>;
  /**
   * Lists, by `group.endpoint`, the endpoints of `api` that declare neither a policy nor that they
   * are public (`missing`), those that require a policy but are not under this gate (`ungated`:
   * their policy would never run), and the public ones with their reason. A test asserting
   * `missing` and `ungated` are empty keeps every new endpoint covered.
   */
  readonly coverage: <Id extends string, Groups extends HttpApiGroup.Constraint>(
    api: HttpApi.HttpApi<Id, Groups>,
  ) => {
    readonly missing: ReadonlyArray<string>;
    readonly ungated: ReadonlyArray<string>;
    readonly public: ReadonlyMap<string, string>;
  };
}

/**
 * Builds the gate of an application's `HttpApi`: one middleware that, for each endpoint of the
 * groups it guards, authenticates the request (`authenticate`, which fails with your `error`, such
 * as a 401), provides the actor to the handler, runs the endpoint's `Requires` policy (a denial
 * answers 403), then runs the handler. Authentication and policy always run in that order: there
 * is a single middleware to add.
 *
 * `authenticate` and the route policies run with the services provided to `Gate.layer`.
 */
export const makeGate = <I, A, AuthError extends Schema.Top, R>(
  access: { readonly CurrentActor: Context.Key<I, A> },
  options: {
    /** Reads the request and returns the actor, or fails with an `error`. */
    readonly authenticate: Effect.Effect<A, AuthError['Type'], R>;
    /** The schema of what `authenticate` fails with, such as an `Unauthorized` answering 401. */
    readonly error: AuthError;
  },
): Gate<I, AuthError, R> => {
  const Middleware: GateMiddlewareClass<I, AuthError> = HttpApiMiddleware.Service<
    GateMiddleware<I, AuthError>,
    { provides: I }
  >()(`${access.CurrentActor.key}/Gate`, { error: [Forbidden, options.error] as const });

  const layer = Layer.effect(
    Middleware,
    Effect.map(Effect.context<Exclude<R, HttpRouter.Provided>>(), (services) =>
      Middleware.of((httpEffect, { endpoint, group }) => {
        const annotations = Context.merge(group.annotations, endpoint.annotations);
        const operation = `${group.identifier}.${endpoint.identifier}`;
        const policy = Context.getOption(annotations, Requires);
        if (Option.isNone(policy)) return Effect.die(new PolicyNotDeclared({ operation }));
        // `services` holds what `authenticate` requires beyond the request (TypeScript can't
        // simplify `Exclude` over the generic `R`): only the request services remain.
        const authenticate = Effect.provide(options.authenticate, services) as Effect.Effect<
          A,
          AuthError['Type'],
          HttpRouter.Provided
        >;
        return Effect.flatMap(authenticate, (actor) =>
          Effect.provideService(
            Effect.andThen(Effect.provide(check(policy.value), services), httpEffect),
            access.CurrentActor,
            actor,
          ),
        );
      }),
    ),
  );

  return {
    Middleware,
    layer,
    coverage: <Id extends string, Groups extends HttpApiGroup.Constraint>(
      api: HttpApi.HttpApi<Id, Groups>,
    ) => {
      const missing: Array<string> = [];
      const ungated: Array<string> = [];
      const publicEndpoints = new Map<string, string>();
      HttpApi.reflect(api, {
        onGroup: () => {},
        onEndpoint: ({ group, endpoint, middleware, mergedAnnotations }) => {
          const key = `${group.identifier}.${endpoint.identifier}`;
          const isPublic = Context.getOption(mergedAnnotations, Public);
          const gated = [...middleware].some((guard) => guard.key === Middleware.key);
          if (Option.isSome(isPublic)) publicEndpoints.set(key, isPublic.value.reason);
          else if (Option.isNone(Context.getOption(mergedAnnotations, Requires))) missing.push(key);
          else if (!gated) ungated.push(key);
        },
      });
      return { missing, ungated, public: publicEndpoints };
    },
  };
};

/** Runs a route policy: a denial fails with `Forbidden`, any other failure is a defect. */
const check = (policy: Policy<unknown, unknown>) =>
  (policy as unknown as Effect.Effect<void, unknown>).pipe(
    Effect.catch((error) => (isForbidden(error) ? Effect.fail(error) : Effect.die(error))),
  );
