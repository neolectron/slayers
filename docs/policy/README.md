# @slayers/policy documentation

Authorization for Effect applications: actors, policies as plain effects, data that requires a
policy at the type level, and an optional HTTP gate. Package: [`@slayers/policy`](../../packages/policy/README.md).

## Learn

1. [Getting started](getting-started.md): from zero to a guarded use case, in one file.
2. [Actors](actors.md): who acts (users, agents, the system, tenants) and how to provide them.
3. [Writing policies](policies.md): every kind of check, and how to combine them.
4. [Guarding your data](guarded.md): make forgetting a policy a type error.

## Wire it in

- [HTTP gate](http.md): one `HttpApi` middleware that authenticates and runs each endpoint's policy.
- [Authentication](authentication.md): gates for Bearer tokens, API keys, session cookies, webhooks.
- [Other transports](transports.md): raw `HttpRouter` routes, MCP tools, jobs and queues.
- [Roles](roles.md): loading roles, and caching them in memory, in Redis or your own store.

## Go further

- [Recipes](recipes.md): multi-tenancy, agents acting for users, 404 masking, admin overrides.
- [Testing](testing.md): fake actors, policies in isolation, the coverage test.
- [Tracing](tracing.md): what decisions look like in your traces.

## Reference

- [API reference](api.md): every export, in one table.
- [Glossary](../../packages/policy/GLOSSARY.md): the words these pages use.
- [Benchmarks](../benchmarks/policy.md): what it costs, on Node, Bun and Deno.
