---
'@slayers/policy': minor
---

`Policy.protect` makes a service require a `Policy.Permit`, which only `Access.withPolicy` grants once a policy allowed: reaching it without one is a type error.
