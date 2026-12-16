[Documentation](README.md) › API reference

# API reference

## `@slayers/policy`

```ts
import * as Policy from '@slayers/policy';
```

| Export                    | What it is                                                              | Guide                   |
| ------------------------- | ----------------------------------------------------------------------- | ----------------------- |
| `Policy.make(options)`    | Builds your app's `Access` from `{ actor, key, roles? }`.               | [Actors](actors.md)     |
| `Policy.Required`         | Put it in a method's requirements: only `withPolicy` provides it.       | [Guarding](guarded.md)  |
| `Policy.Policy<E, R>`     | The branded `Effect<void, E, R>` that `policy`, `any` and `not` return. | [Policies](policies.md) |
| `Policy.Forbidden`        | The denial error, `httpApiStatus: 403`.                                 | [Policies](policies.md) |
| `Policy.RolesCache<A, R>` | The interface of a roles cache adapter: `lookup(actor, load)`.          | [Roles](roles.md)       |
| `Policy.CurrentActor<A>`  | The identifier type of your current-actor service.                      | [Actors](actors.md)     |

### `Access` (returned by `make`)

| Member                                  | What it is                                                                                        | Guide                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------- |
| `Access.currentActor`                   | `Effect<Actor, never, CurrentActor>`: the actor, with every field of your schema.                 | [Actors](actors.md)     |
| `Access.currentActor.hasRole(...roles)` | `Effect<boolean>`: whether it holds one of these roles (typed from `roles`).                      | [Roles](roles.md)       |
| `Access.provide(actor)`                 | Pipeable: runs an effect as `actor`.                                                              | [Actors](actors.md)     |
| `Access.CurrentActor`                   | The current-actor service, for layers and middlewares.                                            | [Actors](actors.md)     |
| `Access.policy(name, allows)`           | A `Policy` from an `Effect<boolean>`, in a `Policy.<name>` span.                                  | [Policies](policies.md) |
| `Access.any(first, second)`             | Two policies: a `Policy`. Two effects: the first not forbidden.                                   | [Policies](policies.md) |
| `Access.not(policy)`                    | A `Policy` allowing what `policy` denies.                                                         | [Policies](policies.md) |
| `Access.denyAs(() => error)`            | Pipeable: answers a denial with your error (e.g. not found).                                      | [Policies](policies.md) |
| `Access.withPolicy(policy)`             | Pipeable, or last argument of `Effect.fn`: runs `policy`, then the effect with `Policy.Required`. | [Guarding](guarded.md)  |
| `Access.RolesCache`                     | The roles cache port: provide an adapter where it should apply.                                   | [Roles](roles.md)       |
| `Access.rolesInMemory`                  | `Effect<RolesCache>`: a fresh in-memory adapter, for one request.                                 | [Roles](roles.md)       |

## `@slayers/policy/http`

```ts
import * as HttpPolicy from '@slayers/policy/http';
```

| Export                                                 | What it is                                                                                 | Guide                                                     |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `HttpPolicy.makeGate(Access, { authenticate, error })` | Builds a gate: `{ Middleware, layer, coverage }`.                                          | [HTTP gate](http.md), [Authentication](authentication.md) |
| `Gate.Middleware`                                      | The `HttpApi` middleware to add to groups.                                                 | [HTTP gate](http.md)                                      |
| `Gate.layer`                                           | Its implementation, requiring what `authenticate` requires.                                | [HTTP gate](http.md)                                      |
| `Gate.coverage(Api)`                                   | `{ missing, ungated, public }`: endpoints with no policy, or with one the gate never runs. | [Testing](testing.md)                                     |
| `HttpPolicy.Requires`                                  | Endpoint annotation: the policy the gate runs before the handler.                          | [HTTP gate](http.md)                                      |
| `HttpPolicy.Public`                                    | Endpoint annotation `{ reason }`: public, outside any gate.                                | [HTTP gate](http.md)                                      |
| `HttpPolicy.PolicyNotDeclared`                         | Defect (500) for a gated endpoint without `Requires`.                                      | [HTTP gate](http.md)                                      |

Words used here: [Glossary](../../packages/policy/GLOSSARY.md).

---

See also: [Documentation home](README.md), [Getting started](getting-started.md)
