---
'@slayers/policy': minor
---

`Access.RolesCache`: the port `hasRole` reads roles through. An adapter gets the actor and the effect that loads its roles, and answers them from wherever it likes (memory, Redis, with your expiry). Provide it where it should apply: a layer for the app, `Effect.provideServiceEffect` on a request, some routes or one use case. Without one, every check runs `make`'s `roles`, as before. `Access.rolesInMemory` builds the one adapter shipped, for one request: each actor's roles load once while it is provided, and a failed load is retried.
