# Enforcement

Every request, tool call or job must be **allowed by a policy** before its answer leaves. The
library checks that twice:

| When         | What                                                                          | Catches                                                  |
| ------------ | ----------------------------------------------------------------------------- | -------------------------------------------------------- |
| Compile time | Every policy requires `Policy.Authorization`; only enforcement discharges it  | A policy evaluated where nothing enforces it             |
| Run time     | `enforce` keeps a ledger of decisions; a success that no policy allowed fails | A handler with no policy, or one that swallowed a denial |

## Enforced by default

A policy carries `Policy.Authorization` in its requirements, and an effect that still requires a
service can't run:

```ts
const read = Access.policy('order:read', Access.currentActor.hasRole('admin'));
//    ^? Effect<void, Forbidden, CurrentActor | Policy.Authorization>

Effect.runPromise(getOrder(id).pipe(Access.provide(actor)));
// type error: Authorization is missing
```

Your transport discharges it: `HttpPolicy.Enforce` for `HttpApi`, `HttpPolicy.enforceRoutes` for
`HttpRouter` ([HTTP](http.md)), or `Policy.enforce(operation)` in one you write yourself:

```ts
// An MCP dispatcher: each tool call is a unit of work.
const call = (name: string, run: Effect.Effect<Result, E, Policy.Authorization>) =>
  run.pipe(Policy.enforce(`tools.${name}`));
```

## The one escape: `skipEnforcement`

Work that is meant to run without a policy says why:

```ts
const nightlyCleanup = cleanup.pipe(Policy.skipEnforcement('nightly job, runs as the system'));
```

It discharges `Authorization` for a **whole unit of work**. Inside one that is enforced, it
exempts nothing: a shared helper that skips enforcement can't let a handler with no policy
through. A public route is declared where its transport is: `HttpPolicy.Public` for `HttpApi`,
`enforceRoutes({ public })` for `HttpRouter` ([HTTP](http.md)). Its policies still run
and still trace their decisions; the reason lands on the span as `policy.enforcement_skipped`.
Grep for it to review every exemption.

In unit tests, a policy tested on its own is exempt the same way:

```ts
it.effect('denies sam', () =>
  Effect.gen(function* () {
    const denied = yield* OrderPolicy.read.pipe(
      Policy.skipEnforcement('unit test'),
      Access.provide(sam),
      Effect.flip,
    );
    assert.instanceOf(denied, Policy.Forbidden);
  }),
);
```

## Fail closed

Under `enforce`, every named policy records its decision (`allow`, `deny`, `error`). The unit of
work passes only if a policy **allowed it at the top level**: an allow inside a `not`, or inside a
policy that denied, does not count. So these all fail:

```ts
Effect.ignore(OrderPolicy.read); // a denial swallowed
Effect.orElseSucceed(OrderPolicy.read, () => []); // a denial turned into an answer
Effect.succeed(orders); // no policy at all
```

To fall back on another policy, use `Access.any(first, second)`: it counts as one decision.

## What unauthorized work does

It dies with `PolicyNotEvaluated`, a defect: the client gets a 500 and nothing in the handler can
change that. A `catchTag` or `catch` only sees errors, so a handler can't turn the defect back into
an answer, and enforcement has no setting to make it lenient.

To see it, look where defects already go: your HTTP error logger, your tracer (the span fails with
the defect, listing the policies evaluated and their decisions), or a test:

```ts
it.effect('refuses an answer no policy allowed', () =>
  Effect.gen(function* () {
    const exit = yield* handler.pipe(
      Policy.enforce('orders.get'),
      Access.provide(sam),
      Effect.exit,
    );
    assert.isTrue(Exit.hasDies(exit)); // PolicyNotEvaluated
  }),
);
```

Terms: [glossary](../../packages/policy/GLOSSARY.md).
