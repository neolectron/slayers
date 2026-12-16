# @slayers/policy

## 0.2.0

### Minor Changes

- [`00dba3d`](https://github.com/neolectron/slayers/commit/00dba3da18e93952ca18e56c0faa3c5639231a4b) Thanks [@neolectron](https://github.com/neolectron)! - `HttpPolicy.makeGate(Access, { authenticate, error })`: an optional `HttpApi` middleware that authenticates each request, provides the actor and runs the policy its endpoint declares (`HttpPolicy.Requires`) before the handler. `Gate.coverage(Api)` lists the endpoints that declare no policy, for a test.

- [#16](https://github.com/neolectron/slayers/pull/16) [`36896aa`](https://github.com/neolectron/slayers/commit/36896aaaf2986aae88ea019af9ebeeddcdcac838) Thanks [@neolectron](https://github.com/neolectron)! - Policies guard the data they protect. A method that declares `Policy.Required` in its requirements only runs under `Access.withPolicy(policy)`, which runs the policy first; `withPolicy` takes a `Policy` (from `Access.policy`, `any`, `not`), so a swallowed denial can't unlock anything. Breaking: `Access.policy` takes only an `Effect<boolean>`; `policyEffect`, `named`, `Policy.enforce`, `Policy.audit`, `PolicyNotEvaluated` and the `@slayers/policy/http` middleware (`Enforce`) are removed.

- [`035dca6`](https://github.com/neolectron/slayers/commit/035dca690137ee281c096001709239c1b9074090) Thanks [@neolectron](https://github.com/neolectron)! - `Access.RolesCache`: the port `hasRole` reads roles through, provided where it should apply. `Access.rolesInMemory` builds the one adapter shipped, loading each actor's roles once per request.

### Patch Changes

- [#6](https://github.com/neolectron/slayers/pull/6) [`abf89c4`](https://github.com/neolectron/slayers/commit/abf89c46535af2f672e98a0e0ce2f27f97c1d7d7) Thanks [@neolectron](https://github.com/neolectron)! - First npm release: MIT-licensed, and `effect` peer ranges widened to every version each package works with (`^4.0.0`; `^4.2.0` for effect-debug, which uses `effect/ui`).
