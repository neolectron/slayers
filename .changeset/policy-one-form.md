---
'@slayers/policy': minor
---

`Access.policy(name, allows)` takes only an `Effect<boolean>`: map `Access.currentActor` for a check on the actor. `Access.policyEffect` is removed.
