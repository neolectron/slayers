---
'@slayers/policy': patch
'@slayers/tail-sampling': patch
'@slayers/effect-kysely': patch
'@slayers/effect-debug': patch
---

Accept every `effect` version the package works with: `^4.0.0` for policy, tail-sampling and effect-kysely, `^4.2.0` for effect-debug (and its optional `@effect/platform-node`), which needs `effect/ui`. CI typechecks and tests each package at its lowest version.
