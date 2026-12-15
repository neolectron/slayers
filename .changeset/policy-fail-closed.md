---
'@slayers/policy': minor
---

`Policy.enforce` fails closed: a unit of work answers only if a policy allowed it, so a handler that swallows a denial now dies with `PolicyNotEvaluated` instead of answering. `Policy.audit` is no longer exported. `Access.policy(name, allows)` takes only an `Effect<boolean>` (map `Access.currentActor` for a check on the actor); `Access.policyEffect` is removed.
