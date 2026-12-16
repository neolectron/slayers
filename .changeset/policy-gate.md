---
'@slayers/policy': minor
---

`HttpPolicy.makeGate(Access, { authenticate, error })`: an optional `HttpApi` middleware that authenticates each request, provides the actor and runs the policy its endpoint declares (`HttpPolicy.Requires`) before the handler. `Gate.coverage(Api)` lists the endpoints that declare no policy, for a test.
