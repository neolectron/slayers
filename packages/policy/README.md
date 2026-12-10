# @slayers/policy

Authorization for Effect applications. It knows nothing about your users, roles, database or auth
provider: you describe your actors with a Schema, and the library gives you the current-actor
service, named and traced policies, combinators and a per-request ledger that refuses an answer
nothing authorized. Its only (peer) dependency is `effect`.

- `@slayers/policy`: the core (`make`, `named`, `any`, `not`, `denyAs`, `withPolicy`, `audit`,
  `enforce`, `Forbidden`, `PolicyNotEvaluated`).
- `@slayers/policy/http`: the HttpApi adapter (`Enforce` middleware, `Public` annotation, `coverage`).

## 1. Define your actors

Any shape works; a tagged union reads best.

```ts
import { Schema } from 'effect';
import * as Policy from '@slayers/policy';

const User = Schema.TaggedStruct('User', { id: Schema.String, admin: Schema.Boolean });
const Agent = Schema.TaggedStruct('Agent', { runId: Schema.String, onBehalfOf: User });
const System = Schema.TaggedStruct('System', { process: Schema.String });
export const Actor = Schema.Union([User, Agent, System]);

export const Auth = Policy.make({ actor: Actor, key: 'my-app/Auth' });
```

`Auth` is typed from the schema, with no type argument or declaration merging:

| Member                            | What it is                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `Auth.CurrentActor`               | The `Context.Service` holding the actor. Its identifier type is `typeof Auth.CurrentActor.Identifier`. |
| `Auth.currentActor`               | `Effect<Actor, never, CurrentActor>`.                                                                  |
| `Auth.provide(actor)`             | Pipeable: runs an effect as `actor`.                                                                   |
| `Auth.refine(User)`               | The current actor narrowed to one member, or `Forbidden`. Not a policy.                                |
| `Auth.policy(name, allows)`       | A named policy from a predicate over the actor.                                                        |
| `Auth.policyEffect(name, allows)` | A named policy from an effectful predicate: it may read services and fail.                             |

## 2. Define policies

Policies are plain values (or functions, when they take arguments). Role checks are plain
predicates you compose.

```ts
const isAdmin = (actor: typeof Actor.Type) => actor._tag === 'User' && actor.admin;

export const DocumentPolicy = {
  read: Auth.policy('document:read', (actor) => actor._tag !== 'System'),
  administer: Auth.policy('document:administer', isAdmin),
  /** Ownership: reads the repository, so it requires `Documents`. */
  edit: (documentId: string) =>
    Auth.policyEffect('document:edit', (actor) =>
      Documents.use((documents) => documents.ownerOf(documentId)).pipe(
        Effect.map((owner) => actor._tag === 'User' && actor.id === owner),
      ),
    ),
};
```

`DocumentPolicy.edit(id)` is an `Effect<void, Forbidden, CurrentActor | Documents>`: its error and
requirements are inferred. Each named policy runs in a `Policy.<name>` span annotated
`policy.decision = allow | deny | error`.

Combinators: `Policy.any(first, second)` succeeds with the first alternative not forbidden (other
errors stop it; denied alternatives do not mark the trace as failed), `Policy.not(policy)` inverts
one. A policy may return a value, as in a scope:

```ts
const scope = Policy.any(
  DocumentPolicy.administer.pipe(Effect.as('all' as const)),
  DocumentPolicy.read.pipe(Effect.as('own' as const)),
);
```

## 3. Apply them in use cases

Pipe `Policy.withPolicy` onto an `Effect.fn`, or `yield*` a policy inside the generator:

```ts
export const editDocument = Effect.fn('Documents.edit')(function* (
  documentId: string,
  text: string,
) {
  yield* DocumentPolicy.edit(documentId).pipe(
    Policy.denyAs(() => new DocumentNotFound({ documentId })),
  );
  // …
}, Policy.withPolicy(DocumentPolicy.read));
```

**Ownership denial → not found.** When a policy proves the caller does not own a resource, a 403
tells them the id exists. Map that denial with `Policy.denyAs(() => new XNotFound(...))`, so a
foreign id and a missing one answer the same. Keep the coarse permission (role) in
`withPolicy`: an actor without it still gets `Forbidden`.

## 4. Enforce: every request evaluates a policy

`Policy.enforce(operation)(effect)` runs `effect` with a fresh ledger that every named policy
marks. If the effect succeeds and no policy was evaluated, it dies with `PolicyNotEvaluated`: the
result was produced without an authorization decision, so it must not be sent. Failures (a denial,
an invalid payload) pass through. `Policy.audit(effect)` returns `{ value, policies }` for
transports that report the defect themselves (an MCP dispatcher, a tool loop).

### HttpApi

```ts
import * as HttpPolicy from '@slayers/policy/http';

const Api = HttpApi.make('api')
  .add(HealthGroup.annotateEndpoints(HttpPolicy.Public, { reason: 'Liveness probe' }))
  .add(DocumentsGroup.middleware(Authentication))
  .middleware(HttpPolicy.Enforce); // last, so it guards every group above

const DocumentsLive = HttpApiBuilder.group(Api, 'documents', (handlers) => …).pipe(
  Layer.provide([AuthenticationLive, HttpPolicy.layer]),
);
```

A non-public endpoint that answers without evaluating a policy responds 500 and logs the
`PolicyNotEvaluated` defect, in every environment, so tests fail loudly on it. The static half is a
test:

```ts
const { unguarded, public: publicEndpoints } = HttpPolicy.coverage(Api);
expect(unguarded).toEqual([]); // a group added after `.middleware(HttpPolicy.Enforce)` shows up here
expect([...publicEndpoints.keys()]).toEqual(['health.health']); // reviewed public endpoints
```

## 5. Testing with a fake actor

Provide any actor with `Auth.provide`; no layer or database needed.

```ts
it.effect('denies a document of another user', () =>
  Effect.gen(function* () {
    const denied = yield* DocumentPolicy.edit('doc-of-bob').pipe(
      Auth.provide(User.make({ id: 'alice', admin: false })),
      Effect.flip,
    );
    assert.instanceOf(denied, Policy.Forbidden);
  }).pipe(Effect.provide(Documents.layerTest)),
);
```

## Scripts

`pnpm test`, `pnpm typecheck` (effect-tsgo) and `pnpm build`. Lint and format run from the
repository root.
