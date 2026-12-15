---
'@slayers/policy': minor
---

Enforcement is checked at compile time: every policy requires `Policy.Authorization`, which only enforcement discharges (`HttpPolicy.Enforce`, the new `HttpPolicy.enforceRoutes` / `enforceAllRoutes` for `HttpRouter`, `Policy.enforce`). Run a policy outside a transport with `Policy.skipEnforcement(reason)`.
