---
'@slayers/policy': minor
---

Policies guard the data they protect. A method that declares `Policy.Required` in its requirements only runs under `Access.withPolicy(policy)`, which runs the policy first; `withPolicy` takes a `Policy` (from `Access.policy`, `any`, `not`), so a swallowed denial can't unlock anything. Breaking: `Access.policy` takes only an `Effect<boolean>`; `policyEffect`, `named`, `Policy.enforce`, `Policy.audit`, `PolicyNotEvaluated` and the `@slayers/policy/http` middleware (`Enforce`) are removed.
