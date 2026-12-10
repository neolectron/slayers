import { Context, Layer, Option } from 'effect';
import { HttpApi, HttpApiMiddleware } from 'effect/http-api';
import type { HttpApiGroup } from 'effect/http-api';
import { enforce } from './Policy.ts';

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
 * evaluating a policy fails with a `PolicyNotEvaluated` defect, so the client gets a 500 instead
 * of a response nothing authorized. Add it to the whole API with `HttpApi.middleware` last.
 */
export class Enforce extends HttpApiMiddleware.Service<Enforce>()('@slayers/policy/http/Enforce') {}

/** The `Enforce` middleware implementation. */
export const layer = Layer.succeed(Enforce)((httpEffect, { endpoint, group }) =>
  Option.isSome(Context.getOption(Context.merge(group.annotations, endpoint.annotations), Public))
    ? httpEffect
    : httpEffect.pipe(enforce(`${group.identifier}.${endpoint.identifier}`)),
);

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
