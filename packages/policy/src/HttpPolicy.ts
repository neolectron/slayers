import { Context, Data, Effect, Layer, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApi, HttpApiMiddleware } from 'effect/http-api';
import type { HttpApiGroup } from 'effect/http-api';
import { Authorization, enforce, Forbidden, skipEnforcement } from './Policy.ts';

/**
 * Declares an endpoint public: it answers without evaluating any policy, for the stated reason
 * (a probe, a login page, a webhook that checks its own secret). Annotate an endpoint, or every
 * endpoint of a group with `annotateEndpoints`.
 */
export class Public extends Context.Service<Public, { readonly reason: string }>()(
  '@slayers/policy/http/Public',
) {}

/**
 * Runs each endpoint it guards under `Policy.enforce`: a non-public endpoint that succeeds without
 * a policy allowing it fails with a `PolicyNotEvaluated` defect, so the client gets a 500 instead
 * of a response nothing authorized. It provides `Authorization`, so handlers that evaluate
 * policies only compile under it. Add it to the whole API with `HttpApi.middleware` last.
 */
export class Enforce extends HttpApiMiddleware.Service<Enforce, { provides: Authorization }>()(
  '@slayers/policy/http/Enforce',
) {}

/** The `Enforce` middleware implementation. */
export const layer = Layer.succeed(Enforce)((httpEffect, { endpoint, group }) =>
  Option.match(Context.getOption(Context.merge(group.annotations, endpoint.annotations), Public), {
    onSome: ({ reason }) => httpEffect.pipe(skipEnforcement(reason)),
    onNone: () => httpEffect.pipe(enforce(`${group.identifier}.${endpoint.identifier}`)),
  }),
);

/**
 * `METHOD /route/:path` of the route matched when it is known, else `METHOD /path` of the request,
 * without its query string, which may carry secrets.
 */
const operationOf = Effect.map(
  Effect.all([HttpServerRequest.HttpServerRequest, Effect.serviceOption(HttpRouter.RouteContext)]),
  ([request, context]) =>
    Option.match(context, {
      onSome: ({ route }) => `${route.method} ${route.path}`,
      onNone: () => `${request.method} ${request.url.split('?')[0]}`,
    }),
);

const isForbidden = Schema.is(Forbidden);

const forbidden = Effect.succeed(HttpServerResponse.empty({ status: 403 }));

/** An error response, carried past `enforce` as a failure: failures are not its to authorize. */
class ErrorResponse extends Data.TaggedError('@slayers/policy/http/ErrorResponse')<{
  readonly response: HttpServerResponse.HttpServerResponse;
}> {}

const isErrorResponse = (error: unknown): error is ErrorResponse => error instanceof ErrorResponse;

/** Options of `enforceRoutes` and `enforceAllRoutes`. */
export interface EnforceRoutesOptions {
  /**
   * The public routes, by `METHOD /route/:path`, with the reason each is public: they answer
   * without a policy. Declared here, with the transport, and not inside the handler.
   */
  readonly public?: Readonly<Record<string, string>>;
}

/**
 * Enforces the route under `Policy.enforce`, unless the options declare it public. An error
 * response (status 400 and above) is not enforced: a route answers its own errors, such as invalid
 * parameters, before any policy runs. Then answers a denial it let through with a 403.
 */
const enforceRoute =
  (options: EnforceRoutesOptions) =>
  <E, R>(httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E | Forbidden, R>) =>
    Effect.flatMap(operationOf, (operation) => {
      const reason = options.public?.[operation];
      const guarded =
        reason !== undefined
          ? httpEffect.pipe(skipEnforcement(reason))
          : httpEffect.pipe(
              Effect.flatMap((response) =>
                response.status >= 400
                  ? Effect.fail(new ErrorResponse({ response }))
                  : Effect.succeed(response),
              ),
              enforce(operation),
              Effect.catchIf(isErrorResponse, ({ response }) => Effect.succeed(response)),
            );
      return Effect.catchIf(guarded, isForbidden, () => forbidden);
    });

/**
 * `HttpRouter` middleware running each route it is provided to under `Policy.enforce`, as `Enforce`
 * does for `HttpApi`: provide `enforceRoutes().layer` to a group of routes. It provides
 * `Authorization`, so a route that evaluates policies only compiles under it, and answers a denial
 * (`Forbidden`) with a 403: a route lets its denials fail, it does not answer them itself. Public
 * routes are declared in its options.
 */
export const enforceRoutes = (options: EnforceRoutesOptions = {}) =>
  HttpRouter.middleware<{
    provides: Authorization;
    handles: Forbidden;
  }>()(enforceRoute(options));

/**
 * `enforceRoutes` for every route of the server, those added later included: provide it to the
 * application's routes.
 */
export const enforceAllRoutes = (options: EnforceRoutesOptions = {}) =>
  HttpRouter.middleware<{
    provides: Authorization;
    handles: Forbidden;
  }>()(enforceRoute(options), { global: true });

/**
 * Lists, by `group.endpoint`, the endpoints of `api` that `Enforce` does not guard and the public
 * ones with their reason. A test asserting `unguarded` is empty keeps every new endpoint guarded.
 */
export const coverage = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) => {
  const unguarded: Array<string> = [];
  const publicEndpoints = new Map<string, string>();
  HttpApi.reflect(api, {
    onGroup: () => {},
    onEndpoint: ({ group, endpoint, middleware, mergedAnnotations }) => {
      const key = `${group.identifier}.${endpoint.identifier}`;
      if (![...middleware].some((guard) => guard.key === Enforce.key)) unguarded.push(key);
      Option.map(Context.getOption(mergedAnnotations, Public), ({ reason }) =>
        publicEndpoints.set(key, reason),
      );
    },
  });
  return { unguarded, public: publicEndpoints };
};
