---
'@slayers/policy': minor
---

Enforcement is checked at compile time. Every policy requires `Policy.Authorization`, which only enforcement discharges: `HttpPolicy.Enforce`, the new `HttpPolicy.enforceRoutes` / `HttpPolicy.enforceAllRoutes` for `HttpRouter` routes and `Policy.enforce`. `Policy.skipEnforcement(reason)` exempts a whole unit of work (a job, a unit test); inside an enforced one it exempts nothing. An effect that evaluates a policy nothing enforces no longer compiles.

- `Policy.protect` and `Policy.Permit`: a service whose methods `protect` their effect requires a `Permit`, which only `Access.withPolicy` grants, once a named policy in it allowed; no one else can build one. Reaching it without a policy is a type error.
- `HttpPolicy.enforceRoutes(options)` (route-scoped) and `HttpPolicy.enforceAllRoutes(options)` (global) enforce `HttpRouter` routes, answer a denial with a 403, and take the public routes in `options.public`.

Breaking: `Access.policy` takes only an `Effect<boolean>` (map `Access.currentActor` for a check on the actor), and `Access.policyEffect` is removed. Run a policy outside a transport with `Policy.skipEnforcement(reason)` (in unit tests, for instance). A raw route lets `Forbidden` fail instead of answering it, or the denial counts as swallowed.
