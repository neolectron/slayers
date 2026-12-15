---
'@slayers/policy': minor
---

`Policy.enforce` fails closed when a handler swallows a policy's decision. It used to accept any request that had evaluated a policy, so a handler that caught a denial (`Effect.ignore`, `Effect.exit`, a broad `Effect.catch`) and returned data answered 200. It now requires a policy to have allowed the request at top level: a policy that allowed inside a `not` or inside another denied policy does not count. A request that no policy allowed dies with `PolicyNotEvaluated`, whose message and new `policies` field list what was evaluated.

Breaking: `Policy.audit` is removed: it discharged enforcement without deciding anything. A handler that catches `Forbidden` to answer a reduced view must use `Access.any` instead.
