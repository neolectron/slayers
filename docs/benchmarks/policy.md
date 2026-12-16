# `@slayers/policy` benchmarks

What authorization costs per request, on Node, Bun and Deno.

## Run them

```sh
pnpm -F @slayers/policy bench            # node, bun and deno, about 2 minutes
packages/policy/bench/run.sh node bun    # some runtimes
```

Node is the repository's (pnpm `devEngines`); Bun and Deno come from nixpkgs through `nix shell`,
so nothing else needs installing. Each run writes per-runtime text and JSON, the environment and a
`summary.md` (avg / p75 / p99 per case) to `packages/policy/bench/results/` (not committed). Every
case first checks it reaches the outcome its name claims, so a broken case can't report a number.

| Suite             | What it measures                                                                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `policy.bench.ts` | `policy`, `withPolicy`, `any`, `not`, `denyAs` with `Effect.runSync`, against plain Effect baselines, with the default, a disabled and a recording tracer.                  |
| `roles.bench.ts`  | A use case checking 3 roles under `withPolicy`, with `roles` as an array, `Effect.sync`, a promise and a 1 ms sleep standing for a query, with and without `rolesInMemory`. |
| `http.bench.ts`   | A full `HttpApi` request through `HttpRouter.toWebHandler`: an authentication middleware with `withPolicy` in the handler, against the gate.                                |

## Environment

AMD Ryzen 5 3600 (6 cores, 12 threads), Node v26.15.0, Bun 1.4.4, Deno 2.9.8, effect 4.2.1,
2026-12-16. Average time per run.

## Policies

| case                                  |    node |     bun |    deno |
| ------------------------------------- | ------: | ------: | ------: |
| plain Effect: provide actor + succeed |  0.80µs |  0.49µs |  0.76µs |
| one policy                            |  3.50µs |  2.34µs |  3.58µs |
| one policy through `withPolicy`       |  3.72µs |  2.51µs |  3.83µs |
| `any`, first allows                   |  6.80µs |  4.93µs |  7.18µs |
| `any`, second allows                  | 12.30µs |  9.62µs | 13.05µs |
| `any`, both deny, `denyAs` not found  | 21.01µs | 12.66µs | 25.60µs |
| `not`, allows                         |  8.59µs |  6.79µs |  8.82µs |
| 5 `withPolicy` (2 `not`, 1 `any`)     | 37.67µs | 29.24µs | 38.76µs |

`withPolicy` itself adds about 0.2µs to the policy it runs.

## Roles loaded by an effect

The use case checks 3 roles. Without a `RolesCache` adapter, `roles` runs on every check.

| `roles`            | calls |       node |        bun |       deno |
| ------------------ | ----: | ---------: | ---------: | ---------: |
| `Effect.sync`      |     3 |     19.0µs |     16.1µs |     19.5µs |
| + `rolesInMemory`  |     1 |     22.8µs |     18.7µs |     23.8µs |
| query (1 ms sleep) |     3 |     3.29ms |     3.28ms |     6.44ms |
| + `rolesInMemory`  |     1 | **1.13ms** | **1.17ms** | **2.17ms** |

With a real query, the request waits for one round trip instead of one per role check, so the win
grows with the number of checks. For in-memory roles the adapter costs 3–4µs: provide it only where
roles come from a store. Deno rounds a 1 ms timer up to ~2 ms; that is the runtime, not the
library.

## HTTP (`HttpApi`)

| case                                              |   node |    bun |   deno |
| ------------------------------------------------- | -----: | -----: | -----: |
| auth middleware, no policy                        | 36.3µs | 13.1µs | 20.9µs |
| auth middleware, `withPolicy` in the handler      | 32.3µs | 12.3µs | 24.3µs |
| gate, endpoint policy                             | 31.0µs | 14.8µs | 26.0µs |
| auth middleware, `withPolicy(any)`, second allows | 48.6µs | 29.8µs | 35.4µs |
| gate, endpoint policy `any`, second allows        | 39.4µs | 24.5µs | 37.5µs |
| public endpoint                                   | 18.0µs |  6.6µs | 12.9µs |

The gate costs the same as an authentication middleware plus `withPolicy` in the handler, within the
noise of a whole request (Node's p99 there reaches 65–130µs). Bun serves the same request 1.4–2.7×
faster than Node.

## Where the time goes

- **Spans: about half of a policy.** A bare `Effect.withSpan` costs 1.3–2µs, and a policy is one
  span (`Policy.<name>`; `any` and `not` add theirs). Five `withPolicy` open 9. Disabling the tracer
  saves 13–23% there; a recording tracer adds 2–10%.
- **Denials cost more than allows**: failing, catching and carrying the denial out of a span where
  it is expected. `any` whose first branch denies costs ~1.8× one whose first branch allows.
- **Not worth changing, measured:** `Schema.is(Forbidden)` costs 70ns per check (~2% of a policy);
  the `Public` / `Requires` lookup in the gate merges two annotation contexts, 30–160ns per request.
